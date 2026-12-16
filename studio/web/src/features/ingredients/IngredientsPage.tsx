import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Download,
  Film,
  MapPin,
  Music,
  Package,
  Pencil,
  Pin,
  Plus,
  Search,
  Trash2,
  User,
} from "lucide-react";
import { useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  type CatalogsResponse,
  deleteIngredient,
  type IngredientKind,
  patchProject,
  type StudioIngredient,
  type StudioProject,
  type TimelineAspect,
} from "../../shared/api";
import { INGREDIENT_KIND_VI, INGREDIENT_SCOPE_VI, VI } from "../../shared/i18n";
import {
  type BackendInfo,
  downloadMediaFile,
  getBackendInfo,
  resolveMediaSrc,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { ingredientDownloadFilename, ingredientDownloadUrl } from "../canvas/flowInstructions";
import { IngredientDialog } from "./IngredientDialog";

interface IngredientsPageProps {
  activeProject: StudioProject | null;
  ingredients: StudioIngredient[];
  catalogs?: CatalogsResponse;
  highlightIngredientId?: string;
}

type KindFilter = "all" | IngredientKind;
type ScopeFilter = "all" | "project" | "global";

function KindPlaceholderIcon({ kind }: { kind: IngredientKind }) {
  if (kind === "character") return <User className="size-7 text-muted-foreground" />;
  if (kind === "location") return <MapPin className="size-7 text-muted-foreground" />;
  if (kind === "product") return <Package className="size-7 text-muted-foreground" />;
  if (kind === "audio") return <Music className="size-7 text-muted-foreground" />;
  return <Film className="size-7 text-muted-foreground" />;
}

export function IngredientsPage({
  activeProject,
  ingredients,
  catalogs,
  highlightIngredientId = "",
}: IngredientsPageProps) {
  const queryClient = useQueryClient();
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [searchText, setSearchText] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<StudioIngredient | null>(null);
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);

  useEffect(() => {
    void getBackendInfo().then(setBackendInfo);
  }, []);

  const pinnedSet = new Set(activeProject?.pinned_ingredient_ids ?? []);
  const q = searchText.trim().toLowerCase();

  const visibleItems = ingredients.filter((ing) => {
    if (kindFilter !== "all" && ing.kind !== kindFilter) return false;
    if (scopeFilter === "global" && ing.scope !== "global") return false;
    if (
      scopeFilter === "project" &&
      !(ing.scope === "project" && ing.project_id === activeProject?.id)
    ) {
      return false;
    }
    if (
      q &&
      !ing.name.toLowerCase().includes(q) &&
      !ing.tag.toLowerCase().includes(q) &&
      !ing.anchor_prompt.toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });

  async function togglePin(ingId: string) {
    if (!activeProject) return;
    const current = activeProject.pinned_ingredient_ids ?? [];
    const next = current.includes(ingId)
      ? current.filter((id) => id !== ingId)
      : [...current, ingId];
    try {
      await patchProject(activeProject.id, { pinned_ingredient_ids: next });
      await queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
      toast.success(next.includes(ingId) ? "Đã ghim vào dự án" : "Đã bỏ ghim");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể cập nhật ghim");
    }
  }

  async function handleDelete(ing: StudioIngredient) {
    try {
      await deleteIngredient(ing.id);
      await queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
      await queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
      await queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      toast.success("Đã xóa nguyên liệu");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa nguyên liệu");
    }
  }

  async function handleDownloadAsset(url: string, filename: string) {
    try {
      await downloadMediaFile(url, filename);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tải ảnh tham chiếu");
    }
  }

  function refreshStore() {
    void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
    void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="m-0 text-base font-semibold tracking-[-0.01em] text-foreground">
          {VI.tabIngredients}
        </h1>
        <AppButton
          variant="primary"
          size="sm"
          iconLeft={<Plus className="size-3.5" />}
          onClick={() => {
            setEditing(null);
            setDialogOpen(true);
          }}
        >
          {VI.addIngredientBtn}
        </AppButton>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <AppTabs
          size="sm"
          value={kindFilter}
          onChange={setKindFilter}
          items={[
            { key: "all", label: "Tất cả" },
            { key: "character", label: INGREDIENT_KIND_VI.character },
            { key: "location", label: INGREDIENT_KIND_VI.location },
            { key: "product", label: INGREDIENT_KIND_VI.product },
            { key: "footage", label: INGREDIENT_KIND_VI.footage },
            { key: "audio", label: INGREDIENT_KIND_VI.audio },
          ]}
        />

        <div className="flex flex-wrap items-center gap-2">
          <AppTabs
            size="sm"
            value={scopeFilter}
            onChange={setScopeFilter}
            items={[
              { key: "all", label: "Mọi phạm vi" },
              { key: "project", label: INGREDIENT_SCOPE_VI.project },
              { key: "global", label: INGREDIENT_SCOPE_VI.global },
            ]}
          />
          <div className="w-full sm:w-52">
            <AppInput
              type="search"
              placeholder="Tìm @tag hoặc tên..."
              iconLeft={<Search className="size-3.5" />}
              value={searchText}
              onChange={setSearchText}
            />
          </div>
        </div>
      </div>

      {visibleItems.length === 0 ? (
        <AppCard>
          <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
            <p className="m-0 text-xs text-muted-foreground">Chưa có nguyên liệu nào</p>
            <AppButton
              size="sm"
              variant="secondary"
              iconLeft={<Plus className="size-3.5" />}
              onClick={() => {
                setEditing(null);
                setDialogOpen(true);
              }}
            >
              {VI.addIngredientBtn}
            </AppButton>
          </div>
        </AppCard>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
          {visibleItems.map((ing) => {
            const firstAsset =
              ing.reference_assets.find((a) => a.is_primary) ?? ing.reference_assets[0];
            const thumbSrc =
              firstAsset && backendInfo ? resolveMediaSrc(firstAsset.thumb_url, backendInfo) : "";
            const downloadHref = firstAsset
              ? ingredientDownloadUrl(firstAsset.media_url, backendInfo)
              : "";
            const downloadName = firstAsset ? ingredientDownloadFilename(ing, firstAsset) : "";
            const isPinned = pinnedSet.has(ing.id);
            const isHighlighted = highlightIngredientId === ing.id;
            const summaryParts: string[] = [];
            if (firstAsset?.filename) summaryParts.push(firstAsset.filename);
            if (ing.facts.length > 0) summaryParts.push(`${ing.facts.length} ý thật`);
            if (ing.local_material_files.length > 0) {
              summaryParts.push(`${ing.local_material_files.length} tệp`);
            }
            if (ing.voice_name) summaryParts.push(ing.voice_name.split("-")[2] || ing.voice_name);
            if (ing.bgm_file) summaryParts.push(ing.bgm_file);

            return (
              <AppCard
                key={ing.id}
                noPadding
                className={isHighlighted ? "ring-2 ring-accent" : undefined}
              >
                <div className="relative flex aspect-[16/9] items-center justify-center overflow-hidden rounded-t-[10px] border-b border-border bg-stage">
                  {thumbSrc ? (
                    <img
                      src={thumbSrc}
                      alt={ing.name}
                      width={320}
                      height={180}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <KindPlaceholderIcon kind={ing.kind} />
                  )}
                  <div className="absolute left-2.5 top-2.5 flex items-center gap-1.5">
                    <AppBadge
                      size="sm"
                      variant="default"
                      label={`@${ing.tag}`}
                      className="font-mono"
                    />
                    {ing.reference_assets.length > 1 && (
                      <AppBadge
                        size="sm"
                        variant="soft"
                        label={`${ing.reference_assets.length} bước`}
                      />
                    )}
                  </div>
                  {ing.quality_warnings.length > 0 && (
                    <span
                      title={ing.quality_warnings.join(" | ")}
                      className="absolute right-2.5 top-2.5"
                    >
                      <AppBadge
                        size="sm"
                        variant="warning"
                        iconLeft={<AlertTriangle className="size-3" />}
                        label="Cần lưu ý"
                      />
                    </span>
                  )}
                </div>

                <div className="flex flex-col gap-2 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="m-0 truncate text-[13px] font-semibold text-foreground">
                        {ing.name}
                      </h2>
                      <p className="m-0 mt-0.5 truncate text-xs text-muted-foreground">
                        {summaryParts.join(" · ") || ing.anchor_prompt || "Chưa gắn mô tả"}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <AppBadge size="sm" variant="soft" label={INGREDIENT_KIND_VI[ing.kind]} />
                      <AppBadge
                        size="sm"
                        variant="outline"
                        label={INGREDIENT_SCOPE_VI[ing.scope]}
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-1.5 border-t border-border pt-2">
                    <AppButton
                      size="sm"
                      variant={isPinned ? "primary" : "secondary"}
                      iconLeft={<Pin className="size-3" />}
                      onClick={() => void togglePin(ing.id)}
                    >
                      {isPinned ? VI.pinnedBtn : VI.pinBtn}
                    </AppButton>
                    <div className="flex items-center gap-1">
                      {downloadHref && (
                        <AppButton
                          size="sm"
                          variant="outline"
                          aria-label={`Tải ${downloadName}`}
                          title={`Tải ${downloadName}`}
                          iconLeft={<Download className="size-3" />}
                          onClick={() => void handleDownloadAsset(downloadHref, downloadName)}
                        />
                      )}
                      <AppButton
                        size="sm"
                        variant="outline"
                        iconLeft={<Pencil className="size-3" />}
                        onClick={() => {
                          setEditing(ing);
                          setDialogOpen(true);
                        }}
                      >
                        {VI.serverEditBtn}
                      </AppButton>
                      <AppButton
                        size="sm"
                        variant="danger"
                        aria-label={VI.deleteBtn}
                        iconLeft={<Trash2 className="size-3" />}
                        onClick={() => void handleDelete(ing)}
                      />
                    </div>
                  </div>
                </div>
              </AppCard>
            );
          })}
        </div>
      )}

      <IngredientDialog
        open={dialogOpen}
        ingredient={editing}
        activeProjectId={activeProject?.id ?? "default"}
        defaultAspect={
          (activeProject?.default_params?.video_aspect as TimelineAspect | undefined) ?? "9:16"
        }
        catalogs={catalogs}
        onClose={() => setDialogOpen(false)}
        onSaved={refreshStore}
      />
    </div>
  );
}

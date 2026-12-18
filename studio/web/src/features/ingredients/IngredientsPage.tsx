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
  Upload,
  User,
} from "lucide-react";
import { useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDialog } from "../../components/ui/AppDialog";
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
import { MaterialUploadDialog } from "./MaterialUploadDialog";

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
  const [uploadOpen, setUploadOpen] = useState(false);
  const [editing, setEditing] = useState<StudioIngredient | null>(null);
  const [previewState, setPreviewState] = useState<{
    ingredient: StudioIngredient;
    assetIndex: number;
  } | null>(null);
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);

  useEffect(() => {
    void getBackendInfo().then(setBackendInfo);
  }, []);

  const previewAssets = previewState?.ingredient.reference_assets ?? [];
  const previewAssetCount = previewAssets.length;
  const safePreviewIdx = Math.min(
    previewState?.assetIndex ?? 0,
    Math.max(0, previewAssetCount - 1),
  );
  const activePreviewAsset = previewAssets[safePreviewIdx];
  const previewFullSrc =
    activePreviewAsset && backendInfo
      ? resolveMediaSrc(activePreviewAsset.media_url || activePreviewAsset.thumb_url, backendInfo)
      : "";
  const previewDownloadHref =
    previewState && activePreviewAsset
      ? ingredientDownloadUrl(activePreviewAsset.media_url, backendInfo)
      : "";
  const previewDownloadName =
    previewState && activePreviewAsset
      ? ingredientDownloadFilename(previewState.ingredient, activePreviewAsset)
      : "";
  const previewSubtitleParts: string[] = [];
  if (previewState?.ingredient.tag) previewSubtitleParts.push(`@${previewState.ingredient.tag}`);
  if (activePreviewAsset?.stage_label) previewSubtitleParts.push(activePreviewAsset.stage_label);
  if (activePreviewAsset && activePreviewAsset.width > 0 && activePreviewAsset.height > 0) {
    previewSubtitleParts.push(`${activePreviewAsset.width}x${activePreviewAsset.height}`);
  }
  if (previewAssetCount > 1) {
    previewSubtitleParts.push(`${safePreviewIdx + 1}/${previewAssetCount}`);
  }

  useEffect(() => {
    if (!previewState || previewAssetCount <= 1) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setPreviewState((cur) =>
          cur
            ? {
                ...cur,
                assetIndex: (cur.assetIndex - 1 + previewAssetCount) % previewAssetCount,
              }
            : cur,
        );
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setPreviewState((cur) =>
          cur
            ? {
                ...cur,
                assetIndex: (cur.assetIndex + 1) % previewAssetCount,
              }
            : cur,
        );
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewState, previewAssetCount]);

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
        <h1 className="m-0 text-page font-semibold tracking-[-0.015em] text-foreground">
          {VI.tabIngredients}
        </h1>
        <div className="flex items-center gap-1.5">
          <AppButton
            variant="outline"
            size="sm"
            iconLeft={<Upload className="size-3.5" />}
            onClick={() => setUploadOpen(true)}
          >
            Tải tư liệu
          </AppButton>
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
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
          {visibleItems.map((ing) => {
            const primaryIdx = Math.max(
              0,
              ing.reference_assets.findIndex((a) => a.is_primary),
            );
            const firstAsset = ing.reference_assets[primaryIdx] ?? ing.reference_assets[0];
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
                <div className="flex flex-col overflow-hidden rounded-t-[10px] border-b border-border bg-stage">
                  <div className="flex min-h-7 flex-wrap items-center justify-between gap-1 px-2 pt-1.5 pb-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      <span className="truncate rounded-full bg-card px-2 py-0.5 font-mono text-[10px] font-medium text-foreground border border-border">
                        @{ing.tag}
                      </span>
                      {ing.reference_assets.length > 1 && (
                        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {ing.reference_assets.length} bước
                        </span>
                      )}
                    </div>
                    {ing.quality_warnings.length > 0 && (
                      <span title={ing.quality_warnings.join(" | ")} className="shrink-0">
                        <AppBadge
                          size="sm"
                          variant="warning"
                          iconLeft={<AlertTriangle className="size-3" />}
                          label="Cần lưu ý"
                        />
                      </span>
                    )}
                  </div>
                  <div className="flex h-36 w-full items-center justify-center p-1.5 pt-0.5">
                    {thumbSrc ? (
                      <button
                        type="button"
                        aria-label={`Xem ảnh ${ing.name}`}
                        onClick={() => setPreviewState({ ingredient: ing, assetIndex: primaryIdx })}
                        className="group flex h-full w-full cursor-zoom-in items-center justify-center rounded-[6px] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        <img
                          src={thumbSrc}
                          alt={ing.name}
                          loading="lazy"
                          decoding="async"
                          className="max-h-full max-w-full rounded-[6px] object-contain transition-transform duration-150 group-hover:scale-[1.02]"
                        />
                      </button>
                    ) : (
                      <KindPlaceholderIcon kind={ing.kind} />
                    )}
                  </div>
                </div>

                <div className="flex flex-col gap-2 p-2.5">
                  <div className="flex flex-col gap-1">
                    <h2 className="m-0 truncate text-section font-semibold tracking-[-0.01em] text-foreground">
                      {ing.name}
                    </h2>
                    <p className="m-0 truncate text-[11px] text-muted-foreground">
                      {summaryParts.join(" · ") || ing.anchor_prompt || "Chưa gắn mô tả"}
                    </p>
                    <div className="flex flex-wrap items-center gap-1">
                      <AppBadge size="sm" variant="soft" label={INGREDIENT_KIND_VI[ing.kind]} />
                      <AppBadge
                        size="sm"
                        variant="outline"
                        label={INGREDIENT_SCOPE_VI[ing.scope]}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-1 border-t border-border pt-2">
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
                        aria-label={`${VI.serverEditBtn} ${ing.name}`}
                        title={VI.serverEditBtn}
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

      <AppDialog
        open={Boolean(previewState)}
        onClose={() => setPreviewState(null)}
        size="xl"
        title={previewState?.ingredient.name ?? ""}
        subtitle={previewSubtitleParts.join(" · ") || undefined}
        footer={
          <>
            {previewDownloadHref && (
              <AppButton
                size="sm"
                variant="secondary"
                iconLeft={<Download className="size-3.5" />}
                onClick={() => void handleDownloadAsset(previewDownloadHref, previewDownloadName)}
              >
                Tải ảnh
              </AppButton>
            )}
            <AppButton size="sm" variant="primary" onClick={() => setPreviewState(null)}>
              Đóng
            </AppButton>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex min-h-[240px] items-center justify-center rounded-[10px] border border-border bg-stage p-2">
            {previewFullSrc ? (
              <img
                src={previewFullSrc}
                alt={activePreviewAsset?.stage_label || previewState?.ingredient.name || ""}
                className="max-h-[65vh] max-w-full rounded-[6px] object-contain"
              />
            ) : (
              <span className="text-xs text-muted-foreground">Không có ảnh</span>
            )}
          </div>

          {previewAssetCount > 1 && previewState && (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {previewAssets.map((asset, idx) => {
                const stepThumb = backendInfo
                  ? resolveMediaSrc(asset.thumb_url || asset.media_url, backendInfo)
                  : "";
                const active = idx === safePreviewIdx;
                return (
                  <button
                    key={asset.id}
                    type="button"
                    aria-label={`Bước ${idx + 1}: ${asset.stage_label || asset.filename}`}
                    aria-pressed={active}
                    onClick={() =>
                      setPreviewState({ ingredient: previewState.ingredient, assetIndex: idx })
                    }
                    className={[
                      "ui-transition h-14 w-14 shrink-0 overflow-hidden rounded-[7px] border bg-stage p-0.5",
                      active
                        ? "border-primary ring-1 ring-primary"
                        : "border-border hover:border-border-strong",
                    ].join(" ")}
                  >
                    {stepThumb && (
                      <img
                        src={stepThumb}
                        alt={asset.stage_label || asset.filename}
                        className="h-full w-full rounded-[4px] object-contain"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </AppDialog>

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

      <MaterialUploadDialog
        open={uploadOpen}
        activeProjectId={activeProject?.id ?? "default"}
        onClose={() => setUploadOpen(false)}
        onUploaded={(kind) => {
          void queryClient.invalidateQueries({ queryKey: ["local-materials-ing-dialog"] });
          if (kind === "bgm") {
            void queryClient.invalidateQueries({ queryKey: ["studio-catalogs"] });
          }
        }}
      />
    </div>
  );
}

import { Film, Image as ImageIcon, Layers, Music, Plus, Trash2, Upload, Wand2 } from "lucide-react";
import { useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDropdown, type DropdownOption } from "../../components/ui/AppDropdown";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  type CatalogsResponse,
  type MediaLibraryItem,
  type MediaLibraryResponse,
  type StudioIngredient,
  type TimelineSummary,
  uploadBgmFile,
  uploadMaterialFile,
} from "../../shared/api";
import { INGREDIENT_KIND_VI } from "../../shared/i18n";
import { type BackendInfo, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";

type BinSubTab = "ingredients" | "media" | "script";

interface CanvasBinPanelProps {
  timelines: TimelineSummary[];
  activeTimelineId: string;
  onSelectTimeline: (id: string) => void;
  onCreateTimeline: () => void;
  onDeleteTimeline: (id: string) => void;
  ingredients: StudioIngredient[];
  mediaLibrary?: MediaLibraryResponse;
  catalogs?: CatalogsResponse;
  backendInfo: BackendInfo | null;
  defaultVoiceName: string;
  onAddIngredientToTrack: (ing: StudioIngredient, track: "v1" | "v2") => void;
  onAddMediaToTrack: (item: MediaLibraryItem, track: "v1" | "v2" | "a2") => void;
  onAutoBuildFromScript: (script: string, voiceName: string) => Promise<void>;
  onMediaUploaded: () => void;
  autoBuilding: boolean;
}

export function CanvasBinPanel({
  timelines,
  activeTimelineId,
  onSelectTimeline,
  onCreateTimeline,
  onDeleteTimeline,
  ingredients,
  mediaLibrary,
  catalogs,
  backendInfo,
  defaultVoiceName,
  onAddIngredientToTrack,
  onAddMediaToTrack,
  onAutoBuildFromScript,
  onMediaUploaded,
  autoBuilding,
}: CanvasBinPanelProps) {
  const [subTab, setSubTab] = useState<BinSubTab>("ingredients");
  const [scriptText, setScriptText] = useState("");
  const [voiceName, setVoiceName] = useState(defaultVoiceName);
  const [uploading, setUploading] = useState(false);

  const timelineOptions: DropdownOption<string>[] = timelines.map((tl) => ({
    value: tl.id,
    label: tl.name,
    description: `${tl.aspect} · ${tl.v1_count} clip · ${tl.total_duration.toFixed(1)}s`,
  }));

  const voiceOptions: DropdownOption<string>[] = (catalogs?.voice_groups ?? []).flatMap((g) =>
    g.voices.map((v) => ({ value: v, label: v, description: g.label })),
  );

  async function handleFileUpload(
    event: React.ChangeEvent<HTMLInputElement>,
    kind: "material" | "bgm",
  ) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploading(true);
    try {
      if (kind === "bgm") {
        await uploadBgmFile(file);
        toast.success("Đã tải nhạc nền");
      } else {
        await uploadMaterialFile(file);
        toast.success("Đã tải tư liệu");
      }
      onMediaUploaded();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải lên thất bại");
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 rounded-[12px] border border-border bg-card p-3">
      <div className="flex items-end gap-1.5">
        <div className="min-w-0 flex-1">
          <AppDropdown
            label="Sequence"
            searchable={false}
            options={timelineOptions}
            value={activeTimelineId}
            onChange={(next) => {
              if (next) onSelectTimeline(next);
            }}
          />
        </div>
        <AppButton
          size="sm"
          variant="secondary"
          title="Tạo Sequence mới"
          aria-label="Tạo Sequence mới"
          iconLeft={<Plus className="size-3.5" />}
          onClick={onCreateTimeline}
        />
        {timelines.length > 1 && activeTimelineId && (
          <AppButton
            size="sm"
            variant="danger"
            title="Xóa Sequence"
            aria-label="Xóa Sequence"
            iconLeft={<Trash2 className="size-3.5" />}
            onClick={() => onDeleteTimeline(activeTimelineId)}
          />
        )}
      </div>

      <AppTabs
        size="sm"
        value={subTab}
        onChange={setSubTab}
        items={[
          { key: "ingredients", label: "Nguyên liệu" },
          { key: "media", label: "Kho tệp" },
          { key: "script", label: "Biên kịch" },
        ]}
      />

      {subTab === "ingredients" && (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
          {ingredients.filter((i) => i.kind !== "audio").length === 0 ? (
            <p className="m-0 py-6 text-center text-xs text-muted-foreground">
              Chưa có nguyên liệu hình ảnh
            </p>
          ) : (
            ingredients
              .filter((i) => i.kind !== "audio")
              .map((ing) => {
                const primaryAsset =
                  ing.reference_assets.find((a) => a.is_primary) ?? ing.reference_assets[0];
                const thumb =
                  primaryAsset && backendInfo
                    ? resolveMediaSrc(primaryAsset.thumb_url, backendInfo)
                    : "";
                const hasMedia =
                  ing.reference_assets.length > 0 || ing.local_material_files.length > 0;
                return (
                  <div
                    key={ing.id}
                    className="flex items-center gap-2.5 rounded-[8px] border border-border bg-muted/60 p-2"
                  >
                    <div className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-[6px] border border-border bg-stage">
                      {thumb ? (
                        <img src={thumb} alt={ing.name} className="h-full w-full object-cover" />
                      ) : (
                        <ImageIcon className="size-4 text-muted-foreground" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span className="truncate text-xs font-semibold text-foreground">
                          {ing.name}
                        </span>
                        <AppBadge size="sm" variant="soft" label={INGREDIENT_KIND_VI[ing.kind]} />
                      </div>
                      <span className="font-mono text-[10px] text-accent-fg">@{ing.tag}</span>
                    </div>
                    <div className="flex shrink-0 flex-col gap-1">
                      <button
                        type="button"
                        disabled={!hasMedia}
                        onClick={() => onAddIngredientToTrack(ing, "v1")}
                        className="rounded bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-40"
                      >
                        + V1
                      </button>
                      <button
                        type="button"
                        disabled={!hasMedia}
                        onClick={() => onAddIngredientToTrack(ing, "v2")}
                        className="inline-flex items-center justify-center gap-0.5 rounded border border-border bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-foreground hover:bg-secondary-hover disabled:opacity-40"
                      >
                        <Layers className="size-2.5" />
                        <span>V2</span>
                      </button>
                    </div>
                  </div>
                );
              })
          )}
        </div>
      )}

      {subTab === "media" && (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
          <div className="flex flex-wrap gap-1.5">
            <label className="ui-transition inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border border-border bg-secondary px-2 text-[11px] font-medium text-foreground hover:bg-secondary-hover">
              <Upload className="size-3" />
              <span>Tải clip/ảnh</span>
              <input
                type="file"
                disabled={uploading}
                accept=".mp4,.mov,.mkv,.webm,.jpg,.jpeg,.png,.webp"
                onChange={(e) => void handleFileUpload(e, "material")}
                className="hidden"
              />
            </label>
            <label className="ui-transition inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border border-border bg-secondary px-2 text-[11px] font-medium text-foreground hover:bg-secondary-hover">
              <Music className="size-3" />
              <span>Tải nhạc nền</span>
              <input
                type="file"
                disabled={uploading}
                accept=".mp3,.wav,.m4a,.ogg"
                onChange={(e) => void handleFileUpload(e, "bgm")}
                className="hidden"
              />
            </label>
          </div>

          <div className="flex flex-col gap-1.5">
            {(mediaLibrary?.local_materials ?? []).map((item) => (
              <div
                key={`mat:${item.file}`}
                className="flex items-center justify-between gap-2 rounded-[8px] border border-border bg-muted/60 px-2.5 py-1.5"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {item.is_image ? (
                    <ImageIcon className="size-3.5 shrink-0 text-accent-fg" />
                  ) : (
                    <Film className="size-3.5 shrink-0 text-accent-fg" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-foreground">{item.name}</div>
                    <div className="tabular-nums text-[10px] text-muted-foreground">
                      {item.is_image
                        ? `${item.width}x${item.height}`
                        : `${item.duration.toFixed(1)}s`}
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onAddMediaToTrack(item, "v1")}
                    className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground"
                  >
                    + V1
                  </button>
                  <button
                    type="button"
                    onClick={() => onAddMediaToTrack(item, "v2")}
                    className="rounded border border-border bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-foreground"
                  >
                    + V2
                  </button>
                </div>
              </div>
            ))}
          </div>

          {(mediaLibrary?.bgm_files ?? []).length > 0 && (
            <div className="mt-1 flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-muted-foreground">Nhạc nền</span>
              {(mediaLibrary?.bgm_files ?? []).map((item) => (
                <div
                  key={`bgm:${item.file}`}
                  className="flex items-center justify-between gap-2 rounded-[8px] border border-border bg-muted/40 px-2.5 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Music className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate text-xs text-foreground">{item.name}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onAddMediaToTrack(item, "a2")}
                    className="shrink-0 rounded border border-border bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-foreground hover:bg-secondary-hover"
                  >
                    + A2
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === "script" && (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5">
          <AppDropdown
            label="Giọng đọc phân cảnh"
            options={voiceOptions}
            value={voiceName}
            onChange={(next) => {
              if (next) setVoiceName(next);
            }}
          />
          <div className="flex min-h-0 flex-1 flex-col gap-1">
            <label htmlFor="mppm-canvas-script" className="text-xs font-medium text-foreground">
              Kịch bản theo từng câu (@tag)
            </label>
            <textarea
              id="mppm-canvas-script"
              rows={6}
              placeholder="Gõ mỗi câu là một phân cảnh..."
              value={scriptText}
              onChange={(e) => setScriptText(e.target.value)}
              className="ui-transition min-h-[110px] flex-1 resize-none rounded-[8px] border border-input bg-input-bg p-2.5 text-xs leading-relaxed text-foreground focus:border-ring focus:outline-none"
            />
          </div>
          <AppButton
            size="sm"
            variant="primary"
            loading={autoBuilding}
            disabled={!scriptText.trim()}
            iconLeft={<Wand2 className="size-3.5" />}
            onClick={() => void onAutoBuildFromScript(scriptText, voiceName)}
          >
            Dàn cảnh & tạo thoại
          </AppButton>
        </div>
      )}
    </div>
  );
}

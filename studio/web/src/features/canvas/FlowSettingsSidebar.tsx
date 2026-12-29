import {
  Check,
  Copy,
  Download,
  FileText,
  PanelLeftClose,
  Play,
  Settings,
  Sparkles,
  Square,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppBadge, type AppBadgeVariant } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppTextarea } from "../../components/ui/AppTextarea";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  type AnimalCoverConfig,
  type FlowExecutionMode,
  type FlowGeneratorId,
  type FlowGeneratorInfo,
  fetchWaveSpeedStatus,
  formatUsd,
  patchProject,
  patchWaveSpeedConfig,
  type StudioIngredient,
  type StudioProject,
  type TimelineAspect,
  type TimelineResolution,
  type TimelineSequence,
  type WaveSpeedStatusResponse,
} from "../../shared/api";
import { type BackendInfo, downloadMediaFile } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { FlowIngredientPicker } from "./FlowIngredientPicker";
import {
  buildGoogleFlowInstructions,
  ingredientDownloadFilename,
  ingredientDownloadUrl,
} from "./flowInstructions";

type FlowSettingsSidebarProps = {
  project: StudioProject | null;
  timeline: TimelineSequence;
  ingredients: StudioIngredient[];
  selectedIngredientIds: string[];
  backendInfo: BackendInfo | null;
  generators?: FlowGeneratorInfo[];
  generatorId: FlowGeneratorId;
  generatorHasKey: boolean;
  executionMode: FlowExecutionMode;
  isGeneratingAny?: boolean;
  isMusePromptRunning?: boolean;
  autoExportVideo?: boolean;
  thumbnailSrc?: string;
  uploadingThumbnail?: boolean;
  uploadingCoverVideo?: boolean;
  publishStatusLabel?: string;
  publishStatusVariant?: AppBadgeVariant;
  onChangeAspect: (aspect: TimelineAspect) => void;
  onChangeResolution: (resolution: TimelineResolution) => void;
  onChangeGenerator: (generator: FlowGeneratorId) => void;
  onChangeExecutionMode: (mode: FlowExecutionMode) => void;
  onChangeAutoExportVideo?: (next: boolean) => void;
  onPatchAnimalCover?: (patch: Partial<AnimalCoverConfig>) => void;
  onUploadAnimalCover?: (file: File) => Promise<void> | void;
  onImportAnimalCoverUrl?: (url: string) => Promise<boolean>;
  onRunFlowGeneration?: () => void;
  onCancelGeneration?: () => void;
  onOpenMusePrompt?: () => void;
  onOpenScriptImport?: () => void;
  onChangeIngredientIds: (nextIds: string[]) => void;
  onCreateIngredient?: () => void;
  onOpenIngredients?: () => void;
  onEditProject?: () => void;
  onProjectUpdated?: () => void;
  onUploadThumbnail?: (file: File) => Promise<void> | void;
  onPreviewThumbnail?: (url: string) => void;
  onOpenCostLedger?: () => void;
  onCollapse?: () => void;
};

const SELECT_CLS =
  "ui-transition h-[var(--ctrl-sm-h)] w-full rounded-ctrl-sm border border-input bg-input-bg px-2 text-ctrl-sm font-medium text-foreground hover:border-input-hover focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none";

const FALLBACK_WAVESPEED_I2V_MODEL = "wavespeed-ai/wan-2.2/i2v-5b-720p";
const FALLBACK_WAVESPEED_PRESETS = [
  { id: "wavespeed-ai/wan-2.2/i2v-5b-720p", label: "Wan 2.2 5B 720p ($0.05/clip)" },
  { id: "wavespeed-ai/wan-2.2/i2v-480p-ultra-fast", label: "Wan 2.2 480p Fast ($0.01/s)" },
  { id: "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast", label: "Wan 2.2 720p Fast ($0.02/s)" },
  { id: "vidu/q2-pro/image-to-video-fast", label: "Vidu Q2 Pro Fast ($0.015/s)" },
];

export function FlowSettingsSidebar({
  project,
  timeline,
  ingredients,
  selectedIngredientIds,
  backendInfo,
  generators = [],
  generatorId,
  generatorHasKey,
  executionMode,
  isGeneratingAny = false,
  isMusePromptRunning = false,
  autoExportVideo = false,
  thumbnailSrc = "",
  uploadingThumbnail = false,
  uploadingCoverVideo = false,
  publishStatusLabel = "",
  publishStatusVariant = "neutral",
  onChangeAspect,
  onChangeResolution,
  onChangeGenerator,
  onChangeExecutionMode,
  onChangeAutoExportVideo,
  onPatchAnimalCover,
  onUploadAnimalCover,
  onImportAnimalCoverUrl,
  onRunFlowGeneration,
  onCancelGeneration,
  onOpenMusePrompt,
  onOpenScriptImport,
  onChangeIngredientIds,
  onCreateIngredient,
  onOpenIngredients,
  onEditProject,
  onProjectUpdated,
  onUploadThumbnail,
  onPreviewThumbnail,
  onOpenCostLedger,
  onCollapse,
}: FlowSettingsSidebarProps) {
  const [copiedInstructions, setCopiedInstructions] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [draftFlowInstructions, setDraftFlowInstructions] = useState("");
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [wsStatus, setWsStatus] = useState<WaveSpeedStatusResponse | null>(null);
  const [savingWsModel, setSavingWsModel] = useState(false);
  const [coverUrlInput, setCoverUrlInput] = useState("");
  const [coverSubjectDraft, setCoverSubjectDraft] = useState(
    timeline.animal_cover?.animal_subject ?? "golden retriever dog and orange tabby cat",
  );

  const thumbInputRef = useRef<HTMLInputElement | null>(null);
  const coverInputRef = useRef<HTMLInputElement | null>(null);

  const coverCfg = timeline.animal_cover;
  const coverEnabled = Boolean(coverCfg?.enabled);
  const showAnimalCoverSection = generatorId === "muse2api_video" || coverEnabled;

  useEffect(() => {
    setCoverSubjectDraft(coverCfg?.animal_subject ?? "golden retriever dog and orange tabby cat");
  }, [coverCfg?.animal_subject]);

  useEffect(() => {
    if (generatorId !== "wavespeed") return;
    let cancelled = false;
    void fetchWaveSpeedStatus()
      .then((next) => {
        if (!cancelled) setWsStatus(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [generatorId]);

  async function handleChangeWaveSpeedModel(nextModel: string) {
    setSavingWsModel(true);
    try {
      const updated = await patchWaveSpeedConfig({ i2v_model: nextModel });
      setWsStatus(updated);
      toast.success("Đã đổi mô hình WaveSpeed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi mô hình");
    } finally {
      setSavingWsModel(false);
    }
  }

  const slots = timeline.flow_slots ?? [];
  const summaryText = timeline.flow_idea || project?.description || "";
  const resolutionValue = timeline.resolution ?? project?.resolution ?? "1080p";
  const matchedCount = slots.filter(
    (s) => s.status === "matched" || s.status === "duration_short",
  ).length;
  const flashHookEstimate =
    slots.length >= 6 &&
    slots.every((s) => !s.voiceover_vi.trim()) &&
    (timeline.flash_hook_sec ?? 0) >= 0.25
      ? Number(timeline.flash_hook_sec ?? 0)
      : 0;
  const totalSec =
    timeline.v1_clips.length > 0 && timeline.total_duration > 0
      ? timeline.total_duration
      : flashHookEstimate +
        slots.reduce((sum, s) => {
          const spd = s.target_speed && s.target_speed > 0 ? s.target_speed : 1;
          const rawEst =
            s.matched_duration_sec > 0
              ? s.matched_duration_sec / spd
              : s.tts_duration_sec > 0
                ? s.tts_duration_sec
                : s.recommended_flow_seconds / spd;
          const dur =
            s.target_playback_sec != null && s.target_playback_sec >= 0.4
              ? Math.min(rawEst, s.target_playback_sec)
              : rawEst;
          return sum + dur;
        }, 0);

  const generatorOptions =
    generators.length > 0
      ? generators
      : [
          {
            id: "manual" as FlowGeneratorId,
            label: "Tự tải file lên (Thủ công)",
            configured: true,
          },
          {
            id: "puppet_2d" as FlowGeneratorId,
            label: "Hoạt hình 2D",
            configured: true,
          },
          {
            id: "gemini_image" as FlowGeneratorId,
            label: "Gemini Image (Khóa nhân vật)",
            configured: false,
          },
          {
            id: "muse2api_image" as FlowGeneratorId,
            label: "muse.ai Image (Module)",
            configured: false,
          },
          { id: "gemini_veo" as FlowGeneratorId, label: "Gemini Veo API", configured: false },
          {
            id: "muse2api_video" as FlowGeneratorId,
            label: "muse.ai Video (Module)",
            configured: false,
          },
          { id: "wavespeed" as FlowGeneratorId, label: "WaveSpeed AI", configured: false },
        ];

  const compiledInstructions = useMemo(
    () =>
      buildGoogleFlowInstructions({
        project,
        ingredients,
        selectedIds: selectedIngredientIds,
        aspect: timeline.aspect,
        resolution: timeline.resolution,
      }),
    [project, ingredients, selectedIngredientIds, timeline.aspect, timeline.resolution],
  );

  const modalPreviewInstructions = useMemo(
    () =>
      buildGoogleFlowInstructions({
        project,
        ingredients,
        selectedIds: selectedIngredientIds,
        aspect: timeline.aspect,
        resolution: timeline.resolution,
        customInstructionsOverride: draftFlowInstructions,
      }),
    [
      project,
      ingredients,
      selectedIngredientIds,
      timeline.aspect,
      timeline.resolution,
      draftFlowInstructions,
    ],
  );

  const activeVisualIngredients = useMemo(() => {
    const idSet = new Set(selectedIngredientIds);
    return ingredients.filter(
      (ing) => ing.kind !== "audio" && Boolean(ing.tag) && (idSet.size === 0 || idSet.has(ing.id)),
    );
  }, [ingredients, selectedIngredientIds]);

  const wsPresets =
    wsStatus && wsStatus.i2v_presets.length > 0 ? wsStatus.i2v_presets : FALLBACK_WAVESPEED_PRESETS;
  const activeWsModel = wsStatus?.i2v_model || FALLBACK_WAVESPEED_I2V_MODEL;
  const hasActiveWsPreset = wsPresets.some((p) => p.id === activeWsModel);

  async function handleCopyText(text: string, okMessage: string, onCopied?: () => void) {
    try {
      await navigator.clipboard.writeText(text);
      onCopied?.();
      toast.success(okMessage);
    } catch {
      toast.error("Không thể sao chép vào clipboard");
    }
  }

  async function handleDownloadAsset(url: string, filename: string) {
    try {
      await downloadMediaFile(url, filename);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tải tệp");
    }
  }

  async function handleCopyInstructions(text = compiledInstructions) {
    await handleCopyText(text, "Đã chép Instructions Google Flow", () => {
      setCopiedInstructions(true);
      window.setTimeout(() => setCopiedInstructions(false), 1500);
    });
  }

  async function handleSaveProjectInstructions() {
    if (!project) return;
    setSavingInstructions(true);
    try {
      await patchProject(project.id, { flow_instructions: draftFlowInstructions.trim() });
      onProjectUpdated?.();
      toast.success("Đã lưu Instructions dự án");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể lưu Instructions");
    } finally {
      setSavingInstructions(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-card">
      <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <span className="text-xs font-semibold text-foreground">Cài đặt video</span>
        {onCollapse && (
          <button
            type="button"
            aria-label="Thu gọn cài đặt video"
            title="Thu gọn"
            onClick={onCollapse}
            className="ui-transition inline-flex size-8 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground md:size-7"
          >
            <PanelLeftClose className="size-3.5" />
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col divide-y divide-border overflow-y-auto overscroll-contain">
        {/* Video Settings & Instructions */}
        <section className="flex flex-col gap-2.5 p-3">
          {summaryText && (
            <p className="m-0 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
              {summaryText}
            </p>
          )}

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-label font-medium text-muted-foreground">Tỷ lệ</span>
              <select
                aria-label="Tỷ lệ khung hình"
                value={timeline.aspect}
                onChange={(e) => onChangeAspect(e.target.value as TimelineAspect)}
                className={SELECT_CLS}
              >
                {(["9:16", "16:9", "1:1"] as TimelineAspect[]).map((asp) => (
                  <option key={asp} value={asp}>
                    {asp}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-label font-medium text-muted-foreground">Phân giải</span>
              <select
                aria-label="Độ phân giải video"
                value={resolutionValue}
                onChange={(e) => onChangeResolution(e.target.value as TimelineResolution)}
                className={SELECT_CLS}
              >
                <option value="720p">720P</option>
                <option value="1080p">1080P</option>
                <option value="4k">4K</option>
              </select>
            </label>
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-label font-medium text-muted-foreground">Nguồn sinh</span>
            <select
              aria-label="Nguồn sinh video"
              value={generatorId}
              onChange={(e) => onChangeGenerator(e.target.value as FlowGeneratorId)}
              className={SELECT_CLS}
            >
              {generatorOptions.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.configured
                    ? g.label
                    : "settings_section" in g && g.settings_section === "modules"
                      ? `${g.label} (chưa bật)`
                      : `${g.label} (thiếu key)`}
                </option>
              ))}
            </select>
          </label>

          {generatorId === "wavespeed" && (
            <label className="flex flex-col gap-1">
              <span className="flex items-center justify-between gap-2 text-label font-medium text-muted-foreground">
                <span>Model WaveSpeed</span>
                {wsStatus?.active_balance_usd != null && (
                  <span className="font-mono text-[11px] font-semibold text-foreground tabular-nums">
                    ${wsStatus.active_balance_usd.toFixed(2)}
                  </span>
                )}
              </span>
              <select
                aria-label="Mô hình WaveSpeed"
                value={activeWsModel}
                disabled={savingWsModel}
                onChange={(e) => void handleChangeWaveSpeedModel(e.target.value)}
                className={SELECT_CLS}
              >
                {!hasActiveWsPreset && <option value={activeWsModel}>{activeWsModel}</option>}
                {wsPresets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="flex flex-col gap-1">
            <span className="text-label font-medium text-muted-foreground">Chế độ</span>
            <select
              aria-label="Chế độ chạy"
              value={executionMode}
              onChange={(e) => onChangeExecutionMode(e.target.value as FlowExecutionMode)}
              className={SELECT_CLS}
            >
              <option value="parallel">Đồng loạt</option>
              <option value="chained">Nối khung</option>
            </select>
          </label>

          {(generatorId === "muse2api_video" || generatorId === "muse2api_image") &&
            onOpenMusePrompt && (
              <AppButton
                size="sm"
                variant="outline"
                fullWidth
                loading={isMusePromptRunning}
                iconLeft={<Sparkles className="size-3.5" />}
                onClick={onOpenMusePrompt}
              >
                {timeline.muse_script_session?.awaiting_review
                  ? "Duyệt kịch bản Muse"
                  : "Prompt Muse"}
              </AppButton>
            )}

          {generatorId !== "manual" &&
            (isGeneratingAny ? (
              <AppButton
                size="sm"
                variant="danger"
                fullWidth
                iconLeft={<Square className="size-3" />}
                onClick={onCancelGeneration}
              >
                Dừng
              </AppButton>
            ) : (
              <AppButton
                size="sm"
                variant="primary"
                fullWidth
                disabled={slots.length === 0 || !generatorHasKey}
                title={
                  generatorHasKey
                    ? "Tự sinh cảnh còn thiếu"
                    : "Nguồn này chưa cấu hình đầy đủ trong Cài đặt"
                }
                iconLeft={<Play className="size-3.5" />}
                onClick={onRunFlowGeneration}
              >
                Chạy Flow
              </AppButton>
            ))}

          {generatorId !== "manual" && onChangeAutoExportVideo && (
            <div className="pt-0.5">
              <AppToggle
                size="sm"
                checked={autoExportVideo}
                onChange={onChangeAutoExportVideo}
                label="Tự động xuất MP4"
              />
            </div>
          )}

          {generatorId === "puppet_2d" && onOpenScriptImport && (
            <AppButton
              size="sm"
              variant="outline"
              fullWidth
              iconLeft={<FileText className="size-3.5" />}
              onClick={onOpenScriptImport}
            >
              Nhập kịch bản
            </AppButton>
          )}

          <div className="flex items-center gap-1.5 pt-0.5">
            <AppButton
              size="sm"
              variant="secondary"
              className="flex-1"
              iconLeft={
                copiedInstructions ? (
                  <Check className="size-3 text-primary" />
                ) : (
                  <Copy className="size-3" />
                )
              }
              onClick={() => void handleCopyInstructions()}
            >
              {copiedInstructions ? "Đã chép" : "Copy Instructions"}
            </AppButton>
            <button
              type="button"
              aria-label="Xem Instructions"
              title="Sửa Instructions"
              onClick={() => {
                setDraftFlowInstructions(project?.flow_instructions ?? "");
                setInstructionsOpen(true);
              }}
              className="ui-transition inline-flex size-9 shrink-0 items-center justify-center rounded-[7px] border border-border bg-secondary text-muted-foreground hover:bg-secondary-hover hover:text-foreground md:size-8"
            >
              <FileText className="size-3.5" />
            </button>
            {project && onEditProject && (
              <button
                type="button"
                aria-label="Cấu hình dự án"
                title={`Dự án: ${project.name}`}
                onClick={onEditProject}
                className="ui-transition inline-flex size-9 shrink-0 items-center justify-center rounded-[7px] border border-border bg-secondary text-muted-foreground hover:bg-secondary-hover hover:text-foreground md:size-8"
              >
                <Settings className="size-3.5" />
              </button>
            )}
          </div>
        </section>

        {/* Animal Cover */}
        {showAnimalCoverSection && onPatchAnimalCover && (
          <section className="flex flex-col gap-2.5 p-3">
            <div className="flex items-center justify-between gap-2">
              <AppToggle
                size="sm"
                checked={coverEnabled}
                onChange={(enabled) => onPatchAnimalCover({ enabled })}
                label="Cover động vật"
              />
              {coverEnabled && coverCfg?.reference_video_file && (
                <AppBadge
                  size="sm"
                  variant="success"
                  label={
                    coverCfg.reference_duration_sec > 0
                      ? `${coverCfg.reference_duration_sec}s`
                      : "Đã tải"
                  }
                />
              )}
            </div>

            {coverEnabled && (
              <div className="flex flex-col gap-2">
                {onUploadAnimalCover && (
                  <>
                    <input
                      ref={coverInputRef}
                      type="file"
                      accept="video/mp4,video/webm,video/quicktime,.mkv"
                      aria-label="Chọn clip gốc"
                      className="sr-only"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (file) void onUploadAnimalCover(file);
                      }}
                    />
                    <AppButton
                      size="sm"
                      variant="outline"
                      fullWidth
                      loading={uploadingCoverVideo}
                      iconLeft={<Upload className="size-3.5" />}
                      onClick={() => coverInputRef.current?.click()}
                    >
                      {coverCfg?.reference_video_file ? "Đổi clip gốc" : "Tải clip gốc"}
                    </AppButton>
                  </>
                )}

                {onImportAnimalCoverUrl && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="url"
                      aria-label="Link video gốc"
                      placeholder="Link YT/TikTok"
                      value={coverUrlInput}
                      onChange={(e) => setCoverUrlInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && coverUrlInput.trim()) {
                          e.preventDefault();
                          void onImportAnimalCoverUrl(coverUrlInput).then((ok) => {
                            if (ok) setCoverUrlInput("");
                          });
                        }
                      }}
                      className={`${SELECT_CLS} flex-1 font-normal`}
                    />
                    <AppButton
                      size="sm"
                      variant="secondary"
                      loading={uploadingCoverVideo}
                      disabled={!coverUrlInput.trim()}
                      onClick={() =>
                        void onImportAnimalCoverUrl(coverUrlInput).then((ok) => {
                          if (ok) setCoverUrlInput("");
                        })
                      }
                    >
                      Tải link
                    </AppButton>
                  </div>
                )}

                {coverCfg?.reference_video_file && (
                  <span className="truncate text-[11px] text-muted-foreground">
                    {coverCfg.reference_video_file}
                  </span>
                )}

                <label className="flex flex-col gap-1">
                  <span className="text-label font-medium text-muted-foreground">Nhân vật</span>
                  <input
                    type="text"
                    aria-label="Nhân vật động vật"
                    placeholder="golden retriever, tabby cat"
                    value={coverSubjectDraft}
                    onChange={(e) => setCoverSubjectDraft(e.target.value)}
                    onBlur={() => {
                      const next = coverSubjectDraft.trim();
                      if (next && next !== (coverCfg?.animal_subject ?? "")) {
                        onPatchAnimalCover({ animal_subject: next });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.currentTarget.blur();
                      }
                    }}
                    className={`${SELECT_CLS} font-normal`}
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-label font-medium text-muted-foreground">Phong cách</span>
                    <select
                      aria-label="Phong cách động vật"
                      value={coverCfg?.animal_style ?? "anthro_2legs"}
                      onChange={(e) =>
                        onPatchAnimalCover({
                          animal_style: e.target.value as AnimalCoverConfig["animal_style"],
                        })
                      }
                      className={SELECT_CLS}
                    >
                      <option value="anthro_2legs">2 chân mặc đồ</option>
                      <option value="natural_4legs">4 chân tự nhiên</option>
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="text-label font-medium text-muted-foreground">Âm thanh</span>
                    <select
                      aria-label="Âm thanh cover"
                      value={coverCfg?.audio_mode ?? "keep_original"}
                      onChange={(e) =>
                        onPatchAnimalCover({
                          audio_mode: e.target.value as AnimalCoverConfig["audio_mode"],
                        })
                      }
                      className={SELECT_CLS}
                    >
                      <option value="keep_original">Giữ tiếng gốc</option>
                      <option value="ai_generated">AI tự tạo</option>
                    </select>
                  </label>
                </div>

                <label className="flex flex-col gap-1">
                  <span className="text-label font-medium text-muted-foreground">Cách cover</span>
                  <select
                    aria-label="Cách cover động vật"
                    value={coverCfg?.cover_mode ?? "auto"}
                    onChange={(e) =>
                      onPatchAnimalCover({
                        cover_mode: e.target.value as AnimalCoverConfig["cover_mode"],
                      })
                    }
                    className={SELECT_CLS}
                  >
                    <option value="auto">Tự động V2V</option>
                    <option value="muse_v2v">Chỉ @Video1</option>
                    <option value="keyframe_fallback">Khung đầu/cuối</option>
                  </select>
                </label>
              </div>
            )}
          </section>
        )}

        {/* Ingredients */}
        <section className="flex flex-col gap-2 p-3">
          <span className="text-xs font-semibold text-foreground">Nguyên liệu</span>
          <FlowIngredientPicker
            ingredients={ingredients}
            selectedIds={selectedIngredientIds}
            projectId={project?.id}
            backendInfo={backendInfo}
            onChange={onChangeIngredientIds}
            onCreateIngredient={onCreateIngredient}
            onOpenIngredients={onOpenIngredients}
          />
        </section>

        {/* Cover Thumbnail & Output Summary */}
        <section className="flex flex-col gap-2.5 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">Ảnh bìa & xuất bản</span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {matchedCount}/{slots.length} cảnh · ~{totalSec.toFixed(1)}s
            </span>
          </div>

          {publishStatusLabel && (
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">Trạng thái</span>
              <AppBadge size="sm" variant={publishStatusVariant} label={publishStatusLabel} />
            </div>
          )}

          {onOpenCostLedger && (
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">Chi phí AI</span>
              <button
                type="button"
                onClick={onOpenCostLedger}
                className="ui-transition inline-flex items-center gap-1 rounded-[6px] border border-border bg-muted px-2 py-0.5 font-mono text-xs font-semibold text-foreground tabular-nums hover:border-primary hover:text-primary"
              >
                <span>{formatUsd(timeline.cost_summary?.total_cost_usd)}</span>
                {(timeline.cost_summary?.run_count ?? 0) > 0 && (
                  <span className="font-sans text-[10px] font-medium text-primary">Xem</span>
                )}
              </button>
            </div>
          )}

          {(thumbnailSrc || onUploadThumbnail) && (
            <div className="flex flex-col gap-1.5">
              {onUploadThumbnail && (
                <input
                  ref={thumbInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  aria-label="Tải ảnh bìa"
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void onUploadThumbnail(file);
                  }}
                />
              )}
              {thumbnailSrc && (
                <button
                  type="button"
                  aria-label="Xem ảnh bìa"
                  onClick={() => onPreviewThumbnail?.(thumbnailSrc)}
                  className="overflow-hidden rounded-[7px] border border-border bg-stage p-0.5 hover:border-border-strong"
                >
                  <img
                    src={thumbnailSrc}
                    alt="Ảnh bìa"
                    className="max-h-36 w-full rounded-[5px] object-contain"
                  />
                </button>
              )}
              {onUploadThumbnail && (
                <AppButton
                  size="sm"
                  variant="outline"
                  fullWidth
                  loading={uploadingThumbnail}
                  iconLeft={<Upload className="size-3.5" />}
                  onClick={() => thumbInputRef.current?.click()}
                >
                  {thumbnailSrc ? "Đổi ảnh" : "Ảnh bìa"}
                </AppButton>
              )}
            </div>
          )}
        </section>
      </div>

      <AppDialog
        open={instructionsOpen}
        onClose={() => setInstructionsOpen(false)}
        size="lg"
        title="Instructions Google Flow"
        footer={
          <>
            <AppButton size="sm" variant="secondary" onClick={() => setInstructionsOpen(false)}>
              Đóng
            </AppButton>
            {project && (
              <AppButton
                size="sm"
                variant="outline"
                loading={savingInstructions}
                disabled={draftFlowInstructions.trim() === (project.flow_instructions ?? "").trim()}
                onClick={() => void handleSaveProjectInstructions()}
              >
                Lưu
              </AppButton>
            )}
            <AppButton
              size="sm"
              variant="primary"
              iconLeft={
                copiedInstructions ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
              }
              onClick={() => void handleCopyInstructions(modalPreviewInstructions)}
            >
              {copiedInstructions ? "Đã chép" : "Copy Instructions"}
            </AppButton>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          {activeVisualIngredients.length > 0 && (
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold text-foreground">
                Tên đặt trùng trên Google Flow
              </span>
              <div className="flex flex-wrap gap-1.5">
                {activeVisualIngredients.map((ing) => {
                  const primaryAsset =
                    ing.reference_assets.find((a) => a.is_primary) ?? ing.reference_assets[0];
                  const downloadHref = ingredientDownloadUrl(
                    primaryAsset?.media_url ?? "",
                    backendInfo,
                  );
                  return (
                    <div
                      key={ing.id}
                      className="inline-flex items-center gap-1.5 rounded-[8px] border border-border bg-muted px-2.5 py-1.5 text-xs"
                    >
                      <span className="font-mono font-semibold text-foreground">{ing.tag}</span>
                      {ing.name && ing.name !== ing.tag && (
                        <span className="truncate text-muted-foreground">{ing.name}</span>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyText(ing.tag, `Đã chép tên nguyên liệu: ${ing.tag}`)
                        }
                        className="ui-transition inline-flex items-center gap-1 rounded-[6px] border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-secondary"
                      >
                        <Copy className="size-2.5" />
                        <span>Chép tên</span>
                      </button>
                      {downloadHref && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleDownloadAsset(downloadHref, ingredientDownloadFilename(ing))
                          }
                          className="ui-transition inline-flex items-center gap-1 rounded-[6px] border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-secondary"
                        >
                          <Download className="size-2.5" />
                          <span>Tải ảnh</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {project && (
            <AppTextarea
              name="flow-custom-instructions"
              label="Luật bổ sung"
              rows={3}
              placeholder="Camera rules, negative rules, continuity constraints..."
              value={draftFlowInstructions}
              onChange={setDraftFlowInstructions}
            />
          )}

          <AppTextarea
            name="flow-compiled-instructions"
            label="Bản Instructions đầy đủ"
            rows={9}
            readOnly
            value={modalPreviewInstructions}
            textareaClassName="font-mono text-ctrl-sm"
          />
        </div>
      </AppDialog>
    </div>
  );
}

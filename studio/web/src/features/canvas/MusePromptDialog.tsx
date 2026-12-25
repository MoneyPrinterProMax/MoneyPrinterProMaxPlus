import { AlertTriangle, Check, Loader2, RefreshCw, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppInput } from "../../components/ui/AppInput";
import { AppTextarea } from "../../components/ui/AppTextarea";
import { AppToggle } from "../../components/ui/AppToggle";
import type {
  ActionJob,
  FlowExecutionMode,
  FlowGeneratorId,
  FlowGeneratorInfo,
  StudioIngredient,
  TimelineSequence,
} from "../../shared/api";

const LS_REVIEW_FIRST_KEY = "mppm:muse_review_first";
const LS_AUTO_EXPORT_KEY = "mppm:muse_auto_export";

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Ignore storage errors in restricted environments.
  }
  return fallback;
}

function writeBoolPref(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? "true" : "false");
  } catch {
    // Ignore storage errors.
  }
}

export interface MusePromptSubmitPayload {
  prompt: string;
  generator: "muse2api_video" | "muse2api_image";
  executionMode: FlowExecutionMode;
  sceneCount: number;
  reviewFirst: boolean;
  autoExportVideo: boolean;
  ingredientIds: string[];
}

interface MusePromptDialogProps {
  open: boolean;
  projectId?: string;
  timeline: TimelineSequence | null;
  ingredients: StudioIngredient[];
  selectedIngredientIds: string[];
  generators: FlowGeneratorInfo[];
  defaultGenerator?: FlowGeneratorId;
  defaultExecutionMode?: FlowExecutionMode;
  runningJob?: ActionJob | null;
  submitting?: boolean;
  onClose: () => void;
  onSubmitPrompt: (payload: MusePromptSubmitPayload) => Promise<void> | void;
  onApproveAndGenerate?: (opts: {
    generator: "muse2api_video" | "muse2api_image";
    executionMode: FlowExecutionMode;
    autoExportVideo: boolean;
  }) => Promise<void> | void;
}

const SELECT_CLS =
  "ui-transition h-[var(--ctrl-sm-h)] w-full rounded-ctrl-sm border border-input bg-input-bg px-2 text-ctrl-sm font-medium text-foreground hover:border-input-hover focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none";

export function MusePromptDialog({
  open,
  projectId = "",
  timeline,
  ingredients,
  selectedIngredientIds,
  generators,
  defaultGenerator = "muse2api_video",
  defaultExecutionMode = "parallel",
  runningJob = null,
  submitting = false,
  onClose,
  onSubmitPrompt,
  onApproveAndGenerate,
}: MusePromptDialogProps) {
  const session = timeline?.muse_script_session;
  const slots = timeline?.flow_slots ?? [];
  const hasMuseReview = Boolean(
    timeline && slots.length > 0 && ((session?.turns?.length ?? 0) > 0 || session?.awaiting_review),
  );

  const [promptText, setPromptText] = useState("");
  const [sceneCountText, setSceneCountText] = useState("");
  const [generator, setGenerator] = useState<"muse2api_video" | "muse2api_image">(
    defaultGenerator === "muse2api_image" ? "muse2api_image" : "muse2api_video",
  );
  const [executionMode, setExecutionMode] = useState<FlowExecutionMode>(defaultExecutionMode);
  const [reviewFirst, setReviewFirst] = useState(() => readBoolPref(LS_REVIEW_FIRST_KEY, true));
  const [autoExportVideo, setAutoExportVideo] = useState(() =>
    Boolean(session?.auto_export_video ?? readBoolPref(LS_AUTO_EXPORT_KEY, false)),
  );
  const [pickedIngredientIds, setPickedIngredientIds] = useState<string[]>(selectedIngredientIds);
  const [localBusy, setLocalBusy] = useState(false);

  const museReady = useMemo(() => {
    const museGens = generators.filter(
      (g) => g.id === "muse2api_video" || g.id === "muse2api_image",
    );
    return museGens.length === 0 || museGens.some((g) => Boolean(g.configured));
  }, [generators]);

  const activeIngredients = useMemo(
    () =>
      ingredients.filter(
        (i) =>
          i.tag &&
          (timeline
            ? pickedIngredientIds.includes(i.id)
            : !projectId || i.scope === "global" || i.project_id === projectId),
      ),
    [ingredients, pickedIngredientIds, timeline, projectId],
  );

  const lastMigrationLabel = useMemo(() => {
    const turns = session?.turns ?? [];
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const lbl = (turns[i]?.migrated_from_label ?? "").trim();
      if (lbl) return lbl;
    }
    return "";
  }, [session?.turns]);

  useEffect(() => {
    if (!open) return;
    setPromptText(hasMuseReview ? "" : (timeline?.flow_idea ?? ""));
    setSceneCountText("");
    setGenerator(
      defaultGenerator === "muse2api_image" || timeline?.flow_generator === "muse2api_image"
        ? "muse2api_image"
        : "muse2api_video",
    );
    setExecutionMode(timeline?.flow_execution_mode ?? defaultExecutionMode ?? "parallel");
    setReviewFirst(readBoolPref(LS_REVIEW_FIRST_KEY, true));
    setAutoExportVideo(
      (timeline?.muse_script_session?.turns?.length ?? 0) > 0 ||
        timeline?.muse_script_session?.auto_export_video
        ? Boolean(timeline?.muse_script_session?.auto_export_video)
        : readBoolPref(LS_AUTO_EXPORT_KEY, false),
    );
    setPickedIngredientIds(selectedIngredientIds);
  }, [
    open,
    hasMuseReview,
    timeline?.flow_idea,
    timeline?.flow_generator,
    timeline?.flow_execution_mode,
    timeline?.muse_script_session,
    defaultGenerator,
    defaultExecutionMode,
    selectedIngredientIds,
  ]);

  const isBusy = submitting || localBusy || Boolean(runningJob);

  function parseSceneCount(): number {
    const num = Number(sceneCountText.trim());
    return Number.isFinite(num) && num > 0 ? Math.min(80, Math.round(num)) : 0;
  }

  function handleChangeReviewFirst(next: boolean) {
    setReviewFirst(next);
    writeBoolPref(LS_REVIEW_FIRST_KEY, next);
  }

  function handleChangeAutoExport(next: boolean) {
    setAutoExportVideo(next);
    writeBoolPref(LS_AUTO_EXPORT_KEY, next);
  }

  function handleAppendTag(tag: string) {
    const token = `@${tag}`;
    setPromptText((cur) => {
      if (cur.includes(token)) return cur;
      const trimmed = cur.trimEnd();
      return trimmed ? `${trimmed} ${token} ` : `${token} `;
    });
  }

  function toggleIngredientAttach(ing: StudioIngredient) {
    setPickedIngredientIds((cur) =>
      cur.includes(ing.id) ? cur.filter((id) => id !== ing.id) : [...cur, ing.id],
    );
  }

  async function handleSubmit(nextReviewFirst: boolean) {
    if (isBusy) return;
    setLocalBusy(true);
    try {
      await onSubmitPrompt({
        prompt: promptText.trim(),
        generator,
        executionMode,
        sceneCount: parseSceneCount(),
        reviewFirst: nextReviewFirst,
        autoExportVideo,
        ingredientIds: pickedIngredientIds,
      });
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleApprove() {
    if (isBusy || !onApproveAndGenerate) return;
    setLocalBusy(true);
    try {
      await onApproveAndGenerate({
        generator,
        executionMode,
        autoExportVideo,
      });
    } finally {
      setLocalBusy(false);
    }
  }

  const dialogTitle = hasMuseReview ? "Duyệt kịch bản Muse" : "Prompt Muse";

  return (
    <AppDialog
      open={open}
      onClose={() => !localBusy && onClose()}
      size="lg"
      title={dialogTitle}
      footer={
        hasMuseReview ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <AppToggle
              size="sm"
              checked={autoExportVideo}
              disabled={isBusy}
              onChange={handleChangeAutoExport}
              label="Tự động xuất MP4"
            />
            <div className="flex flex-wrap items-center gap-2">
              <AppButton size="sm" variant="secondary" disabled={localBusy} onClick={onClose}>
                Đóng
              </AppButton>
              <AppButton
                size="sm"
                variant="outline"
                disabled={isBusy || !museReady}
                loading={isBusy}
                iconLeft={<RefreshCw className="size-3.5" />}
                onClick={() => void handleSubmit(true)}
              >
                Gen lại kịch bản
              </AppButton>
              {onApproveAndGenerate && (
                <AppButton
                  size="sm"
                  variant="primary"
                  disabled={isBusy || !museReady}
                  iconLeft={<Check className="size-3.5" />}
                  onClick={() => void handleApprove()}
                >
                  Duyệt & Dựng cảnh
                </AppButton>
              )}
            </div>
          </div>
        ) : (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-4">
              <AppToggle
                size="sm"
                checked={reviewFirst}
                disabled={isBusy}
                onChange={handleChangeReviewFirst}
                label="Duyệt kịch bản trước"
              />
              <AppToggle
                size="sm"
                checked={autoExportVideo}
                disabled={isBusy}
                onChange={handleChangeAutoExport}
                label="Tự động xuất MP4"
              />
            </div>
            <div className="flex items-center gap-2">
              <AppButton size="sm" variant="secondary" disabled={localBusy} onClick={onClose}>
                Hủy
              </AppButton>
              <AppButton
                size="sm"
                variant="primary"
                disabled={isBusy || !museReady || !promptText.trim()}
                loading={isBusy}
                iconLeft={<Sparkles className="size-3.5" />}
                onClick={() => void handleSubmit(reviewFirst)}
              >
                {reviewFirst ? "Viết kịch bản" : "Viết & Dựng cảnh"}
              </AppButton>
            </div>
          </div>
        )
      }
    >
      <div className="flex flex-col gap-3">
        {!museReady && (
          <div className="flex items-center gap-2 rounded-[8px] border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
            <AlertTriangle className="size-4 shrink-0 text-warning" />
            <span>Module muse2api chưa sẵn sàng - kiểm tra tài khoản trong Cài đặt - Module.</span>
          </div>
        )}

        {Boolean(runningJob) && (
          <div className="flex items-center gap-2 rounded-[8px] border border-primary/30 bg-primary/10 px-3 py-2 text-xs font-medium text-foreground">
            <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
            <span>{runningJob?.label || "Muse đang viết kịch bản..."}</span>
          </div>
        )}

        {hasMuseReview && timeline && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="truncate text-xs font-semibold text-foreground">
                  {timeline.name}
                </span>
                <AppBadge variant="soft">{slots.length} cảnh</AppBadge>
                {session?.account_label && (
                  <AppBadge variant="default">TK: {session.account_label}</AppBadge>
                )}
                {lastMigrationLabel && (
                  <AppBadge variant="warning">Đã bê ngữ cảnh từ {lastMigrationLabel}</AppBadge>
                )}
              </div>
            </div>

            <div className="max-h-60 space-y-1.5 overflow-y-auto rounded-[8px] border border-border bg-muted/40 p-2">
              {slots.map((slot) => (
                <div
                  key={slot.id}
                  className="rounded-[6px] border border-border bg-card px-2.5 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-semibold text-foreground">
                      S{String(slot.slot_index).padStart(2, "0")} · {slot.title_vi}
                    </span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      {slot.flow_mode} · {slot.recommended_flow_seconds}s
                    </span>
                  </div>
                  {slot.voiceover_vi && (
                    <p className="mt-1 mb-0 text-[11px] text-foreground/90">{slot.voiceover_vi}</p>
                  )}
                  <p className="mt-1 mb-0 line-clamp-2 font-mono text-[11px] text-muted-foreground">
                    {slot.veo_prompt_en}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        <AppTextarea
          name="muse-oneshot-prompt"
          label={hasMuseReview ? "Góp ý sửa kịch bản" : "Yêu cầu kịch bản"}
          rows={hasMuseReview ? 3 : 6}
          disabled={isBusy}
          placeholder={
            hasMuseReview
              ? "Ví dụ: Đổi cảnh 2 sang góc cận, tăng kịch tính - hoặc để trống để viết phương án mới"
              : "Ví dụ: Dọn sân vườn rêu phủ 8 cảnh không lời ASMR @ho_ca @tho_don_dep"
          }
          value={promptText}
          onChange={setPromptText}
        />

        {activeIngredients.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-medium text-muted-foreground">
              Chèn @tag nguyên liệu
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {activeIngredients.map((ing) => {
                const attached = pickedIngredientIds.includes(ing.id);
                return (
                  <div key={ing.id} className="inline-flex items-center gap-1">
                    {!timeline && (
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-pressed={attached}
                        onClick={() => toggleIngredientAttach(ing)}
                        className={[
                          "ui-transition inline-flex h-6 items-center gap-1 rounded-[6px] border px-2 text-[11px] font-medium",
                          attached
                            ? "border-primary/50 bg-primary/15 text-foreground"
                            : "border-border bg-secondary text-muted-foreground hover:text-foreground",
                        ].join(" ")}
                      >
                        <span>@{ing.tag}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      title={`Chèn @${ing.tag}`}
                      onClick={() => handleAppendTag(ing.tag)}
                      className="ui-transition inline-flex h-6 items-center rounded-[6px] border border-border bg-card px-2 text-[11px] font-mono text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      {timeline ? `@${ing.tag}` : `+@${ing.tag}`}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <label className="flex flex-col gap-1">
            <span className="text-label font-medium text-muted-foreground">Nguồn Muse</span>
            <select
              aria-label="Nguồn Muse"
              disabled={isBusy}
              value={generator}
              onChange={(e) =>
                setGenerator(
                  e.target.value === "muse2api_image" ? "muse2api_image" : "muse2api_video",
                )
              }
              className={SELECT_CLS}
            >
              <option value="muse2api_video">muse.ai Video</option>
              <option value="muse2api_image">muse.ai Image</option>
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-label font-medium text-muted-foreground">Chế độ</span>
            <select
              aria-label="Chế độ dựng"
              disabled={isBusy}
              value={executionMode}
              onChange={(e) => setExecutionMode(e.target.value as FlowExecutionMode)}
              className={SELECT_CLS}
            >
              <option value="parallel">Đồng loạt</option>
              <option value="chained">Nối khung</option>
            </select>
          </label>

          <AppInput
            type="number"
            name="muse-scene-count"
            label="Số cảnh"
            min={1}
            max={80}
            disabled={isBusy}
            placeholder="Tự động"
            value={sceneCountText}
            onChange={setSceneCountText}
          />
        </div>
      </div>
    </AppDialog>
  );
}

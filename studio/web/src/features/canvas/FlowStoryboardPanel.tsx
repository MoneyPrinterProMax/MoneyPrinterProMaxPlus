import {
  Check,
  Copy,
  Download,
  FolderOpen,
  Layers,
  RefreshCw,
  Save,
  Sparkles,
  Upload,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import {
  type CatalogsResponse,
  type FlowMode,
  generateFlowStoryboard,
  openFlowInboxDirectory,
  patchTimeline,
  type StudioIngredient,
  swapFlowSlotTake,
  syncFlowInbox,
  type TimelineFlowSlot,
  type TimelineSequence,
  uploadFlowInboxFiles,
} from "../../shared/api";
import { type BackendInfo, downloadMediaFile, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";

function inferDefaultSceneCount(
  slotsLen: number,
  targetDur: number | undefined,
  voice: string,
): number {
  if (slotsLen > 0) return slotsLen;
  const dur = targetDur ?? 60;
  if (dur <= 20) return 4;
  if (!voice && dur >= 22) return 8;
  return 6;
}

interface FlowStoryboardPanelProps {
  timeline: TimelineSequence;
  ingredients: StudioIngredient[];
  catalogs?: CatalogsResponse;
  backendInfo: BackendInfo | null;
  defaultVoiceName: string;
  rendering: boolean;
  onTimelineUpdated: (next: TimelineSequence) => void;
  onOpenNle: () => void;
}

const FLOW_MODE_LABELS: Record<FlowMode, string> = {
  ingredients: "Ingredients -> Video",
  frame_relay: "Frames -> Video",
  scene_break: "Cắt cảnh mới",
};

function SlotCard({
  slot,
  backendInfo,
  busy,
  onCopyText,
  onSaveSlot,
  onSwapTake,
}: {
  slot: TimelineFlowSlot;
  backendInfo: BackendInfo | null;
  busy: boolean;
  onCopyText: (text: string, label: string) => void;
  onSaveSlot: (slotIndex: number, patch: Partial<TimelineFlowSlot>) => Promise<void>;
  onSwapTake: (slotIndex: number, filename: string) => Promise<void>;
}) {
  const [titleVi, setTitleVi] = useState(slot.title_vi);
  const [voiceoverVi, setVoiceoverVi] = useState(slot.voiceover_vi);
  const [veoPromptEn, setVeoPromptEn] = useState(slot.veo_prompt_en);
  const [flowMode, setFlowMode] = useState<FlowMode>(slot.flow_mode);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setTitleVi(slot.title_vi);
    setVoiceoverVi(slot.voiceover_vi);
    setVeoPromptEn(slot.veo_prompt_en);
    setFlowMode(slot.flow_mode);
  }, [slot.title_vi, slot.voiceover_vi, slot.veo_prompt_en, slot.flow_mode]);

  const dirty =
    titleVi !== slot.title_vi ||
    voiceoverVi !== slot.voiceover_vi ||
    veoPromptEn !== slot.veo_prompt_en ||
    flowMode !== slot.flow_mode;

  const prevFrameSrc =
    slot.prev_end_frame_url && backendInfo
      ? resolveMediaSrc(slot.prev_end_frame_url, backendInfo)
      : "";
  const endFrameSrc =
    slot.end_frame_url && backendInfo ? resolveMediaSrc(slot.end_frame_url, backendInfo) : "";

  const statusVariant =
    slot.status === "matched" ? "success" : slot.status === "duration_short" ? "warning" : "soft";
  const statusLabel =
    slot.status === "matched"
      ? "Đã khớp"
      : slot.status === "duration_short"
        ? "Hụt thời lượng"
        : "Chờ clip";
  const flowBadge = slot.extend_needed ? "Flow 8s+" : `Flow ${slot.recommended_flow_seconds}s`;
  const allTakes = Array.from(new Set([...slot.matched_files, ...slot.alternate_takes]));

  async function handleDownloadFrame(url: string, filename: string) {
    try {
      await downloadMediaFile(url, filename);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tải khung hình");
    }
  }

  async function handleSave() {
    setSaving(true);
    try {
      await onSaveSlot(slot.slot_index, {
        title_vi: titleVi,
        voiceover_vi: voiceoverVi,
        veo_prompt_en: veoPromptEn,
        flow_mode: flowMode,
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <article
      className="flex flex-col gap-3 rounded-[12px] border border-border bg-card p-3.5"
      data-slot-index={slot.slot_index}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="inline-flex h-6 shrink-0 items-center rounded-[6px] bg-primary px-2 text-xs font-semibold text-primary-foreground">
            S{String(slot.slot_index).padStart(2, "0")}
          </span>
          <input
            type="text"
            aria-label={`Tiêu đề cảnh S${String(slot.slot_index).padStart(2, "0")}`}
            value={titleVi}
            onChange={(e) => setTitleVi(e.target.value)}
            className="min-w-0 flex-1 rounded-[6px] border border-transparent bg-transparent px-1.5 py-0.5 text-sm font-semibold text-foreground hover:border-border focus:border-ring focus:bg-input-bg focus:outline-none"
          />
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <AppBadge variant={statusVariant} size="sm" label={statusLabel} />
          <AppBadge variant="outline" size="sm" label={flowBadge} />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-muted/60 px-2.5 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <code className="truncate font-mono text-[11px] text-foreground">
            {slot.slug_filename}
          </code>
          <AppButton
            size="sm"
            variant="ghost"
            iconLeft={<Copy className="size-3" />}
            onClick={() => onCopyText(slot.slug_filename, "tên file")}
          >
            Chép tên
          </AppButton>
        </div>

        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>Chế độ Flow</span>
          <select
            aria-label={`Chế độ Google Flow S${String(slot.slot_index).padStart(2, "0")}`}
            value={flowMode}
            onChange={(e) => setFlowMode(e.target.value as FlowMode)}
            className="h-7 rounded-[6px] border border-input bg-input-bg px-2 text-[11px] font-medium text-foreground"
          >
            {(Object.keys(FLOW_MODE_LABELS) as FlowMode[]).map((mode) => (
              <option key={mode} value={mode}>
                {FLOW_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </label>
      </div>

      {(prevFrameSrc || endFrameSrc || slot.matched_files.length > 0) && (
        <div className="flex flex-wrap items-center gap-2.5 rounded-[8px] border border-border bg-stage px-2.5 py-2 text-xs">
          {prevFrameSrc && (
            <div className="flex items-center gap-2">
              <img
                src={prevFrameSrc}
                alt={`Khung cuối cảnh ${slot.slot_index - 1}`}
                className="h-10 w-10 rounded-[6px] object-cover outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
              />
              <button
                type="button"
                onClick={() =>
                  void handleDownloadFrame(
                    prevFrameSrc,
                    `S${String(slot.slot_index - 1).padStart(2, "0")}_start_frame.png`,
                  )
                }
                className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-secondary px-2 py-1 text-[11px] font-medium text-foreground hover:bg-secondary-hover"
              >
                <Download className="size-3" />
                Khung đầu S{String(slot.slot_index - 1).padStart(2, "0")}
              </button>
            </div>
          )}

          {endFrameSrc && (
            <div className="flex items-center gap-2">
              <img
                src={endFrameSrc}
                alt={`Khung cuối S${String(slot.slot_index).padStart(2, "0")}`}
                className="h-10 w-10 rounded-[6px] object-cover outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
              />
              <button
                type="button"
                onClick={() =>
                  void handleDownloadFrame(
                    endFrameSrc,
                    `S${String(slot.slot_index).padStart(2, "0")}_end_frame.png`,
                  )
                }
                className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-secondary px-2 py-1 text-[11px] font-medium text-foreground hover:bg-secondary-hover"
              >
                <Download className="size-3" />
                Khung cuối S{String(slot.slot_index).padStart(2, "0")}
              </button>
            </div>
          )}

          <div className="ml-auto flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            {slot.matched_files.length > 0 && (
              <span className="tabular-nums">
                {slot.matched_files.join(" + ")} · {slot.matched_duration_sec.toFixed(1)}s / thoại{" "}
                {slot.tts_duration_sec.toFixed(1)}s
              </span>
            )}
            {allTakes.length > 1 && slot.matched_files.length === 1 && (
              <select
                aria-label={`Chọn bản nháp cảnh ${slot.slot_index}`}
                disabled={busy}
                value={slot.selected_file || slot.matched_files[0] || ""}
                onChange={(e) => void onSwapTake(slot.slot_index, e.target.value)}
                className="h-7 rounded-[6px] border border-input bg-input-bg px-1.5 text-[11px] text-foreground"
              >
                {allTakes.map((fname) => (
                  <option key={fname} value={fname}>
                    {fname}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      )}

      {slot.status_note && (
        <p className="m-0 text-xs font-medium text-warning-fg">{slot.status_note}</p>
      )}

      <div className="grid grid-cols-1 gap-2">
        <label className="flex flex-col gap-1">
          <span className="tabular-nums text-[11px] font-medium text-muted-foreground">
            Lời thoại ({slot.tts_duration_sec.toFixed(1)}s)
          </span>
          <textarea
            rows={2}
            value={voiceoverVi}
            onChange={(e) => setVoiceoverVi(e.target.value)}
            className="w-full rounded-[8px] border border-input bg-input-bg px-2.5 py-1.5 text-xs text-foreground focus:border-ring focus:outline-none"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-muted-foreground">Prompt Google Flow</span>
          <textarea
            rows={3}
            value={veoPromptEn}
            onChange={(e) => setVeoPromptEn(e.target.value)}
            className="w-full rounded-[8px] border border-input bg-input-bg px-2.5 py-1.5 font-mono text-[11px] text-foreground focus:border-ring focus:outline-none"
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <AppButton
          size="sm"
          variant="secondary"
          iconLeft={<Copy className="size-3.5" />}
          onClick={() =>
            onCopyText(veoPromptEn, `Prompt S${String(slot.slot_index).padStart(2, "0")}`)
          }
        >
          Chép Prompt
        </AppButton>

        {dirty && (
          <AppButton
            size="sm"
            variant="primary"
            loading={saving}
            disabled={busy}
            iconLeft={<Save className="size-3.5" />}
            onClick={() => void handleSave()}
          >
            Lưu sửa
          </AppButton>
        )}
      </div>
    </article>
  );
}

export function FlowStoryboardPanel({
  timeline,
  ingredients,
  catalogs,
  backendInfo,
  defaultVoiceName,
  rendering,
  onTimelineUpdated,
  onOpenNle,
}: FlowStoryboardPanelProps) {
  const slotsLen = timeline.flow_slots?.length ?? 0;
  const [idea, setIdea] = useState(timeline.flow_idea ?? "");
  const [sceneCount, setSceneCount] = useState(
    inferDefaultSceneCount(
      slotsLen,
      timeline.target_duration_sec,
      timeline.flow_voice_name || defaultVoiceName,
    ),
  );
  const [voiceName, setVoiceName] = useState(timeline.flow_voice_name || defaultVoiceName);
  const [generating, setGenerating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [unmatchedFiles, setUnmatchedFiles] = useState<string[]>([]);
  const [copiedLabel, setCopiedLabel] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setIdea(timeline.flow_idea ?? "");
    if (timeline.flow_voice_name) {
      setVoiceName(timeline.flow_voice_name);
    }
  }, [timeline.flow_idea, timeline.flow_voice_name]);

  useEffect(() => {
    setSceneCount(
      inferDefaultSceneCount(
        slotsLen,
        timeline.target_duration_sec,
        timeline.flow_voice_name || defaultVoiceName,
      ),
    );
  }, [slotsLen, timeline.target_duration_sec, timeline.flow_voice_name, defaultVoiceName]);

  const slots = timeline.flow_slots ?? [];
  const matchedCount = slots.filter(
    (s) => s.status === "matched" || s.status === "duration_short",
  ).length;
  const allVoices = (catalogs?.voice_groups ?? []).flatMap((g) => g.voices);
  const busy = generating || uploading || syncing || rendering;

  function appendIngredientTag(tag: string) {
    const token = `@${tag}`;
    setIdea((prev) => (prev.includes(token) ? prev : prev ? `${prev.trim()} ${token}` : token));
  }

  async function handleCopyText(text: string, label: string) {
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLabel(label);
      window.setTimeout(() => setCopiedLabel(""), 1800);
      toast.success(`Đã chép ${label}`);
    } catch {
      toast.error("Trình duyệt chặn ghi clipboard");
    }
  }

  async function handleGenerateStoryboard() {
    if (!idea.trim()) {
      toast.error("Nhập ý tưởng video trước");
      return;
    }
    setGenerating(true);
    try {
      const res = await generateFlowStoryboard(timeline.id, {
        idea: idea.trim(),
        scene_count: Math.max(1, Math.min(20, sceneCount)),
        voice_name: voiceName,
        auto_synthesize_tts: true,
      });
      setUnmatchedFiles(res.unmatched_files ?? []);
      onTimelineUpdated(res.timeline);
      toast.success(`Đã tạo ${res.total_slots} cảnh Google Flow`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo bảng Prompt");
    } finally {
      setGenerating(false);
    }
  }

  async function handleUploadFiles(fileList: FileList | File[] | null) {
    const files = fileList ? Array.from(fileList) : [];
    if (files.length === 0) return;
    setUploading(true);
    setUploadPct(0);
    toast.info(`Đang tải ${files.length} tệp vào Flow Inbox…`);
    try {
      const res = await uploadFlowInboxFiles(timeline.id, files, true, undefined, (pct) => {
        setUploadPct(pct);
      });
      setUnmatchedFiles(res.unmatched_files ?? []);
      onTimelineUpdated(res.timeline);
      toast.success(`Đã nạp ${res.uploaded_files?.length ?? files.length} tệp và tự ghép`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tải clip vào Inbox");
    } finally {
      setUploading(false);
      setUploadPct(null);
    }
  }

  async function handleSyncInbox() {
    setSyncing(true);
    try {
      const res = await syncFlowInbox(timeline.id, {
        pace_mode: "smart_fit",
        auto_harmonize: true,
      });
      setUnmatchedFiles(res.unmatched_files ?? []);
      onTimelineUpdated(res.timeline);
      toast.success(`Đã khớp ${res.matched_count}/${res.total_slots} cảnh`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Quét Inbox thất bại");
    } finally {
      setSyncing(false);
    }
  }

  async function handleOpenInboxFolder() {
    try {
      const res = await openFlowInboxDirectory(timeline.id);
      toast.success(res.opened ? "Đã mở thư mục Flow Inbox" : res.inbox_dir);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể mở thư mục");
    }
  }

  async function handleSaveSlot(slotIndex: number, patch: Partial<TimelineFlowSlot>) {
    const updatedSlots = slots.map((s) => (s.slot_index === slotIndex ? { ...s, ...patch } : s));
    await patchTimeline(timeline.id, { flow_slots: updatedSlots });
    const synced = await syncFlowInbox(timeline.id, {
      pace_mode: "smart_fit",
      auto_harmonize: true,
    });
    setUnmatchedFiles(synced.unmatched_files ?? []);
    onTimelineUpdated(synced.timeline);
    toast.success(`Đã lưu cảnh S${String(slotIndex).padStart(2, "0")}`);
  }

  async function handleSwapTake(slotIndex: number, filename: string) {
    setSyncing(true);
    try {
      const res = await swapFlowSlotTake(timeline.id, { slot_index: slotIndex, filename });
      setUnmatchedFiles(res.unmatched_files ?? []);
      onTimelineUpdated(res.timeline);
      toast.success(`Đã đổi bản nháp S${String(slotIndex).padStart(2, "0")}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi bản nháp");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[350px_minmax(0,1fr)] xl:grid-cols-[380px_minmax(0,1fr)] lg:overflow-hidden">
      {/* Left Dock: Idea Compiler & Flow Inbox Dropzone */}
      <aside className="flex flex-col gap-4 border-b border-border bg-card p-3.5 lg:overflow-y-auto lg:overscroll-contain lg:border-b-0 lg:border-r">
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="m-0 text-sm font-semibold text-foreground">Bảng Prompt Google Flow</h2>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                Tạo lời thoại, tên file và prompt chuẩn Veo
              </p>
            </div>
            {copiedLabel && (
              <AppBadge
                variant="success"
                size="sm"
                iconLeft={<Check className="size-3" />}
                label={`Đã chép ${copiedLabel}`}
              />
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="flow-idea-input" className="text-xs font-medium text-foreground">
              Ý tưởng video
            </label>
            <textarea
              id="flow-idea-input"
              rows={3}
              value={idea}
              onChange={(e) => setIdea(e.target.value)}
              placeholder="Ví dụ: Dọn sạch nhà hoang @nha_hoang từ ngổn ngang tới sáng bóng trong 1 ngày"
              className="w-full rounded-[8px] border border-input bg-input-bg px-3 py-2 text-sm text-foreground focus:border-ring focus:outline-none"
            />
            {ingredients.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <span className="text-[11px] text-muted-foreground">Chèn thẻ:</span>
                {ingredients.map((ing) => (
                  <button
                    key={ing.id}
                    type="button"
                    onClick={() => appendIngredientTag(ing.tag)}
                    className="rounded-full border border-border bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-secondary-hover"
                  >
                    @{ing.tag}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-[96px_minmax(0,1fr)] gap-2.5">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-muted-foreground">Số cảnh</span>
              <input
                type="number"
                min={1}
                max={20}
                value={sceneCount}
                onChange={(e) =>
                  setSceneCount(Math.max(1, Math.min(20, Number(e.target.value) || 6)))
                }
                className="h-9 w-full rounded-[8px] border border-input bg-input-bg px-2.5 text-sm text-foreground"
              />
            </label>

            <label className="flex min-w-0 flex-col gap-1 text-xs">
              <span className="font-medium text-muted-foreground">Giọng đọc</span>
              <select
                value={voiceName}
                onChange={(e) => setVoiceName(e.target.value)}
                className="h-9 w-full rounded-[8px] border border-input bg-input-bg px-2.5 text-sm text-foreground"
              >
                {voiceName && !allVoices.includes(voiceName) && (
                  <option value={voiceName}>{voiceName}</option>
                )}
                {allVoices.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <AppButton
            size="md"
            variant="primary"
            fullWidth
            loading={generating}
            disabled={busy}
            iconLeft={<Sparkles className="size-4" />}
            onClick={() => void handleGenerateStoryboard()}
          >
            Tạo bảng Prompt
          </AppButton>
        </div>

        {/* Batch Flow Inbox Dropzone */}
        <section
          aria-label="Vùng nhận clip Google Flow"
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            void handleUploadFiles(e.dataTransfer.files);
          }}
          className={[
            "flex flex-col gap-3 border-t border-border pt-3.5 transition-colors",
            dragActive ? "rounded-[10px] bg-accent-soft/40 p-2.5" : "",
          ].join(" ")}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <AppBadge
              variant={slots.length > 0 && matchedCount === slots.length ? "success" : "default"}
              size="md"
              label={`Đã khớp ${matchedCount}/${slots.length}`}
            />
            {unmatchedFiles.length > 0 && (
              <AppBadge
                variant="warning"
                size="sm"
                label={`Chưa khớp: ${unmatchedFiles.join(", ")}`}
              />
            )}
          </div>

          <p className="m-0 text-xs text-muted-foreground">
            Kéo thả hoặc chọn lô clip đặt tên S01, S02, S03 để tự ghép.
          </p>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="video/*,image/*,audio/*"
            className="hidden"
            onChange={(e) => {
              void handleUploadFiles(e.target.files);
              e.target.value = "";
            }}
          />

          <div className="grid grid-cols-2 gap-2">
            <AppButton
              size="sm"
              variant="secondary"
              loading={uploading}
              disabled={busy}
              iconLeft={<Upload className="size-3.5" />}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading && uploadPct !== null
                ? uploadPct < 100
                  ? `Đang tải ${uploadPct}%…`
                  : "Đang khớp…"
                : "Tải lô clip"}
            </AppButton>

            {!backendInfo?.isRemote && (
              <AppButton
                size="sm"
                variant="secondary"
                disabled={busy}
                iconLeft={<FolderOpen className="size-3.5" />}
                onClick={() => void handleOpenInboxFolder()}
              >
                Mở thư mục Inbox
              </AppButton>
            )}

            <AppButton
              size="sm"
              variant="secondary"
              loading={syncing}
              disabled={busy}
              iconLeft={<RefreshCw className="size-3.5" />}
              onClick={() => void handleSyncInbox()}
            >
              Quét & Tự Ghép
            </AppButton>

            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<Layers className="size-3.5" />}
              onClick={onOpenNle}
            >
              Mở Bàn dựng
            </AppButton>
          </div>
        </section>
      </aside>

      {/* Right Shot Board: Responsive Full-Width Card Grid */}
      <div className="min-h-0 min-w-0 bg-background p-3.5 lg:overflow-y-auto lg:overscroll-contain">
        {slots.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center rounded-[12px] border border-border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
            Nhập ý tưởng bên trái rồi bấm Tạo bảng Prompt để bắt đầu.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-3">
            {slots.map((slot) => (
              <SlotCard
                key={slot.id}
                slot={slot}
                backendInfo={backendInfo}
                busy={busy}
                onCopyText={(text, label) => void handleCopyText(text, label)}
                onSaveSlot={handleSaveSlot}
                onSwapTake={handleSwapTake}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

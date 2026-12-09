import {
  Check,
  Copy,
  Download,
  Film,
  LayoutGrid,
  Link2,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import type {
  FlowExecutionMode,
  FlowGeneratorId,
  FlowMode,
  StudioIngredient,
  StudioProject,
  TimelineFlowSlot,
  TimelineSequence,
} from "../../shared/api";
import { type BackendInfo, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";

interface FlowNodeCanvasProps {
  timeline: TimelineSequence;
  project: StudioProject | null;
  ingredients: StudioIngredient[];
  backendInfo: BackendInfo | null;
  generatorId: FlowGeneratorId;
  generatorHasKey: boolean;
  executionMode: FlowExecutionMode;
  rendering: boolean;
  onPatchSlots: (nextSlots: TimelineFlowSlot[]) => Promise<void>;
  onUploadSlotFile: (slotIndex: number, file: File) => Promise<void>;
  onGenerateSlot: (slotIndex: number) => Promise<void>;
  onCancelGeneration: () => Promise<void>;
  onSwapTake: (slotIndex: number, filename: string) => Promise<void>;
  onOpenFullPreview: () => void;
  onExportFinal: () => void;
  onOpenNle: () => void;
}

const NODE_W = 284;
const ROOT_W = 252;
const OUT_W = 256;

function defaultNodePos(slotIndex: number): { x: number; y: number } {
  const zero = Math.max(0, slotIndex - 1);
  const col = zero % 3;
  const row = Math.floor(zero / 3);
  return {
    x: 344 + col * 340,
    y: 44 + row * 308,
  };
}

function cubicWire(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(56, Math.abs(x2 - x1) * 0.48);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function slotStatusMeta(status: TimelineFlowSlot["status"]) {
  if (status === "matched")
    return { label: "Sẵn sàng", variant: "success" as const, dot: "bg-emerald-500" };
  if (status === "duration_short") {
    return { label: "Hụt giờ", variant: "warning" as const, dot: "bg-amber-500" };
  }
  if (status === "generating") {
    return { label: "Đang gen", variant: "default" as const, dot: "bg-sky-500 animate-pulse" };
  }
  if (status === "failed") return { label: "Lỗi", variant: "danger" as const, dot: "bg-red-500" };
  return { label: "Chờ clip", variant: "soft" as const, dot: "bg-zinc-500" };
}

export function FlowNodeCanvas({
  timeline,
  project,
  ingredients,
  backendInfo,
  generatorId,
  generatorHasKey,
  executionMode,
  rendering,
  onPatchSlots,
  onUploadSlotFile,
  onGenerateSlot,
  onCancelGeneration,
  onSwapTake,
  onOpenFullPreview,
  onExportFinal,
  onOpenNle,
}: FlowNodeCanvasProps) {
  const slots = timeline.flow_slots ?? [];
  const isManualMode = generatorId === "manual" || !generatorHasKey;

  const [pan, setPan] = useState({ x: 16, y: 12 });
  const [zoom, setZoom] = useState(0.92);
  const [selectedSlotIdx, setSelectedSlotIdx] = useState<number | null>(null);
  const [copiedSlotIdx, setCopiedSlotIdx] = useState<number | null>(null);
  const [playingPreviewIdx, setPlayingPreviewIdx] = useState<number | null>(null);
  const [playingAudioIdx, setPlayingAudioIdx] = useState<number | null>(null);
  const [dragPositions, setDragPositions] = useState<Record<number, { x: number; y: number }>>({});

  // Inspector draft state for selected Scene Node
  const [editTitle, setEditTitle] = useState("");
  const [editVo, setEditVo] = useState("");
  const [editPrompt, setEditPrompt] = useState("");
  const [editFlowMode, setEditFlowMode] = useState<FlowMode>("frame_relay");
  const [editCamera, setEditCamera] = useState("");
  const [savingInspector, setSavingInspector] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const nodeDragRef = useRef<{
    slotIndex: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const selectedSlot = useMemo(
    () => slots.find((s) => s.slot_index === selectedSlotIdx) ?? null,
    [slots, selectedSlotIdx],
  );

  useEffect(() => {
    if (!selectedSlot) return;
    setEditTitle(selectedSlot.title_vi);
    setEditVo(selectedSlot.voiceover_vi);
    setEditPrompt(selectedSlot.veo_prompt_en);
    setEditFlowMode(selectedSlot.flow_mode);
    setEditCamera(selectedSlot.camera_motion);
  }, [
    selectedSlot,
    selectedSlot?.slot_index,
    selectedSlot?.title_vi,
    selectedSlot?.voiceover_vi,
    selectedSlot?.veo_prompt_en,
    selectedSlot?.flow_mode,
    selectedSlot?.camera_motion,
  ]);

  function getPos(slot: TimelineFlowSlot): { x: number; y: number } {
    const dragged = dragPositions[slot.slot_index];
    if (dragged) return dragged;
    if (typeof slot.node_x === "number" && typeof slot.node_y === "number") {
      return { x: slot.node_x, y: slot.node_y };
    }
    return defaultNodePos(slot.slot_index);
  }

  function playVoiceover(slot: TimelineFlowSlot) {
    const el = audioRef.current;
    if (!el || !slot.audio_url || !backendInfo) {
      toast.info("Cảnh này chưa có file giọng đọc TTS");
      return;
    }
    if (playingAudioIdx === slot.slot_index) {
      el.pause();
      setPlayingAudioIdx(null);
      return;
    }
    el.src = resolveMediaSrc(slot.audio_url, backendInfo);
    el.currentTime = 0;
    setPlayingAudioIdx(slot.slot_index);
    void el.play().catch(() => setPlayingAudioIdx(null));
  }

  function handleTogglePreview(slot: TimelineFlowSlot) {
    if (playingPreviewIdx === slot.slot_index) {
      setPlayingPreviewIdx(null);
      audioRef.current?.pause();
      setPlayingAudioIdx(null);
      return;
    }
    setPlayingPreviewIdx(slot.slot_index);
    if (slot.audio_url && backendInfo && audioRef.current) {
      audioRef.current.src = resolveMediaSrc(slot.audio_url, backendInfo);
      audioRef.current.currentTime = 0;
      setPlayingAudioIdx(slot.slot_index);
      void audioRef.current.play().catch(() => {});
    }
  }

  async function handleCopyPrompt(slot: TimelineFlowSlot) {
    try {
      await navigator.clipboard.writeText(slot.veo_prompt_en || slot.voiceover_vi);
      setCopiedSlotIdx(slot.slot_index);
      window.setTimeout(
        () => setCopiedSlotIdx((cur) => (cur === slot.slot_index ? null : cur)),
        1500,
      );
      toast.success(`Đã chép Prompt cảnh S${String(slot.slot_index).padStart(2, "0")}`);
    } catch {
      toast.error("Không thể sao chép vào clipboard");
    }
  }

  async function handleAddSceneNode() {
    const nextIdx = slots.length > 0 ? Math.max(...slots.map((s) => s.slot_index)) + 1 : 1;
    const pos = defaultNodePos(nextIdx);
    const newSlot: TimelineFlowSlot = {
      id: `flow_s${String(nextIdx).padStart(2, "0")}`,
      slot_index: nextIdx,
      title_vi: `Cảnh ${nextIdx}`,
      slug_filename: `S${String(nextIdx).padStart(2, "0")}_canh_${nextIdx}.mp4`,
      voiceover_vi: "",
      veo_prompt_en: project?.visual_style_prompt
        ? `${project.visual_style_prompt}, continuation scene ${nextIdx}, no text, no subtitles`
        : `Scene ${nextIdx} continuation shot, no text, no watermarks`,
      flow_mode: nextIdx === 1 ? "ingredients" : "frame_relay",
      camera_motion: "smooth tracking shot",
      anchor_ingredient_id: project?.pinned_ingredient_ids?.[0] ?? "",
      ingredient_tags: [],
      tts_duration_sec: 5,
      recommended_flow_seconds: 5,
      extend_needed: false,
      status: "missing",
      status_note: "",
      matched_files: [],
      selected_file: "",
      alternate_takes: [],
      matched_duration_sec: 0,
      end_frame_url: "",
      prev_end_frame_url: "",
      node_x: pos.x,
      node_y: pos.y,
    };
    await onPatchSlots([...slots, newSlot]);
    setSelectedSlotIdx(nextIdx);
  }

  async function handleResetLayout() {
    setPan({ x: 16, y: 12 });
    setZoom(0.92);
    setDragPositions({});
    if (slots.length > 0) {
      await onPatchSlots(
        slots.map((s) => {
          const p = defaultNodePos(s.slot_index);
          return { ...s, node_x: p.x, node_y: p.y };
        }),
      );
    }
  }

  async function handleToggleEdgeMode(nextSlot: TimelineFlowSlot) {
    const nextMode: FlowMode = nextSlot.flow_mode === "scene_break" ? "frame_relay" : "scene_break";
    await onPatchSlots(
      slots.map((s) => (s.slot_index === nextSlot.slot_index ? { ...s, flow_mode: nextMode } : s)),
    );
  }

  async function handleSaveInspector() {
    if (!selectedSlot) return;
    setSavingInspector(true);
    try {
      await onPatchSlots(
        slots.map((s) =>
          s.slot_index === selectedSlot.slot_index
            ? {
                ...s,
                title_vi: editTitle.trim() || s.title_vi,
                voiceover_vi: editVo.trim(),
                veo_prompt_en: editPrompt.trim(),
                flow_mode: editFlowMode,
                camera_motion: editCamera.trim() || s.camera_motion,
              }
            : s,
        ),
      );
      toast.success(`Đã lưu cảnh S${String(selectedSlot.slot_index).padStart(2, "0")}`);
    } finally {
      setSavingInspector(false);
    }
  }

  async function handleDeleteSelectedSlot() {
    if (!selectedSlot) return;
    const targetIdx = selectedSlot.slot_index;
    const remaining = slots
      .filter((s) => s.slot_index !== targetIdx)
      .map((s, idx) => ({ ...s, slot_index: idx + 1 }));
    setSelectedSlotIdx(null);
    await onPatchSlots(remaining);
    toast.success(`Đã xóa cảnh S${String(targetIdx).padStart(2, "0")}`);
  }

  const rootPos = { x: 36, y: 44 };
  const lastSlotPos =
    slots.length > 0 ? getPos(slots[slots.length - 1] as TimelineFlowSlot) : rootPos;
  const outputPos = {
    x: slots.length > 0 ? lastSlotPos.x + NODE_W + 64 : rootPos.x + ROOT_W + 80,
    y: slots.length > 0 ? lastSlotPos.y : rootPos.y,
  };

  const matchedCount = slots.filter(
    (s) => s.status === "matched" || s.status === "duration_short",
  ).length;
  const totalSec = slots.reduce(
    (sum, s) => sum + (s.matched_duration_sec > 0 ? s.matched_duration_sec : s.tts_duration_sec),
    0,
  );
  const pinnedTags = ingredients
    .filter((ing) => (project?.pinned_ingredient_ids ?? []).includes(ing.id))
    .map((ing) => `@${ing.tag}`);

  function renderSlotCard(slot: TimelineFlowSlot, positioned: boolean) {
    const meta = slotStatusMeta(slot.status);
    const selected = selectedSlotIdx === slot.slot_index;
    const videoSrc =
      slot.video_url && backendInfo ? resolveMediaSrc(slot.video_url, backendInfo) : "";
    const prevFrameSrc =
      slot.prev_end_frame_url && backendInfo
        ? resolveMediaSrc(slot.prev_end_frame_url, backendInfo)
        : "";
    const isImageClip = Boolean(
      slot.selected_file && /\.(jpg|jpeg|png|webp)$/i.test(slot.selected_file),
    );
    const allTakes = Array.from(new Set([...slot.matched_files, ...slot.alternate_takes]));
    const pos = getPos(slot);

    return (
      <article
        key={slot.id}
        data-slot-index={slot.slot_index}
        style={
          positioned
            ? {
                position: "absolute",
                left: pos.x,
                top: pos.y,
                width: NODE_W,
              }
            : undefined
        }
        className={[
          "ui-transition flex flex-col gap-2 rounded-[12px] border bg-card p-3 shadow-sm",
          selected
            ? "border-primary ring-1 ring-primary/40"
            : "border-border hover:border-border-strong",
        ].join(" ")}
      >
        {/* Port handles (desktop graph visual cues) */}
        {positioned && (
          <>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 -left-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-border-strong"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 -right-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-primary"
            />
          </>
        )}

        {/* Header (Draggable handle on desktop graph) */}
        <div
          onPointerDown={
            positioned
              ? (e) => {
                  if ((e.target as HTMLElement).closest("button")) return;
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  nodeDragRef.current = {
                    slotIndex: slot.slot_index,
                    startX: e.clientX,
                    startY: e.clientY,
                    origX: pos.x,
                    origY: pos.y,
                  };
                }
              : undefined
          }
          onPointerMove={
            positioned
              ? (e) => {
                  const drag = nodeDragRef.current;
                  if (!drag || drag.slotIndex !== slot.slot_index) return;
                  const dx = (e.clientX - drag.startX) / zoom;
                  const dy = (e.clientY - drag.startY) / zoom;
                  setDragPositions((prev) => ({
                    ...prev,
                    [slot.slot_index]: {
                      x: Math.max(20, Math.round(drag.origX + dx)),
                      y: Math.max(20, Math.round(drag.origY + dy)),
                    },
                  }));
                }
              : undefined
          }
          onPointerUp={
            positioned
              ? (e) => {
                  const drag = nodeDragRef.current;
                  if (!drag || drag.slotIndex !== slot.slot_index) return;
                  nodeDragRef.current = null;
                  const movedPos = dragPositions[slot.slot_index];
                  if (
                    movedPos &&
                    (Math.abs(movedPos.x - drag.origX) > 3 || Math.abs(movedPos.y - drag.origY) > 3)
                  ) {
                    void onPatchSlots(
                      slots.map((s) =>
                        s.slot_index === slot.slot_index
                          ? { ...s, node_x: movedPos.x, node_y: movedPos.y }
                          : s,
                      ),
                    );
                  }
                  e.stopPropagation();
                }
              : undefined
          }
          className={[
            "flex items-center justify-between gap-2",
            positioned ? "cursor-grab active:cursor-grabbing" : "",
          ].join(" ")}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className={`size-2 shrink-0 rounded-full ${meta.dot}`} />
            <span className="shrink-0 rounded-[5px] bg-primary px-1.5 py-0.5 text-[11px] font-semibold text-primary-foreground tabular-nums">
              S{String(slot.slot_index).padStart(2, "0")}
            </span>
            <span className="truncate text-xs font-semibold text-foreground">{slot.title_vi}</span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <AppBadge size="sm" variant={meta.variant} label={meta.label} />
            <button
              type="button"
              aria-label={`Chỉnh sửa S${String(slot.slot_index).padStart(2, "0")}`}
              onClick={() =>
                setSelectedSlotIdx((cur) => (cur === slot.slot_index ? null : slot.slot_index))
              }
              className="ui-transition inline-flex size-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <SlidersHorizontal className="size-3.5" />
            </button>
          </div>
        </div>

        {/* Media Body: Generating / Output Video / Prompt + Copy + Upload */}
        {slot.status === "generating" ? (
          <div className="flex h-28 flex-col items-center justify-center gap-2 rounded-[8px] border border-primary/30 bg-accent-soft/50 px-3 text-center">
            <Loader2 className="size-5 animate-spin text-primary" />
            <span className="text-xs font-medium text-foreground">
              {slot.status_note || "Đang sinh cảnh bằng AI..."}
            </span>
            <AppButton size="sm" variant="outline" onClick={() => void onCancelGeneration()}>
              Hủy
            </AppButton>
          </div>
        ) : videoSrc ? (
          <div className="relative h-28 overflow-hidden rounded-[8px] border border-border bg-black">
            {isImageClip ? (
              <img src={videoSrc} alt={slot.title_vi} className="h-full w-full object-cover" />
            ) : (
              <video
                src={videoSrc}
                autoPlay={playingPreviewIdx === slot.slot_index}
                loop={playingPreviewIdx === slot.slot_index}
                muted
                playsInline
                className="h-full w-full object-cover"
              >
                <track kind="captions" />
              </video>
            )}
            <button
              type="button"
              onClick={() => handleTogglePreview(slot)}
              className="ui-transition absolute bottom-2 left-2 inline-flex items-center gap-1 rounded-full bg-black/75 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-black"
            >
              {playingPreviewIdx === slot.slot_index ? (
                <>
                  <Pause className="size-3" />
                  Dừng
                </>
              ) : (
                <>
                  <Play className="size-3" />
                  Xem thử
                </>
              )}
            </button>
            <span className="absolute right-2 bottom-2 rounded-[5px] bg-black/75 px-1.5 py-0.5 font-mono text-[10px] text-white tabular-nums">
              {slot.matched_duration_sec.toFixed(1)}s
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5 rounded-[8px] border border-border bg-muted/50 p-2">
            <p className="m-0 line-clamp-3 font-mono text-[11px] leading-snug text-foreground">
              {slot.veo_prompt_en || "Chưa có prompt sinh video."}
            </p>
            {slot.status === "failed" && slot.status_note && (
              <p className="m-0 text-[11px] font-medium text-destructive">{slot.status_note}</p>
            )}
            {executionMode === "chained" && prevFrameSrc && (
              <div className="flex items-center justify-between gap-2 rounded-[6px] border border-border bg-card px-2 py-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <img
                    src={prevFrameSrc}
                    alt="Start frame"
                    className="size-6 shrink-0 rounded-[4px] object-cover"
                  />
                  <span className="truncate text-[10px] text-muted-foreground">
                    Start từ cuối S{String(slot.slot_index - 1).padStart(2, "0")}
                  </span>
                </div>
                <a
                  href={prevFrameSrc}
                  download={`start_S${String(slot.slot_index).padStart(2, "0")}.png`}
                  title="Tải ảnh khung đầu cho Google Flow"
                  className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-primary hover:underline"
                >
                  <Download className="size-3" />
                  Tải
                </a>
              </div>
            )}
          </div>
        )}

        {/* Voiceover strip */}
        {slot.voiceover_vi && (
          <div className="flex items-center justify-between gap-2 rounded-[6px] bg-muted/60 px-2 py-1 text-[11px]">
            <span className="truncate text-muted-foreground">{slot.voiceover_vi}</span>
            <button
              type="button"
              aria-label={`Nghe giọng S${String(slot.slot_index).padStart(2, "0")}`}
              onClick={() => playVoiceover(slot)}
              className="inline-flex shrink-0 items-center gap-0.5 font-medium text-foreground tabular-nums hover:text-primary"
            >
              <Volume2 className="size-3" />
              {slot.tts_duration_sec.toFixed(1)}s
            </button>
          </div>
        )}

        {/* Node Action Footer: Always adaptive to Generator + API key + Current State */}
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <input
            id={`flow-upload-s${slot.slot_index}`}
            type="file"
            accept="video/*,image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void onUploadSlotFile(slot.slot_index, file);
            }}
          />

          {isManualMode ? (
            <>
              <AppButton
                size="sm"
                variant="outline"
                className="flex-1"
                iconLeft={
                  copiedSlotIdx === slot.slot_index ? (
                    <Check className="size-3.5" />
                  ) : (
                    <Copy className="size-3.5" />
                  )
                }
                onClick={() => void handleCopyPrompt(slot)}
              >
                {copiedSlotIdx === slot.slot_index ? "Đã chép" : "Copy Prompt"}
              </AppButton>
              <label
                htmlFor={`flow-upload-s${slot.slot_index}`}
                className="ui-transition inline-flex h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[8px] border border-transparent bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:bg-primary-hover"
              >
                <Upload className="size-3.5" />
                <span>{videoSrc ? "Đổi file" : "Upload file"}</span>
              </label>
            </>
          ) : (
            <>
              <AppButton
                size="sm"
                variant={videoSrc ? "outline" : "primary"}
                className="flex-1"
                disabled={slot.status === "generating"}
                iconLeft={
                  videoSrc ? <RefreshCw className="size-3.5" /> : <Sparkles className="size-3.5" />
                }
                onClick={() => void onGenerateSlot(slot.slot_index)}
              >
                {videoSrc ? "Gen lại" : "Gen cảnh"}
              </AppButton>
              <AppButton
                size="sm"
                variant="ghost"
                aria-label={`Copy prompt S${String(slot.slot_index).padStart(2, "0")}`}
                title="Copy Prompt"
                iconLeft={<Copy className="size-3.5" />}
                onClick={() => void handleCopyPrompt(slot)}
              />
              <label
                htmlFor={`flow-upload-s${slot.slot_index}`}
                title="Upload clip thủ công"
                className="ui-transition inline-flex h-8 cursor-pointer items-center justify-center rounded-[8px] border border-border bg-secondary px-2 text-xs text-foreground hover:bg-secondary-hover"
              >
                <Upload className="size-3.5" />
              </label>
            </>
          )}

          {allTakes.length > 1 && (
            <select
              aria-label={`Chọn Take cho S${String(slot.slot_index).padStart(2, "0")}`}
              value={slot.selected_file}
              onChange={(e) => void onSwapTake(slot.slot_index, e.target.value)}
              className="h-7 w-full rounded-[6px] border border-input bg-input-bg px-2 text-[11px] text-foreground focus:outline-none"
            >
              {allTakes.map((fname, idx) => (
                <option key={fname} value={fname}>
                  Take {idx + 1}: {fname}
                </option>
              ))}
            </select>
          )}
        </div>
      </article>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <audio ref={audioRef} onEnded={() => setPlayingAudioIdx(null)} className="hidden">
        <track kind="captions" />
      </audio>

      {/* Desktop n8n Pan & Zoom Graph Canvas */}
      <div
        onPointerDown={(e) => {
          const target = e.target as HTMLElement;
          if (target.closest("article, button, input, select, textarea, label, a")) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          panDragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: pan.x,
            origY: pan.y,
          };
        }}
        onPointerMove={(e) => {
          const drag = panDragRef.current;
          if (!drag) return;
          setPan({
            x: drag.origX + (e.clientX - drag.startX),
            y: drag.origY + (e.clientY - drag.startY),
          });
        }}
        onPointerUp={() => {
          panDragRef.current = null;
        }}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            setZoom((z) =>
              Math.max(0.55, Math.min(1.35, Number((z - e.deltaY * 0.001).toFixed(2)))),
            );
          }
        }}
        style={{
          backgroundImage:
            "radial-gradient(color-mix(in srgb, var(--border-strong) 55%, transparent) 1px, transparent 1px)",
          backgroundSize: "20px 20px",
          backgroundPosition: `${pan.x}px ${pan.y}px`,
        }}
        className="relative hidden min-h-0 flex-1 cursor-grab overflow-hidden bg-background active:cursor-grabbing lg:block"
      >
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "0 0",
          }}
          className="relative h-[2200px] w-[2600px]"
        >
          {/* SVG Wires Layer */}
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          >
            {slots.length > 0 ? (
              <>
                <path
                  d={cubicWire(
                    rootPos.x + ROOT_W,
                    rootPos.y + 84,
                    getPos(slots[0] as TimelineFlowSlot).x,
                    getPos(slots[0] as TimelineFlowSlot).y + 92,
                  )}
                  fill="none"
                  stroke="var(--primary)"
                  strokeWidth={2}
                  strokeOpacity={0.75}
                />
                {slots.slice(0, -1).map((fromSlot, idx) => {
                  const toSlot = slots[idx + 1] as TimelineFlowSlot;
                  const p1 = getPos(fromSlot);
                  const p2 = getPos(toSlot);
                  const isBreak = toSlot.flow_mode === "scene_break";
                  return (
                    <path
                      key={`wire-${fromSlot.id}-${toSlot.id}`}
                      d={cubicWire(p1.x + NODE_W, p1.y + 96, p2.x, p2.y + 96)}
                      fill="none"
                      stroke={isBreak ? "var(--border-strong)" : "var(--primary)"}
                      strokeWidth={2}
                      strokeDasharray={isBreak ? "6 4" : undefined}
                      strokeOpacity={isBreak ? 0.85 : 0.75}
                    />
                  );
                })}
                <path
                  d={cubicWire(
                    lastSlotPos.x + NODE_W,
                    lastSlotPos.y + 96,
                    outputPos.x,
                    outputPos.y + 84,
                  )}
                  fill="none"
                  stroke="var(--primary)"
                  strokeWidth={2}
                  strokeOpacity={0.85}
                />
              </>
            ) : (
              <path
                d={cubicWire(rootPos.x + ROOT_W, rootPos.y + 84, outputPos.x, outputPos.y + 84)}
                fill="none"
                stroke="var(--border-strong)"
                strokeWidth={2}
                strokeDasharray="6 4"
              />
            )}
          </svg>

          {/* Midpoint Continuity Toggles on Scene Edges */}
          {slots.slice(0, -1).map((fromSlot, idx) => {
            const toSlot = slots[idx + 1] as TimelineFlowSlot;
            const p1 = getPos(fromSlot);
            const p2 = getPos(toSlot);
            const midX = (p1.x + NODE_W + p2.x) / 2;
            const midY = (p1.y + 96 + p2.y + 96) / 2;
            const isBreak = toSlot.flow_mode === "scene_break";
            return (
              <button
                key={`edge-btn-${toSlot.id}`}
                type="button"
                title={
                  isBreak
                    ? "Đang cắt cảnh mới - Bấm để nối End-Frame"
                    : "Đang nối End-Frame - Bấm để cắt cảnh độc lập"
                }
                onClick={() => void handleToggleEdgeMode(toSlot)}
                style={{ left: midX, top: midY }}
                className={[
                  "ui-transition absolute z-10 inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium shadow-xs",
                  isBreak
                    ? "border-border-strong bg-card text-muted-foreground hover:text-foreground"
                    : "border-primary/40 bg-accent-soft text-accent-fg",
                ].join(" ")}
              >
                {isBreak ? <Scissors className="size-2.5" /> : <Link2 className="size-2.5" />}
                <span>{isBreak ? "Cắt cảnh" : "End-Frame"}</span>
              </button>
            );
          })}

          {/* Root DNA Node */}
          <article
            style={{ position: "absolute", left: rootPos.x, top: rootPos.y, width: ROOT_W }}
            className="flex flex-col gap-2.5 rounded-[12px] border border-primary/50 bg-card p-3.5 shadow-sm"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 -right-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-primary"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">Đầu vào Dự án</span>
              <AppBadge
                size="sm"
                variant="outline"
                label={`${timeline.aspect} · ${(timeline.resolution ?? "1080p").toUpperCase()}`}
              />
            </div>
            <p className="m-0 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
              {timeline.flow_idea ||
                project?.description ||
                "Nhập ý tưởng ở khung chat Đạo diễn AI bên trái để sinh các Scene Node."}
            </p>
            {pinnedTags.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {pinnedTags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}
          </article>

          {/* Scene Nodes */}
          {slots.map((slot) => renderSlotCard(slot, true))}

          {/* Output Stitcher Node */}
          <article
            style={{ position: "absolute", left: outputPos.x, top: outputPos.y, width: OUT_W }}
            className="flex flex-col gap-2.5 rounded-[12px] border border-border-strong bg-card p-3.5 shadow-sm"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 -left-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-border-strong"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">Tổng hợp & Xuất</span>
              <AppBadge
                size="sm"
                variant={slots.length > 0 && matchedCount === slots.length ? "success" : "neutral"}
                label={`${matchedCount}/${slots.length}`}
              />
            </div>
            <div className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span>~{totalSec.toFixed(1)}s</span>
              <span>·</span>
              <span>{(timeline.resolution ?? "1080p").toUpperCase()}</span>
              <span>·</span>
              <span>{timeline.aspect}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <AppButton
                size="sm"
                variant="outline"
                className="flex-1"
                disabled={slots.length === 0}
                onClick={onOpenFullPreview}
              >
                Xem Full
              </AppButton>
              <AppButton
                size="sm"
                variant="primary"
                className="flex-1"
                loading={rendering}
                disabled={timeline.v1_clips.length === 0}
                iconLeft={<Film className="size-3.5" />}
                onClick={onExportFinal}
              >
                Xuất MP4
              </AppButton>
            </div>
          </article>
        </div>

        {/* Floating Canvas Controls */}
        <div className="absolute bottom-3 left-3 z-20 flex flex-wrap items-center gap-1.5 rounded-[10px] border border-border bg-card p-1.5 shadow-md">
          <AppButton
            size="sm"
            variant="secondary"
            iconLeft={<Plus className="size-3.5" />}
            onClick={() => void handleAddSceneNode()}
          >
            Thêm cảnh
          </AppButton>
          <AppButton
            size="sm"
            variant="ghost"
            iconLeft={<LayoutGrid className="size-3.5" />}
            onClick={() => void handleResetLayout()}
          >
            Sắp xếp gọn
          </AppButton>
          <div className="mx-0.5 h-4 w-px bg-border" />
          <button
            type="button"
            aria-label="Thu nhỏ Canvas"
            onClick={() => setZoom((z) => Math.max(0.55, Number((z - 0.1).toFixed(2))))}
            className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <ZoomOut className="size-3.5" />
          </button>
          <span className="min-w-10 text-center text-[11px] font-medium text-foreground tabular-nums">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label="Phóng to Canvas"
            onClick={() => setZoom((z) => Math.min(1.35, Number((z + 0.1).toFixed(2))))}
            className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <ZoomIn className="size-3.5" />
          </button>
          <div className="mx-0.5 h-4 w-px bg-border" />
          <AppButton size="sm" variant="ghost" onClick={onOpenNle}>
            Bàn cắt NLE
          </AppButton>
        </div>
      </div>

      {/* Mobile Stacked Vertical Node Pipeline */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 lg:hidden">
        <div className="flex items-center justify-between gap-2 rounded-[10px] border border-border bg-card p-3">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-foreground">
              Sơ đồ {slots.length} Scene Node
            </div>
            <div className="text-[11px] text-muted-foreground">
              {matchedCount}/{slots.length} sẵn sàng · ~{totalSec.toFixed(1)}s
            </div>
          </div>
          <AppButton
            size="sm"
            variant="secondary"
            iconLeft={<Plus className="size-3.5" />}
            onClick={() => void handleAddSceneNode()}
          >
            Thêm cảnh
          </AppButton>
        </div>

        {slots.map((slot) => renderSlotCard(slot, false))}

        {slots.length === 0 && (
          <div className="rounded-[12px] border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            Chuyển sang tab Chat AI để lên ý tưởng và sinh các Scene Node.
          </div>
        )}
      </div>

      {/* Right Scene Node Inspector Drawer */}
      {selectedSlot && (
        <aside className="absolute top-0 right-0 bottom-0 z-30 flex w-80 max-w-full flex-col border-l border-border bg-card shadow-lg lg:static lg:shadow-none">
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-3">
            <span className="text-xs font-semibold text-foreground">
              Chi tiết Scene S{String(selectedSlot.slot_index).padStart(2, "0")}
            </span>
            <button
              type="button"
              aria-label="Đóng chi tiết Scene"
              onClick={() => setSelectedSlotIdx(null)}
              className="inline-flex size-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs">
            <label className="flex flex-col gap-1">
              <span className="font-medium text-foreground">Tiêu đề cảnh</span>
              <input
                type="text"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="h-8 rounded-[8px] border border-input bg-input-bg px-2.5 text-xs text-foreground focus:border-ring focus:outline-none"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-medium text-foreground">Lời đọc AI (Tiếng Việt)</span>
              <textarea
                rows={3}
                value={editVo}
                onChange={(e) => setEditVo(e.target.value)}
                className="rounded-[8px] border border-input bg-input-bg p-2 text-xs text-foreground focus:border-ring focus:outline-none"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-medium text-foreground">Prompt sinh Video (Veo/AI)</span>
              <textarea
                rows={5}
                value={editPrompt}
                onChange={(e) => setEditPrompt(e.target.value)}
                className="rounded-[8px] border border-input bg-input-bg p-2 font-mono text-[11px] leading-relaxed text-foreground focus:border-ring focus:outline-none"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-medium text-foreground">Liên kết từ cảnh trước</span>
              <select
                value={editFlowMode}
                onChange={(e) => setEditFlowMode(e.target.value as FlowMode)}
                className="h-8 rounded-[8px] border border-input bg-input-bg px-2 text-xs text-foreground focus:outline-none"
              >
                <option value="ingredients">Chốt khung theo @Nguyên liệu</option>
                <option value="frame_relay">Nối End-Frame cảnh trước</option>
                <option value="scene_break">Cắt cảnh độc lập</option>
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-medium text-foreground">Chuyển động máy quay</span>
              <input
                type="text"
                value={editCamera}
                onChange={(e) => setEditCamera(e.target.value)}
                className="h-8 rounded-[8px] border border-input bg-input-bg px-2.5 text-xs text-foreground focus:border-ring focus:outline-none"
              />
            </label>

            <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
              <AppButton
                size="sm"
                variant="danger"
                iconLeft={<Trash2 className="size-3.5" />}
                onClick={() => void handleDeleteSelectedSlot()}
              >
                Xóa
              </AppButton>
              <AppButton
                size="sm"
                variant="primary"
                loading={savingInspector}
                onClick={() => void handleSaveInspector()}
              >
                Lưu cảnh
              </AppButton>
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}

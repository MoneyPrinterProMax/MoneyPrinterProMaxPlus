import {
  Check,
  Copy,
  Download,
  FileText,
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
import { AppDialog } from "../../components/ui/AppDialog";
import {
  type FlowExecutionMode,
  type FlowGeneratorId,
  type FlowMode,
  type IngredientAsset,
  patchProject,
  type StudioIngredient,
  type StudioProject,
  type TimelineFlowSlot,
  type TimelineSequence,
} from "../../shared/api";
import { type BackendInfo, downloadMediaFile, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";

import { FlowIngredientPicker } from "./FlowIngredientPicker";
import {
  buildGoogleFlowInstructions,
  formatScenePromptWithIngredientRefs,
  ingredientDownloadFilename,
  ingredientDownloadUrl,
} from "./flowInstructions";

interface FlowNodeCanvasProps {
  timeline: TimelineSequence;
  project: StudioProject | null;
  ingredients: StudioIngredient[];
  selectedIngredientIds: string[];
  backendInfo: BackendInfo | null;
  generatorId: FlowGeneratorId;
  generatorHasKey: boolean;
  executionMode: FlowExecutionMode;
  rendering: boolean;
  slotUploadProgress?: Record<number, number>;
  batchUploadStatus?: string;
  chatDockOpen?: boolean;
  onOpenChatDock?: () => void;
  onChangeIngredientIds: (nextIds: string[]) => void;
  onCreateIngredient?: (onCreated?: (ing: StudioIngredient) => void) => void;
  onOpenIngredients?: () => void;
  onProjectUpdated?: () => void;
  onPatchSlots: (nextSlots: TimelineFlowSlot[]) => Promise<void>;
  onUploadSlotFile: (slotIndex: number, file: File) => Promise<void>;
  onBatchUploadFiles?: (files: File[]) => Promise<void>;
  onGenerateSlot: (slotIndex: number) => Promise<void>;
  onCancelGeneration: () => Promise<void>;
  onSwapTake: (slotIndex: number, filename: string) => Promise<void>;
  onOpenFullPreview: () => void;
  onExportFinal: () => void;
  onDownloadExportZip?: () => void;
  downloadingZip?: boolean;
  thumbnailSrc?: string;
  uploadingThumbnail?: boolean;
  onUploadThumbnail?: (file: File) => Promise<void> | void;
  onPreviewThumbnail?: (url: string) => void;
  onOpenNle: () => void;
}

const NODE_W = 284;
const ROOT_W = 256;
const OUT_W = 256;
const PORT_Y = 24;

function defaultNodePos(
  slotIndex: number,
  aspect: TimelineSequence["aspect"] = "9:16",
): { x: number; y: number } {
  const zero = Math.max(0, slotIndex - 1);
  const col = zero % 3;
  const row = Math.floor(zero / 3);
  const rowStep = aspect === "16:9" ? 370 : aspect === "1:1" ? 440 : 520;
  return {
    x: 348 + col * 376,
    y: 44 + row * rowStep,
  };
}

function mediaFrameClass(aspect: TimelineSequence["aspect"], positioned: boolean): string {
  if (aspect === "16:9") return "aspect-video w-full";
  if (aspect === "1:1") {
    return positioned
      ? "mx-auto aspect-square w-[210px]"
      : "mx-auto aspect-square w-full max-w-[240px]";
  }
  return positioned
    ? "mx-auto aspect-[9/16] w-[156px]"
    : "mx-auto aspect-[9/16] w-full max-w-[220px]";
}

function buildWireGeometry(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { d: string; midX: number; midY: number } {
  if (x2 >= x1 - 12) {
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
    return {
      d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
      midX: (x1 + x2) / 2,
      midY: (y1 + y2) / 2,
    };
  }
  const outX = x1 + 28;
  const inX = x2 - 28;
  const gutterY = y2 > y1 ? Math.round(y2 - 36) : Math.round((y1 + y2) / 2);
  return {
    d: `M ${x1} ${y1} C ${outX + 16} ${y1}, ${outX + 16} ${gutterY}, ${outX} ${gutterY} L ${inX} ${gutterY} C ${inX - 16} ${gutterY}, ${inX - 16} ${y2}, ${x2} ${y2}`,
    midX: (outX + inX) / 2,
    midY: gutterY,
  };
}

function slotStatusMeta(status: TimelineFlowSlot["status"]) {
  if (status === "matched")
    return { label: "Sẵn sàng", variant: "success" as const, dot: "bg-success" };
  if (status === "duration_short") {
    return { label: "Hụt giờ", variant: "warning" as const, dot: "bg-warning" };
  }
  if (status === "generating") {
    return {
      label: "Đang gen",
      variant: "default" as const,
      dot: "bg-primary motion-safe:animate-pulse",
    };
  }
  if (status === "failed")
    return { label: "Lỗi", variant: "danger" as const, dot: "bg-destructive" };
  return { label: "Chờ clip", variant: "soft" as const, dot: "bg-muted-foreground" };
}

export function FlowNodeCanvas({
  timeline,
  project,
  ingredients,
  selectedIngredientIds,
  backendInfo,
  generatorId,
  generatorHasKey,
  executionMode,
  rendering,
  slotUploadProgress,
  batchUploadStatus = "",
  chatDockOpen = true,
  onOpenChatDock,
  onChangeIngredientIds,
  onCreateIngredient,
  onOpenIngredients,
  onProjectUpdated,
  onPatchSlots,
  onUploadSlotFile,
  onBatchUploadFiles,
  onGenerateSlot,
  onCancelGeneration,
  onSwapTake,
  onOpenFullPreview,
  onExportFinal,
  onDownloadExportZip,
  downloadingZip = false,
  thumbnailSrc = "",
  uploadingThumbnail = false,
  onUploadThumbnail,
  onPreviewThumbnail,
  onOpenNle,
}: FlowNodeCanvasProps) {
  const slots = timeline.flow_slots ?? [];
  const isManualMode = generatorId === "manual" || !generatorHasKey;

  const [pan, setPan] = useState({ x: 16, y: 12 });
  const [zoom, setZoom] = useState(0.92);
  const [selectedSlotIdx, setSelectedSlotIdx] = useState<number | null>(null);
  const [copiedSlotIdx, setCopiedSlotIdx] = useState<number | null>(null);
  const [copiedInstructions, setCopiedInstructions] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [draftFlowInstructions, setDraftFlowInstructions] = useState("");
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [playingPreviewIdx, setPlayingPreviewIdx] = useState<number | null>(null);
  const [playingAudioIdx, setPlayingAudioIdx] = useState<number | null>(null);
  const [dragPositions, setDragPositions] = useState<Record<number, { x: number; y: number }>>({});

  // Inspector draft state for selected Scene Node
  const [editTitle, setEditTitle] = useState("");
  const [editVo, setEditVo] = useState("");
  const [editPrompt, setEditPrompt] = useState("");
  const [editFlowMode, setEditFlowMode] = useState<FlowMode>("frame_relay");
  const [editCamera, setEditCamera] = useState("");
  const [editTargetSpeed, setEditTargetSpeed] = useState("");
  const [editStartAssetId, setEditStartAssetId] = useState("");
  const [editEndAssetId, setEditEndAssetId] = useState("");
  const [editTags, setEditTags] = useState<string[]>([]);
  const [savingInspector, setSavingInspector] = useState(false);
  const [confirmDeleteSlot, setConfirmDeleteSlot] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const thumbInputRef = useRef<HTMLInputElement | null>(null);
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

  const prevTimelineIdRef = useRef(timeline.id);
  useEffect(() => {
    if (prevTimelineIdRef.current !== timeline.id) {
      prevTimelineIdRef.current = timeline.id;
      setDragPositions({});
      setSelectedSlotIdx(null);
    }
  }, [timeline.id]);

  const assetLookup = useMemo(() => {
    const map = new Map<string, { ing: StudioIngredient; asset: IngredientAsset }>();
    for (const ing of ingredients) {
      for (const asset of ing.reference_assets ?? []) {
        map.set(asset.id, { ing, asset });
      }
    }
    return map;
  }, [ingredients]);

  const ingredientByTag = useMemo(() => {
    const map = new Map<string, StudioIngredient>();
    for (const ing of ingredients) {
      if (ing.tag) map.set(ing.tag.toLowerCase(), ing);
    }
    return map;
  }, [ingredients]);

  const visualAssetOptions = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [];
    for (const ing of ingredients) {
      if (ing.kind === "audio") continue;
      for (const asset of ing.reference_assets ?? []) {
        const assetName = asset.stage_label?.trim() || asset.filename || asset.id;
        out.push({ id: asset.id, label: `@${ing.tag || ing.name} · ${assetName}` });
      }
    }
    return out;
  }, [ingredients]);

  useEffect(() => {
    if (!confirmDeleteSlot) return;
    const timer = window.setTimeout(() => setConfirmDeleteSlot(false), 4_000);
    return () => window.clearTimeout(timer);
  }, [confirmDeleteSlot]);
  useEffect(() => {
    if (!selectedSlot) return;
    setEditTitle(selectedSlot.title_vi);
    setEditVo(selectedSlot.voiceover_vi);
    setEditPrompt(selectedSlot.veo_prompt_en);
    setEditFlowMode(selectedSlot.flow_mode);
    setEditCamera(selectedSlot.camera_motion);
    setEditTargetSpeed(
      selectedSlot.target_speed != null && selectedSlot.target_speed > 0
        ? String(selectedSlot.target_speed)
        : "",
    );
    setEditStartAssetId(selectedSlot.start_asset_id ?? "");
    setEditEndAssetId(selectedSlot.end_asset_id ?? "");
    setEditTags(selectedSlot.ingredient_tags ?? []);
  }, [
    selectedSlot,
    selectedSlot?.slot_index,
    selectedSlot?.title_vi,
    selectedSlot?.voiceover_vi,
    selectedSlot?.veo_prompt_en,
    selectedSlot?.flow_mode,
    selectedSlot?.camera_motion,
    selectedSlot?.target_speed,
    selectedSlot?.start_asset_id,
    selectedSlot?.end_asset_id,
    selectedSlot?.ingredient_tags,
  ]);

  function getPos(slot: TimelineFlowSlot): { x: number; y: number } {
    const dragged = dragPositions[slot.slot_index];
    if (dragged) return dragged;
    if (typeof slot.node_x === "number" && typeof slot.node_y === "number") {
      return { x: slot.node_x, y: slot.node_y };
    }
    return defaultNodePos(slot.slot_index, timeline.aspect);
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

  async function handleCopyPrompt(slot: TimelineFlowSlot) {
    await handleCopyText(
      formatScenePromptWithIngredientRefs(slot),
      `Đã chép Prompt cảnh S${String(slot.slot_index).padStart(2, "0")}`,
      () => {
        setCopiedSlotIdx(slot.slot_index);
        window.setTimeout(
          () => setCopiedSlotIdx((cur) => (cur === slot.slot_index ? null : cur)),
          1500,
        );
      },
    );
  }

  async function handleAddSceneNode() {
    const nextIdx = slots.length > 0 ? Math.max(...slots.map((s) => s.slot_index)) + 1 : 1;
    const pos = defaultNodePos(nextIdx, timeline.aspect);
    const activeTags = ingredients
      .filter((ing) => selectedIngredientIds.includes(ing.id) && ing.kind !== "audio")
      .map((ing) => ing.tag)
      .slice(0, 3);
    const veoPrompt = `${
      activeTags.length > 0
        ? `Scene ${nextIdx} with ${activeTags.map((tag) => `@${tag}`).join(" ")}`
        : `Scene ${nextIdx} continuation shot`
    }, smooth tracking shot, no text, no subtitles, no watermarks`;
    const newSlot: TimelineFlowSlot = {
      id: `flow_s${String(nextIdx).padStart(2, "0")}`,
      slot_index: nextIdx,
      title_vi: `Cảnh ${nextIdx}`,
      slug_filename: `S${String(nextIdx).padStart(2, "0")}_canh_${nextIdx}.mp4`,
      voiceover_vi: "",
      veo_prompt_en: veoPrompt,
      flow_mode: nextIdx === 1 ? "ingredients" : "frame_relay",
      camera_motion: "smooth tracking shot",
      anchor_ingredient_id: selectedIngredientIds[0] ?? project?.pinned_ingredient_ids?.[0] ?? "",
      start_asset_id: "",
      end_asset_id: "",
      ingredient_tags: activeTags,
      tts_duration_sec: 0,
      recommended_flow_seconds: 5,
      target_speed: null,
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
          const p = defaultNodePos(s.slot_index, timeline.aspect);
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

  async function handleRemoveSlotTag(slotIndex: number, tagToRemove: string) {
    const lowerRemove = tagToRemove.toLowerCase();
    await onPatchSlots(
      slots.map((s) => {
        if (s.slot_index !== slotIndex) return s;
        const nextTags = s.ingredient_tags.filter((t) => t.toLowerCase() !== lowerRemove);
        const firstIng = nextTags
          .map((t) => ingredientByTag.get(t.toLowerCase()))
          .find((item): item is StudioIngredient => Boolean(item));
        return {
          ...s,
          ingredient_tags: nextTags,
          anchor_ingredient_id: firstIng?.id ?? "",
        };
      }),
    );
  }

  async function handleSaveInspector() {
    if (!selectedSlot) return;
    setSavingInspector(true);
    try {
      const firstTaggedIng = ingredients.find((ing) => editTags.includes(ing.tag));
      const trimmedSpeed = editTargetSpeed.trim();
      const parsedSpeed = trimmedSpeed ? Number(trimmedSpeed) : Number.NaN;
      const nextTargetSpeed =
        Number.isFinite(parsedSpeed) && parsedSpeed > 0
          ? Math.max(0.25, Math.min(4, Math.round(parsedSpeed * 100) / 100))
          : null;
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
                target_speed: nextTargetSpeed,
                start_asset_id: editStartAssetId,
                end_asset_id: editEndAssetId,
                ingredient_tags: editTags,
                anchor_ingredient_id: firstTaggedIng?.id ?? s.anchor_ingredient_id,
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
  let maxNodeRight = outputPos.x + OUT_W;
  let maxNodeBottom = outputPos.y;
  for (const s of slots) {
    const p = getPos(s);
    if (p.x + NODE_W > maxNodeRight) maxNodeRight = p.x + NODE_W;
    if (p.y > maxNodeBottom) maxNodeBottom = p.y;
  }
  const canvasW = Math.max(2600, maxNodeRight + 400);
  const canvasH = Math.max(2200, maxNodeBottom + 600);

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
  const rootSummaryText = timeline.flow_idea || project?.description || "";

  function renderSlotCard(slot: TimelineFlowSlot, positioned: boolean) {
    const meta = slotStatusMeta(slot.status);
    const uploadPct = slotUploadProgress?.[slot.slot_index];
    const isUploading = uploadPct !== undefined;
    const selected = selectedSlotIdx === slot.slot_index;
    const startEntry = slot.start_asset_id ? assetLookup.get(slot.start_asset_id) : undefined;
    const endEntry = slot.end_asset_id ? assetLookup.get(slot.end_asset_id) : undefined;
    const slotSpeed = slot.target_speed != null && slot.target_speed > 0 ? slot.target_speed : 1;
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
        {/* Fixed top-offset port handles aligned with PORT_Y = 24 */}
        {positioned && (
          <>
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-6 -left-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-border-strong"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-6 -right-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-primary"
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
          onPointerCancel={
            positioned
              ? () => {
                  nodeDragRef.current = null;
                }
              : undefined
          }
          onLostPointerCapture={
            positioned
              ? () => {
                  nodeDragRef.current = null;
                }
              : undefined
          }
          className={[
            "flex min-h-6 items-center justify-between gap-2 select-none",
            positioned ? "cursor-grab active:cursor-grabbing" : "",
          ].join(" ")}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              className={`size-2 shrink-0 rounded-full ${isUploading ? "animate-pulse bg-primary" : meta.dot}`}
            />
            <span className="shrink-0 rounded-[5px] bg-primary px-1.5 py-0.5 text-[11px] font-semibold text-primary-foreground tabular-nums">
              S{String(slot.slot_index).padStart(2, "0")}
            </span>
            <span className="truncate text-xs font-semibold text-foreground">{slot.title_vi}</span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {slot.target_speed != null && (
              <span className="rounded-[5px] bg-secondary px-1.5 py-0.5 text-[10px] font-semibold text-foreground tabular-nums">
                {slot.target_speed.toFixed(1)}x
              </span>
            )}
            <AppBadge
              size="sm"
              variant={isUploading ? "default" : meta.variant}
              label={
                isUploading ? (uploadPct < 100 ? `Tải ${uploadPct}%` : "Đang khớp…") : meta.label
              }
            />
            <button
              type="button"
              aria-label={`Chỉnh sửa S${String(slot.slot_index).padStart(2, "0")}`}
              onClick={() => {
                setConfirmDeleteSlot(false);
                setSelectedSlotIdx((cur) => (cur === slot.slot_index ? null : slot.slot_index));
              }}
              className="ui-transition inline-flex size-8 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground md:size-6"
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
              {slot.status_note || "Đang tạo…"}
            </span>
            <AppButton size="sm" variant="outline" onClick={() => void onCancelGeneration()}>
              Hủy
            </AppButton>
          </div>
        ) : videoSrc ? (
          <div
            data-media-aspect={timeline.aspect}
            className={`relative overflow-hidden rounded-[8px] border border-border bg-black ${mediaFrameClass(timeline.aspect, positioned)}`}
          >
            {isImageClip ? (
              <img
                src={videoSrc}
                alt={slot.title_vi}
                loading="lazy"
                className="h-full w-full object-contain"
              />
            ) : (
              <video
                src={videoSrc}
                autoPlay={playingPreviewIdx === slot.slot_index}
                loop={playingPreviewIdx === slot.slot_index}
                muted={Boolean(slot.audio_url)}
                playsInline
                preload="metadata"
                onLoadedMetadata={(e) => {
                  e.currentTarget.playbackRate = slotSpeed;
                }}
                onPlay={(e) => {
                  e.currentTarget.muted = Boolean(slot.audio_url);
                  e.currentTarget.playbackRate = slotSpeed;
                }}
                className="h-full w-full object-contain"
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
            {isUploading && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-1.5 bg-black/75 px-3 text-center text-white">
                <Loader2 className="size-4 animate-spin text-primary" />
                <span className="text-[11px] font-medium">
                  {uploadPct < 100 ? `Đang tải video ${uploadPct}%` : "Đang trích khung & đồng bộ…"}
                </span>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/20">
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-150"
                    style={{ width: `${Math.max(8, uploadPct)}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        ) : isUploading ? (
          <div className="flex h-28 flex-col items-center justify-center gap-2 rounded-[8px] border border-primary/40 bg-accent-soft/40 px-3 text-center">
            <Loader2 className="size-5 animate-spin text-primary" />
            <span className="text-xs font-medium text-foreground">
              {uploadPct < 100 ? `Đang tải video ${uploadPct}%` : "Đang trích khung & đồng bộ…"}
            </span>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all duration-150"
                style={{ width: `${Math.max(8, uploadPct)}%` }}
              />
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5 rounded-[8px] border border-border bg-muted/50 p-2">
            <p className="m-0 line-clamp-3 font-mono text-[11px] leading-snug text-foreground">
              {slot.veo_prompt_en || "Chưa có prompt"}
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
                    width={24}
                    height={24}
                    loading="lazy"
                    className="size-6 shrink-0 rounded-[4px] bg-black object-contain"
                  />
                  <span className="truncate text-[10px] text-muted-foreground">
                    Start từ cuối S{String(slot.slot_index - 1).padStart(2, "0")}
                  </span>
                </div>
                <button
                  type="button"
                  title="Tải ảnh khung đầu cho Google Flow"
                  onClick={() =>
                    void handleDownloadAsset(
                      prevFrameSrc,
                      `start_S${String(slot.slot_index).padStart(2, "0")}.png`,
                    )
                  }
                  className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-primary hover:underline"
                >
                  <Download className="size-3" />
                  Tải
                </button>
              </div>
            )}
          </div>
        )}

        {/* Attached Scene Ingredients Strip (always visible with or without clip) */}
        <div className="flex flex-wrap items-center gap-1">
          {slot.ingredient_tags.map((tag) => {
            const ing = ingredientByTag.get(tag.toLowerCase());
            const primary =
              ing?.reference_assets.find((a) => a.is_primary) ?? ing?.reference_assets[0];
            const thumb =
              primary && backendInfo
                ? resolveMediaSrc(primary.thumb_url || primary.media_url, backendInfo)
                : "";
            const pad = String(slot.slot_index).padStart(2, "0");
            return (
              <span
                key={tag}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pr-1 pl-1.5 text-[10px] font-medium text-foreground"
              >
                {thumb && (
                  <img
                    src={thumb}
                    alt={ing?.name || tag}
                    loading="lazy"
                    className="size-3.5 shrink-0 rounded-[3px] bg-stage object-contain"
                  />
                )}
                <span className="truncate">@{tag}</span>
                <button
                  type="button"
                  aria-label={`Bỏ @${tag} khỏi S${pad}`}
                  onClick={() => void handleRemoveSlotTag(slot.slot_index, tag)}
                  className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  <X className="size-2.5" />
                </button>
              </span>
            );
          })}
          <button
            type="button"
            aria-label={`Gắn nguyên liệu S${String(slot.slot_index).padStart(2, "0")}`}
            title="Gắn nguyên liệu cho cảnh"
            onClick={() => {
              setConfirmDeleteSlot(false);
              setSelectedSlotIdx(slot.slot_index);
            }}
            className="ui-transition inline-flex h-5 items-center gap-1 rounded-full border border-dashed border-border-strong bg-muted/40 px-1.5 text-[10px] font-medium text-muted-foreground hover:border-primary hover:bg-secondary hover:text-foreground"
          >
            <Plus className={slot.ingredient_tags.length === 0 ? "size-2.5" : "size-3"} />
            {slot.ingredient_tags.length === 0 && <span>Nguyên liệu</span>}
          </button>
        </div>

        {/* Keyframe Start/End download strip for Google Flow Frames to Video */}
        {(startEntry || endEntry) && (
          <div className="flex items-center justify-between gap-1.5 rounded-[6px] border border-border bg-muted/40 px-2 py-1 text-[10px]">
            {startEntry && (
              <button
                type="button"
                title="Tải khung đầu 0%"
                aria-label={`Tải khung đầu 0% S${String(slot.slot_index).padStart(2, "0")}`}
                onClick={() => {
                  const dlUrl = ingredientDownloadUrl(startEntry.asset.media_url, backendInfo);
                  if (dlUrl) {
                    void handleDownloadAsset(
                      dlUrl,
                      ingredientDownloadFilename(startEntry.ing, startEntry.asset),
                    );
                  }
                }}
                className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground hover:text-primary"
              >
                <img
                  src={
                    backendInfo
                      ? resolveMediaSrc(
                          startEntry.asset.thumb_url || startEntry.asset.media_url,
                          backendInfo,
                        )
                      : startEntry.asset.thumb_url || startEntry.asset.media_url
                  }
                  alt="Đầu 0%"
                  width={20}
                  height={20}
                  loading="lazy"
                  className="size-5 shrink-0 rounded-[4px] bg-black object-contain"
                />
                <span className="truncate">Đầu 0%</span>
                <Download className="size-2.5 shrink-0 text-primary" />
              </button>
            )}
            {startEntry && endEntry && (
              <span className="shrink-0 text-muted-foreground">-&gt;</span>
            )}
            {endEntry && (
              <button
                type="button"
                title="Tải khung cuối 100%"
                aria-label={`Tải khung cuối 100% S${String(slot.slot_index).padStart(2, "0")}`}
                onClick={() => {
                  const dlUrl = ingredientDownloadUrl(endEntry.asset.media_url, backendInfo);
                  if (dlUrl) {
                    void handleDownloadAsset(
                      dlUrl,
                      ingredientDownloadFilename(endEntry.ing, endEntry.asset),
                    );
                  }
                }}
                className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground hover:text-primary"
              >
                <img
                  src={
                    backendInfo
                      ? resolveMediaSrc(
                          endEntry.asset.thumb_url || endEntry.asset.media_url,
                          backendInfo,
                        )
                      : endEntry.asset.thumb_url || endEntry.asset.media_url
                  }
                  alt="Cuối 100%"
                  width={20}
                  height={20}
                  loading="lazy"
                  className="size-5 shrink-0 rounded-[4px] bg-black object-contain"
                />
                <span className="truncate">Cuối 100%</span>
                <Download className="size-2.5 shrink-0 text-primary" />
              </button>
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
                className={[
                  "ui-transition inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-[8px] border border-transparent bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:bg-primary-hover has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-card",
                  isUploading ? "pointer-events-none opacity-70" : "cursor-pointer",
                ].join(" ")}
              >
                {isUploading ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Upload className="size-3.5" />
                )}
                <span>
                  {isUploading
                    ? uploadPct < 100
                      ? `${uploadPct}%`
                      : "Đang khớp…"
                    : videoSrc
                      ? "Đổi file"
                      : "Upload file"}
                </span>
                <input
                  type="file"
                  disabled={isUploading}
                  accept="video/*,image/*"
                  aria-label={`Tải tệp cho S${String(slot.slot_index).padStart(2, "0")}`}
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void onUploadSlotFile(slot.slot_index, file);
                  }}
                />
              </label>
            </>
          ) : (
            <>
              <AppButton
                size="sm"
                variant={videoSrc ? "outline" : "primary"}
                className="flex-1"
                disabled={slot.status === "generating" || isUploading}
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
                title="Upload clip thủ công"
                className={[
                  "ui-transition inline-flex h-8 items-center justify-center rounded-[8px] border border-border bg-secondary px-2 text-xs text-foreground hover:bg-secondary-hover has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-card",
                  isUploading ? "pointer-events-none opacity-70" : "cursor-pointer",
                ].join(" ")}
              >
                {isUploading ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Upload className="size-3.5" />
                )}
                <input
                  type="file"
                  disabled={isUploading}
                  accept="video/*,image/*"
                  aria-label={`Tải tệp cho S${String(slot.slot_index).padStart(2, "0")}`}
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void onUploadSlotFile(slot.slot_index, file);
                  }}
                />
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
      <section
        aria-label="Sơ đồ phân cảnh"
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget && !(e.ctrlKey || e.metaKey || e.altKey)) {
            if ((e.target as HTMLElement).closest("input, textarea, select, button, a, label")) {
              return;
            }
          }
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            setPan((p) => ({ ...p, x: p.x + 60 }));
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            setPan((p) => ({ ...p, x: p.x - 60 }));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setPan((p) => ({ ...p, y: p.y + 60 }));
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setPan((p) => ({ ...p, y: p.y - 60 }));
          } else if (e.key === "+" || e.key === "=") {
            e.preventDefault();
            setZoom((z) => Math.min(1.35, Number((z + 0.1).toFixed(2))));
          } else if (e.key === "-") {
            e.preventDefault();
            setZoom((z) => Math.max(0.55, Number((z - 0.1).toFixed(2))));
          } else if (e.key === "0") {
            e.preventDefault();
            setPan({ x: 16, y: 12 });
            setZoom(0.92);
          }
        }}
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
        onPointerCancel={() => {
          panDragRef.current = null;
        }}
        onLostPointerCapture={() => {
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
        className="relative hidden min-h-0 flex-1 touch-none cursor-grab overflow-hidden bg-background select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing md:block"
      >
        {!chatDockOpen && onOpenChatDock && (
          <div className="absolute top-3 left-3 z-20">
            <AppButton
              size="sm"
              variant="primary"
              iconLeft={<Sparkles className="size-3.5" />}
              onClick={onOpenChatDock}
            >
              Ý tưởng · Sinh cảnh
            </AppButton>
          </div>
        )}
        <div
          style={{
            width: canvasW,
            height: canvasH,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "0 0",
          }}
          className="relative"
        >
          {/* SVG Wires Layer */}
          <svg
            aria-hidden="true"
            data-testid="flow-wires-svg"
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          >
            {slots.length > 0 ? (
              <>
                <path
                  d={
                    buildWireGeometry(
                      rootPos.x + ROOT_W,
                      rootPos.y + PORT_Y,
                      getPos(slots[0] as TimelineFlowSlot).x,
                      getPos(slots[0] as TimelineFlowSlot).y + PORT_Y,
                    ).d
                  }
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
                  const geom = buildWireGeometry(p1.x + NODE_W, p1.y + PORT_Y, p2.x, p2.y + PORT_Y);
                  return (
                    <path
                      key={`wire-${fromSlot.id}-${toSlot.id}`}
                      d={geom.d}
                      fill="none"
                      stroke={isBreak ? "var(--border-strong)" : "var(--primary)"}
                      strokeWidth={2}
                      strokeDasharray={isBreak ? "6 4" : undefined}
                      strokeOpacity={isBreak ? 0.85 : 0.75}
                    />
                  );
                })}
                <path
                  d={
                    buildWireGeometry(
                      lastSlotPos.x + NODE_W,
                      lastSlotPos.y + PORT_Y,
                      outputPos.x,
                      outputPos.y + PORT_Y,
                    ).d
                  }
                  fill="none"
                  stroke="var(--primary)"
                  strokeWidth={2}
                  strokeOpacity={0.85}
                />
              </>
            ) : (
              <path
                d={
                  buildWireGeometry(
                    rootPos.x + ROOT_W,
                    rootPos.y + PORT_Y,
                    outputPos.x,
                    outputPos.y + PORT_Y,
                  ).d
                }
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
            const { midX, midY } = buildWireGeometry(
              p1.x + NODE_W,
              p1.y + PORT_Y,
              p2.x,
              p2.y + PORT_Y,
            );
            const isBreak = toSlot.flow_mode === "scene_break";
            return (
              <button
                key={`edge-btn-${toSlot.id}`}
                type="button"
                title={
                  isBreak
                    ? "Đang cắt cảnh - Bấm để nối End-Frame"
                    : "Đang nối End-Frame - Bấm để cắt cảnh"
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
            className="flex flex-col gap-2 rounded-[12px] border border-primary/50 bg-card p-3 shadow-sm"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-6 -right-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-primary"
            />
            <div className="flex min-h-6 items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">Đầu vào</span>
              <AppBadge
                size="sm"
                variant="outline"
                label={`${timeline.aspect} · ${(timeline.resolution ?? "1080p").toUpperCase()}`}
              />
            </div>
            {rootSummaryText && (
              <p className="m-0 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                {rootSummaryText}
              </p>
            )}
            <FlowIngredientPicker
              compact
              ingredients={ingredients}
              selectedIds={selectedIngredientIds}
              projectId={project?.id}
              backendInfo={backendInfo}
              onChange={onChangeIngredientIds}
              onCreateIngredient={onCreateIngredient ? () => onCreateIngredient() : undefined}
              onOpenIngredients={onOpenIngredients}
            />
            <div className="flex items-center gap-1">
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
                title="Xem Instructions"
                onClick={() => {
                  setDraftFlowInstructions(project?.flow_instructions ?? "");
                  setInstructionsOpen(true);
                }}
                className="ui-transition inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] border border-border bg-secondary text-muted-foreground hover:bg-secondary-hover hover:text-foreground"
              >
                <FileText className="size-3.5" />
              </button>
            </div>
            {!chatDockOpen && onOpenChatDock && (
              <AppButton
                size="sm"
                variant="outline"
                iconLeft={<Sparkles className="size-3" />}
                onClick={onOpenChatDock}
              >
                Nhập ý tưởng
              </AppButton>
            )}
          </article>

          {/* Scene Nodes */}
          {slots.map((slot) => renderSlotCard(slot, true))}

          {/* Output Stitcher Node */}
          <article
            style={{ position: "absolute", left: outputPos.x, top: outputPos.y, width: OUT_W }}
            className="flex flex-col gap-2 rounded-[12px] border border-border-strong bg-card p-3 shadow-sm"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-6 -left-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-border-strong"
            />
            <div className="flex min-h-6 items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">Xuất bản</span>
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
            {(thumbnailSrc || onUploadThumbnail) && (
              <div className="flex flex-col gap-1.5">
                {onUploadThumbnail && (
                  <input
                    ref={thumbInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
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
                disabled={
                  timeline.v1_clips.length === 0 &&
                  !slots.some((s) => Boolean(s.selected_file) || (s.matched_files?.length ?? 0) > 0)
                }
                iconLeft={<Film className="size-3.5" />}
                onClick={onExportFinal}
              >
                Xuất MP4
              </AppButton>
            </div>
            {timeline.last_task_id && onDownloadExportZip && (
              <AppButton
                size="sm"
                variant="secondary"
                fullWidth
                loading={downloadingZip}
                iconLeft={<Download className="size-3.5" />}
                onClick={onDownloadExportZip}
              >
                Tải xuống
              </AppButton>
            )}
            {slots.length === 0 && timeline.v1_clips.length > 0 && (
              <AppButton size="sm" variant="secondary" fullWidth onClick={onOpenNle}>
                Bàn cắt NLE ({timeline.v1_clips.length} clip)
              </AppButton>
            )}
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
          {slots.length > 0 && onBatchUploadFiles && (
            <label
              title="Chọn nhiều video trong Downloads (tự xếp cũ -> mới vào S01..SN)"
              className={[
                "ui-transition inline-flex h-8 items-center justify-center gap-1.5 rounded-[8px] border border-border bg-secondary px-3 text-xs font-medium text-secondary-foreground hover:bg-secondary-hover has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                batchUploadStatus ? "pointer-events-none opacity-60" : "cursor-pointer",
              ].join(" ")}
            >
              {batchUploadStatus ? (
                <Loader2 className="size-3.5 animate-spin text-primary" />
              ) : (
                <Upload className="size-3.5" />
              )}
              <span>{batchUploadStatus ? `Đang nạp ${batchUploadStatus}` : "Nạp loạt clip"}</span>
              <input
                type="file"
                multiple
                disabled={Boolean(batchUploadStatus)}
                accept="video/*,image/*"
                className="sr-only"
                onChange={(e) => {
                  const picked = e.target.files ? Array.from(e.target.files) : [];
                  e.target.value = "";
                  if (picked.length > 0) void onBatchUploadFiles(picked);
                }}
              />
            </label>
          )}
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
      </section>

      {/* Mobile Stacked Vertical Node Pipeline */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 md:hidden">
        <div className="flex items-center justify-between gap-2 rounded-[10px] border border-border bg-card p-3">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-foreground">
              Sơ đồ {slots.length} Scene Node
            </div>
            <div className="text-[11px] text-muted-foreground">
              {matchedCount}/{slots.length} sẵn sàng · ~{totalSec.toFixed(1)}s
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {slots.length > 0 && onBatchUploadFiles && (
              <label
                title="Chọn nhiều video trong Downloads (tự xếp cũ -> mới vào S01..SN)"
                className={[
                  "ui-transition inline-flex h-8 items-center justify-center gap-1 rounded-[8px] border border-border bg-secondary px-2.5 text-xs font-medium text-secondary-foreground hover:bg-secondary-hover",
                  batchUploadStatus ? "pointer-events-none opacity-60" : "cursor-pointer",
                ].join(" ")}
              >
                {batchUploadStatus ? (
                  <Loader2 className="size-3.5 animate-spin text-primary" />
                ) : (
                  <Upload className="size-3.5" />
                )}
                <span>{batchUploadStatus || "Nạp loạt"}</span>
                <input
                  type="file"
                  multiple
                  disabled={Boolean(batchUploadStatus)}
                  accept="video/*,image/*"
                  className="sr-only"
                  onChange={(e) => {
                    const picked = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = "";
                    if (picked.length > 0) void onBatchUploadFiles(picked);
                  }}
                />
              </label>
            )}
            <AppButton
              size="sm"
              variant="secondary"
              iconLeft={<Plus className="size-3.5" />}
              onClick={() => void handleAddSceneNode()}
            >
              Thêm cảnh
            </AppButton>
          </div>
        </div>

        {slots.map((slot) => renderSlotCard(slot, false))}

        {slots.length === 0 && (
          <div className="flex flex-col items-center gap-2.5 rounded-[12px] border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            <span>Chưa có cảnh nào</span>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {onOpenChatDock && (
                <AppButton
                  size="sm"
                  variant="primary"
                  iconLeft={<Sparkles className="size-3.5" />}
                  onClick={onOpenChatDock}
                >
                  Nhập ý tưởng
                </AppButton>
              )}
              {timeline.v1_clips.length > 0 && (
                <AppButton size="sm" variant="outline" onClick={onOpenNle}>
                  Bàn cắt NLE ({timeline.v1_clips.length} clip)
                </AppButton>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Right Scene Node Inspector Drawer */}
      {selectedSlot && (
        <>
          <div
            aria-hidden="true"
            onClick={() => setSelectedSlotIdx(null)}
            className="fixed inset-0 z-40 bg-black/60 backdrop-blur-[1px] xl:hidden"
          />
          <aside
            aria-label={`Chi tiết cảnh S${String(selectedSlot.slot_index).padStart(2, "0")}`}
            className="fixed inset-y-0 right-0 z-50 flex w-full max-w-full flex-col border-l border-border bg-card pb-[env(safe-area-inset-bottom)] shadow-lg sm:w-96 md:absolute md:w-80 md:pb-0 xl:static xl:z-auto xl:shadow-none"
          >
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3 md:h-10">
              <span className="text-xs font-semibold text-foreground">
                Cảnh S{String(selectedSlot.slot_index).padStart(2, "0")}
              </span>
              <button
                type="button"
                aria-label="Đóng chi tiết cảnh"
                onClick={() => setSelectedSlotIdx(null)}
                className="inline-flex size-9 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground md:size-6"
              >
                <X className="size-4 md:size-3.5" />
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-3 text-xs">
              <label className="flex flex-col gap-1">
                <span className="font-medium text-foreground">Tiêu đề</span>
                <input
                  type="text"
                  name="slot-title"
                  autoComplete="off"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className="h-10 rounded-[8px] border border-input bg-input-bg px-2.5 text-base text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:h-8 md:text-xs"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-medium text-foreground">Lời thoại</span>
                <textarea
                  rows={3}
                  name="slot-voiceover"
                  autoComplete="off"
                  value={editVo}
                  onChange={(e) => setEditVo(e.target.value)}
                  className="rounded-[8px] border border-input bg-input-bg p-2 text-base text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:text-xs"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-medium text-foreground">Prompt video</span>
                <textarea
                  rows={5}
                  name="slot-prompt"
                  autoComplete="off"
                  value={editPrompt}
                  onChange={(e) => setEditPrompt(e.target.value)}
                  className="rounded-[8px] border border-input bg-input-bg p-2 font-mono text-base leading-relaxed text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:text-[11px]"
                />
              </label>

              {(ingredients.length > 0 || Boolean(onCreateIngredient)) && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">Nguyên liệu</span>
                    {editTags.length > 3 && (
                      <AppBadge size="sm" variant="warning" label="Tối đa 3 @tag/cảnh" />
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {ingredients.map((ing) => {
                      const active = editTags.includes(ing.tag);
                      return (
                        <button
                          key={ing.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            setEditTags((cur) =>
                              cur.includes(ing.tag)
                                ? cur.filter((t) => t !== ing.tag)
                                : [...cur, ing.tag],
                            )
                          }
                          className={[
                            "ui-transition inline-flex min-h-8 items-center gap-1 rounded-full border px-2.5 py-1 text-xs md:min-h-0 md:px-2 md:py-0.5 md:text-[11px]",
                            active
                              ? "border-primary bg-accent-soft font-semibold text-accent-fg"
                              : "border-border bg-muted text-muted-foreground hover:text-foreground",
                          ].join(" ")}
                        >
                          {active && <Check className="size-2.5" />}
                          <span>@{ing.tag}</span>
                        </button>
                      );
                    })}
                    {onCreateIngredient && (
                      <button
                        type="button"
                        onClick={() =>
                          onCreateIngredient((saved) => {
                            setEditTags((cur) =>
                              cur.includes(saved.tag) ? cur : [...cur, saved.tag],
                            );
                          })
                        }
                        className="ui-transition inline-flex min-h-8 items-center gap-1 rounded-full border border-dashed border-border-strong bg-muted/60 px-2.5 py-1 text-xs font-medium text-foreground hover:border-primary hover:bg-secondary md:min-h-0 md:px-2 md:py-0.5 md:text-[11px]"
                      >
                        <Plus className="size-2.5" />
                        <span>Thêm</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              <label className="flex flex-col gap-1">
                <span className="font-medium text-foreground">Nối cảnh</span>
                <select
                  name="slot-flow-mode"
                  value={editFlowMode}
                  onChange={(e) => setEditFlowMode(e.target.value as FlowMode)}
                  className="h-10 rounded-[8px] border border-input bg-input-bg px-2 text-base text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:h-8 md:text-xs"
                >
                  <option value="ingredients">Theo nguyên liệu</option>
                  <option value="frame_relay">Nối End-Frame</option>
                  <option value="scene_break">Cắt cảnh</option>
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-medium text-foreground">Góc máy</span>
                <input
                  type="text"
                  name="slot-camera-motion"
                  autoComplete="off"
                  value={editCamera}
                  onChange={(e) => setEditCamera(e.target.value)}
                  className="h-10 rounded-[8px] border border-input bg-input-bg px-2.5 text-base text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:h-8 md:text-xs"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-medium text-foreground">Tốc độ phát</span>
                <input
                  type="number"
                  name="slot-target-speed"
                  step="0.1"
                  min="0.25"
                  max="4"
                  placeholder="Tự động"
                  value={editTargetSpeed}
                  onChange={(e) => setEditTargetSpeed(e.target.value)}
                  className="h-10 rounded-[8px] border border-input bg-input-bg px-2.5 text-base text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:h-8 md:text-xs"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-medium text-foreground">Khung đầu (0%)</span>
                <select
                  name="slot-start-asset"
                  value={editStartAssetId}
                  onChange={(e) => setEditStartAssetId(e.target.value)}
                  className="h-10 rounded-[8px] border border-input bg-input-bg px-2 text-base text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:h-8 md:text-xs"
                >
                  <option value="">Tự động</option>
                  {visualAssetOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-medium text-foreground">Khung cuối (100%)</span>
                <select
                  name="slot-end-asset"
                  value={editEndAssetId}
                  onChange={(e) => setEditEndAssetId(e.target.value)}
                  className="h-10 rounded-[8px] border border-input bg-input-bg px-2 text-base text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:h-8 md:text-xs"
                >
                  <option value="">Không dùng</option>
                  {visualAssetOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
                <AppButton
                  size="sm"
                  variant="danger"
                  iconLeft={<Trash2 className="size-3.5" />}
                  onClick={() => {
                    if (!confirmDeleteSlot) {
                      setConfirmDeleteSlot(true);
                      return;
                    }
                    setConfirmDeleteSlot(false);
                    void handleDeleteSelectedSlot();
                  }}
                >
                  {confirmDeleteSlot ? "Xác nhận xóa" : "Xóa"}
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
        </>
      )}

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
            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold text-foreground">Luật bổ sung</span>
              <textarea
                rows={3}
                name="flow-custom-instructions"
                autoComplete="off"
                placeholder="Camera rules, negative rules, continuity constraints…"
                value={draftFlowInstructions}
                onChange={(e) => setDraftFlowInstructions(e.target.value)}
                className="ui-transition w-full rounded-[8px] border border-input bg-input-bg p-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
              />
            </label>
          )}

          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-foreground">Bản Instructions đầy đủ</span>
            <textarea
              rows={9}
              readOnly
              name="flow-compiled-instructions"
              value={modalPreviewInstructions}
              className="ui-transition w-full rounded-[8px] border border-border bg-muted/60 p-2.5 font-mono text-[11px] leading-relaxed text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
            />
          </label>
        </div>
      </AppDialog>
    </div>
  );
}

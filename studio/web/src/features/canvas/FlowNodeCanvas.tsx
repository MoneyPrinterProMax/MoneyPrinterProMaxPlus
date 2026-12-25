import {
  Check,
  Copy,
  Download,
  FileText,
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
import { AppInput } from "../../components/ui/AppInput";
import { AppTextarea } from "../../components/ui/AppTextarea";
import {
  type FlowExecutionMode,
  type FlowGeneratorId,
  type FlowMode,
  formatUsd,
  type IngredientAsset,
  type SlotPanelMotion,
  type StageAction,
  type StageEmotion,
  type StageLine,
  type StageOutfit,
  type StageProp,
  type StageSfx,
  type StudioIngredient,
  type StudioProject,
  type TimelineFlowSlot,
  type TimelineSequence,
} from "../../shared/api";
import { type BackendInfo, downloadMediaFile, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { formatCostUsageLabel } from "./CostLedgerDialog";
import {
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
  slotUploadProgress?: Record<number, number>;
  onOpenMusePrompt?: () => void;
  onOpenScriptImport?: () => void;
  onCreateIngredient?: (onCreated?: (ing: StudioIngredient) => void) => void;
  onPatchSlots: (nextSlots: TimelineFlowSlot[]) => Promise<void>;
  onUploadSlotFile: (slotIndex: number, file: File) => Promise<void>;
  onGenerateSlot: (slotIndex: number) => Promise<void>;
  onCancelGeneration: () => Promise<void>;
  onSwapTake: (slotIndex: number, filename: string) => Promise<void>;
}

const NODE_W = 284;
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
    x: 32 + col * 356,
    y: 36 + row * rowStep,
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

const PANEL_MOTION_OPTIONS: ReadonlyArray<{ value: SlotPanelMotion; label: string }> = [
  { value: "", label: "Mặc định" },
  { value: "auto", label: "Tự xoay 2.5D" },
  { value: "zoom_in", label: "Phóng vào" },
  { value: "zoom_out", label: "Thu ra" },
  { value: "pan_up", label: "Lia lên" },
  { value: "pan_down", label: "Lia xuống" },
  { value: "pan_left", label: "Lia trái" },
  { value: "pan_right", label: "Lia phải" },
  { value: "shake", label: "Rung chấn" },
  { value: "none", label: "Tĩnh" },
];

const PANEL_MOTION_LABEL = new Map<string, string>(
  PANEL_MOTION_OPTIONS.map((o) => [o.value, o.label]),
);

const STAGE_OUTFIT_OPTIONS: ReadonlyArray<{ value: StageOutfit; label: string }> = [
  { value: "default", label: "Đồ mặc định" },
  { value: "suit_male", label: "Vest nam" },
  { value: "casual_male", label: "Áo thun nam" },
  { value: "dress_female", label: "Váy nữ" },
  { value: "gown_luxury", label: "Đầm dạ hội" },
  { value: "office_female", label: "Công sở nữ" },
  { value: "matriarch", label: "Phu nhân" },
  { value: "guard_doctor", label: "Blouse / Vệ sĩ" },
  { value: "delivery_apron", label: "Tạp dề / Shipper" },
  { value: "ancient_robe", label: "Áo cổ trang" },
  { value: "prison_stripes", label: "Áo tù nhân" },
];

const STAGE_PROP_OPTIONS: ReadonlyArray<{ value: StageProp; label: string }> = [
  { value: "none", label: "Không đạo cụ" },
  { value: "tea_cup", label: "Chén trà / rượu" },
  { value: "contract", label: "Đơn / hợp đồng" },
  { value: "black_card", label: "Thẻ đen VIP" },
  { value: "cash_stack", label: "Xấp tiền / sổ" },
  { value: "phone", label: "Điện thoại" },
  { value: "mic", label: "Micro họp báo" },
  { value: "crown", label: "Vương miện" },
  { value: "bandage", label: "Băng quấn đầu" },
];

function resolveSlotMotionLabel(slot: TimelineFlowSlot, v1Motion?: string): string {
  const pm = (slot.panel_motion ?? "").trim().toLowerCase();
  if (pm && PANEL_MOTION_LABEL.has(pm)) {
    return PANEL_MOTION_LABEL.get(pm) ?? "Phóng vào";
  }
  const compiled = (v1Motion ?? "").trim().toLowerCase();
  if (compiled && PANEL_MOTION_LABEL.has(compiled)) {
    return PANEL_MOTION_LABEL.get(compiled) ?? "Phóng vào";
  }
  return "Phóng vào";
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
  slotUploadProgress,
  onOpenMusePrompt,
  onOpenScriptImport,
  onCreateIngredient,
  onPatchSlots,
  onUploadSlotFile,
  onGenerateSlot,
  onCancelGeneration,
  onSwapTake,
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
  const [editPanelMotion, setEditPanelMotion] = useState<SlotPanelMotion>("");
  const [editTargetSpeed, setEditTargetSpeed] = useState("");
  const [editStartAssetId, setEditStartAssetId] = useState("");
  const [editEndAssetId, setEditEndAssetId] = useState("");
  const [editTags, setEditTags] = useState<string[]>([]);
  const [editStageRows, setEditStageRows] = useState<Array<StageLine & { _uid: string }>>([]);
  const [savingInspector, setSavingInspector] = useState(false);
  const [confirmDeleteSlot, setConfirmDeleteSlot] = useState(false);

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

  const seededSlotKeyRef = useRef("");
  const prevTimelineIdRef = useRef(timeline.id);
  useEffect(() => {
    if (prevTimelineIdRef.current !== timeline.id) {
      prevTimelineIdRef.current = timeline.id;
      seededSlotKeyRef.current = "";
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
    if (!selectedSlot) {
      seededSlotKeyRef.current = "";
      return;
    }
    const seedKey = `${timeline.id}:${selectedSlot.slot_index}`;
    if (seededSlotKeyRef.current === seedKey) return;
    seededSlotKeyRef.current = seedKey;
    setEditTitle(selectedSlot.title_vi);
    setEditVo(selectedSlot.voiceover_vi);
    setEditPrompt(selectedSlot.veo_prompt_en);
    setEditFlowMode(selectedSlot.flow_mode);
    setEditCamera(selectedSlot.camera_motion);
    setEditPanelMotion((selectedSlot.panel_motion as SlotPanelMotion | undefined) ?? "");
    setEditTargetSpeed(
      selectedSlot.target_speed != null && selectedSlot.target_speed > 0
        ? String(selectedSlot.target_speed)
        : "",
    );
    setEditStartAssetId(selectedSlot.start_asset_id ?? "");
    setEditEndAssetId(selectedSlot.end_asset_id ?? "");
    setEditTags(selectedSlot.ingredient_tags ?? []);
    setEditStageRows(
      (selectedSlot.stage_lines ?? []).map((ln, idx) => ({
        ...ln,
        outfit: ln.outfit ?? "default",
        prop: ln.prop ?? "none",
        _uid: `seed-${timeline.id}-${selectedSlot.slot_index}-${idx}-${ln.speaker}`,
      })),
    );
  }, [selectedSlot, timeline.id]);

  const isLegacyRootOffset = useMemo(
    () =>
      slots.length > 0 &&
      slots.every(
        (s) =>
          typeof s.node_x === "number" &&
          s.node_x === 348 + ((Math.max(1, s.slot_index) - 1) % 3) * 376,
      ),
    [slots],
  );

  function getPos(slot: TimelineFlowSlot): { x: number; y: number } {
    const dragged = dragPositions[slot.slot_index];
    if (dragged) return dragged;
    if (!isLegacyRootOffset && typeof slot.node_x === "number" && typeof slot.node_y === "number") {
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
      const cleanedStageLines: StageLine[] = editStageRows
        .map(({ _uid: _unused, ...line }) => line)
        .filter((ln) => ln.text.trim() || ln.sfx !== "none");
      const fallbackVo =
        editVo.trim() ||
        cleanedStageLines
          .map((ln) => ln.text.trim())
          .filter(Boolean)
          .join(" ");
      await onPatchSlots(
        slots.map((s) =>
          s.slot_index === selectedSlot.slot_index
            ? {
                ...s,
                title_vi: editTitle.trim() || s.title_vi,
                voiceover_vi: fallbackVo,
                veo_prompt_en: editPrompt.trim(),
                flow_mode: editFlowMode,
                camera_motion: editCamera.trim() || s.camera_motion,
                panel_motion: editPanelMotion,
                target_speed: nextTargetSpeed,
                start_asset_id: editStartAssetId,
                end_asset_id: editEndAssetId,
                ingredient_tags: editTags,
                stage_lines: cleanedStageLines,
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

  let maxNodeRight = NODE_W + 32;
  let maxNodeBottom = 0;
  for (const s of slots) {
    const p = getPos(s);
    if (p.x + NODE_W > maxNodeRight) maxNodeRight = p.x + NODE_W;
    if (p.y > maxNodeBottom) maxNodeBottom = p.y;
  }
  const canvasW = Math.max(1800, maxNodeRight + 400);
  const canvasH = Math.max(1600, maxNodeBottom + 600);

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

  function renderSlotCard(slot: TimelineFlowSlot, positioned: boolean) {
    const isFirstSlot = slots[0]?.slot_index === slot.slot_index;
    const isLastSlot = slots[slots.length - 1]?.slot_index === slot.slot_index;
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
    const compiledV1 = timeline.v1_clips.find(
      (c) => slot.selected_file && c.filename === slot.selected_file,
    );
    const motionBadgeLabel = isImageClip ? resolveSlotMotionLabel(slot, compiledV1?.motion) : "";
    const allTakes = Array.from(new Set([...slot.matched_files, ...slot.alternate_takes]));
    const costByFile = new Map(
      (slot.generation_runs ?? []).map((r) => [r.filename, r.cost_usd] as const),
    );
    const slotCost = slot.cost_usd ?? 0;
    const runCount = slot.generation_runs?.length ?? 0;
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
            {!isFirstSlot && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-6 -left-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-border-strong"
              />
            )}
            {!isLastSlot && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-6 -right-1.5 size-3 -translate-y-1/2 rounded-full border-2 border-card bg-primary"
              />
            )}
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
            {(slot.stage_lines?.length ?? 0) > 0 && (
              <span className="rounded-[5px] bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
                {slot.stage_lines?.length} thoại
              </span>
            )}
            {slotCost > 0 && (
              <span
                title="Chi phí AI"
                className="rounded-[5px] bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-semibold text-foreground tabular-nums"
              >
                {formatUsd(slotCost)}
                {runCount > 1 ? ` · ${runCount} lần` : ""}
              </span>
            )}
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
              <>
                <img
                  src={videoSrc}
                  alt={slot.title_vi}
                  loading="lazy"
                  className="h-full w-full object-contain"
                />
                {motionBadgeLabel && (
                  <span className="absolute top-2 left-2 rounded-[5px] bg-black/75 px-1.5 py-0.5 text-[10px] font-medium text-white">
                    {motionBadgeLabel}
                  </span>
                )}
              </>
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
                  title="Tải ảnh khung đầu tham chiếu"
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
              className="h-[var(--ctrl-sm-h)] w-full rounded-ctrl-sm border border-input bg-input-bg px-2 text-meta text-foreground focus:outline-none"
            >
              {allTakes.map((fname, idx) => {
                const takeCost = costByFile.get(fname) ?? 0;
                return (
                  <option key={fname} value={fname}>
                    Take {idx + 1}: {fname}
                    {takeCost > 0 ? ` (${formatUsd(takeCost)})` : ""}
                  </option>
                );
              })}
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

          {/* Scene Nodes */}
          {slots.map((slot) => renderSlotCard(slot, true))}
        </div>

        {slots.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
            <div className="pointer-events-auto flex flex-col items-center gap-3 rounded-[12px] border border-dashed border-border bg-card/90 px-6 py-5 text-center">
              <span className="text-xs text-muted-foreground">Chưa có cảnh nào</span>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <AppButton
                  size="sm"
                  variant="primary"
                  iconLeft={<Plus className="size-3.5" />}
                  onClick={() => void handleAddSceneNode()}
                >
                  Thêm cảnh
                </AppButton>
                {(generatorId === "muse2api_video" || generatorId === "muse2api_image") &&
                  onOpenMusePrompt && (
                    <AppButton
                      size="sm"
                      variant="outline"
                      iconLeft={<Sparkles className="size-3.5" />}
                      onClick={onOpenMusePrompt}
                    >
                      Prompt Muse
                    </AppButton>
                  )}
                {generatorId === "puppet_2d" && onOpenScriptImport && (
                  <AppButton
                    size="sm"
                    variant="outline"
                    iconLeft={<FileText className="size-3.5" />}
                    onClick={onOpenScriptImport}
                  >
                    Nhập kịch bản
                  </AppButton>
                )}
              </div>
            </div>
          </div>
        )}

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
          {(generatorId === "muse2api_video" || generatorId === "muse2api_image") &&
            onOpenMusePrompt && (
              <AppButton
                size="sm"
                variant="outline"
                iconLeft={<Sparkles className="size-3.5" />}
                onClick={onOpenMusePrompt}
              >
                Prompt Muse
              </AppButton>
            )}
          {generatorId === "puppet_2d" && onOpenScriptImport && (
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<FileText className="size-3.5" />}
              onClick={onOpenScriptImport}
            >
              Nhập kịch bản
            </AppButton>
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
        </div>
      </section>

      {/* Mobile Stacked Vertical Node Pipeline */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 md:hidden">
        <div className="flex items-center justify-between gap-2 rounded-[10px] border border-border bg-card p-3">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-foreground">
              Sơ đồ {slots.length} Scene Node
            </div>
            <div className="text-[11px] text-muted-foreground tabular-nums">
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
          <div className="flex flex-col items-center gap-2.5 rounded-[12px] border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            <span>Chưa có cảnh nào</span>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <AppButton
                size="sm"
                variant="primary"
                iconLeft={<Plus className="size-3.5" />}
                onClick={() => void handleAddSceneNode()}
              >
                Thêm cảnh
              </AppButton>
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
            className="fixed inset-y-0 right-0 z-50 flex w-full max-w-full flex-col border-l border-border bg-card pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-lg md:absolute md:w-80 md:pt-0 md:pb-0 xl:static xl:z-auto xl:shadow-none"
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

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-3">
              <AppInput
                name="slot-title"
                label="Tiêu đề"
                value={editTitle}
                onChange={setEditTitle}
              />

              <AppTextarea
                name="slot-voiceover"
                label="Lời thoại"
                rows={3}
                value={editVo}
                onChange={setEditVo}
              />

              {(generatorId === "puppet_2d" || editStageRows.length > 0) && (
                <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-muted/40 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-label font-medium text-muted-foreground">
                      Thoại phân vai ({editStageRows.length})
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setEditStageRows((prev) => [
                          ...prev,
                          {
                            _uid: `row-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                            speaker: editTags[0] ?? "narrator",
                            emotion: "neutral",
                            action: "idle",
                            vfx: "none",
                            sfx: "none",
                            camera: "focus_speaker",
                            outfit: "default",
                            prop: "none",
                            text: "",
                          },
                        ])
                      }
                      className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-secondary"
                    >
                      <Plus className="size-3" />
                      <span>Thêm thoại</span>
                    </button>
                  </div>
                  <div className="flex max-h-60 flex-col gap-2 overflow-y-auto">
                    {editStageRows.map((line, lIdx) => (
                      <div
                        key={line._uid}
                        className="flex flex-col gap-1.5 rounded-[6px] border border-border bg-card p-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <select
                            aria-label={`Vai nói dòng ${lIdx + 1}`}
                            value={line.speaker}
                            onChange={(e) =>
                              setEditStageRows((prev) =>
                                prev.map((it) =>
                                  it._uid === line._uid ? { ...it, speaker: e.target.value } : it,
                                ),
                              )
                            }
                            className="h-7 min-w-0 flex-1 rounded border border-input bg-input-bg px-1.5 text-[11px] text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                          >
                            <option value="narrator">Dẫn chuyện</option>
                            {ingredients
                              .filter((i) => i.kind === "character")
                              .map((i) => (
                                <option key={i.id} value={i.tag}>
                                  @{i.tag}
                                </option>
                              ))}
                          </select>
                          <button
                            type="button"
                            aria-label={`Xóa dòng thoại ${lIdx + 1}`}
                            onClick={() =>
                              setEditStageRows((prev) => prev.filter((it) => it._uid !== line._uid))
                            }
                            className="inline-flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-destructive-soft hover:text-destructive-fg focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                          >
                            <Trash2 className="size-3" />
                          </button>
                        </div>
                        <div className="grid grid-cols-3 gap-1">
                          <select
                            aria-label={`Biểu cảm dòng ${lIdx + 1}`}
                            value={line.emotion}
                            onChange={(e) =>
                              setEditStageRows((prev) =>
                                prev.map((it) =>
                                  it._uid === line._uid
                                    ? { ...it, emotion: e.target.value as StageEmotion }
                                    : it,
                                ),
                              )
                            }
                            className="h-7 rounded border border-input bg-input-bg px-1 text-[10px] text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                          >
                            <option value="neutral">Bình thường</option>
                            <option value="angry">Tức giận</option>
                            <option value="smirk">Nhếch mép</option>
                            <option value="cry">Khóc</option>
                            <option value="shock">Kinh ngạc</option>
                            <option value="happy">Vui vẻ</option>
                            <option value="kneel">Quỳ gối</option>
                          </select>
                          <select
                            aria-label={`Hành động dòng ${lIdx + 1}`}
                            value={line.action}
                            onChange={(e) =>
                              setEditStageRows((prev) =>
                                prev.map((it) =>
                                  it._uid === line._uid
                                    ? { ...it, action: e.target.value as StageAction }
                                    : it,
                                ),
                              )
                            }
                            className="h-7 rounded border border-input bg-input-bg px-1 text-[10px] text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                          >
                            <option value="idle">Đứng yên</option>
                            <option value="enter_left">Vào từ trái</option>
                            <option value="enter_right">Vào từ phải</option>
                            <option value="point">Chỉ tay</option>
                            <option value="step_forward">Bước tới</option>
                            <option value="step_back">Lùi lại</option>
                            <option value="jump_angry">Nhảy giận</option>
                            <option value="tremble">Run rẩy</option>
                            <option value="slap_strike">Vung tay tát</option>
                            <option value="fall_knees">Quỳ xuống</option>
                          </select>
                          <select
                            aria-label={`SFX dòng ${lIdx + 1}`}
                            value={line.sfx}
                            onChange={(e) =>
                              setEditStageRows((prev) =>
                                prev.map((it) =>
                                  it._uid === line._uid
                                    ? { ...it, sfx: e.target.value as StageSfx }
                                    : it,
                                ),
                              )
                            }
                            className="h-7 rounded border border-input bg-input-bg px-1 text-[10px] text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                          >
                            <option value="none">Không tiếng</option>
                            <option value="slap">Tiếng tát</option>
                            <option value="table_slam">Đập bàn</option>
                            <option value="glass_shatter">Vỡ kính</option>
                            <option value="boom_sting">Tiếng bùm</option>
                            <option value="thunder">Sấm chớp</option>
                            <option value="phone_ring">Chuông đt</option>
                            <option value="crowd_gasp">Ồ lên</option>
                            <option value="footsteps">Bước chân</option>
                          </select>
                        </div>
                        <div className="grid grid-cols-2 gap-1">
                          <select
                            aria-label={`Trang phục dòng ${lIdx + 1}`}
                            value={line.outfit ?? "default"}
                            onChange={(e) =>
                              setEditStageRows((prev) =>
                                prev.map((it) =>
                                  it._uid === line._uid
                                    ? { ...it, outfit: e.target.value as StageOutfit }
                                    : it,
                                ),
                              )
                            }
                            className="h-7 rounded border border-input bg-input-bg px-1 text-[10px] text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                          >
                            {STAGE_OUTFIT_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                          <select
                            aria-label={`Đạo cụ dòng ${lIdx + 1}`}
                            value={line.prop ?? "none"}
                            onChange={(e) =>
                              setEditStageRows((prev) =>
                                prev.map((it) =>
                                  it._uid === line._uid
                                    ? { ...it, prop: e.target.value as StageProp }
                                    : it,
                                ),
                              )
                            }
                            className="h-7 rounded border border-input bg-input-bg px-1 text-[10px] text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                          >
                            {STAGE_PROP_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                            {ingredients
                              .filter((i) => i.kind === "product")
                              .map((i) => (
                                <option key={i.id} value={i.tag}>
                                  @{i.tag}
                                </option>
                              ))}
                          </select>
                        </div>
                        <textarea
                          rows={2}
                          value={line.text}
                          placeholder="Nội dung câu thoại…"
                          onChange={(e) =>
                            setEditStageRows((prev) =>
                              prev.map((it) =>
                                it._uid === line._uid ? { ...it, text: e.target.value } : it,
                              ),
                            )
                          }
                          className="w-full rounded border border-input bg-input-bg px-1.5 py-1 text-[11px] text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <AppTextarea
                name="slot-prompt"
                label="Prompt video"
                rows={5}
                value={editPrompt}
                onChange={setEditPrompt}
                textareaClassName="font-mono"
              />

              {(ingredients.length > 0 || Boolean(onCreateIngredient)) && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-label font-medium text-muted-foreground">
                      Nguyên liệu
                    </span>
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

              <label className="flex flex-col gap-[var(--sp-label)]">
                <span className="text-label font-medium text-muted-foreground">Nối cảnh</span>
                <select
                  name="slot-flow-mode"
                  value={editFlowMode}
                  onChange={(e) => setEditFlowMode(e.target.value as FlowMode)}
                  className="ui-transition h-[var(--ctrl-md-h)] rounded-ctrl border border-input bg-input-bg px-2 text-field text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                >
                  <option value="ingredients">Theo nguyên liệu</option>
                  <option value="frame_relay">Nối End-Frame</option>
                  <option value="scene_break">Cắt cảnh</option>
                </select>
              </label>

              <AppInput
                name="slot-camera-motion"
                label="Góc máy"
                value={editCamera}
                onChange={setEditCamera}
              />

              <label className="flex flex-col gap-[var(--sp-label)]">
                <span className="text-label font-medium text-muted-foreground">Hiệu ứng ảnh</span>
                <select
                  name="slot-panel-motion"
                  value={editPanelMotion}
                  onChange={(e) => setEditPanelMotion(e.target.value as SlotPanelMotion)}
                  className="ui-transition h-[var(--ctrl-md-h)] rounded-ctrl border border-input bg-input-bg px-2 text-field text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                >
                  {PANEL_MOTION_OPTIONS.map((opt) => (
                    <option key={opt.value || "_default"} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <AppInput
                type="number"
                name="slot-target-speed"
                label="Tốc độ phát"
                step={0.1}
                min={0.25}
                max={4}
                placeholder="Tự động"
                value={editTargetSpeed}
                onChange={setEditTargetSpeed}
              />

              <label className="flex flex-col gap-[var(--sp-label)]">
                <span className="text-label font-medium text-muted-foreground">Khung đầu (0%)</span>
                <select
                  name="slot-start-asset"
                  value={editStartAssetId}
                  onChange={(e) => setEditStartAssetId(e.target.value)}
                  className="ui-transition h-[var(--ctrl-md-h)] rounded-ctrl border border-input bg-input-bg px-2 text-field text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                >
                  <option value="">Tự động</option>
                  {visualAssetOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-[var(--sp-label)]">
                <span className="text-label font-medium text-muted-foreground">
                  Khung cuối (100%)
                </span>
                <select
                  name="slot-end-asset"
                  value={editEndAssetId}
                  onChange={(e) => setEditEndAssetId(e.target.value)}
                  className="ui-transition h-[var(--ctrl-md-h)] rounded-ctrl border border-input bg-input-bg px-2 text-field text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                >
                  <option value="">Không dùng</option>
                  {visualAssetOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              {(selectedSlot.generation_runs?.length ?? 0) > 0 && (
                <div className="flex flex-col gap-1.5 rounded-[8px] border border-border bg-muted/40 p-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-foreground">Lịch sử chi phí</span>
                    <span className="font-mono font-semibold text-foreground tabular-nums">
                      {formatUsd(selectedSlot.cost_usd)}
                    </span>
                  </div>
                  {(selectedSlot.regen_cost_usd ?? 0) > 0 && (
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      Đang dùng {formatUsd(selectedSlot.active_take_cost_usd)} · Gen lại{" "}
                      {formatUsd(selectedSlot.regen_cost_usd)}
                    </span>
                  )}
                  <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto pt-0.5">
                    {(selectedSlot.generation_runs ?? []).map((run) => (
                      <div
                        key={run.id}
                        className="flex items-center justify-between gap-2 rounded-[6px] border border-border bg-card px-2 py-1 text-[11px]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1">
                            <span className="truncate font-mono text-foreground">
                              {run.filename || run.generator_id}
                            </span>
                            <AppBadge
                              size="sm"
                              variant={run.is_active_take ? "success" : "neutral"}
                              label={run.is_active_take ? "Đang dùng" : "Gen lại"}
                            />
                          </div>
                          <span className="block truncate text-[10px] text-muted-foreground tabular-nums">
                            {formatCostUsageLabel(run)}
                          </span>
                        </div>
                        <span className="shrink-0 font-mono font-semibold text-foreground tabular-nums">
                          {formatUsd(run.cost_usd)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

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
    </div>
  );
}

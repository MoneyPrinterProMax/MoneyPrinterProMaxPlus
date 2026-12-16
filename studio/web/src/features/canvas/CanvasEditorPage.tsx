import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  Download,
  Eye,
  Film,
  PanelLeft,
  PanelRight,
  Pencil,
  Play,
  Plus,
  Settings,
  Share2,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  type CatalogsResponse,
  cancelFlowGeneration,
  concatTimelineCloud,
  createTimeline,
  deleteTimeline,
  type FlowExecutionMode,
  type FlowGeneratorId,
  type FlowGeneratorInfo,
  fetchMediaLibrary,
  fetchTimeline,
  fetchTimelines,
  generateFlowStoryboard,
  harmonizeTimeline,
  type MediaLibraryItem,
  patchTimeline,
  renderTimeline,
  type StudioIngredient,
  type StudioProject,
  sendFlowDirectorChat,
  startFlowGeneration,
  swapFlowSlotTake,
  syncFlowInbox,
  synthesizeTimelineBeats,
  type TimelineA1Clip,
  type TimelineA2Clip,
  type TimelineAspect,
  type TimelineFlowSlot,
  type TimelineRenderTarget,
  type TimelineResolution,
  type TimelineSequence,
  type TimelineSubtitleItem,
  type TimelineV1Clip,
  type TimelineV2Clip,
  uploadFlowInboxFiles,
  uploadTimelineThumbnail,
} from "../../shared/api";
import {
  type BackendInfo,
  downloadTaskExportZip,
  getBackendInfo,
  resolveMediaSrc,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { PublishVideoDialog } from "../tasks/dialog/PublishVideoDialog";
import { CanvasBinPanel } from "./CanvasBinPanel";
import { CanvasInspectorPanel } from "./CanvasInspectorPanel";
import { FlowChatDock } from "./FlowChatDock";
import { FlowFullPreviewDialog } from "./FlowFullPreviewDialog";
import { FlowManualDeck } from "./FlowManualDeck";
import { FlowNodeCanvas } from "./FlowNodeCanvas";
import { planBatchSlotUploads } from "./flowInstructions";
import { MultiTrackTimeline, type NleTool } from "./MultiTrackTimeline";
import { StageCanvasPanel } from "./StageCanvasPanel";
import {
  type CanvasSelection,
  makeClipId,
  type NleTrackName,
  pushUndoHistory,
  recalcTimelineDurations,
  splitOverlayOrAudioClip,
  splitSubtitleAtSec,
  splitV1ClipAtTimelineSec,
} from "./timelineOps";

interface CanvasEditorPageProps {
  serverId: string;
  activeProject: StudioProject | null;
  ingredients: StudioIngredient[];
  catalogs?: CatalogsResponse;
  generators?: FlowGeneratorInfo[];
  requestedTimelineId?: string;
  onSelectTimeline?: (timelineId: string) => void;
  onBackToVideos?: () => void;
  onEditProject?: () => void;
  onCreateIngredient?: (onCreated?: (saved: StudioIngredient) => void) => void;
  onOpenIngredients?: () => void;
  onOpenSocialSettings?: () => void;
}

type MobilePane = "stage" | "bin" | "inspector";
type MobileFlowPane = "nodes" | "chat";
type CanvasWorkspaceMode = "deck" | "flow" | "nle";

function slotStatusSignature(slots?: TimelineFlowSlot[]): string {
  return (slots ?? [])
    .map((s) => `${s.slot_index}:${s.status}:${s.status_note}:${s.selected_file}`)
    .join("|");
}

function buildTimelinePersistPayload(seq: TimelineSequence) {
  return {
    name: seq.name,
    aspect: seq.aspect,
    resolution: seq.resolution,
    flow_generator: seq.flow_generator,
    flow_execution_mode: seq.flow_execution_mode,
    flow_ingredient_ids: seq.flow_ingredient_ids ?? undefined,
    strict_continuity: seq.strict_continuity,
    auto_duck_bgm: seq.auto_duck_bgm,
    subtitle_style: seq.subtitle_style,
    track_muted: seq.track_muted,
    v1_clips: seq.v1_clips,
    v2_clips: seq.v2_clips,
    t1_items: seq.t1_items,
    a1_clips: seq.a1_clips,
    a2_clips: seq.a2_clips,
  };
}

export function CanvasEditorPage({
  serverId,
  activeProject,
  ingredients,
  catalogs,
  generators = [],
  requestedTimelineId = "",
  onSelectTimeline,
  onBackToVideos,
  onEditProject,
  onCreateIngredient,
  onOpenIngredients,
  onOpenSocialSettings,
}: CanvasEditorPageProps) {
  const queryClient = useQueryClient();
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [activeTimelineId, setActiveTimelineId] = useState("");
  const [draft, setDraft] = useState<TimelineSequence | null>(null);
  const [history, setHistory] = useState<TimelineSequence[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [activeTool, setActiveTool] = useState<NleTool>("select");
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [zoomPxPerSec, setZoomPxPerSec] = useState(40);
  const [selection, setSelection] = useState<CanvasSelection>(null);
  const [seamViewMode, setSeamViewMode] = useState(false);
  const [workspaceMode, setWorkspaceMode] = useState<CanvasWorkspaceMode>("flow");
  const [chatDockOpen, setChatDockOpen] = useState(true);
  const [mobileFlowPane, setMobileFlowPane] = useState<MobileFlowPane>("nodes");
  const [mobilePane, setMobilePane] = useState<MobilePane>("stage");
  const [leftDockOpen, setLeftDockOpen] = useState(true);
  const [rightDockOpen, setRightDockOpen] = useState(true);
  const [timelineHeight, setTimelineHeight] = useState(256);
  const [rendering, setRendering] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const [slotUploadProgress, setSlotUploadProgress] = useState<Record<number, number>>({});
  const [batchUploadStatus, setBatchUploadStatus] = useState("");
  const [fullPreviewOpen, setFullPreviewOpen] = useState(false);
  const [harmonizing, setHarmonizing] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [autoBuilding, setAutoBuilding] = useState(false);
  const [previewVideoUrl, setPreviewVideoUrl] = useState<string | null>(null);
  const [previewThumbUrl, setPreviewThumbUrl] = useState<string | null>(null);
  const [uploadingThumb, setUploadingThumb] = useState(false);
  const [lastRenderedTaskId, setLastRenderedTaskId] = useState<string | null>(null);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [confirmDeleteVideo, setConfirmDeleteVideo] = useState(false);
  const [editingVideoName, setEditingVideoName] = useState(false);
  const [videoNameDraft, setVideoNameDraft] = useState("");
  const [savingVideoName, setSavingVideoName] = useState(false);

  const saveTimerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const editVersionRef = useRef(0);
  const inflightPersistRef = useRef<Promise<void> | null>(null);
  const videoNameInputRef = useRef<HTMLInputElement | null>(null);
  const lastRemoteUpdatedAtRef = useRef<number>(0);
  const seededMobilePaneTimelineRef = useRef<string>("");
  const resizeDragRef = useRef<{ startY: number; origH: number } | null>(null);
  const draftRef = useRef<TimelineSequence | null>(null);
  draftRef.current = draft;

  useEffect(() => {
    void getBackendInfo().then(setBackendInfo);
    return () => {
      document.body.classList.remove("select-none");
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        const pending = draftRef.current;
        if (pending && dirtyRef.current) {
          dirtyRef.current = false;
          void patchTimeline(pending.id, buildTimelinePersistPayload(pending)).catch(() => {});
        }
      }
    };
  }, []);

  useEffect(() => {
    if (!editingVideoName) return;
    videoNameInputRef.current?.focus();
    videoNameInputRef.current?.select();
  }, [editingVideoName]);

  useEffect(() => {
    if (!confirmDeleteVideo) return;
    const timer = window.setTimeout(() => setConfirmDeleteVideo(false), 4_000);
    function onDocPointerDown(e: PointerEvent) {
      if (!(e.target as HTMLElement | null)?.closest("[data-confirm-video-delete]")) {
        setConfirmDeleteVideo(false);
      }
    }
    document.addEventListener("pointerdown", onDocPointerDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", onDocPointerDown);
    };
  }, [confirmDeleteVideo]);

  const timelinesQuery = useQuery({
    queryKey: ["studio-timelines", serverId, activeProject?.id ?? ""],
    queryFn: () => fetchTimelines(activeProject?.id ?? ""),
  });

  const mediaQuery = useQuery({
    queryKey: ["media-library", serverId],
    queryFn: fetchMediaLibrary,
  });

  const timelines = timelinesQuery.data?.timelines ?? [];

  useEffect(() => {
    if (requestedTimelineId) {
      setActiveTimelineId(requestedTimelineId);
      return;
    }
    if (timelines.length > 0 && !timelines.some((t) => t.id === activeTimelineId)) {
      setActiveTimelineId(timelines[0]?.id ?? "");
    }
  }, [requestedTimelineId, timelines, activeTimelineId]);

  const timelineQuery = useQuery({
    queryKey: ["studio-timeline", serverId, activeTimelineId],
    queryFn: () => fetchTimeline(activeTimelineId, true),
    enabled: Boolean(activeTimelineId),
    refetchInterval: (query) => {
      const querySlots = query.state.data?.timeline.flow_slots ?? [];
      const curDraft = draftRef.current;
      const draftSlots = curDraft?.id === activeTimelineId ? (curDraft.flow_slots ?? []) : [];
      return querySlots.some((s) => s.status === "generating") ||
        draftSlots.some((s) => s.status === "generating")
        ? 2_000
        : false;
    },
  });

  useEffect(() => {
    const remote = timelineQuery.data?.timeline;
    if (!remote) return;
    const isSameTimeline = draft?.id === remote.id;
    const isDirty =
      dirtyRef.current || saveTimerRef.current !== null || inflightPersistRef.current !== null;
    const statusChanged =
      slotStatusSignature(draft?.flow_slots) !== slotStatusSignature(remote.flow_slots);
    const thumbChanged =
      draft?.thumbnail_url !== remote.thumbnail_url ||
      draft?.custom_thumbnail_updated_at !== remote.custom_thumbnail_updated_at ||
      draft?.exported_thumbnail_url !== remote.exported_thumbnail_url;
    if (isSameTimeline && isDirty) {
      if (statusChanged || thumbChanged) {
        const remoteByIdx = new Map((remote.flow_slots ?? []).map((s) => [s.slot_index, s]));
        setDraft((cur) => {
          if (!cur || cur.id !== remote.id) return cur;
          return {
            ...cur,
            custom_thumbnail_filename: remote.custom_thumbnail_filename,
            custom_thumbnail_updated_at: remote.custom_thumbnail_updated_at,
            exported_thumbnail_filename: remote.exported_thumbnail_filename,
            exported_thumbnail_url: remote.exported_thumbnail_url,
            thumbnail_url: remote.thumbnail_url,
            flow_slots: statusChanged
              ? (cur.flow_slots ?? []).map((slot) => {
                  const rs = remoteByIdx.get(slot.slot_index);
                  if (!rs) return slot;
                  return {
                    ...slot,
                    status: rs.status,
                    status_note: rs.status_note,
                    matched_files: rs.matched_files,
                    selected_file: rs.selected_file,
                    alternate_takes: rs.alternate_takes,
                    matched_duration_sec: rs.matched_duration_sec,
                    end_frame_url: rs.end_frame_url,
                    prev_end_frame_url: rs.prev_end_frame_url,
                    video_url: rs.video_url,
                    audio_url: rs.audio_url,
                  };
                })
              : cur.flow_slots,
          };
        });
      }
      return;
    }
    if (
      !isSameTimeline ||
      remote.updated_at !== lastRemoteUpdatedAtRef.current ||
      statusChanged ||
      thumbChanged
    ) {
      if (!isSameTimeline) {
        setEditingVideoName(false);
        dirtyRef.current = false;
        editVersionRef.current = 0;
        setHistory([remote]);
        setHistoryIndex(0);
      }
      lastRemoteUpdatedAtRef.current = remote.updated_at;
      setDraft(remote);
      if (seededMobilePaneTimelineRef.current !== remote.id) {
        seededMobilePaneTimelineRef.current = remote.id;
        if ((remote.flow_slots?.length ?? 0) === 0 && remote.v1_clips.length === 0) {
          setMobileFlowPane("chat");
        }
        setWorkspaceMode("flow");
      }
    }
  }, [
    timelineQuery.data,
    draft?.id,
    draft?.flow_slots,
    draft?.thumbnail_url,
    draft?.custom_thumbnail_updated_at,
    draft?.exported_thumbnail_url,
  ]);

  // Playback loop
  useEffect(() => {
    if (!isPlaying || !draft) return;
    let rafId = 0;
    let prevTs = performance.now();
    const maxDur = Math.max(0.5, draft.total_duration);

    const step = (now: number) => {
      const dt = (now - prevTs) / 1000;
      prevTs = now;
      setCurrentTimeSec((prev) => {
        const next = prev + dt;
        if (next >= maxDur) {
          setIsPlaying(false);
          return 0;
        }
        return Number(next.toFixed(3));
      });
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, draft?.total_duration, draft]);

  const runPersistSequence = useCallback(
    (seq: TimelineSequence, version: number): Promise<void> => {
      const prev = inflightPersistRef.current ?? Promise.resolve();
      const promise = prev
        .catch(() => {})
        .then(() => patchTimeline(seq.id, buildTimelinePersistPayload(seq)))
        .then((res) => {
          lastRemoteUpdatedAtRef.current = res.timeline.updated_at;
          if (draftRef.current?.id === seq.id && editVersionRef.current === version) {
            dirtyRef.current = false;
            const byId = new Map(res.timeline.v1_clips.map((c) => [c.id, c]));
            setDraft((cur) => {
              if (!cur || cur.id !== res.timeline.id) return cur;
              return {
                ...cur,
                continuity: res.timeline.continuity,
                v1_clips: cur.v1_clips.map((c) => {
                  const synced = byId.get(c.id);
                  return synced
                    ? {
                        ...c,
                        first_frame_url: synced.first_frame_url,
                        last_frame_url: synced.last_frame_url,
                      }
                    : c;
                }),
              };
            });
          }
          void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
        })
        .catch(() => {})
        .finally(() => {
          if (inflightPersistRef.current === promise) {
            inflightPersistRef.current = null;
          }
        });
      inflightPersistRef.current = promise;
      return promise;
    },
    [queryClient],
  );

  const schedulePersist = useCallback(
    (nextSeq: TimelineSequence) => {
      dirtyRef.current = true;
      editVersionRef.current += 1;
      const version = editVersionRef.current;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void runPersistSequence(nextSeq, version);
      }, 450);
    },
    [runPersistSequence],
  );

  const flushPendingPersist = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      const latest = draftRef.current;
      if (latest && dirtyRef.current) {
        await runPersistSequence(latest, editVersionRef.current);
      }
    } else if (dirtyRef.current && draftRef.current && !inflightPersistRef.current) {
      await runPersistSequence(draftRef.current, editVersionRef.current);
    }
    if (inflightPersistRef.current) {
      await inflightPersistRef.current;
    }
  }, [runPersistSequence]);

  const commitDraft = useCallback(
    (updater: (prev: TimelineSequence) => TimelineSequence, recordUndo = true) => {
      setDraft((prev) => {
        if (!prev) return prev;
        const next = recalcTimelineDurations(updater(prev));
        if (recordUndo) {
          setHistory((h) => {
            const sliced = h.slice(0, historyIndex + 1);
            const pushed = pushUndoHistory(sliced, next, 30);
            setHistoryIndex(pushed.index);
            return pushed.stack;
          });
        }
        schedulePersist(next);
        return next;
      });
    },
    [historyIndex, schedulePersist],
  );

  const handleUndo = useCallback(() => {
    if (historyIndex <= 0) return;
    const prev = history[historyIndex - 1];
    if (!prev) return;
    setHistoryIndex(historyIndex - 1);
    setDraft(prev);
    schedulePersist(prev);
  }, [history, historyIndex, schedulePersist]);

  const handleRedo = useCallback(() => {
    if (historyIndex >= history.length - 1) return;
    const next = history[historyIndex + 1];
    if (!next) return;
    setHistoryIndex(historyIndex + 1);
    setDraft(next);
    schedulePersist(next);
  }, [history, historyIndex, schedulePersist]);

  const handleRazorSplit = useCallback(
    (track: NleTrackName, clipId: string, atSec: number) => {
      commitDraft((prev) => {
        if (track === "v1") {
          return { ...prev, v1_clips: splitV1ClipAtTimelineSec(prev.v1_clips, clipId, atSec) };
        }
        if (track === "v2") {
          return {
            ...prev,
            v2_clips: splitOverlayOrAudioClip(prev.v2_clips, clipId, atSec, "v2"),
          };
        }
        if (track === "t1") {
          return { ...prev, t1_items: splitSubtitleAtSec(prev.t1_items, clipId, atSec) };
        }
        if (track === "a1") {
          return {
            ...prev,
            a1_clips: splitOverlayOrAudioClip(prev.a1_clips, clipId, atSec, "a1"),
          };
        }
        return prev;
      });
    },
    [commitDraft],
  );

  const handleDeleteSelected = useCallback(() => {
    if (!selection || selection.kind === "seam") return;
    commitDraft((prev) => {
      if (selection.kind === "v1") {
        return { ...prev, v1_clips: prev.v1_clips.filter((c) => c.id !== selection.id) };
      }
      if (selection.kind === "v2") {
        return { ...prev, v2_clips: prev.v2_clips.filter((c) => c.id !== selection.id) };
      }
      if (selection.kind === "t1") {
        return { ...prev, t1_items: prev.t1_items.filter((c) => c.id !== selection.id) };
      }
      if (selection.kind === "a1") {
        return { ...prev, a1_clips: prev.a1_clips.filter((c) => c.id !== selection.id) };
      }
      return { ...prev, a2_clips: prev.a2_clips.filter((c) => c.id !== selection.id) };
    });
    setSelection(null);
  }, [selection, commitDraft]);

  // NLE Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        setIsPlaying((p) => !p);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedo();
      } else if (e.key.toLowerCase() === "s") {
        if (selection && selection.kind !== "seam" && selection.kind !== "a2") {
          handleRazorSplit(selection.kind, selection.id, currentTimeSec);
        } else {
          setActiveTool((t) => (t === "razor" ? "select" : "razor"));
        }
      } else if (e.key.toLowerCase() === "v") {
        setActiveTool("select");
      } else if (e.key === "Delete" || e.key === "Backspace") {
        handleDeleteSelected();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selection, currentTimeSec, handleUndo, handleRedo, handleRazorSplit, handleDeleteSelected]);

  async function handleCreateNewTimeline() {
    try {
      const res = await createTimeline({
        project_id: activeProject?.id ?? "default",
        name: `${activeProject?.name ?? "Studio"} · Cut ${timelines.length + 1}`,
      });
      await timelinesQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      setActiveTimelineId(res.timeline.id);
      setDraft(res.timeline);
      setEditingVideoName(false);
      onSelectTimeline?.(res.timeline.id);
      toast.success("Đã tạo video mới");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo video");
    }
  }

  async function handleDeleteTimeline(id: string) {
    try {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      const remaining = timelines.filter((t) => t.id !== id);
      const nextId = remaining[0]?.id ?? "";
      if (nextId) {
        onSelectTimeline?.(nextId);
      } else {
        onBackToVideos?.();
      }
      setDraft(null);
      setEditingVideoName(false);
      setActiveTimelineId(nextId);
      queryClient.removeQueries({ queryKey: ["studio-timeline", serverId, id] });
      await deleteTimeline(id);
      await timelinesQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      toast.success("Đã xóa video");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa video");
    }
  }

  async function handleSaveVideoName() {
    if (!draft || savingVideoName) return;
    const trimmed = videoNameDraft.trim().slice(0, 80);
    if (!trimmed) {
      toast.error("Vui lòng nhập tên video");
      return;
    }
    if (trimmed === draft.name) {
      setEditingVideoName(false);
      return;
    }
    setSavingVideoName(true);
    const hadPendingSave = saveTimerRef.current !== null;
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const latestDraft = draftRef.current ?? draft;
    const patchPayload = hadPendingSave
      ? { ...buildTimelinePersistPayload(latestDraft), name: trimmed }
      : { name: trimmed };
    try {
      const res = await patchTimeline(draft.id, patchPayload);
      lastRemoteUpdatedAtRef.current = res.timeline.updated_at;
      setDraft((cur) => (cur && cur.id === draft.id ? { ...cur, name: res.timeline.name } : cur));
      await Promise.all([
        timelinesQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["studio-timelines"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] }),
      ]);
      setEditingVideoName(false);
      toast.success("Đã đổi tên video");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi tên video");
    } finally {
      setSavingVideoName(false);
    }
  }

  async function handleChangeResolution(nextResolution: TimelineResolution) {
    const target = draftRef.current ?? draft;
    if (!target) return;
    const prevResolution = target.resolution;
    if (prevResolution === nextResolution) return;
    const hadPendingSave = saveTimerRef.current !== null;
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setDraft((cur) => (cur && cur.id === target.id ? { ...cur, resolution: nextResolution } : cur));
    const patchPayload = hadPendingSave
      ? { ...buildTimelinePersistPayload(target), resolution: nextResolution }
      : { resolution: nextResolution };
    try {
      const res = await patchTimeline(target.id, patchPayload);
      lastRemoteUpdatedAtRef.current = res.timeline.updated_at;
      setDraft((cur) =>
        cur && cur.id === target.id ? { ...cur, resolution: res.timeline.resolution } : cur,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["studio-timelines"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-timeline", serverId, target.id] }),
      ]);
      toast.success(`Đã đổi độ phân giải sang ${nextResolution.toUpperCase()}`);
    } catch (err) {
      setDraft((cur) =>
        cur && cur.id === target.id ? { ...cur, resolution: prevResolution } : cur,
      );
      toast.error(err instanceof Error ? err.message : "Không thể đổi độ phân giải");
    }
  }

  function handleAddIngredientToTrack(ing: StudioIngredient, track: "v1" | "v2") {
    const primaryAsset = ing.reference_assets.find((a) => a.is_primary) ?? ing.reference_assets[0];
    const isFootage = ing.kind === "footage" && ing.local_material_files.length > 0;
    const isImg = !isFootage;
    commitDraft((prev) => {
      if (track === "v1") {
        const prevClip = prev.v1_clips[prev.v1_clips.length - 1];
        const nextClip: TimelineV1Clip = {
          id: makeClipId("v1"),
          label: ing.name,
          source_type: "ingredient",
          filename: ing.local_material_files[0] ?? "",
          ingredient_id: ing.id,
          asset_id: primaryAsset?.id ?? "",
          task_id: "",
          media_kind: isImg ? "image" : "video",
          is_image: isImg,
          natural_duration: isImg ? 300 : 5,
          trim_start: 0,
          trim_end: 4.5,
          speed: 1,
          volume: isImg ? 0 : 1,
          fit_mode: "cover",
          motion: isImg ? "zoom_in" : "none",
          transition_in: prev.v1_clips.length > 0 ? "xfade" : "none",
          transition_duration: 0.35,
          anchor_ingredient_id: ing.id,
          linked_prev_end_frame: prevClip ? prevClip.anchor_ingredient_id === ing.id : false,
          intentional_scene_break: false,
          auto_color_match: false,
          color_adjust: { brightness: 0, contrast: 1, red_shift: 0, blue_shift: 0 },
          prompt: ing.anchor_prompt,
          beat_text: "",
          first_frame_url: "",
          last_frame_url: "",
        };
        return { ...prev, v1_clips: [...prev.v1_clips, nextClip] };
      }
      const overlay: TimelineV2Clip = {
        id: makeClipId("v2"),
        label: ing.name,
        source_type: "ingredient",
        filename: ing.local_material_files[0] ?? "",
        ingredient_id: ing.id,
        asset_id: primaryAsset?.id ?? "",
        task_id: "",
        is_image: isImg,
        start_sec: Number(currentTimeSec.toFixed(2)),
        duration: 3.5,
        trim_start: 0,
        x_pct: 72,
        y_pct: 22,
        width_pct: 32,
        opacity: 1,
      };
      return { ...prev, v2_clips: [...prev.v2_clips, overlay] };
    });
  }

  function handleAddMediaToTrack(item: MediaLibraryItem, track: "v1" | "v2" | "a2") {
    commitDraft((prev) => {
      if (track === "v1") {
        const dur = item.is_image ? 4.5 : Math.max(0.5, item.duration);
        const nextClip: TimelineV1Clip = {
          id: makeClipId("v1"),
          label: item.name,
          source_type: "local_material",
          filename: item.file,
          ingredient_id: "",
          asset_id: "",
          task_id: "",
          media_kind: item.media_kind,
          is_image: Boolean(item.is_image),
          natural_duration: item.duration,
          trim_start: 0,
          trim_end: Number(dur.toFixed(2)),
          speed: 1,
          volume: item.is_image ? 0 : 1,
          fit_mode: "cover",
          motion: item.is_image ? "zoom_in" : "none",
          transition_in: prev.v1_clips.length > 0 ? "xfade" : "none",
          transition_duration: 0.35,
          anchor_ingredient_id: "",
          linked_prev_end_frame: false,
          intentional_scene_break: false,
          auto_color_match: false,
          color_adjust: { brightness: 0, contrast: 1, red_shift: 0, blue_shift: 0 },
          prompt: "",
          beat_text: "",
          first_frame_url: "",
          last_frame_url: "",
        };
        return { ...prev, v1_clips: [...prev.v1_clips, nextClip] };
      }
      if (track === "v2") {
        const overlay: TimelineV2Clip = {
          id: makeClipId("v2"),
          label: item.name,
          source_type: "local_material",
          filename: item.file,
          ingredient_id: "",
          asset_id: "",
          task_id: "",
          is_image: Boolean(item.is_image),
          start_sec: Number(currentTimeSec.toFixed(2)),
          duration: item.is_image ? 3.5 : Math.min(8, Math.max(0.5, item.duration)),
          trim_start: 0,
          x_pct: 72,
          y_pct: 22,
          width_pct: 32,
          opacity: 1,
        };
        return { ...prev, v2_clips: [...prev.v2_clips, overlay] };
      }
      const bgm: TimelineA2Clip = {
        id: makeClipId("a2"),
        label: item.name,
        source_type: "bgm",
        filename: item.file,
        start_sec: 0,
        duration: item.duration || 30,
        trim_start: 0,
        volume: 0.18,
        fade_in: 0.6,
        fade_out: 1.2,
        loop: true,
      };
      return { ...prev, a2_clips: [...prev.a2_clips, bgm] };
    });
  }

  async function handleAutoBuildFromScript(script: string, voiceName: string) {
    if (!draft) return;
    setAutoBuilding(true);
    try {
      const sentences = script
        .split(/(?<=[.!?\n])\s+|\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (sentences.length === 0) return;
      let cursor = 0;
      const newA1: TimelineA1Clip[] = [];
      const newT1: TimelineSubtitleItem[] = [];
      for (let i = 0; i < sentences.length; i += 1) {
        const text = sentences[i] ?? "";
        const estDur = Number(
          Math.max(2.2, Math.min(12, text.split(/\s+/).length * 0.42)).toFixed(2),
        );
        const linkedV1 = draft.v1_clips[i];
        const a1Id = makeClipId("a1");
        newA1.push({
          id: a1Id,
          label: `Thoại ${i + 1}`,
          text,
          voice_name: voiceName,
          voice_rate: 1.0,
          source_type: "timeline_media",
          filename: "",
          start_sec: Number(cursor.toFixed(2)),
          duration: estDur,
          trim_start: 0,
          trim_end: estDur,
          volume: 1.0,
          linked_v1_id: linkedV1?.id ?? "",
        });
        newT1.push({
          id: makeClipId("t1"),
          text,
          start_sec: Number(cursor.toFixed(2)),
          end_sec: Number((cursor + estDur).toFixed(2)),
          linked_a1_id: a1Id,
          linked_v1_id: linkedV1?.id ?? "",
        });
        cursor += estDur;
      }
      const patched = await patchTimeline(draft.id, {
        a1_clips: newA1,
        t1_items: newT1,
      });
      const voiced = await synthesizeTimelineBeats(patched.timeline.id, {
        voice_name: voiceName,
        sync_v1_duration: true,
        sync_t1_subtitle: true,
      });
      lastRemoteUpdatedAtRef.current = voiced.timeline.updated_at;
      setDraft(voiced.timeline);
      toast.success("Đã dàn kịch bản và tổng hợp giọng đọc");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể dàn cảnh tự động");
    } finally {
      setAutoBuilding(false);
    }
  }

  async function handleQuickPatchMeta(
    patch: Partial<{
      flow_generator: FlowGeneratorId;
      flow_execution_mode: FlowExecutionMode;
      aspect: TimelineAspect;
    }>,
  ) {
    const target = draftRef.current ?? draft;
    if (!target) return;
    await flushPendingPersist();
    const prevSnapshot = {
      flow_generator: target.flow_generator,
      flow_execution_mode: target.flow_execution_mode,
      aspect: target.aspect,
    };
    setDraft((cur) => (cur && cur.id === target.id ? { ...cur, ...patch } : cur));
    try {
      const res = await patchTimeline(target.id, patch);
      lastRemoteUpdatedAtRef.current = res.timeline.updated_at;
      setDraft((cur) =>
        cur && cur.id === target.id
          ? {
              ...cur,
              flow_generator: res.timeline.flow_generator,
              flow_execution_mode: res.timeline.flow_execution_mode,
              aspect: res.timeline.aspect,
            }
          : cur,
      );
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
    } catch (err) {
      setDraft((cur) => (cur && cur.id === target.id ? { ...cur, ...prevSnapshot } : cur));
      toast.error(err instanceof Error ? err.message : "Không thể cập nhật cấu hình video");
    }
  }

  async function handleHarmonizeAll() {
    if (!draft) return;
    setHarmonizing(true);
    try {
      await flushPendingPersist();
      const res = await harmonizeTimeline(draft.id);
      lastRemoteUpdatedAtRef.current = res.timeline.updated_at;
      setDraft(res.timeline);
      toast.success(`Đã làm mượt điểm nối (${res.continuity.overall_score}/100)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể cân bằng điểm nối");
    } finally {
      setHarmonizing(false);
    }
  }

  async function handleSynthesizeBeats(beatIds?: string[]) {
    if (!draft) return;
    setSynthesizing(true);
    try {
      await flushPendingPersist();
      const res = await synthesizeTimelineBeats(draft.id, {
        beat_ids: beatIds,
        sync_v1_duration: true,
        sync_t1_subtitle: true,
      });
      lastRemoteUpdatedAtRef.current = res.timeline.updated_at;
      setDraft(res.timeline);
      toast.success("Đã tổng hợp giọng đọc phân cảnh");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo giọng đọc");
    } finally {
      setSynthesizing(false);
    }
  }

  async function handleRender(quality: "preview" | "final", target: TimelineRenderTarget = "auto") {
    if (!draft) return;
    setRendering(true);
    try {
      await flushPendingPersist();
      let renderTarget = draftRef.current ?? draft;
      if (renderTarget.v1_clips.length === 0 && (renderTarget.flow_slots?.length ?? 0) > 0) {
        const synced = await syncFlowInbox(renderTarget.id, {
          pace_mode: "smart_fit",
          auto_harmonize: true,
        });
        renderTarget = synced.timeline;
        lastRemoteUpdatedAtRef.current = synced.timeline.updated_at;
        setDraft(synced.timeline);
      }
      if (target === "windows_worker") {
        await renderTimeline(renderTarget.id, {
          quality,
          render_target: "windows_worker",
          wait: false,
        });
        void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-worker-status"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
        toast.success("Đã đẩy lệnh sang Worker Windows");
        return;
      }
      const res = await renderTimeline(renderTarget.id, {
        quality,
        render_target: target,
        wait: true,
      });
      const refreshed = await fetchTimeline(renderTarget.id, true);
      lastRemoteUpdatedAtRef.current = refreshed.timeline.updated_at;
      setDraft(refreshed.timeline);
      if (quality === "final") {
        setLastRenderedTaskId(res.task_id);
      }
      void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      toast.success(quality === "preview" ? "Đã xuất bản xem thử" : "Đã xuất video hoàn chỉnh");
      if (backendInfo) {
        const mediaPath =
          quality === "preview"
            ? res.preview_url || `/tasks/${encodeURIComponent(res.task_id)}/final-1.mp4`
            : refreshed.timeline.exported_video_url ||
              `/tasks/${encodeURIComponent(res.task_id)}/final-1.mp4`;
        setPreviewVideoUrl(resolveMediaSrc(mediaPath, backendInfo));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Xuất video thất bại");
    } finally {
      setRendering(false);
    }
  }

  async function handleConcatCloud() {
    if (!draft) return;
    setRendering(true);
    try {
      await flushPendingPersist();
      let renderTarget = draftRef.current ?? draft;
      if (renderTarget.v1_clips.length === 0 && (renderTarget.flow_slots?.length ?? 0) > 0) {
        const synced = await syncFlowInbox(renderTarget.id, {
          pace_mode: "smart_fit",
          auto_harmonize: true,
        });
        renderTarget = synced.timeline;
        lastRemoteUpdatedAtRef.current = synced.timeline.updated_at;
        setDraft(synced.timeline);
      }
      const res = await concatTimelineCloud(renderTarget.id, true);
      const refreshed = await fetchTimeline(renderTarget.id, true);
      lastRemoteUpdatedAtRef.current = refreshed.timeline.updated_at;
      setDraft(refreshed.timeline);
      setLastRenderedTaskId(res.task_id);
      void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      toast.success("Đã ghép nhanh MP4 trên Cloud");
      if (backendInfo) {
        const mediaPath =
          refreshed.timeline.exported_video_url ||
          `/tasks/${encodeURIComponent(res.task_id)}/final-1.mp4`;
        setPreviewVideoUrl(resolveMediaSrc(mediaPath, backendInfo));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Ghép nhanh Cloud thất bại");
    } finally {
      setRendering(false);
    }
  }

  async function handleDownloadExportZip(taskIdOverride?: string) {
    if (!draft || !backendInfo || downloadingZip) return;
    const targetTaskId = taskIdOverride || lastRenderedTaskId || draft.last_task_id;
    if (!targetTaskId) return;
    setDownloadingZip(true);
    try {
      await downloadTaskExportZip(targetTaskId, draft.name, backendInfo);
      toast.success("Đã tải xuống gói ZIP");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải xuống gói ZIP thất bại");
    } finally {
      setDownloadingZip(false);
    }
  }

  async function handleUploadThumbnail(file: File) {
    if (!draft || uploadingThumb) return;
    setUploadingThumb(true);
    try {
      await flushPendingPersist();
      const res = await uploadTimelineThumbnail(draft.id, file);
      applyRemoteTimeline(res.timeline);
      toast.success("Đã cập nhật ảnh bìa");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải ảnh bìa thất bại");
    } finally {
      setUploadingThumb(false);
    }
  }

  function applyRemoteTimeline(next: TimelineSequence) {
    lastRemoteUpdatedAtRef.current = next.updated_at;
    setDraft(next);
    setHistory([next]);
    setHistoryIndex(0);
    queryClient.setQueryData(["studio-timeline", serverId, next.id], { timeline: next });
    void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
    void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
  }

  async function handleSendFlowChat(message: string, autoSpawn: boolean) {
    if (!draft) return;
    setChatBusy(true);
    try {
      await flushPendingPersist();
      const res = await sendFlowDirectorChat(draft.id, {
        message,
        auto_spawn: autoSpawn,
        auto_synthesize_tts: true,
      });
      applyRemoteTimeline(res.timeline);
      if (res.spawned) {
        toast.success(`Đã sinh ${res.proposed_slots.length} Scene Node lên Canvas`);
        setMobileFlowPane("nodes");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể trao đổi với AI");
    } finally {
      setChatBusy(false);
    }
  }

  async function handleSpawnProposedSlots(ideaSummary: string, slots: TimelineFlowSlot[]) {
    if (!draft) return;
    setChatBusy(true);
    try {
      await flushPendingPersist();
      const hasAnyVo = slots.some((s) => s.voiceover_vi.trim().length > 0);
      const res = await generateFlowStoryboard(draft.id, {
        idea: ideaSummary,
        scene_count: slots.length,
        voice_name: hasAnyVo
          ? String(activeProject?.default_params?.voice_name || "vi-VN-HoaiMyNeural-Female")
          : "",
        ingredient_ids: draft.flow_ingredient_ids ?? activeProject?.pinned_ingredient_ids ?? [],
        slots,
        auto_synthesize_tts: hasAnyVo,
      });
      applyRemoteTimeline(res.timeline);
      toast.success(`Đã sinh ${slots.length} cảnh`);
      setMobileFlowPane("nodes");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể sinh cảnh");
    } finally {
      setChatBusy(false);
    }
  }

  async function handleChangeFlowIngredients(nextIds: string[]) {
    const target = draftRef.current;
    if (!target) return;
    setDraft((prev) => (prev ? { ...prev, flow_ingredient_ids: nextIds } : prev));
    try {
      const patched = await patchTimeline(target.id, { flow_ingredient_ids: nextIds });
      applyRemoteTimeline({
        ...patched.timeline,
        flow_ingredient_ids: patched.timeline.flow_ingredient_ids ?? nextIds,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể cập nhật nguyên liệu");
    }
  }

  function handleCreateAndAttachIngredient(extraCb?: (saved: StudioIngredient) => void) {
    if (!onCreateIngredient) return;
    onCreateIngredient((saved) => {
      const curDraft = draftRef.current;
      if (curDraft) {
        const curIds = curDraft.flow_ingredient_ids ?? activeProject?.pinned_ingredient_ids ?? [];
        if (!curIds.includes(saved.id)) {
          void handleChangeFlowIngredients([...curIds, saved.id]);
        }
      }
      extraCb?.(saved);
    });
  }

  async function handlePatchFlowSlots(nextSlots: TimelineFlowSlot[]) {
    if (!draft) return;
    try {
      await flushPendingPersist();
      const prevByIdx = new Map((draft.flow_slots ?? []).map((s) => [s.slot_index, s]));
      const needsSync = nextSlots.some((s) => {
        const prev = prevByIdx.get(s.slot_index);
        return (
          (prev?.voiceover_vi ?? "") !== s.voiceover_vi ||
          (prev?.target_speed ?? null) !== (s.target_speed ?? null) ||
          prev?.flow_mode !== s.flow_mode
        );
      });
      const patched = await patchTimeline(draft.id, { flow_slots: nextSlots });
      if (needsSync) {
        const hasAnyVo = nextSlots.some((s) => s.voiceover_vi.trim().length > 0);
        const synced = await syncFlowInbox(draft.id, {
          pace_mode: "smart_fit",
          auto_harmonize: true,
          auto_synthesize_tts: hasAnyVo,
        });
        applyRemoteTimeline(synced.timeline);
      } else {
        applyRemoteTimeline(patched.timeline);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể lưu phân cảnh");
    }
  }

  async function handleUploadFlowSlotFile(slotIndex: number, file: File) {
    if (!draft) return;
    setSlotUploadProgress((prev) => ({ ...prev, [slotIndex]: 0 }));
    toast.info(`Đang tải ${file.name} lên S${String(slotIndex).padStart(2, "0")}…`);
    try {
      await flushPendingPersist();
      const res = await uploadFlowInboxFiles(draft.id, [file], true, slotIndex, (pct) => {
        setSlotUploadProgress((prev) => ({ ...prev, [slotIndex]: pct }));
      });
      if (res.timeline) {
        applyRemoteTimeline(res.timeline);
      }
      toast.success(`Đã nạp clip vào Scene S${String(slotIndex).padStart(2, "0")}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải tệp lên Scene thất bại");
    } finally {
      setSlotUploadProgress((prev) => {
        const next = { ...prev };
        delete next[slotIndex];
        return next;
      });
    }
  }

  async function handleBatchUploadFlowFiles(files: File[]) {
    if (!draft) return;
    const pairs = planBatchSlotUploads(files, draft.flow_slots ?? []);
    if (pairs.length === 0) {
      toast.error("Chưa có cảnh nào để gán video");
      return;
    }
    await flushPendingPersist();
    toast.info(`Đang nạp ${pairs.length} clip theo thứ tự cũ -> mới…`);
    let latestTimeline: TimelineSequence | null = null;
    let uploadedCount = 0;
    try {
      for (let i = 0; i < pairs.length; i += 1) {
        const pair = pairs[i];
        if (!pair) continue;
        setBatchUploadStatus(`${i + 1}/${pairs.length}`);
        setSlotUploadProgress((prev) => ({ ...prev, [pair.slotIndex]: 0 }));
        try {
          const isLast = i === pairs.length - 1;
          const res = await uploadFlowInboxFiles(
            draft.id,
            [pair.file],
            isLast,
            pair.slotIndex,
            (pct) => {
              setSlotUploadProgress((prev) => ({ ...prev, [pair.slotIndex]: pct }));
            },
          );
          uploadedCount += 1;
          if (res.timeline) {
            latestTimeline = res.timeline;
          }
        } finally {
          setSlotUploadProgress((prev) => {
            const next = { ...prev };
            delete next[pair.slotIndex];
            return next;
          });
        }
      }
      if (latestTimeline) {
        applyRemoteTimeline(latestTimeline);
      }
      const firstIdx = pairs[0]?.slotIndex ?? 1;
      const lastIdx = pairs[pairs.length - 1]?.slotIndex ?? firstIdx;
      const rangeLabel =
        pairs.length === 1
          ? `S${String(firstIdx).padStart(2, "0")}`
          : `S${String(firstIdx).padStart(2, "0")}..S${String(lastIdx).padStart(2, "0")}`;
      toast.success(`Đã nạp xong ${pairs.length} clip vào ${rangeLabel}`);
    } catch (err) {
      if (latestTimeline) {
        applyRemoteTimeline(latestTimeline);
      } else if (uploadedCount > 0) {
        try {
          const synced = await syncFlowInbox(draft.id, {
            pace_mode: "smart_fit",
            auto_harmonize: true,
          });
          applyRemoteTimeline(synced.timeline);
        } catch {
          // Ignore fallback sync error so original upload error surfaces cleanly.
        }
      }
      toast.error(err instanceof Error ? err.message : "Nạp loạt clip thất bại");
    } finally {
      setBatchUploadStatus("");
    }
  }

  async function handleRunFlowGeneration(slotIndices?: number[]) {
    if (!draft) return;
    const rawGen = draft.flow_generator ?? activeProject?.default_video_generator ?? "manual";
    const activeGen =
      generators.length > 0 && !generators.some((g) => g.id === rawGen) ? "manual" : rawGen;
    const activeExecMode =
      draft.flow_execution_mode ?? activeProject?.default_execution_mode ?? "parallel";
    try {
      await flushPendingPersist();
      const res = await startFlowGeneration(draft.id, {
        generator: activeGen,
        execution_mode: activeExecMode,
        slot_indices: slotIndices,
        force_regenerate: Boolean(slotIndices && slotIndices.length > 0),
        wait: false,
      });
      applyRemoteTimeline(res.timeline);
      toast.success(
        slotIndices?.length
          ? `Đang chạy Scene S${String(slotIndices[0]).padStart(2, "0")}...`
          : `Đang sinh ${res.started_slots.length} Scene (${activeExecMode === "chained" ? "nối End-Frame" : "đồng loạt"})...`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể chạy sinh video");
    }
  }

  async function handleCancelFlowGeneration() {
    if (!draft) return;
    try {
      const res = await cancelFlowGeneration(draft.id);
      applyRemoteTimeline(res.timeline);
      toast.info("Đã dừng sinh cảnh");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể hủy");
    }
  }

  async function handleSwapTake(slotIndex: number, filename: string) {
    if (!draft) return;
    try {
      await flushPendingPersist();
      const res = await swapFlowSlotTake(draft.id, { slot_index: slotIndex, filename });
      applyRemoteTimeline(res.timeline);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi Take");
    }
  }

  const activeSeam = useMemo(() => {
    const seams = draft?.continuity?.seams ?? [];
    if (selection?.kind === "seam") {
      return seams.find((s) => s.seam_id === selection.seamId) ?? seams[0] ?? null;
    }
    return seams[0] ?? null;
  }, [draft?.continuity, selection]);

  if (timelinesQuery.isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center bg-background p-8 text-sm text-muted-foreground">
        Đang tải không gian dựng phim...
      </div>
    );
  }

  if (!draft) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-background p-8 text-center">
        <p className="m-0 text-sm font-medium text-foreground">Chưa mở video nào</p>
        <div className="flex items-center gap-2">
          {onBackToVideos && (
            <AppButton
              variant="outline"
              size="sm"
              iconLeft={<ArrowLeft className="size-3.5" />}
              onClick={onBackToVideos}
            >
              Danh sách Video
            </AppButton>
          )}
          <AppButton
            variant="primary"
            size="sm"
            iconLeft={<Plus className="size-3.5" />}
            onClick={() => void handleCreateNewTimeline()}
          >
            Tạo video mới
          </AppButton>
        </div>
      </div>
    );
  }

  const defaultVoice =
    String(activeProject?.default_params?.voice_name || "") || "vi-VN-HoaiMyNeural-Female";
  const flowSlots = draft.flow_slots ?? [];
  const selectedFlowIngredientIds =
    draft.flow_ingredient_ids ?? activeProject?.pinned_ingredient_ids ?? [];
  const rawGeneratorId: FlowGeneratorId =
    draft.flow_generator ?? activeProject?.default_video_generator ?? "manual";
  const activeGeneratorId: FlowGeneratorId =
    generators.length > 0 && !generators.some((g) => g.id === rawGeneratorId)
      ? "manual"
      : rawGeneratorId;
  const activeExecutionMode: FlowExecutionMode =
    draft.flow_execution_mode ?? activeProject?.default_execution_mode ?? "parallel";
  const generatorInfo = generators.find((g) => g.id === activeGeneratorId);
  const generatorHasKey = activeGeneratorId !== "manual" && Boolean(generatorInfo?.configured);
  const isGeneratingAny = flowSlots.some((s) => s.status === "generating");
  const audit = draft.continuity;
  const strictBlocked = Boolean(draft.strict_continuity && audit && !audit.strict_gate_passed);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {/* Unified Command Bar */}
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border bg-sidebar px-2.5 py-1 whitespace-nowrap md:flex-nowrap md:overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="flex max-w-full flex-wrap items-center gap-1 md:shrink-0 md:flex-nowrap">
          {onBackToVideos && (
            <AppButton
              size="sm"
              variant="ghost"
              aria-label="Danh sách Video"
              title="Danh sách Video"
              iconLeft={<ArrowLeft className="size-3.5" />}
              onClick={() => {
                void flushPendingPersist().finally(() => onBackToVideos());
              }}
            />
          )}

          {workspaceMode === "nle" ? (
            <button
              type="button"
              aria-pressed={leftDockOpen}
              aria-label="Ẩn/hiện kho tư liệu"
              title="Kho tư liệu"
              onClick={() => setLeftDockOpen((v) => !v)}
              className={[
                "ui-transition hidden size-7 items-center justify-center rounded-[7px] border md:inline-flex",
                leftDockOpen
                  ? "border-border bg-secondary text-foreground hover:bg-secondary-hover"
                  : "border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground",
              ].join(" ")}
            >
              <PanelLeft className="size-3.5" />
            </button>
          ) : workspaceMode === "flow" ? (
            <button
              type="button"
              aria-pressed={chatDockOpen}
              aria-label="Ẩn/hiện khung ý tưởng"
              title="Ý tưởng"
              onClick={() => setChatDockOpen((v) => !v)}
              className={[
                "ui-transition hidden size-7 items-center justify-center rounded-[7px] border md:inline-flex",
                chatDockOpen
                  ? "border-border bg-secondary text-foreground hover:bg-secondary-hover"
                  : "border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground",
              ].join(" ")}
            >
              <PanelLeft className="size-3.5" />
            </button>
          ) : null}

          <div className="flex items-center gap-1 md:gap-0.5">
            {editingVideoName ? (
              <form
                className="flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveVideoName();
                }}
              >
                <input
                  ref={videoNameInputRef}
                  type="text"
                  name="canvas-video-title"
                  autoComplete="off"
                  aria-label="Tên video"
                  maxLength={80}
                  disabled={savingVideoName}
                  value={videoNameDraft}
                  onChange={(e) => setVideoNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setEditingVideoName(false);
                    }
                  }}
                  className="h-9 w-36 rounded-[7px] border border-input bg-input-bg px-2 text-base font-medium text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:h-7 md:w-32 md:rounded-[6px] md:text-xs xl:w-44"
                />
                <button
                  type="submit"
                  disabled={savingVideoName}
                  aria-label="Lưu tên video"
                  title="Lưu tên video"
                  className="ui-transition inline-flex size-8 items-center justify-center rounded-[6px] bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-45 md:size-6 md:rounded-[5px]"
                >
                  <Check className="size-3.5" />
                </button>
                <button
                  type="button"
                  disabled={savingVideoName}
                  aria-label="Hủy đổi tên"
                  title="Hủy đổi tên"
                  onClick={() => setEditingVideoName(false)}
                  className="ui-transition inline-flex size-8 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-45 md:size-6 md:rounded-[5px]"
                >
                  <X className="size-3.5" />
                </button>
              </form>
            ) : (
              <>
                <select
                  aria-label="Chọn video"
                  value={draft.id}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setConfirmDeleteVideo(false);
                    setEditingVideoName(false);
                    setSelection(null);
                    void flushPendingPersist().finally(() => {
                      setActiveTimelineId(nextId);
                      onSelectTimeline?.(nextId);
                    });
                  }}
                  className="h-9 max-w-[136px] truncate rounded-[7px] border border-input bg-input-bg px-2 text-base font-medium text-foreground md:h-7 md:max-w-[128px] md:rounded-[6px] md:px-1.5 md:text-xs xl:max-w-[160px]"
                >
                  {timelines.map((tl) => (
                    <option key={tl.id} value={tl.id}>
                      {tl.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label="Đổi tên video"
                  title="Đổi tên video"
                  onClick={() => {
                    setConfirmDeleteVideo(false);
                    setVideoNameDraft(draft.name);
                    setEditingVideoName(true);
                  }}
                  className="ui-transition inline-flex size-8 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground md:size-6 md:rounded-[5px]"
                >
                  <Pencil className="size-3.5" />
                </button>
              </>
            )}
            <button
              type="button"
              aria-label="Tạo video mới"
              title="Tạo video mới"
              onClick={() => void handleCreateNewTimeline()}
              className="ui-transition inline-flex size-8 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground md:size-6 md:rounded-[5px]"
            >
              <Plus className="size-3.5" />
            </button>
            <span data-confirm-video-delete className="inline-flex">
              <button
                type="button"
                aria-label={confirmDeleteVideo ? "Xác nhận xóa video" : "Xóa video"}
                title={confirmDeleteVideo ? "Xác nhận xóa video" : "Xóa video"}
                onClick={() => {
                  if (!confirmDeleteVideo) {
                    setConfirmDeleteVideo(true);
                    return;
                  }
                  setConfirmDeleteVideo(false);
                  void handleDeleteTimeline(draft.id);
                }}
                className={[
                  "ui-transition inline-flex items-center justify-center rounded-[6px] text-xs font-medium md:rounded-[5px]",
                  confirmDeleteVideo
                    ? "h-8 gap-1 bg-destructive px-2 text-[11px] text-destructive-foreground md:h-6"
                    : "size-8 text-muted-foreground hover:bg-destructive-soft hover:text-destructive-fg md:size-6",
                ].join(" ")}
              >
                <Trash2 className="size-3.5" />
                {confirmDeleteVideo && <span>Xác nhận</span>}
              </button>
            </span>
            {activeProject && onEditProject && (
              <button
                type="button"
                aria-label="Cấu hình dự án"
                title={`Dự án: ${activeProject.name}`}
                onClick={onEditProject}
                className="ui-transition inline-flex size-8 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground md:size-6 md:rounded-[5px]"
              >
                <Settings className="size-3.5" />
              </button>
            )}
          </div>

          <span aria-hidden="true" className="hidden h-3.5 w-px bg-border md:block" />

          <AppTabs
            size="sm"
            value={workspaceMode}
            onChange={setWorkspaceMode}
            aria-label="Chế độ dựng phim"
            items={[
              { key: "flow", label: "Node" },
              { key: "deck", label: "Thẻ" },
              { key: "nle", label: "NLE" },
            ]}
          />
        </div>

        <div className="flex max-w-full items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:shrink-0 md:flex-nowrap md:pb-0">
          {(workspaceMode === "flow" || workspaceMode === "deck") && (
            <>
              <select
                aria-label="Nguồn sinh video"
                value={activeGeneratorId}
                onChange={(e) => {
                  const nextGen = e.target.value as FlowGeneratorId;
                  void handleQuickPatchMeta({ flow_generator: nextGen });
                }}
                className="h-9 max-w-[140px] shrink-0 truncate rounded-[7px] border border-input bg-input-bg px-2 text-base font-medium text-foreground md:h-7 md:max-w-[132px] md:rounded-[6px] md:px-1.5 md:text-xs xl:max-w-[156px]"
              >
                {(generators.length > 0
                  ? generators
                  : [
                      { id: "manual", label: "Thủ công Google Flow", configured: true },
                      { id: "gemini_veo", label: "Gemini Veo API", configured: false },
                      { id: "wavespeed", label: "WaveSpeed AI", configured: false },
                    ]
                ).map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.configured ? g.label : `${g.label} (thiếu key)`}
                  </option>
                ))}
              </select>

              <select
                aria-label="Chế độ chạy"
                title="Chế độ chạy"
                value={activeExecutionMode}
                onChange={(e) =>
                  void handleQuickPatchMeta({
                    flow_execution_mode: e.target.value as FlowExecutionMode,
                  })
                }
                className="h-9 shrink-0 rounded-[7px] border border-input bg-input-bg px-2 text-base font-medium text-foreground md:h-7 md:rounded-[6px] md:px-1.5 md:text-xs"
              >
                <option value="parallel">Đồng loạt</option>
                <option value="chained">Nối khung</option>
              </select>
            </>
          )}

          <select
            aria-label="Tỷ lệ khung hình"
            title="Tỷ lệ khung hình"
            value={draft.aspect}
            onChange={(e) =>
              void handleQuickPatchMeta({ aspect: e.target.value as TimelineAspect })
            }
            className="h-9 shrink-0 rounded-[7px] border border-input bg-input-bg px-2 text-base font-medium text-foreground md:h-7 md:rounded-[6px] md:px-1.5 md:text-xs"
          >
            {(["9:16", "16:9", "1:1"] as TimelineAspect[]).map((asp) => (
              <option key={asp} value={asp}>
                {asp}
              </option>
            ))}
          </select>

          <select
            aria-label="Độ phân giải video"
            title="Độ phân giải video"
            value={draft.resolution ?? activeProject?.resolution ?? "1080p"}
            onChange={(e) => void handleChangeResolution(e.target.value as TimelineResolution)}
            className="h-9 shrink-0 rounded-[7px] border border-input bg-input-bg px-2 text-base font-medium text-foreground md:h-7 md:rounded-[6px] md:px-1.5 md:text-xs"
          >
            <option value="720p">720P</option>
            <option value="1080p">1080P</option>
            <option value="4k">4K</option>
          </select>

          {audit && workspaceMode === "nle" && (
            <button
              type="button"
              aria-label={`Kiểm tra điểm nối ${audit.overall_score}%`}
              onClick={() => {
                setSeamViewMode((v) => !v);
                setSelection(null);
              }}
              title="Kiểm tra điểm nối"
              className="inline-flex min-h-9 shrink-0 items-center md:min-h-0"
            >
              <AppBadge
                size="sm"
                variant={
                  audit.strict_gate_passed
                    ? audit.warning_seams_count > 0
                      ? "warning"
                      : "success"
                    : "danger"
                }
                iconLeft={<ShieldCheck className="size-3" />}
                label={`${audit.overall_score}%`}
              />
            </button>
          )}

          {(workspaceMode === "flow" || workspaceMode === "deck") &&
            activeGeneratorId !== "manual" &&
            (isGeneratingAny ? (
              <AppButton
                size="sm"
                variant="danger"
                iconLeft={<Square className="size-3" />}
                onClick={() => void handleCancelFlowGeneration()}
              >
                Dừng
              </AppButton>
            ) : (
              <AppButton
                size="sm"
                variant="outline"
                disabled={flowSlots.length === 0 || !generatorHasKey}
                title={
                  generatorHasKey
                    ? "Tự sinh video cho các cảnh còn thiếu"
                    : "Nguồn này chưa nhập API key trong Cài đặt"
                }
                iconLeft={<Play className="size-3.5" />}
                onClick={() => void handleRunFlowGeneration()}
              >
                Chạy Flow
              </AppButton>
            ))}

          {draft.last_task_id && backendInfo && (
            <>
              <AppButton
                size="sm"
                variant="ghost"
                aria-label="Mở video đã xuất"
                title="Mở video đã xuất"
                iconLeft={<Eye className="size-3.5" />}
                onClick={() => {
                  setLastRenderedTaskId(draft.last_task_id);
                  setPreviewVideoUrl(
                    resolveMediaSrc(
                      draft.exported_video_url ||
                        `/tasks/${encodeURIComponent(draft.last_task_id)}/final-1.mp4`,
                      backendInfo,
                    ),
                  );
                }}
              />
              <AppButton
                size="sm"
                variant="outline"
                loading={downloadingZip}
                aria-label="Tải xuống"
                title="Tải xuống gói ZIP (MP4 + thumbnail + metadata)"
                iconLeft={<Download className="size-3.5" />}
                onClick={() => void handleDownloadExportZip(draft.last_task_id)}
              >
                Tải xuống
              </AppButton>
            </>
          )}

          <AppButton
            size="sm"
            variant="secondary"
            loading={workspaceMode === "nle" && rendering}
            disabled={
              workspaceMode === "nle" ? draft.v1_clips.length === 0 : flowSlots.length === 0
            }
            onClick={() => {
              if (workspaceMode !== "nle") {
                setFullPreviewOpen(true);
              } else {
                void handleRender("preview");
              }
            }}
          >
            {workspaceMode !== "nle" ? "Xem" : "Thử"}
          </AppButton>

          <AppButton
            size="sm"
            variant="primary"
            loading={rendering}
            disabled={
              draft.v1_clips.length === 0 &&
              !flowSlots.some((s) => Boolean(s.selected_file) || (s.matched_files?.length ?? 0) > 0)
            }
            title={strictBlocked ? "Còn điểm nối bị đứt mạch - hãy sửa trước khi xuất" : ""}
            iconLeft={<Film className="size-3.5" />}
            onClick={() => void handleRender("final")}
          >
            Xuất MP4
          </AppButton>

          {workspaceMode === "nle" && (
            <button
              type="button"
              aria-pressed={rightDockOpen}
              aria-label="Ẩn/hiện bảng thuộc tính"
              title="Bảng thuộc tính"
              onClick={() => setRightDockOpen((v) => !v)}
              className={[
                "ui-transition hidden size-7 items-center justify-center rounded-[7px] border md:inline-flex",
                rightDockOpen
                  ? "border-border bg-secondary text-foreground hover:bg-secondary-hover"
                  : "border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground",
              ].join(" ")}
            >
              <PanelRight className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {workspaceMode === "deck" ? (
        <FlowManualDeck
          timeline={draft}
          project={activeProject}
          ingredients={ingredients}
          backendInfo={backendInfo}
          rendering={rendering}
          slotUploadProgress={slotUploadProgress}
          batchUploadStatus={batchUploadStatus}
          thumbnailSrc={
            (draft.thumbnail_url || draft.exported_thumbnail_url) && backendInfo
              ? resolveMediaSrc(
                  draft.thumbnail_url || draft.exported_thumbnail_url || "",
                  backendInfo,
                )
              : ""
          }
          uploadingThumbnail={uploadingThumb}
          onUploadThumbnail={handleUploadThumbnail}
          onPreviewThumbnail={setPreviewThumbUrl}
          onUploadSlotFile={handleUploadFlowSlotFile}
          onBatchUploadFiles={handleBatchUploadFlowFiles}
          onSwapTake={handleSwapTake}
          onConcatCloud={handleConcatCloud}
          onRenderWorker={() => handleRender("final", "windows_worker")}
        />
      ) : workspaceMode === "flow" ? (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row md:overflow-hidden">
          <div className="shrink-0 border-b border-border bg-card px-2.5 py-1.5 md:hidden">
            <AppTabs
              size="sm"
              fullWidth
              value={mobileFlowPane}
              onChange={setMobileFlowPane}
              items={[
                {
                  key: "nodes",
                  label: flowSlots.length > 0 ? `Node (${flowSlots.length})` : "Node",
                },
                { key: "chat", label: "Ý tưởng" },
              ]}
            />
          </div>

          <aside
            className={[
              "min-h-0 shrink-0 flex-col border-border bg-card md:w-[288px] md:border-r xl:w-[336px]",
              mobileFlowPane === "chat" ? "flex flex-1 md:flex-none" : "hidden",
              chatDockOpen ? "md:flex" : "md:hidden",
            ].join(" ")}
          >
            <FlowChatDock
              project={activeProject}
              timeline={draft}
              ingredients={ingredients}
              selectedIngredientIds={selectedFlowIngredientIds}
              backendInfo={backendInfo}
              busy={chatBusy}
              onChangeIngredientIds={(ids) => void handleChangeFlowIngredients(ids)}
              onCreateIngredient={
                onCreateIngredient ? () => handleCreateAndAttachIngredient() : undefined
              }
              onOpenIngredients={onOpenIngredients}
              onSendMessage={handleSendFlowChat}
              onSpawnProposedSlots={handleSpawnProposedSlots}
              onCollapse={() => setChatDockOpen(false)}
            />
          </aside>

          <div
            className={[
              "min-h-0 min-w-0 flex-1 flex-col",
              mobileFlowPane === "nodes" ? "flex" : "hidden md:flex",
            ].join(" ")}
          >
            <FlowNodeCanvas
              timeline={draft}
              project={activeProject}
              ingredients={ingredients}
              selectedIngredientIds={selectedFlowIngredientIds}
              backendInfo={backendInfo}
              generatorId={activeGeneratorId}
              generatorHasKey={generatorHasKey}
              executionMode={activeExecutionMode}
              rendering={rendering}
              slotUploadProgress={slotUploadProgress}
              batchUploadStatus={batchUploadStatus}
              chatDockOpen={chatDockOpen}
              onOpenChatDock={() => {
                setChatDockOpen(true);
                setMobileFlowPane("chat");
              }}
              onChangeIngredientIds={(ids) => void handleChangeFlowIngredients(ids)}
              onCreateIngredient={onCreateIngredient ? handleCreateAndAttachIngredient : undefined}
              onOpenIngredients={onOpenIngredients}
              onProjectUpdated={() =>
                void queryClient.invalidateQueries({ queryKey: ["studio-projects"] })
              }
              onPatchSlots={handlePatchFlowSlots}
              onUploadSlotFile={handleUploadFlowSlotFile}
              onBatchUploadFiles={handleBatchUploadFlowFiles}
              onGenerateSlot={(idx) => handleRunFlowGeneration([idx])}
              onCancelGeneration={handleCancelFlowGeneration}
              onSwapTake={handleSwapTake}
              onOpenFullPreview={() => setFullPreviewOpen(true)}
              onExportFinal={() => void handleRender("final")}
              onDownloadExportZip={() => void handleDownloadExportZip(draft.last_task_id)}
              downloadingZip={downloadingZip}
              thumbnailSrc={
                (draft.thumbnail_url || draft.exported_thumbnail_url) && backendInfo
                  ? resolveMediaSrc(
                      draft.thumbnail_url || draft.exported_thumbnail_url || "",
                      backendInfo,
                    )
                  : ""
              }
              uploadingThumbnail={uploadingThumb}
              onUploadThumbnail={handleUploadThumbnail}
              onPreviewThumbnail={setPreviewThumbUrl}
              onOpenNle={() => setWorkspaceMode("nle")}
            />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:overflow-hidden">
          {/* Mobile Pane Switcher */}
          <div className="shrink-0 border-b border-border bg-card px-2.5 py-1.5 md:hidden">
            <AppTabs
              size="sm"
              fullWidth
              value={mobilePane}
              onChange={setMobilePane}
              items={[
                { key: "stage", label: "Canvas" },
                { key: "bin", label: "Nguyên liệu" },
                { key: "inspector", label: "Thông số" },
              ]}
            />
          </div>

          {/* Upper Docked 3-Zone NLE Workstation */}
          <div className="flex shrink-0 flex-col md:min-h-0 md:flex-1 md:flex-row md:overflow-hidden">
            <aside
              className={[
                "min-h-0 shrink-0 flex-col border-border bg-card md:w-[244px] md:border-b-0 md:border-r xl:w-[304px]",
                mobilePane === "bin" ? "flex h-[360px] border-b md:h-auto" : "hidden",
                leftDockOpen ? "md:flex" : "md:hidden",
              ].join(" ")}
            >
              <CanvasBinPanel
                ingredients={ingredients}
                mediaLibrary={mediaQuery.data}
                catalogs={catalogs}
                backendInfo={backendInfo}
                defaultVoiceName={defaultVoice}
                onAddIngredientToTrack={handleAddIngredientToTrack}
                onAddMediaToTrack={handleAddMediaToTrack}
                onAutoBuildFromScript={handleAutoBuildFromScript}
                onCreateIngredient={
                  onCreateIngredient ? () => handleCreateAndAttachIngredient() : undefined
                }
                onMediaUploaded={() => void mediaQuery.refetch()}
                autoBuilding={autoBuilding}
              />
            </aside>

            <section
              aria-label="Màn hình xem trước"
              className={[
                "min-w-0 shrink-0 flex-col md:min-h-0 md:flex-1",
                mobilePane === "stage" ? "flex" : "hidden md:flex",
              ].join(" ")}
            >
              <StageCanvasPanel
                timeline={draft}
                ingredients={ingredients}
                mediaLibrary={mediaQuery.data}
                backendInfo={backendInfo}
                currentTimeSec={currentTimeSec}
                isPlaying={isPlaying}
                seamViewMode={seamViewMode}
                activeSeam={activeSeam}
                harmonizing={harmonizing}
                onSeek={setCurrentTimeSec}
                onTogglePlay={() => setIsPlaying((p) => !p)}
                onToggleSeamView={() => setSeamViewMode((v) => !v)}
                onSelectSeam={(seamId) => {
                  setSelection({ kind: "seam", seamId });
                  setSeamViewMode(true);
                }}
                onUpdateV2Position={(clipId, patch) =>
                  commitDraft((prev) => ({
                    ...prev,
                    v2_clips: prev.v2_clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)),
                  }))
                }
                onUpdateSubtitleStyle={(patch) =>
                  commitDraft((prev) => ({
                    ...prev,
                    subtitle_style: { ...prev.subtitle_style, ...patch },
                  }))
                }
                onHarmonizeAll={() => void handleHarmonizeAll()}
              />
            </section>

            <aside
              className={[
                "min-h-0 shrink-0 flex-col border-border bg-card md:w-[252px] md:border-t-0 md:border-l xl:w-[316px]",
                mobilePane === "inspector" ? "flex h-[360px] border-t md:h-auto" : "hidden",
                rightDockOpen ? "md:flex" : "md:hidden",
              ].join(" ")}
            >
              <CanvasInspectorPanel
                timeline={draft}
                ingredients={ingredients}
                catalogs={catalogs}
                selection={selection}
                harmonizing={harmonizing}
                synthesizing={synthesizing}
                onUpdateSequenceMeta={(patch) => commitDraft((prev) => ({ ...prev, ...patch }))}
                onUpdateV1Clip={(clipId, patch) =>
                  commitDraft((prev) => ({
                    ...prev,
                    v1_clips: prev.v1_clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)),
                  }))
                }
                onUpdateV2Clip={(clipId, patch) =>
                  commitDraft((prev) => ({
                    ...prev,
                    v2_clips: prev.v2_clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)),
                  }))
                }
                onUpdateT1Item={(cueId, patch) =>
                  commitDraft((prev) => ({
                    ...prev,
                    t1_items: prev.t1_items.map((c) => (c.id === cueId ? { ...c, ...patch } : c)),
                  }))
                }
                onUpdateA1Clip={(clipId, patch) =>
                  commitDraft((prev) => ({
                    ...prev,
                    a1_clips: prev.a1_clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)),
                  }))
                }
                onUpdateA2Clip={(clipId, patch) =>
                  commitDraft((prev) => ({
                    ...prev,
                    a2_clips: prev.a2_clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)),
                  }))
                }
                onDeleteSelected={handleDeleteSelected}
                onSelectSeam={(seamId) => {
                  setSelection({ kind: "seam", seamId });
                  setSeamViewMode(true);
                }}
                onHarmonizeAll={() => void handleHarmonizeAll()}
                onSynthesizeBeat={(beatId) => void handleSynthesizeBeats([beatId])}
              />
            </aside>
          </div>

          {/* Interactive Timeline Height Splitter (Desktop) */}
          <button
            type="button"
            aria-label="Kéo hoặc nhấn mũi tên lên/xuống để đổi chiều cao Timeline"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              document.body.classList.add("select-none");
              resizeDragRef.current = { startY: e.clientY, origH: timelineHeight };
            }}
            onPointerMove={(e) => {
              const drag = resizeDragRef.current;
              if (!drag) return;
              const delta = drag.startY - e.clientY;
              setTimelineHeight(Math.max(180, Math.min(460, drag.origH + delta)));
            }}
            onPointerUp={() => {
              resizeDragRef.current = null;
              document.body.classList.remove("select-none");
            }}
            onPointerCancel={() => {
              resizeDragRef.current = null;
              document.body.classList.remove("select-none");
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setTimelineHeight((h) => Math.min(460, h + 16));
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setTimelineHeight((h) => Math.max(180, h - 16));
              }
            }}
            className="hidden h-2 w-full shrink-0 cursor-row-resize items-center justify-center border-y border-border bg-sidebar p-0 hover:bg-primary/25 md:flex"
          >
            <span className="h-0.5 w-10 rounded-full bg-border-strong" />
          </button>

          {/* Bottom Edge-to-Edge Multi-Track Timeline */}
          <div
            style={{ "--tl-h": `${timelineHeight}px` } as React.CSSProperties}
            className="flex min-h-[220px] shrink-0 flex-col border-t border-border md:h-[var(--tl-h)] md:border-t-0"
          >
            <MultiTrackTimeline
              timeline={draft}
              backendInfo={backendInfo}
              currentTimeSec={currentTimeSec}
              activeTool={activeTool}
              snapEnabled={snapEnabled}
              zoomPxPerSec={zoomPxPerSec}
              selection={selection}
              canUndo={historyIndex > 0}
              canRedo={historyIndex < history.length - 1}
              synthesizing={synthesizing}
              onSeek={setCurrentTimeSec}
              onToolChange={setActiveTool}
              onToggleSnap={() => setSnapEnabled((s) => !s)}
              onZoomChange={setZoomPxPerSec}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onSelect={(sel) => {
                setSelection(sel);
                setSeamViewMode(false);
              }}
              onSelectSeam={(seamId) => {
                setSelection({ kind: "seam", seamId });
                setSeamViewMode(true);
              }}
              onToggleTrackMute={(track) =>
                commitDraft((prev) => ({
                  ...prev,
                  track_muted: { ...prev.track_muted, [track]: !prev.track_muted[track] },
                }))
              }
              onTrimV1Clip={(clipId, trimStart, trimEnd) =>
                commitDraft((prev) => ({
                  ...prev,
                  v1_clips: prev.v1_clips.map((c) =>
                    c.id === clipId ? { ...c, trim_start: trimStart, trim_end: trimEnd } : c,
                  ),
                }))
              }
              onReorderV1Clip={(clipId, toIndex) =>
                commitDraft((prev) => {
                  const fromIdx = prev.v1_clips.findIndex((c) => c.id === clipId);
                  if (fromIdx < 0 || fromIdx === toIndex) return prev;
                  const copy = [...prev.v1_clips];
                  const [moved] = copy.splice(fromIdx, 1);
                  if (!moved) return prev;
                  copy.splice(Math.max(0, Math.min(copy.length, toIndex)), 0, moved);
                  return { ...prev, v1_clips: copy };
                })
              }
              onMoveOrTrimClip={(track, clipId, nextStartSec, nextDurationSec) =>
                commitDraft((prev) => {
                  if (track === "v2") {
                    return {
                      ...prev,
                      v2_clips: prev.v2_clips.map((c) =>
                        c.id === clipId
                          ? { ...c, start_sec: nextStartSec, duration: nextDurationSec }
                          : c,
                      ),
                    };
                  }
                  if (track === "t1") {
                    return {
                      ...prev,
                      t1_items: prev.t1_items.map((c) =>
                        c.id === clipId
                          ? {
                              ...c,
                              start_sec: nextStartSec,
                              end_sec: Number((nextStartSec + nextDurationSec).toFixed(2)),
                            }
                          : c,
                      ),
                    };
                  }
                  if (track === "a1") {
                    return {
                      ...prev,
                      a1_clips: prev.a1_clips.map((c) =>
                        c.id === clipId
                          ? { ...c, start_sec: nextStartSec, duration: nextDurationSec }
                          : c,
                      ),
                    };
                  }
                  return {
                    ...prev,
                    a2_clips: prev.a2_clips.map((c) =>
                      c.id === clipId
                        ? { ...c, start_sec: nextStartSec, duration: nextDurationSec }
                        : c,
                    ),
                  };
                })
              }
              onRazorSplit={handleRazorSplit}
              onSplitAtPlayhead={() => {
                if (selection && selection.kind !== "seam" && selection.kind !== "a2") {
                  handleRazorSplit(selection.kind, selection.id, currentTimeSec);
                }
              }}
              onSynthesizeAllBeats={() => void handleSynthesizeBeats()}
            />
          </div>
        </div>
      )}

      <FlowFullPreviewDialog
        open={fullPreviewOpen}
        timeline={draft}
        backendInfo={backendInfo}
        canAutoRegenerate={generatorHasKey}
        onClose={() => setFullPreviewOpen(false)}
        onRegenerateSlot={(idx) => void handleRunFlowGeneration([idx])}
        onExportFinal={() => void handleRender("final")}
      />

      <AppDialog
        open={Boolean(previewVideoUrl)}
        onClose={() => setPreviewVideoUrl(null)}
        size="md"
        title={draft.name}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            {lastRenderedTaskId || draft.last_task_id ? (
              <div className="flex flex-wrap items-center gap-2">
                <AppButton
                  size="sm"
                  variant="outline"
                  iconLeft={<Share2 className="size-3.5" />}
                  onClick={() => {
                    setPreviewVideoUrl(null);
                    setPublishOpen(true);
                  }}
                >
                  Đăng lên kênh
                </AppButton>
                <AppButton
                  size="sm"
                  variant="primary"
                  loading={downloadingZip}
                  iconLeft={<Download className="size-3.5" />}
                  onClick={() => void handleDownloadExportZip()}
                >
                  Tải xuống
                </AppButton>
              </div>
            ) : (
              <span />
            )}
            <AppButton size="sm" variant="secondary" onClick={() => setPreviewVideoUrl(null)}>
              Đóng
            </AppButton>
          </div>
        }
      >
        {previewVideoUrl && (
          <video
            controls
            autoPlay
            src={previewVideoUrl}
            className="max-h-[68vh] w-full rounded-[8px] bg-black"
          >
            <track kind="captions" />
          </video>
        )}
      </AppDialog>

      <AppDialog
        open={Boolean(previewThumbUrl)}
        onClose={() => setPreviewThumbUrl(null)}
        size="md"
        title="Ảnh bìa"
        footer={
          <AppButton size="sm" variant="secondary" onClick={() => setPreviewThumbUrl(null)}>
            Đóng
          </AppButton>
        }
      >
        {previewThumbUrl && (
          <img
            src={previewThumbUrl}
            alt="Ảnh bìa"
            className="mx-auto max-h-[72vh] w-auto max-w-full rounded-[8px] bg-stage object-contain"
          />
        )}
      </AppDialog>

      <PublishVideoDialog
        open={publishOpen}
        serverId={serverId}
        taskId={lastRenderedTaskId || draft.last_task_id || null}
        projectSocialDefaults={activeProject?.social_defaults}
        onClose={() => setPublishOpen(false)}
        onOpenSocialSettings={onOpenSocialSettings}
      />
    </div>
  );
}

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, Film, PanelLeft, PanelRight, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  type CatalogsResponse,
  createTimeline,
  deleteTimeline,
  fetchMediaLibrary,
  fetchTimeline,
  fetchTimelines,
  harmonizeTimeline,
  type MediaLibraryItem,
  patchTimeline,
  renderTimeline,
  type StudioIngredient,
  type StudioProject,
  synthesizeTimelineBeats,
  type TimelineA1Clip,
  type TimelineA2Clip,
  type TimelineAspect,
  type TimelineSequence,
  type TimelineSubtitleItem,
  type TimelineV1Clip,
  type TimelineV2Clip,
} from "../../shared/api";
import { type BackendInfo, getBackendInfo, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { CanvasBinPanel } from "./CanvasBinPanel";
import { CanvasInspectorPanel } from "./CanvasInspectorPanel";
import { FlowStoryboardPanel } from "./FlowStoryboardPanel";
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
  requestedTimelineId?: string;
}

type MobilePane = "stage" | "bin" | "inspector";
type CanvasWorkspaceMode = "nle" | "flow";

export function CanvasEditorPage({
  serverId,
  activeProject,
  ingredients,
  catalogs,
  requestedTimelineId = "",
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
  const [workspaceMode, setWorkspaceMode] = useState<CanvasWorkspaceMode>("nle");
  const [mobilePane, setMobilePane] = useState<MobilePane>("stage");
  const [leftDockOpen, setLeftDockOpen] = useState(true);
  const [rightDockOpen, setRightDockOpen] = useState(true);
  const [timelineHeight, setTimelineHeight] = useState(256);
  const [rendering, setRendering] = useState(false);
  const [harmonizing, setHarmonizing] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [autoBuilding, setAutoBuilding] = useState(false);
  const [previewVideoUrl, setPreviewVideoUrl] = useState<string | null>(null);

  const saveTimerRef = useRef<number | null>(null);
  const lastRemoteUpdatedAtRef = useRef<number>(0);
  const autoSelectedModeIdRef = useRef<string>("");
  const resizeDragRef = useRef<{ startY: number; origH: number } | null>(null);

  useEffect(() => {
    void getBackendInfo().then(setBackendInfo);
  }, []);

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
  });

  useEffect(() => {
    const remote = timelineQuery.data?.timeline;
    if (!remote) return;
    if (autoSelectedModeIdRef.current !== remote.id) {
      autoSelectedModeIdRef.current = remote.id;
      if ((remote.flow_slots?.length ?? 0) > 0 && remote.v1_clips.length === 0) {
        setWorkspaceMode("flow");
      }
    }
    if (draft?.id !== remote.id || remote.updated_at !== lastRemoteUpdatedAtRef.current) {
      lastRemoteUpdatedAtRef.current = remote.updated_at;
      setDraft(remote);
      setHistory([remote]);
      setHistoryIndex(0);
    }
  }, [timelineQuery.data, draft?.id]);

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

  const schedulePersist = useCallback(
    (nextSeq: TimelineSequence) => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        void patchTimeline(nextSeq.id, {
          name: nextSeq.name,
          aspect: nextSeq.aspect,
          strict_continuity: nextSeq.strict_continuity,
          auto_duck_bgm: nextSeq.auto_duck_bgm,
          subtitle_style: nextSeq.subtitle_style,
          track_muted: nextSeq.track_muted,
          v1_clips: nextSeq.v1_clips,
          v2_clips: nextSeq.v2_clips,
          t1_items: nextSeq.t1_items,
          a1_clips: nextSeq.a1_clips,
          a2_clips: nextSeq.a2_clips,
        })
          .then((res) => {
            lastRemoteUpdatedAtRef.current = res.timeline.updated_at;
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
            void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
          })
          .catch(() => {});
      }, 450);
    },
    [queryClient],
  );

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
      setActiveTimelineId(res.timeline.id);
      setDraft(res.timeline);
      toast.success("Đã tạo Sequence mới");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo Sequence");
    }
  }

  async function handleDeleteTimeline(id: string) {
    try {
      await deleteTimeline(id);
      setDraft(null);
      setActiveTimelineId("");
      await timelinesQuery.refetch();
      toast.success("Đã xóa Sequence");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa Sequence");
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

  async function handleHarmonizeAll() {
    if (!draft) return;
    setHarmonizing(true);
    try {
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

  async function handleRender(quality: "preview" | "final") {
    if (!draft) return;
    setRendering(true);
    try {
      const res = await renderTimeline(draft.id, { quality, wait: true });
      const refreshed = await fetchTimeline(draft.id, true);
      lastRemoteUpdatedAtRef.current = refreshed.timeline.updated_at;
      setDraft(refreshed.timeline);
      void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      toast.success(quality === "preview" ? "Đã xuất bản xem thử" : "Đã xuất video hoàn chỉnh");
      if (backendInfo) {
        setPreviewVideoUrl(
          resolveMediaSrc(`/tasks/${encodeURIComponent(res.task_id)}/final-1.mp4`, backendInfo),
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Xuất video thất bại");
    } finally {
      setRendering(false);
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
        <p className="m-0 text-sm font-medium text-foreground">
          Dự án chưa có Sequence dựng phim nào
        </p>
        <AppButton
          variant="primary"
          size="sm"
          iconLeft={<Plus className="size-3.5" />}
          onClick={() => void handleCreateNewTimeline()}
        >
          Tạo Sequence mới
        </AppButton>
      </div>
    );
  }

  const defaultVoice =
    String(activeProject?.default_params?.voice_name || "") || "vi-VN-HoaiMyNeural-Female";
  const flowSlots = draft.flow_slots ?? [];
  const flowMatchedCount = flowSlots.filter(
    (s) => s.status === "matched" || s.status === "duration_short",
  ).length;
  const flowTabLabel =
    flowSlots.length > 0 ? `Google Flow (${flowMatchedCount}/${flowSlots.length})` : "Google Flow";
  const audit = draft.continuity;
  const strictBlocked = Boolean(draft.strict_continuity && audit && !audit.strict_gate_passed);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {/* Unified 40px NLE Command Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-sidebar px-2.5 py-1.5 sm:px-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {workspaceMode === "nle" && (
            <button
              type="button"
              aria-pressed={leftDockOpen}
              aria-label="Ẩn/hiện kho tư liệu"
              title="Kho tư liệu"
              onClick={() => setLeftDockOpen((v) => !v)}
              className={[
                "ui-transition hidden size-7 items-center justify-center rounded-[7px] border lg:inline-flex",
                leftDockOpen
                  ? "border-border bg-secondary text-foreground hover:bg-secondary-hover"
                  : "border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground",
              ].join(" ")}
            >
              <PanelLeft className="size-3.5" />
            </button>
          )}

          <div className="flex items-center gap-1">
            <select
              aria-label="Chọn Sequence"
              value={draft.id}
              onChange={(e) => {
                setActiveTimelineId(e.target.value);
                setSelection(null);
              }}
              className="h-7 max-w-[190px] truncate rounded-[7px] border border-input bg-input-bg px-2 text-xs font-medium text-foreground"
            >
              {timelines.map((tl) => (
                <option key={tl.id} value={tl.id}>
                  {tl.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label="Tạo Sequence mới"
              title="Tạo Sequence mới"
              onClick={() => void handleCreateNewTimeline()}
              className="ui-transition inline-flex size-7 items-center justify-center rounded-[7px] border border-border bg-secondary text-foreground hover:bg-secondary-hover"
            >
              <Plus className="size-3.5" />
            </button>
            {timelines.length > 1 && (
              <button
                type="button"
                aria-label="Xóa Sequence"
                title="Xóa Sequence"
                onClick={() => void handleDeleteTimeline(draft.id)}
                className="ui-transition inline-flex size-7 items-center justify-center rounded-[7px] border border-border bg-secondary text-destructive-fg hover:bg-destructive-soft"
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
          </div>

          <span aria-hidden="true" className="hidden h-4 w-px bg-border-strong sm:block" />

          <AppTabs
            size="sm"
            value={workspaceMode}
            onChange={setWorkspaceMode}
            aria-label="Chế độ dựng phim"
            items={[
              { key: "nle", label: "Bàn dựng Canvas" },
              { key: "flow", label: flowTabLabel },
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="hidden items-center gap-0.5 rounded-[7px] border border-border bg-muted p-0.5 sm:flex">
            {(["9:16", "16:9", "1:1"] as TimelineAspect[]).map((asp) => (
              <button
                key={asp}
                type="button"
                onClick={() => commitDraft((prev) => ({ ...prev, aspect: asp }))}
                className={[
                  "ui-transition rounded-[5px] px-2 py-0.5 text-[11px] font-semibold",
                  draft.aspect === asp
                    ? "bg-card text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                ].join(" ")}
              >
                {asp}
              </button>
            ))}
          </div>

          {audit && (
            <button
              type="button"
              onClick={() => {
                setWorkspaceMode("nle");
                setSeamViewMode((v) => !v);
                setSelection(null);
              }}
              title="Kiểm tra điểm nối"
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
                label={`Liền mạch ${audit.overall_score}/100`}
              />
            </button>
          )}

          {draft.last_task_id && backendInfo && (
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<Eye className="size-3.5" />}
              onClick={() =>
                setPreviewVideoUrl(
                  resolveMediaSrc(
                    `/tasks/${encodeURIComponent(draft.last_task_id)}/final-1.mp4`,
                    backendInfo,
                  ),
                )
              }
            >
              Mở video
            </AppButton>
          )}

          <AppButton
            size="sm"
            variant="secondary"
            loading={rendering}
            disabled={draft.v1_clips.length === 0}
            onClick={() => void handleRender("preview")}
          >
            Xem thử
          </AppButton>

          <AppButton
            size="sm"
            variant="primary"
            loading={rendering}
            disabled={draft.v1_clips.length === 0}
            title={strictBlocked ? "Còn điểm nối bị đứt mạch - hãy sửa trước khi xuất" : ""}
            iconLeft={<Film className="size-3.5" />}
            onClick={() => void handleRender("final")}
          >
            Xuất video
          </AppButton>

          {workspaceMode === "nle" && (
            <button
              type="button"
              aria-pressed={rightDockOpen}
              aria-label="Ẩn/hiện bảng thuộc tính"
              title="Bảng thuộc tính"
              onClick={() => setRightDockOpen((v) => !v)}
              className={[
                "ui-transition hidden size-7 items-center justify-center rounded-[7px] border lg:inline-flex",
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

      {workspaceMode === "flow" ? (
        <FlowStoryboardPanel
          key={draft.id}
          timeline={draft}
          ingredients={ingredients}
          catalogs={catalogs}
          backendInfo={backendInfo}
          defaultVoiceName={defaultVoice}
          rendering={rendering}
          onTimelineUpdated={(next) => {
            lastRemoteUpdatedAtRef.current = next.updated_at;
            setDraft(next);
            setHistory([next]);
            setHistoryIndex(0);
            void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
          }}
          onOpenNle={() => setWorkspaceMode("nle")}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col lg:overflow-hidden">
          {/* Mobile Pane Switcher */}
          <div className="shrink-0 border-b border-border bg-card px-2.5 py-1.5 lg:hidden">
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
          <div className="flex min-h-0 flex-1 flex-col lg:flex-row lg:overflow-hidden">
            <aside
              className={[
                "min-h-0 shrink-0 flex-col border-border bg-card lg:w-[280px] lg:border-b-0 lg:border-r xl:w-[310px]",
                mobilePane === "bin" ? "flex h-[360px] border-b lg:h-auto" : "hidden",
                leftDockOpen ? "lg:flex" : "lg:hidden",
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
                onMediaUploaded={() => void mediaQuery.refetch()}
                autoBuilding={autoBuilding}
              />
            </aside>

            <section
              aria-label="Màn hình xem trước"
              className={[
                "min-h-[300px] min-w-0 flex-1 flex-col lg:min-h-0",
                mobilePane === "stage" ? "flex" : "hidden lg:flex",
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
                "min-h-0 shrink-0 flex-col border-border bg-card lg:w-[288px] lg:border-t-0 lg:border-l xl:w-[320px]",
                mobilePane === "inspector" ? "flex h-[360px] border-t lg:h-auto" : "hidden",
                rightDockOpen ? "lg:flex" : "lg:hidden",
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
            }}
            onPointerCancel={() => {
              resizeDragRef.current = null;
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
            className="hidden h-2 w-full shrink-0 cursor-row-resize items-center justify-center border-y border-border bg-sidebar p-0 hover:bg-primary/25 lg:flex"
          >
            <span className="h-0.5 w-10 rounded-full bg-border-strong" />
          </button>

          {/* Bottom Edge-to-Edge Multi-Track Timeline */}
          <div
            style={{ "--tl-h": `${timelineHeight}px` } as React.CSSProperties}
            className="flex min-h-[220px] shrink-0 flex-col border-t border-border lg:h-[var(--tl-h)] lg:border-t-0"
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

      <AppDialog
        open={Boolean(previewVideoUrl)}
        onClose={() => setPreviewVideoUrl(null)}
        size="md"
        title={draft.name}
        footer={
          <AppButton size="sm" variant="secondary" onClick={() => setPreviewVideoUrl(null)}>
            Đóng
          </AppButton>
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
    </div>
  );
}

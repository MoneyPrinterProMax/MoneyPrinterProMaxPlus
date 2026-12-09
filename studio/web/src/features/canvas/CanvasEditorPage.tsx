import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  const [rendering, setRendering] = useState(false);
  const [harmonizing, setHarmonizing] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [autoBuilding, setAutoBuilding] = useState(false);
  const [previewVideoUrl, setPreviewVideoUrl] = useState<string | null>(null);

  const saveTimerRef = useRef<number | null>(null);
  const lastRemoteUpdatedAtRef = useRef<number>(0);
  const autoSelectedModeIdRef = useRef<string>("");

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
      <div className="flex h-64 items-center justify-center rounded-[12px] border border-border bg-card text-sm text-muted-foreground">
        Đang tải không gian dựng phim...
      </div>
    );
  }

  if (!draft) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded-[12px] border border-border bg-card py-16 text-center">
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

  return (
    <div className="flex flex-col gap-3">
      {/* Top Workspace Mode Bar & Mobile Pane Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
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

        <div className="flex flex-wrap items-center gap-2">
          {workspaceMode === "flow" && (
            <>
              <select
                aria-label="Chọn Sequence"
                value={draft.id}
                onChange={(e) => {
                  setActiveTimelineId(e.target.value);
                  setSelection(null);
                }}
                className="h-8 rounded-[8px] border border-border bg-card px-2.5 text-xs text-foreground"
              >
                {timelines.map((tl) => (
                  <option key={tl.id} value={tl.id}>
                    {tl.name}
                  </option>
                ))}
              </select>
              <AppButton
                size="sm"
                variant="secondary"
                iconLeft={<Plus className="size-3.5" />}
                onClick={() => void handleCreateNewTimeline()}
              >
                Sequence mới
              </AppButton>
            </>
          )}

          {workspaceMode === "nle" && (
            <div className="flex items-center gap-2 lg:hidden">
              <AppTabs
                size="sm"
                value={mobilePane}
                onChange={setMobilePane}
                items={[
                  { key: "stage", label: "Canvas" },
                  { key: "bin", label: "Nguyên liệu" },
                  { key: "inspector", label: "Thông số" },
                ]}
              />
            </div>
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
          onRender={(quality) => void handleRender(quality)}
        />
      ) : (
        <>
          {/* Upper 3-Pane Adobe-Style NLE Workspace */}
          <div className="grid grid-cols-1 gap-3 lg:h-[480px] lg:grid-cols-[270px_minmax(0,1fr)_285px]">
            <div
              className={mobilePane === "bin" ? "h-[420px] lg:h-full" : "hidden lg:block lg:h-full"}
            >
              <CanvasBinPanel
                timelines={timelines}
                activeTimelineId={draft.id}
                onSelectTimeline={(id) => {
                  setActiveTimelineId(id);
                  setSelection(null);
                }}
                onCreateTimeline={() => void handleCreateNewTimeline()}
                onDeleteTimeline={(id) => void handleDeleteTimeline(id)}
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
            </div>

            <div
              className={
                mobilePane === "stage" ? "min-h-[380px] lg:h-full" : "hidden lg:block lg:h-full"
              }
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
                rendering={rendering}
                harmonizing={harmonizing}
                onSeek={setCurrentTimeSec}
                onTogglePlay={() => setIsPlaying((p) => !p)}
                onToggleSeamView={() => setSeamViewMode((v) => !v)}
                onSelectSeam={(seamId) => {
                  setSelection({ kind: "seam", seamId });
                  setSeamViewMode(true);
                }}
                onChangeAspect={(aspect: TimelineAspect) =>
                  commitDraft((prev) => ({ ...prev, aspect }))
                }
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
                onRender={(quality) => void handleRender(quality)}
                onOpenLastTask={
                  draft.last_task_id && backendInfo
                    ? () =>
                        setPreviewVideoUrl(
                          resolveMediaSrc(
                            `/tasks/${encodeURIComponent(draft.last_task_id)}/final-1.mp4`,
                            backendInfo,
                          ),
                        )
                    : undefined
                }
              />
            </div>

            <div
              className={
                mobilePane === "inspector" ? "h-[420px] lg:h-full" : "hidden lg:block lg:h-full"
              }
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
            </div>
          </div>

          {/* Bottom Full Multi-Track NLE Timeline */}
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
        </>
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

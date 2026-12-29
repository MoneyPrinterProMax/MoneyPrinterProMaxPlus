import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  Download,
  Eye,
  Film,
  Loader2,
  PanelLeft,
  Pencil,
  Plus,
  Share2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppBadge, type AppBadgeVariant } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppInput } from "../../components/ui/AppInput";
import { AppTextarea } from "../../components/ui/AppTextarea";
import {
  type AnimalCoverConfig,
  cancelFlowGeneration,
  createTimeline,
  deleteTimeline,
  type FlowExecutionMode,
  type FlowGeneratorId,
  type FlowGeneratorInfo,
  fetchActionJob,
  fetchActionJobs,
  fetchTaskLinks,
  fetchTaskLive,
  fetchTimeline,
  fetchTimelines,
  importTimelineAnimalCoverUrl,
  patchTimeline,
  renderTimeline,
  type StudioIngredient,
  type StudioProject,
  startActionJob,
  startFlowGeneration,
  swapFlowSlotTake,
  type TimelineAspect,
  type TimelineFlowSlot,
  type TimelineResolution,
  type TimelineSequence,
  uploadFlowInboxFiles,
  uploadTimelineAnimalCover,
  uploadTimelineThumbnail,
  upsertFlowStoryboard,
} from "../../shared/api";
import {
  type BackendInfo,
  downloadTaskExportZip,
  getBackendInfo,
  resolveMediaSrc,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { PublishVideoDialog } from "../tasks/dialog/PublishVideoDialog";
import { resolveTaskPublishBadge } from "../tasks/utils/taskStatus";
import { CostLedgerDialog } from "./CostLedgerDialog";
import { FlowBatchUploadDialog } from "./FlowBatchUploadDialog";
import { FlowFullPreviewDialog } from "./FlowFullPreviewDialog";
import { FlowNodeCanvas } from "./FlowNodeCanvas";
import { FlowSettingsSidebar } from "./FlowSettingsSidebar";
import { MusePromptDialog, type MusePromptSubmitPayload } from "./MusePromptDialog";

interface CanvasEditorPageProps {
  serverId: string;
  activeProject: StudioProject | null;
  ingredients: StudioIngredient[];
  generators?: FlowGeneratorInfo[];
  requestedTimelineId?: string;
  onSelectTimeline?: (timelineId: string) => void;
  onBackToVideos?: () => void;
  onEditProject?: () => void;
  onCreateIngredient?: (onCreated?: (saved: StudioIngredient) => void) => void;
  onOpenIngredients?: () => void;
  onOpenSocialSettings?: () => void;
}

function slotStatusSignature(slots?: TimelineFlowSlot[]): string {
  return (slots ?? [])
    .map((s) => `${s.slot_index}:${s.status}:${s.status_note}:${s.selected_file}`)
    .join("|");
}

export function CanvasEditorPage({
  serverId,
  activeProject,
  ingredients,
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
  const [settingsDockOpen, setSettingsDockOpen] = useState(true);
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 767px)").matches,
  );
  const [rendering, setRendering] = useState(false);
  const [slotUploadProgress, setSlotUploadProgress] = useState<Record<number, number>>({});
  const [batchUploadStatus, setBatchUploadStatus] = useState("");
  const [pendingBatchFiles, setPendingBatchFiles] = useState<File[] | null>(null);
  const [fullPreviewOpen, setFullPreviewOpen] = useState(false);
  const [costLedgerOpen, setCostLedgerOpen] = useState(false);
  const [previewVideoUrl, setPreviewVideoUrl] = useState<string | null>(null);
  const [previewThumbUrl, setPreviewThumbUrl] = useState<string | null>(null);
  const [uploadingThumb, setUploadingThumb] = useState(false);
  const [uploadingCoverVideo, setUploadingCoverVideo] = useState(false);
  const [lastRenderedTaskId, setLastRenderedTaskId] = useState<string | null>(null);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [confirmDeleteVideo, setConfirmDeleteVideo] = useState(false);
  const [editingVideoName, setEditingVideoName] = useState(false);
  const [videoNameDraft, setVideoNameDraft] = useState("");
  const [savingVideoName, setSavingVideoName] = useState(false);
  const [scriptImportOpen, setScriptImportOpen] = useState(false);
  const [scriptIdeaDraft, setScriptIdeaDraft] = useState("");
  const [scriptSceneCountDraft, setScriptSceneCountDraft] = useState("");
  const [importingScript, setImportingScript] = useState(false);
  const [musePromptOpen, setMusePromptOpen] = useState(false);

  const videoNameInputRef = useRef<HTMLInputElement | null>(null);
  const lastRemoteUpdatedAtRef = useRef<number>(0);
  const prevExportStateRef = useRef<{ taskId: string; state: number } | null>(null);
  const prevActiveJobIdsRef = useRef<string[]>([]);
  const prevMuseJobIdRef = useRef<string>("");
  const wasGeneratingAnyRef = useRef<boolean>(false);
  const draftRef = useRef<TimelineSequence | null>(null);
  draftRef.current = draft;

  useEffect(() => {
    void getBackendInfo().then(setBackendInfo);
    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(max-width: 767px)")
        : null;
    const onMqChange = (e: MediaQueryListEvent) => setIsMobileViewport(e.matches);
    if (mq) {
      setIsMobileViewport(mq.matches);
      mq.addEventListener("change", onMqChange);
    }
    return () => {
      mq?.removeEventListener("change", onMqChange);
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

  const taskLinksQuery = useQuery({
    queryKey: ["studio-task-links", serverId],
    queryFn: fetchTaskLinks,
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
    const statusChanged =
      slotStatusSignature(draft?.flow_slots) !== slotStatusSignature(remote.flow_slots);
    const costRunsChanged =
      (draft?.cost_summary?.run_count ?? 0) !== (remote.cost_summary?.run_count ?? 0);
    const costActiveChanged =
      (draft?.cost_summary?.active_cost_usd ?? 0) !== (remote.cost_summary?.active_cost_usd ?? 0);
    const thumbChanged =
      draft?.thumbnail_url !== remote.thumbnail_url ||
      draft?.custom_thumbnail_updated_at !== remote.custom_thumbnail_updated_at ||
      draft?.exported_thumbnail_url !== remote.exported_thumbnail_url;
    if (
      !isSameTimeline ||
      remote.updated_at !== lastRemoteUpdatedAtRef.current ||
      statusChanged ||
      costRunsChanged ||
      costActiveChanged ||
      thumbChanged
    ) {
      if (!isSameTimeline) {
        setEditingVideoName(false);
      }
      if (isSameTimeline && (costRunsChanged || costActiveChanged)) {
        void queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
        void queryClient.invalidateQueries({ queryKey: ["project-cost-ledger"] });
      }
      lastRemoteUpdatedAtRef.current = remote.updated_at;
      setDraft(remote);
    }
  }, [
    timelineQuery.data,
    queryClient,
    draft?.id,
    draft?.flow_slots,
    draft?.cost_summary?.run_count,
    draft?.cost_summary?.active_cost_usd,
    draft?.thumbnail_url,
    draft?.custom_thumbnail_updated_at,
    draft?.exported_thumbnail_url,
  ]);

  function applyRemoteTimeline(next: TimelineSequence) {
    const costChanged =
      (draftRef.current?.cost_summary?.run_count ?? 0) !== (next.cost_summary?.run_count ?? 0) ||
      (draftRef.current?.cost_summary?.active_cost_usd ?? 0) !==
        (next.cost_summary?.active_cost_usd ?? 0);
    lastRemoteUpdatedAtRef.current = next.updated_at;
    setDraft(next);
    queryClient.setQueryData(["studio-timeline", serverId, next.id], { timeline: next });
    void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
    void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
    if (costChanged) {
      void queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
      void queryClient.invalidateQueries({ queryKey: ["project-cost-ledger"] });
    }
  }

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
      void queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
      void queryClient.invalidateQueries({ queryKey: ["project-cost-ledger"] });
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
    try {
      const res = await patchTimeline(draft.id, { name: trimmed });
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
    setDraft((cur) => (cur && cur.id === target.id ? { ...cur, resolution: nextResolution } : cur));
    try {
      const res = await patchTimeline(target.id, { resolution: nextResolution });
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

  async function handleQuickPatchMeta(
    patch: Partial<{
      flow_generator: FlowGeneratorId;
      flow_execution_mode: FlowExecutionMode;
      aspect: TimelineAspect;
    }>,
  ) {
    const target = draftRef.current ?? draft;
    if (!target) return;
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

  const timelineJobsQuery = useQuery({
    queryKey: ["studio-timeline-jobs", serverId, activeTimelineId],
    queryFn: () =>
      fetchActionJobs({
        scope_type: "timeline",
        scope_id: activeTimelineId,
        active_only: true,
      }),
    enabled: Boolean(activeTimelineId),
    refetchInterval: (query) => ((query.state.data?.jobs?.length ?? 0) > 0 ? 1_500 : false),
  });

  const activeJobs = timelineJobsQuery.data?.jobs ?? [];
  const musePromptJob = activeJobs.find((j) => j.action_type === "muse_oneshot") ?? null;
  const activeTimelineJobSig = activeJobs.map((j) => j.job_id).join(",");
  const isTimelineJobRunning = activeTimelineJobSig.length > 0;

  useEffect(() => {
    const activeIds = activeTimelineJobSig ? activeTimelineJobSig.split(",") : [];
    const prev = prevActiveJobIdsRef.current;
    prevActiveJobIdsRef.current = activeIds;
    if (prev.length > 0 && activeIds.length < prev.length && activeTimelineId) {
      void timelineQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
    }
  }, [activeTimelineJobSig, activeTimelineId, queryClient, timelineQuery]);

  useEffect(() => {
    const prevMuseId = prevMuseJobIdRef.current;
    const curMuseId = musePromptJob?.job_id ?? "";
    prevMuseJobIdRef.current = curMuseId;
    if (!prevMuseId || prevMuseId === curMuseId) return;
    let cancelled = false;
    void fetchActionJob(prevMuseId)
      .then((res) => {
        if (cancelled) return;
        const finished = res.job;
        if (finished.status === "failed") {
          toast.error(finished.error || "Muse viết kịch bản thất bại");
          return;
        }
        if (finished.status === "completed") {
          const migratedLabel = String(finished.result?.migrated_from_label || "").trim();
          const accLabel = String(finished.result?.account_label || "").trim();
          if (migratedLabel) {
            toast.info(
              `Hết quota ${migratedLabel} - đã tự bê ngữ cảnh sang ${accLabel || "tài khoản khác"}`,
            );
          }
          if (finished.result?.awaiting_review) {
            setMusePromptOpen(true);
            toast.success("Muse đã viết xong kịch bản - kiểm tra và duyệt dựng cảnh");
          } else {
            toast.success("Muse đã lập kịch bản và bắt đầu dựng cảnh");
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [musePromptJob?.job_id]);

  async function handleRender() {
    if (!draft) return;
    setRendering(true);
    try {
      const renderTarget = draftRef.current ?? draft;
      const res = await renderTimeline(renderTarget.id, {
        quality: "final",
        render_target: "auto",
        wait: false,
      });
      setLastRenderedTaskId(res.task_id);
      prevExportStateRef.current = { taskId: res.task_id, state: res.state ?? 4 };
      void queryClient.invalidateQueries({ queryKey: ["canvas-export-task"] });
      void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      toast.info("Đã bắt đầu xuất video ở máy chủ");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Xuất video thất bại");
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
      const res = await uploadTimelineThumbnail(draft.id, file);
      applyRemoteTimeline(res.timeline);
      toast.success("Đã cập nhật ảnh bìa");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải ảnh bìa thất bại");
    } finally {
      setUploadingThumb(false);
    }
  }

  async function handlePatchAnimalCover(patch: Partial<AnimalCoverConfig>) {
    const target = draftRef.current;
    if (!target) return;
    const prev = target.animal_cover;
    const nextMerged: AnimalCoverConfig = {
      enabled: prev?.enabled ?? false,
      reference_video_file: prev?.reference_video_file ?? "",
      reference_video_url: prev?.reference_video_url ?? "",
      source_url: prev?.source_url ?? "",
      reference_duration_sec: prev?.reference_duration_sec ?? 0,
      animal_subject: prev?.animal_subject ?? "golden retriever dog and orange tabby cat",
      animal_style: prev?.animal_style ?? "anthro_2legs",
      audio_mode: prev?.audio_mode ?? "keep_original",
      cover_mode: prev?.cover_mode ?? "auto",
      ...patch,
    };
    setDraft((cur) => (cur && cur.id === target.id ? { ...cur, animal_cover: nextMerged } : cur));
    try {
      const res = await patchTimeline(target.id, { animal_cover: patch });
      applyRemoteTimeline(res.timeline);
    } catch (err) {
      setDraft((cur) => (cur && cur.id === target.id ? { ...cur, animal_cover: prev } : cur));
      toast.error(err instanceof Error ? err.message : "Không thể cập nhật Cover động vật");
    }
  }

  async function handleUploadAnimalCover(file: File) {
    const target = draftRef.current;
    if (!target || uploadingCoverVideo) return;
    setUploadingCoverVideo(true);
    try {
      const cur = target.animal_cover;
      const res = await uploadTimelineAnimalCover(target.id, file, {
        animal_subject: cur?.animal_subject,
        animal_style: cur?.animal_style,
        audio_mode: cur?.audio_mode,
        cover_mode: cur?.cover_mode,
      });
      applyRemoteTimeline(res.timeline);
      toast.success(`Đã tải clip gốc (${res.reference_duration_sec || 0}s)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải clip gốc thất bại");
    } finally {
      setUploadingCoverVideo(false);
    }
  }

  async function handleImportAnimalCoverUrl(url: string): Promise<boolean> {
    const target = draftRef.current;
    const cleaned = url.trim();
    if (!target || !cleaned || uploadingCoverVideo) return false;
    setUploadingCoverVideo(true);
    try {
      const cur = target.animal_cover;
      const res = await importTimelineAnimalCoverUrl(target.id, {
        url: cleaned,
        animal_subject: cur?.animal_subject,
        animal_style: cur?.animal_style,
        audio_mode: cur?.audio_mode,
        cover_mode: cur?.cover_mode,
      });
      applyRemoteTimeline(res.timeline);
      toast.success(`Đã nhập clip gốc (${res.reference_duration_sec || 0}s)`);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không tải được clip từ link");
      return false;
    } finally {
      setUploadingCoverVideo(false);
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
      const prevByIdx = new Map((draft.flow_slots ?? []).map((s) => [s.slot_index, s]));
      const needsSync = nextSlots.some((s) => {
        const prev = prevByIdx.get(s.slot_index);
        return (
          (prev?.voiceover_vi ?? "") !== s.voiceover_vi ||
          (prev?.voice_name ?? "") !== (s.voice_name ?? "") ||
          (prev?.voice_rate ?? null) !== (s.voice_rate ?? null) ||
          (prev?.panel_motion ?? "") !== (s.panel_motion ?? "") ||
          (prev?.clip_volume ?? null) !== (s.clip_volume ?? null) ||
          Boolean(prev?.hard_cut_parts) !== Boolean(s.hard_cut_parts) ||
          (prev?.target_speed ?? null) !== (s.target_speed ?? null) ||
          JSON.stringify(prev?.stage_lines ?? []) !== JSON.stringify(s.stage_lines ?? []) ||
          prev?.flow_mode !== s.flow_mode
        );
      });
      const patched = await patchTimeline(draft.id, { flow_slots: nextSlots });
      if (needsSync) {
        applyRemoteTimeline(patched.timeline);
        const hasAnyVo = nextSlots.some((s) => s.voiceover_vi.trim().length > 0);
        await startActionJob({
          action_type: "flow_sync",
          scope_type: "timeline",
          scope_id: draft.id,
          payload: {
            pace_mode: "smart_fit",
            auto_harmonize: true,
            auto_synthesize_tts: hasAnyVo,
          },
        });
        void timelineJobsQuery.refetch();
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
      const res = await uploadFlowInboxFiles(
        draft.id,
        [file],
        true,
        slotIndex,
        (pct) => {
          setSlotUploadProgress((prev) => ({ ...prev, [slotIndex]: pct }));
        },
        true,
      );
      if (res.timeline) {
        applyRemoteTimeline(res.timeline);
      }
      if (res.sync_job) {
        void timelineJobsQuery.refetch();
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

  async function handleBatchUploadFlowPairs(pairs: Array<{ slotIndex: number; file: File }>) {
    if (!draft) return;
    if (pairs.length === 0) {
      toast.error("Chưa có cảnh nào để gán video");
      return;
    }
    toast.info(`Đang nạp ${pairs.length} clip…`);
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
            isLast,
          );
          uploadedCount += 1;
          if (res.timeline) {
            latestTimeline = res.timeline;
          }
          if (res.sync_job) {
            void timelineJobsQuery.refetch();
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
          await startActionJob({
            action_type: "flow_sync",
            scope_type: "timeline",
            scope_id: draft.id,
            payload: {
              pace_mode: "smart_fit",
              auto_harmonize: true,
            },
          });
          void timelineJobsQuery.refetch();
        } catch {
          // Ignore fallback sync error so original upload error surfaces cleanly.
        }
      }
      toast.error(err instanceof Error ? err.message : "Nạp loạt clip thất bại");
    } finally {
      setBatchUploadStatus("");
    }
  }

  async function handleRunFlowGeneration(
    slotIndices?: number[],
    overrides?: {
      generator?: FlowGeneratorId;
      executionMode?: FlowExecutionMode;
      forceRegenerate?: boolean;
      autoExportVideo?: boolean;
    },
  ) {
    if (!draft) return;
    const rawGen =
      overrides?.generator ??
      draft.flow_generator ??
      activeProject?.default_video_generator ??
      "manual";
    const activeGen =
      generators.length > 0 && !generators.some((g) => g.id === rawGen) ? "manual" : rawGen;
    const activeExecMode =
      overrides?.executionMode ??
      draft.flow_execution_mode ??
      activeProject?.default_execution_mode ??
      "parallel";
    const autoExportFlag =
      overrides?.autoExportVideo !== undefined
        ? overrides.autoExportVideo
        : Boolean(draft.muse_script_session?.auto_export_video);
    try {
      const res = await startFlowGeneration(draft.id, {
        generator: activeGen,
        execution_mode: activeExecMode,
        slot_indices: slotIndices,
        force_regenerate:
          overrides?.forceRegenerate ?? Boolean(slotIndices && slotIndices.length > 0),
        wait: false,
        auto_export_video: autoExportFlag,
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

  async function handleToggleAutoExportVideo(next: boolean) {
    const target = draftRef.current ?? draft;
    if (!target) return;
    const curSess = target.muse_script_session ?? {
      account_id: "",
      account_label: "",
      thread_url: "",
      messages: [],
      turns: [],
      awaiting_review: false,
      auto_export_video: false,
    };
    setDraft((cur) =>
      cur && cur.id === target.id
        ? { ...cur, muse_script_session: { ...curSess, auto_export_video: next } }
        : cur,
    );
    try {
      const res = await patchTimeline(target.id, {
        muse_script_session: { auto_export_video: next },
      });
      applyRemoteTimeline(res.timeline);
    } catch (err) {
      setDraft((cur) =>
        cur && cur.id === target.id ? { ...cur, muse_script_session: curSess } : cur,
      );
      toast.error(err instanceof Error ? err.message : "Không thể lưu tùy chọn xuất tự động");
    }
  }

  async function handleSubmitMusePrompt(payload: MusePromptSubmitPayload) {
    if (!draft) return;
    try {
      const res = await startActionJob({
        action_type: "muse_oneshot",
        scope_type: "timeline",
        scope_id: draft.id,
        payload: {
          timeline_id: draft.id,
          prompt: payload.prompt,
          generator: payload.generator,
          execution_mode: payload.executionMode,
          scene_count: payload.sceneCount,
          ingredient_ids: payload.ingredientIds,
          review_first: payload.reviewFirst,
          auto_export_video: payload.autoExportVideo,
        },
      });
      prevMuseJobIdRef.current = res.job.job_id;
      void timelineJobsQuery.refetch();
      if (!payload.reviewFirst) {
        setMusePromptOpen(false);
      }
      toast.info("Đã gửi yêu cầu kịch bản tới Muse...");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể gửi yêu cầu tới Muse");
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
      const res = await swapFlowSlotTake(draft.id, {
        slot_index: slotIndex,
        filename,
        auto_synthesize_tts: false,
      });
      if (res.timeline) {
        applyRemoteTimeline(res.timeline);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi Take");
    }
  }

  async function handleImportScript2d() {
    if (!draft || importingScript) return;
    const ideaText = scriptIdeaDraft.trim();
    if (!ideaText) {
      toast.error("Vui lòng nhập nội dung kịch bản");
      return;
    }
    const rawCount = Number(scriptSceneCountDraft.trim());
    const parsedCount =
      Number.isFinite(rawCount) && rawCount > 0 ? Math.min(80, Math.round(rawCount)) : 0;
    setImportingScript(true);
    try {
      const res = await upsertFlowStoryboard(draft.id, {
        idea: ideaText,
        scene_count: parsedCount,
        ingredient_ids: draft.flow_ingredient_ids ?? activeProject?.pinned_ingredient_ids ?? [],
        auto_synthesize_tts: true,
        use_llm: true,
      });
      if (res.timeline) {
        applyRemoteTimeline(res.timeline);
      }
      setScriptImportOpen(false);
      toast.success("Đã tách phân cảnh 2D");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tách kịch bản");
    } finally {
      setImportingScript(false);
    }
  }

  const activeExportTaskId = lastRenderedTaskId || draft?.last_task_id || "";
  const exportTaskLiveQuery = useQuery({
    queryKey: ["canvas-export-task", serverId, activeExportTaskId],
    queryFn: () => fetchTaskLive(activeExportTaskId, 0),
    enabled: Boolean(activeExportTaskId),
    refetchInterval: (query) => {
      const st = query.state.data?.task?.state;
      return st !== undefined && st !== 1 && st !== -1 ? 2_000 : false;
    },
  });
  const activeTaskLink = activeExportTaskId
    ? (taskLinksQuery.data?.links?.[activeExportTaskId] ?? null)
    : null;
  const exportTask = exportTaskLiveQuery.data?.task ?? null;
  const isExportTaskRunning = Boolean(
    activeExportTaskId && exportTask && exportTask.state !== 1 && exportTask.state !== -1,
  );

  useEffect(() => {
    if (!activeExportTaskId || !exportTask) return;
    const prev = prevExportStateRef.current;
    prevExportStateRef.current = { taskId: activeExportTaskId, state: exportTask.state };
    if (
      prev &&
      prev.taskId === activeExportTaskId &&
      prev.state !== 1 &&
      prev.state !== -1 &&
      exportTask.state === 1
    ) {
      if (activeTimelineId) {
        void fetchTimeline(activeTimelineId, true)
          .then((refreshed) => {
            lastRemoteUpdatedAtRef.current = refreshed.timeline.updated_at;
            setDraft(refreshed.timeline);
          })
          .catch(() => undefined);
      }
      void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      toast.success("Đã xuất video hoàn chỉnh");
    } else if (
      prev &&
      prev.taskId === activeExportTaskId &&
      prev.state !== 1 &&
      prev.state !== -1 &&
      exportTask.state === -1
    ) {
      toast.error(exportTask.error || "Xuất video thất bại");
    }
  }, [activeExportTaskId, exportTask, activeTimelineId, queryClient]);
  const exportDraft =
    exportTaskLiveQuery.data?.publish_draft ?? activeTaskLink?.publish_draft ?? null;
  const exportSuccessCount = (exportTask?.cross_post_results ?? []).filter(
    (entry) => entry.success,
  ).length;
  let publishStatusLabel = "";
  let publishStatusVariant: AppBadgeVariant = "neutral";
  if (activeExportTaskId) {
    const resolved = resolveTaskPublishBadge(exportTask, exportDraft, {
      includeScheduleTime: true,
    });
    publishStatusLabel = resolved?.label ?? "Chưa đăng";
    publishStatusVariant = resolved?.variant ?? "neutral";
  }
  const hasPendingUnpublishedDraft = Boolean(
    exportDraft &&
      exportTask?.cross_post_state !== "complete" &&
      exportTask?.cross_post_state !== "processing" &&
      exportTask?.cross_post_state !== "pending" &&
      exportSuccessCount === 0,
  );
  const resolvedThumbnailSrc =
    draft && (draft.thumbnail_url || draft.exported_thumbnail_url) && backendInfo
      ? resolveMediaSrc(draft.thumbnail_url || draft.exported_thumbnail_url || "", backendInfo)
      : "";
  const isGeneratingAny = Boolean(draft?.flow_slots?.some((s) => s.status === "generating"));

  useEffect(() => {
    const wasGenerating = wasGeneratingAnyRef.current;
    wasGeneratingAnyRef.current = isGeneratingAny;
    if (!wasGenerating || isGeneratingAny || !activeTimelineId) return;
    void timelineQuery.refetch();
    const timer = window.setTimeout(() => {
      void timelineQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
    }, 1_200);
    return () => window.clearTimeout(timer);
  }, [isGeneratingAny, activeTimelineId, queryClient, timelineQuery]);

  if (timelinesQuery.isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center bg-background p-8 text-sm text-muted-foreground">
        Đang tải không gian dựng phim...
      </div>
    );
  }

  if (timelinesQuery.isError && !draft) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-background p-8 text-center">
        <p className="m-0 text-sm font-medium text-destructive-fg">
          Không tải được danh sách video
        </p>
        <AppButton variant="outline" size="sm" onClick={() => void timelinesQuery.refetch()}>
          Thử lại
        </AppButton>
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
  const generatorHasKey =
    activeGeneratorId === "puppet_2d" ||
    (activeGeneratorId !== "manual" && Boolean(generatorInfo?.configured));
  const isMuseGenerator =
    activeGeneratorId === "muse2api_video" || activeGeneratorId === "muse2api_image";
  const museMigrationLabel = (() => {
    const turns = draft.muse_script_session?.turns ?? [];
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const lbl = (turns[i]?.migrated_from_label ?? "").trim();
      if (lbl) return lbl;
    }
    return "";
  })();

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
              onClick={onBackToVideos}
            />
          )}

          <button
            type="button"
            aria-pressed={isMobileViewport ? mobileSettingsOpen : settingsDockOpen}
            aria-label="Ẩn/hiện cài đặt video"
            title="Cài đặt video"
            onClick={() => {
              if (isMobileViewport) {
                setMobileSettingsOpen((v) => !v);
              } else {
                setSettingsDockOpen((v) => !v);
              }
            }}
            className={[
              "ui-transition inline-flex size-8 items-center justify-center rounded-[7px] border md:size-7",
              (isMobileViewport ? mobileSettingsOpen : settingsDockOpen)
                ? "border-border bg-secondary text-foreground hover:bg-secondary-hover"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground",
            ].join(" ")}
          >
            <PanelLeft className="size-3.5" />
          </button>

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
                  className="h-[var(--ctrl-sm-h)] w-36 rounded-ctrl-sm border border-input bg-input-bg px-2 text-ctrl-sm font-medium text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:w-32 xl:w-44"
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
                    setActiveTimelineId(nextId);
                    onSelectTimeline?.(nextId);
                  }}
                  className="h-[var(--ctrl-sm-h)] max-w-[136px] truncate rounded-ctrl-sm border border-input bg-input-bg px-2 text-ctrl-sm font-medium text-foreground md:max-w-[200px] md:px-1.5 lg:max-w-[260px] xl:max-w-[320px]"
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
          </div>
        </div>

        <div className="flex max-w-full items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:shrink-0 md:flex-nowrap md:pb-0">
          {flowSlots.length > 0 && (
            <label
              title="Chọn nhiều clip (tự xếp cũ -> mới, xem trước & kéo đổi vị trí)"
              className={[
                "ui-transition inline-flex h-[var(--ctrl-sm-h)] shrink-0 items-center justify-center gap-1.5 rounded-ctrl-sm border border-border bg-secondary px-2.5 text-ctrl-sm font-medium text-secondary-foreground hover:bg-secondary-hover has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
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
                aria-label="Nạp loạt clip"
                className="sr-only"
                onChange={(e) => {
                  const picked = e.target.files ? Array.from(e.target.files) : [];
                  e.target.value = "";
                  if (picked.length > 0) setPendingBatchFiles(picked);
                }}
              />
            </label>
          )}

          <AppButton
            size="sm"
            variant="secondary"
            disabled={flowSlots.length === 0}
            onClick={() => setFullPreviewOpen(true)}
          >
            Xem
          </AppButton>

          <AppButton
            size="sm"
            variant="primary"
            loading={rendering || isExportTaskRunning || isTimelineJobRunning}
            disabled={
              draft.v1_clips.length === 0 &&
              !flowSlots.some((s) => Boolean(s.selected_file) || (s.matched_files?.length ?? 0) > 0)
            }
            iconLeft={<Film className="size-3.5" />}
            onClick={() => void handleRender()}
          >
            {isExportTaskRunning ? "Đang xuất" : isTimelineJobRunning ? "Đang đồng bộ" : "Xuất MP4"}
          </AppButton>

          {activeExportTaskId && backendInfo && (
            <>
              <AppButton
                size="sm"
                variant={hasPendingUnpublishedDraft ? "primary" : "outline"}
                iconLeft={<Share2 className="size-3.5" />}
                onClick={() => setPublishOpen(true)}
              >
                {hasPendingUnpublishedDraft ? "Duyệt đăng" : "Đăng"}
              </AppButton>
              <AppButton
                size="sm"
                variant="outline"
                loading={downloadingZip}
                aria-label="Tải xuống"
                title="Tải xuống gói ZIP (MP4 + thumbnail + metadata)"
                iconLeft={<Download className="size-3.5" />}
                onClick={() => void handleDownloadExportZip(activeExportTaskId)}
              >
                Tải xuống
              </AppButton>
              <AppButton
                size="sm"
                variant="ghost"
                aria-label="Mở video đã xuất"
                title="Mở video đã xuất"
                iconLeft={<Eye className="size-3.5" />}
                onClick={() => {
                  setLastRenderedTaskId(activeExportTaskId);
                  setPreviewVideoUrl(
                    resolveMediaSrc(
                      draft.exported_video_url ||
                        `/tasks/${encodeURIComponent(activeExportTaskId)}/final-1.mp4`,
                      backendInfo,
                    ),
                  );
                }}
              />
            </>
          )}
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {mobileSettingsOpen && (
          <div
            aria-hidden="true"
            onClick={() => setMobileSettingsOpen(false)}
            className="fixed inset-0 z-[45] bg-black/60 backdrop-blur-[1px] md:hidden"
          />
        )}

        <aside
          aria-label="Cài đặt video"
          className={[
            "min-h-0 shrink-0 flex-col border-r border-border bg-card",
            mobileSettingsOpen
              ? "fixed inset-y-0 left-0 z-[46] flex w-full max-w-full pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-xl md:static md:z-auto md:pt-0 md:pb-0 md:shadow-none"
              : "hidden",
            settingsDockOpen ? "md:flex md:w-[272px]" : "md:hidden",
          ].join(" ")}
        >
          <FlowSettingsSidebar
            project={activeProject}
            timeline={draft}
            ingredients={ingredients}
            selectedIngredientIds={selectedFlowIngredientIds}
            backendInfo={backendInfo}
            generators={generators}
            generatorId={activeGeneratorId}
            generatorHasKey={generatorHasKey}
            executionMode={activeExecutionMode}
            isGeneratingAny={isGeneratingAny}
            isMusePromptRunning={Boolean(musePromptJob)}
            autoExportVideo={Boolean(draft.muse_script_session?.auto_export_video)}
            thumbnailSrc={resolvedThumbnailSrc}
            uploadingThumbnail={uploadingThumb}
            uploadingCoverVideo={uploadingCoverVideo}
            publishStatusLabel={publishStatusLabel}
            publishStatusVariant={publishStatusVariant}
            onChangeAspect={(aspect) => void handleQuickPatchMeta({ aspect })}
            onChangeResolution={(res) => void handleChangeResolution(res)}
            onChangeGenerator={(flow_generator) => void handleQuickPatchMeta({ flow_generator })}
            onChangeExecutionMode={(flow_execution_mode) =>
              void handleQuickPatchMeta({ flow_execution_mode })
            }
            onChangeAutoExportVideo={(next) => void handleToggleAutoExportVideo(next)}
            onPatchAnimalCover={(patch) => void handlePatchAnimalCover(patch)}
            onUploadAnimalCover={handleUploadAnimalCover}
            onImportAnimalCoverUrl={handleImportAnimalCoverUrl}
            onRunFlowGeneration={() => void handleRunFlowGeneration()}
            onCancelGeneration={() => void handleCancelFlowGeneration()}
            onOpenMusePrompt={() => setMusePromptOpen(true)}
            onOpenScriptImport={() => {
              setScriptIdeaDraft(draft.flow_idea ?? "");
              setScriptSceneCountDraft("");
              setScriptImportOpen(true);
            }}
            onChangeIngredientIds={(ids) => void handleChangeFlowIngredients(ids)}
            onCreateIngredient={
              onCreateIngredient ? () => handleCreateAndAttachIngredient() : undefined
            }
            onOpenIngredients={onOpenIngredients}
            onEditProject={onEditProject}
            onProjectUpdated={() =>
              void queryClient.invalidateQueries({ queryKey: ["studio-projects"] })
            }
            onUploadThumbnail={handleUploadThumbnail}
            onPreviewThumbnail={setPreviewThumbUrl}
            onOpenCostLedger={() => setCostLedgerOpen(true)}
            onCollapse={() => {
              setMobileSettingsOpen(false);
              setSettingsDockOpen(false);
            }}
          />
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {(Boolean(musePromptJob) ||
            (isMuseGenerator &&
              !isGeneratingAny &&
              Boolean(draft.muse_script_session?.awaiting_review) &&
              flowSlots.length > 0)) && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/85 px-3 py-1.5 text-xs">
              {musePromptJob ? (
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <Loader2 className="size-3.5 animate-spin text-primary" />
                  <span>{musePromptJob.label || "Muse đang viết kịch bản..."}</span>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Sparkles className="size-3.5 text-primary" />
                    <span className="font-medium text-foreground">Kịch bản Muse chờ duyệt</span>
                    {draft.muse_script_session?.account_label && (
                      <AppBadge variant="soft">{draft.muse_script_session.account_label}</AppBadge>
                    )}
                    {museMigrationLabel && (
                      <AppBadge variant="warning">Đã bê ngữ cảnh từ {museMigrationLabel}</AppBadge>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <AppButton size="sm" variant="outline" onClick={() => setMusePromptOpen(true)}>
                      Xem & Duyệt
                    </AppButton>
                    <AppButton
                      size="sm"
                      variant="primary"
                      onClick={() =>
                        void handleRunFlowGeneration(undefined, { forceRegenerate: true })
                      }
                    >
                      Dựng cảnh ngay
                    </AppButton>
                  </div>
                </>
              )}
            </div>
          )}

          <FlowNodeCanvas
            timeline={draft}
            project={activeProject}
            ingredients={ingredients}
            selectedIngredientIds={selectedFlowIngredientIds}
            backendInfo={backendInfo}
            generatorId={activeGeneratorId}
            generatorHasKey={generatorHasKey}
            executionMode={activeExecutionMode}
            slotUploadProgress={slotUploadProgress}
            onOpenMusePrompt={() => setMusePromptOpen(true)}
            onOpenScriptImport={() => {
              setScriptIdeaDraft(draft.flow_idea ?? "");
              setScriptSceneCountDraft("");
              setScriptImportOpen(true);
            }}
            onCreateIngredient={onCreateIngredient ? handleCreateAndAttachIngredient : undefined}
            onPatchSlots={handlePatchFlowSlots}
            onUploadSlotFile={handleUploadFlowSlotFile}
            onGenerateSlot={(idx) => handleRunFlowGeneration([idx])}
            onCancelGeneration={handleCancelFlowGeneration}
            onSwapTake={handleSwapTake}
          />
        </div>
      </div>

      <FlowBatchUploadDialog
        open={Boolean(pendingBatchFiles)}
        files={pendingBatchFiles ?? []}
        slots={flowSlots}
        aspect={draft.aspect}
        onClose={() => setPendingBatchFiles(null)}
        onConfirm={(pairs) => {
          setPendingBatchFiles(null);
          void handleBatchUploadFlowPairs(pairs);
        }}
      />

      <FlowFullPreviewDialog
        open={fullPreviewOpen}
        timeline={draft}
        backendInfo={backendInfo}
        canAutoRegenerate={generatorHasKey}
        onClose={() => setFullPreviewOpen(false)}
        onRegenerateSlot={(idx) => void handleRunFlowGeneration([idx])}
        onExportFinal={() => void handleRender()}
      />

      <CostLedgerDialog
        open={costLedgerOpen}
        mode="timeline"
        timeline={draft}
        onClose={() => setCostLedgerOpen(false)}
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
        taskId={activeExportTaskId || null}
        task={exportTask}
        paramsSnapshot={activeTaskLink?.params_snapshot ?? null}
        publishDraft={exportDraft}
        projectSocialDefaults={activeProject?.social_defaults}
        onClose={() => setPublishOpen(false)}
        onOpenProjectSettings={
          onEditProject
            ? () => {
                setPublishOpen(false);
                onEditProject();
              }
            : undefined
        }
        onOpenSocialSettings={onOpenSocialSettings}
        onPublished={() => {
          void taskLinksQuery.refetch();
          void exportTaskLiveQuery.refetch();
        }}
      />

      <AppDialog
        open={scriptImportOpen}
        onClose={() => !importingScript && setScriptImportOpen(false)}
        size="lg"
        title="Nhập kịch bản 2D"
        footer={
          <>
            <AppButton
              size="sm"
              variant="secondary"
              disabled={importingScript}
              onClick={() => setScriptImportOpen(false)}
            >
              Hủy
            </AppButton>
            <AppButton
              size="sm"
              variant="primary"
              loading={importingScript}
              onClick={() => void handleImportScript2d()}
            >
              Tách phân cảnh
            </AppButton>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <AppTextarea
            name="script-import-2d"
            label="Truyện hoặc kịch bản"
            rows={10}
            placeholder="@lieu_nhu_yen (angry, slap_strike): Cô dám nói vậy à?!"
            value={scriptIdeaDraft}
            onChange={setScriptIdeaDraft}
          />
          <AppInput
            type="number"
            name="script-scene-count"
            label="Số cảnh (tùy chọn)"
            min={1}
            max={80}
            placeholder="Tự động"
            value={scriptSceneCountDraft}
            onChange={setScriptSceneCountDraft}
          />
        </div>
      </AppDialog>

      <MusePromptDialog
        open={musePromptOpen}
        projectId={activeProject?.id}
        timeline={draft}
        ingredients={ingredients}
        selectedIngredientIds={selectedFlowIngredientIds}
        generators={generators}
        defaultGenerator={activeGeneratorId}
        defaultExecutionMode={activeExecutionMode}
        runningJob={musePromptJob}
        onClose={() => setMusePromptOpen(false)}
        onSubmitPrompt={handleSubmitMusePrompt}
        onApproveAndGenerate={async ({ generator, executionMode, autoExportVideo }) => {
          setMusePromptOpen(false);
          await handleRunFlowGeneration(undefined, {
            generator,
            executionMode,
            forceRegenerate: true,
            autoExportVideo,
          });
        }}
      />
    </div>
  );
}

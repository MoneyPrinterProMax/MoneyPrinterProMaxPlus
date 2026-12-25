import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  Coins,
  Download,
  ExternalLink,
  Eye,
  Film,
  FolderOpen,
  Pencil,
  Play,
  Plus,
  Settings,
  Share2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppBadge, type AppBadgeVariant } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  createTimeline,
  deleteTask,
  deleteTimeline,
  type FlowGeneratorInfo,
  fetchTaskLinks,
  fetchTasks,
  fetchTimelines,
  formatUsd,
  linkTaskToProject,
  patchTimeline,
  type StudioIngredient,
  type StudioProject,
  startActionJob,
  type TaskProjectLink,
  type TaskStatusRecord,
  type TimelineSummary,
} from "../../shared/api";
import { formatDateTime, resolveTaskTimestamp } from "../../shared/dateTime";
import {
  type BackendInfo,
  downloadTaskExportZip,
  openExternalUrl,
  resolveMediaSrc,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { CostLedgerDialog } from "../canvas/CostLedgerDialog";
import { MusePromptDialog, type MusePromptSubmitPayload } from "../canvas/MusePromptDialog";
import { PublishVideoDialog } from "../tasks/dialog/PublishVideoDialog";
import { useAutoSyncPublishStatus } from "../tasks/useAutoSyncPublishStatus";
import { formatPlatformShortLabel } from "../tasks/utils/publishPlatforms";
import { resolveTaskPublishBadge } from "../tasks/utils/taskStatus";

interface ProjectVideosPageProps {
  serverId: string;
  project: StudioProject;
  backendInfo: BackendInfo | null;
  generators?: FlowGeneratorInfo[];
  ingredients?: StudioIngredient[];
  museEnabled?: boolean;
  onBackToProjects: () => void;
  onOpenTimeline: (timelineId: string) => void;
  onEditProject: () => void;
  onOpenSocialSettings: () => void;
}

type VideoFilter = "all" | "active" | "done" | "published";

function readInitialVideoFilter(): VideoFilter {
  try {
    const val = new URLSearchParams(window.location.search).get("vfilter");
    if (val === "active" || val === "done" || val === "published") return val;
  } catch {
    // Ignore URL errors.
  }
  return "all";
}

interface ProjectVideoRow {
  key: string;
  timeline: TimelineSummary | null;
  task: TaskStatusRecord | null;
  link: TaskProjectLink | null;
  title: string;
  aspect: string;
  metaText: string;
  badgeLabel: string;
  badgeVariant: AppBadgeVariant;
  progress: number;
  isRendering: boolean;
  isDone: boolean;
  isPublished: boolean;
  hasDraftToReview: boolean;
  publishLinks: Array<{ platform: string; url: string }>;
  exportTaskId: string;
  videoSrc: string;
  thumbnailSrc: string;
  updatedAt: number;
}

function buildVideoRow(
  tl: TimelineSummary | null,
  task: TaskStatusRecord | null,
  link: TaskProjectLink | null,
  backendInfo: BackendInfo | null,
): ProjectVideoRow {
  const slotsCount = tl?.flow_slots_count ?? 0;
  const matchedCount = tl?.flow_matched_count ?? 0;
  const v1Count = tl?.v1_count ?? 0;

  let statusLabel = "Nháp";
  let statusVariant: AppBadgeVariant = "neutral";
  let progress = 0;
  let isDone = false;
  let isRendering = false;

  if (task) {
    if (task.state === 1) {
      statusLabel = "Hoàn tất";
      statusVariant = "success";
      progress = 100;
      isDone = true;
    } else if (task.state === -1) {
      statusLabel = "Lỗi xuất";
      statusVariant = "danger";
      progress = Math.max(0, Math.min(99, Number(task.progress) || 0));
    } else {
      progress = Math.max(10, Math.min(99, Number(task.progress) || 0));
      statusLabel = `Đang xuất ${progress}%`;
      statusVariant = "warning";
      isRendering = true;
    }
  } else if (tl?.exported_video_url) {
    statusLabel = "Hoàn tất";
    statusVariant = "success";
    progress = 100;
    isDone = true;
  } else if (slotsCount > 0) {
    if (matchedCount >= slotsCount) {
      statusLabel = "Đủ cảnh";
      statusVariant = "default";
      progress = 90;
    } else if (matchedCount > 0) {
      statusLabel = "Đang dựng";
      statusVariant = "soft";
      progress = Math.min(85, Math.round(15 + (matchedCount / slotsCount) * 70));
    } else {
      statusLabel = "Đang dựng";
      statusVariant = "soft";
      progress = 10;
    }
  } else if (v1Count > 0) {
    statusLabel = "Đang dựng";
    statusVariant = "soft";
    progress = 50;
  }

  const successLinks = (task?.cross_post_results ?? [])
    .filter((entry) => entry.success && Boolean(entry.url))
    .map((entry) => ({ platform: entry.platform, url: String(entry.url ?? "") }));

  const resolvedPublish = resolveTaskPublishBadge(task, link?.publish_draft);
  const isPublished = Boolean(resolvedPublish?.isPublished);
  const publishLabel = resolvedPublish?.label ?? "";
  const publishVariant: AppBadgeVariant = resolvedPublish?.variant ?? "neutral";
  const hasDraftToReview = Boolean(resolvedPublish?.hasDraftToReview);

  const badgeLabel = isDone && publishLabel ? publishLabel : statusLabel;
  const badgeVariant = isDone && publishLabel ? publishVariant : statusVariant;

  const exportTaskId = tl?.last_task_id || task?.task_id || "";
  const rawVideo = tl?.exported_video_url || task?.videos?.[0] || task?.combined_videos?.[0] || "";
  const videoSrc = rawVideo && backendInfo ? resolveMediaSrc(rawVideo, backendInfo) : "";
  const rawThumb = tl?.thumbnail_url || tl?.exported_thumbnail_url || "";
  const thumbnailSrc = rawThumb && backendInfo ? resolveMediaSrc(rawThumb, backendInfo) : "";

  const duration = Math.round(tl?.total_duration || tl?.target_duration_sec || 0);
  const aspect = tl?.aspect || String(task?.params?.video_aspect || "9:16");
  const resolution = (tl?.resolution || "1080p").toUpperCase();
  const scenesPart =
    slotsCount > 0 ? `${matchedCount}/${slotsCount} cảnh` : v1Count > 0 ? `${v1Count} clip` : "";

  const fallbackSubject =
    String(link?.params_snapshot?.video_subject || task?.params?.video_subject || "").trim() ||
    (task ? "Video không tiêu đề" : "Video mới");

  const updatedAt = tl?.updated_at || resolveTaskTimestamp(task, link) || 0;
  const formattedUpdatedAt = updatedAt > 0 ? formatDateTime(updatedAt) : "";
  const metaParts = [
    ...(scenesPart ? [scenesPart] : []),
    aspect,
    resolution,
    ...(duration > 0 ? [`~${duration}s`] : []),
    ...(tl?.cost_summary && tl.cost_summary.total_cost_usd > 0
      ? [formatUsd(tl.cost_summary.total_cost_usd)]
      : []),
    ...(formattedUpdatedAt && formattedUpdatedAt !== "-" ? [formattedUpdatedAt] : []),
  ];

  return {
    key: tl ? `tl:${tl.id}` : `task:${task?.task_id ?? "unknown"}`,
    timeline: tl,
    task,
    link,
    title: tl?.name || fallbackSubject,
    aspect,
    metaText: metaParts.join(" · "),
    badgeLabel,
    badgeVariant,
    progress,
    isRendering,
    isDone,
    isPublished,
    hasDraftToReview,
    publishLinks: successLinks,
    exportTaskId,
    videoSrc,
    thumbnailSrc,
    updatedAt,
  };
}

export function ProjectVideosPage({
  serverId,
  project,
  backendInfo,
  generators = [],
  ingredients = [],
  museEnabled = true,
  onBackToProjects,
  onOpenTimeline,
  onEditProject,
  onOpenSocialSettings,
}: ProjectVideosPageProps) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<VideoFilter>(readInitialVideoFilter);
  const [creating, setCreating] = useState(false);
  const [museCreateOpen, setMuseCreateOpen] = useState(false);
  const [museCreating, setMuseCreating] = useState(false);
  const [previewRow, setPreviewRow] = useState<{
    title: string;
    src: string;
    exportTaskId: string;
    rowKey: string;
  } | null>(null);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [publishTarget, setPublishTarget] = useState<ProjectVideoRow | null>(null);
  const [costLedgerOpen, setCostLedgerOpen] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [deleteBusyKey, setDeleteBusyKey] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [renameBusyKey, setRenameBusyKey] = useState<string | null>(null);
  const [failedThumbKeys, setFailedThumbKeys] = useState<Record<string, string>>({});
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (filter === "all") url.searchParams.delete("vfilter");
      else url.searchParams.set("vfilter", filter);
      window.history.replaceState({}, "", url);
    } catch {
      // Ignore history API errors.
    }
  }, [filter]);

  useEffect(() => {
    if (!editingKey) return;
    const id = window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(id);
  }, [editingKey]);

  useEffect(() => {
    if (!confirmDeleteKey) return;
    function handleOutsidePointerDown(e: PointerEvent) {
      const target = e.target;
      if (target instanceof Element && target.closest("[data-confirm-delete]")) return;
      setConfirmDeleteKey(null);
    }
    document.addEventListener("pointerdown", handleOutsidePointerDown);
    return () => document.removeEventListener("pointerdown", handleOutsidePointerDown);
  }, [confirmDeleteKey]);

  const timelinesQuery = useQuery({
    queryKey: ["studio-timelines", serverId, project.id],
    queryFn: () => fetchTimelines(project.id),
  });

  const tasksQuery = useQuery({
    queryKey: ["tasks-list", serverId, "project-hub"],
    queryFn: () => fetchTasks(1, 100),
    refetchInterval: (query) => {
      const list = query.state.data?.tasks ?? [];
      const anyRunning = list.some(
        (t) =>
          (t.state !== 1 && t.state !== -1) ||
          t.cross_post_state === "pending" ||
          t.cross_post_state === "processing",
      );
      return anyRunning ? 2_500 : false;
    },
  });

  const linksQuery = useQuery({
    queryKey: ["studio-task-links", serverId],
    queryFn: fetchTaskLinks,
  });

  const timelines = timelinesQuery.data?.timelines ?? [];
  const tasks = tasksQuery.data?.tasks ?? [];
  const taskLinks = linksQuery.data?.links ?? {};

  useAutoSyncPublishStatus(serverId, tasks, taskLinks);

  const rows = useMemo(() => {
    const tasksById = new Map(tasks.map((t) => [t.task_id, t]));
    const timelineIds = new Set(timelines.map((tl) => tl.id));
    const claimedTaskIds = new Set<string>();
    const list: ProjectVideoRow[] = [];

    for (const tl of timelines) {
      const task = tl.last_task_id ? (tasksById.get(tl.last_task_id) ?? null) : null;
      if (task) claimedTaskIds.add(task.task_id);
      const link = tl.last_task_id ? (taskLinks[tl.last_task_id] ?? null) : null;
      list.push(buildVideoRow(tl, task, link, backendInfo));
    }

    for (const task of tasks) {
      if (claimedTaskIds.has(task.task_id)) continue;
      const link = taskLinks[task.task_id];
      if (!link || link.project_id !== project.id) continue;
      const linkedTimelineId = (link.params_snapshot?.timeline_id || task.timeline_id || "").trim();
      const hasExternalPublish =
        task.cross_post_state === "complete" ||
        Boolean(task.cross_post_results?.some((entry) => entry.success));
      if (linkedTimelineId && timelineIds.has(linkedTimelineId) && !hasExternalPublish) continue;
      list.push(buildVideoRow(null, task, link, backendInfo));
    }

    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return list;
  }, [timelines, tasks, taskLinks, project.id, backendInfo]);

  const filteredRows = useMemo(() => {
    if (filter === "active") return rows.filter((r) => !r.isDone);
    if (filter === "done") return rows.filter((r) => r.isDone);
    if (filter === "published") return rows.filter((r) => r.isPublished);
    return rows;
  }, [rows, filter]);

  async function handleCreateVideo() {
    if (creating) return;
    setCreating(true);
    try {
      const nextNum = timelines.length + 1;
      const created = await createTimeline({
        project_id: project.id,
        name: `Video ${nextNum}`,
      });
      await queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      await queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      onOpenTimeline(created.timeline.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo video mới");
    } finally {
      setCreating(false);
    }
  }

  async function handleCreateWithMuse(payload: MusePromptSubmitPayload) {
    if (museCreating) return;
    setMuseCreating(true);
    try {
      const nextNum = timelines.length + 1;
      const created = await createTimeline({
        project_id: project.id,
        name: `Video ${nextNum}`,
        flow_generator: payload.generator,
        flow_execution_mode: payload.executionMode,
        flow_ingredient_ids: payload.ingredientIds,
      });
      await startActionJob({
        action_type: "muse_oneshot",
        scope_type: "timeline",
        scope_id: created.timeline.id,
        payload: {
          timeline_id: created.timeline.id,
          prompt: payload.prompt,
          generator: payload.generator,
          execution_mode: payload.executionMode,
          scene_count: payload.sceneCount,
          ingredient_ids: payload.ingredientIds,
          review_first: payload.reviewFirst,
          auto_export_video: payload.autoExportVideo,
        },
      });
      await queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      await queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      setMuseCreateOpen(false);
      toast.info("Đã tạo video và gửi yêu cầu tới Muse...");
      onOpenTimeline(created.timeline.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo video bằng Muse");
    } finally {
      setMuseCreating(false);
    }
  }

  const hasMuseGenerator =
    museEnabled && generators.some((g) => g.id === "muse2api_video" || g.id === "muse2api_image");

  async function handleDeleteRow(row: ProjectVideoRow) {
    if (confirmDeleteKey !== row.key) {
      setConfirmDeleteKey(row.key);
      return;
    }
    setDeleteBusyKey(row.key);
    try {
      if (row.timeline) {
        await deleteTimeline(row.timeline.id);
        await queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
        await queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
        await queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
        await queryClient.invalidateQueries({ queryKey: ["project-cost-ledger"] });
      } else if (row.task) {
        await deleteTask(row.task.task_id);
        await queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
      }
      setConfirmDeleteKey(null);
      toast.success("Đã xóa video");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa video");
    } finally {
      setDeleteBusyKey(null);
    }
  }

  function startRenameRow(row: ProjectVideoRow) {
    setConfirmDeleteKey(null);
    setEditingKey(row.key);
    setEditingTitle(row.title);
  }

  function cancelRenameRow() {
    setEditingKey(null);
    setEditingTitle("");
  }

  async function handleDownloadZip(taskId: string, title: string, key: string) {
    if (!backendInfo || !taskId || downloadingKey) return;
    setDownloadingKey(key);
    try {
      await downloadTaskExportZip(taskId, title, backendInfo);
      toast.success("Đã tải xuống gói ZIP");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải xuống gói ZIP thất bại");
    } finally {
      setDownloadingKey(null);
    }
  }

  async function handleSaveRowTitle(row: ProjectVideoRow) {
    if (renameBusyKey === row.key) return;
    const trimmed = editingTitle.trim().slice(0, 80);
    if (!trimmed) {
      toast.error("Vui lòng nhập tên video");
      return;
    }
    if (trimmed === row.title) {
      cancelRenameRow();
      return;
    }
    setRenameBusyKey(row.key);
    try {
      if (row.timeline) {
        await patchTimeline(row.timeline.id, { name: trimmed });
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["studio-timelines"] }),
          queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] }),
          queryClient.invalidateQueries({
            queryKey: ["studio-timeline", serverId, row.timeline.id],
          }),
        ]);
      } else if (row.task) {
        await linkTaskToProject(row.task.task_id, {
          project_id: row.link?.project_id ?? project.id,
          ingredient_ids: row.link?.ingredient_ids ?? [],
          params_snapshot: {
            ...(row.link?.params_snapshot ?? {}),
            video_subject: trimmed,
          },
        });
        await queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
      }
      cancelRenameRow();
      toast.success("Đã đổi tên video");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi tên video");
    } finally {
      setRenameBusyKey(null);
    }
  }

  const aspect = String(project.default_params?.video_aspect ?? "9:16");
  const resolution = String(project.resolution ?? "1080p").toUpperCase();
  const duration = project.target_duration_sec ?? 60;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5 border-b border-border bg-card px-3 py-2 sm:px-4 lg:flex lg:justify-between lg:gap-3">
        <div className="order-1 flex min-w-0 items-center gap-1.5 lg:flex-1">
          <button
            type="button"
            aria-label="Dự án"
            title="Quay lại danh sách dự án"
            onClick={onBackToProjects}
            className="ui-transition inline-flex size-9 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none md:h-8 md:w-auto md:gap-1.5 md:px-2"
          >
            <ArrowLeft className="size-4 md:size-3.5" />
            <span className="hidden text-xs font-medium md:inline">Dự án</span>
          </button>

          <h1 className="m-0 min-w-0 truncate text-page font-semibold tracking-[-0.015em] text-foreground">
            {project.name}
          </h1>

          <span className="hidden shrink-0 text-xs text-muted-foreground tabular-nums xl:inline">
            · {aspect} · {resolution} · ~{duration}s
          </span>
        </div>

        <div className="order-3 col-span-2 flex items-center justify-between gap-2 overflow-x-auto lg:order-2 lg:shrink-0">
          <AppTabs
            size="sm"
            value={filter}
            onChange={setFilter}
            items={[
              { key: "all", label: `Tất cả (${rows.length})` },
              { key: "active", label: "Đang làm" },
              { key: "done", label: "Hoàn tất" },
              { key: "published", label: "Đã đăng" },
            ]}
          />
        </div>

        <div className="order-2 flex shrink-0 items-center gap-1.5 lg:order-3">
          <AppButton
            size="sm"
            variant="outline"
            aria-label="Sổ chi phí dự án"
            title="Xem chi phí AI toàn dự án"
            iconLeft={<Coins className="size-3.5" />}
            onClick={() => setCostLedgerOpen(true)}
            className="tabular-nums"
          >
            <span className="hidden sm:inline">Chi phí </span>
            <span className="font-mono">{formatUsd(project.cost_summary?.total_cost_usd)}</span>
          </AppButton>
          <button
            type="button"
            aria-label="Cấu hình dự án"
            title="Cấu hình dự án"
            onClick={onEditProject}
            className="ui-transition inline-flex size-9 items-center justify-center rounded-[8px] border border-border bg-muted text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none md:size-8"
          >
            <Settings className="size-4 md:size-3.5" />
          </button>

          {hasMuseGenerator && (
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<Sparkles className="size-3.5" />}
              onClick={() => setMuseCreateOpen(true)}
            >
              Tạo bằng Muse
            </AppButton>
          )}

          <AppButton
            size="sm"
            variant="primary"
            loading={creating}
            iconLeft={<Plus className="size-3.5" />}
            onClick={() => void handleCreateVideo()}
          >
            Tạo video mới
          </AppButton>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
        <div className="overflow-hidden rounded-[12px] border border-border bg-card">
          {filteredRows.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-10 text-center">
              <p className="m-0 text-xs font-medium text-muted-foreground">Chưa có video nào</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {hasMuseGenerator && (
                  <AppButton
                    size="sm"
                    variant="outline"
                    iconLeft={<Sparkles className="size-3.5" />}
                    onClick={() => setMuseCreateOpen(true)}
                  >
                    Tạo bằng Muse
                  </AppButton>
                )}
                <AppButton
                  size="sm"
                  variant="primary"
                  loading={creating}
                  iconLeft={<Plus className="size-3.5" />}
                  onClick={() => void handleCreateVideo()}
                >
                  Tạo video mới
                </AppButton>
              </div>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {filteredRows.map((row) => {
                const confirmDel = confirmDeleteKey === row.key;
                const busyDel = deleteBusyKey === row.key;
                const timelineRow = row.timeline;
                const canPublish = Boolean(row.task && row.task.state === 1 && row.videoSrc);
                const thumbSizeClass =
                  row.aspect === "16:9"
                    ? "h-14 w-24 sm:h-16 sm:w-28"
                    : row.aspect === "1:1"
                      ? "size-16 sm:size-18"
                      : "h-24 w-14 sm:h-24 sm:w-14";

                const handleThumbActivate = () => {
                  if (row.videoSrc) {
                    setPreviewRow({
                      title: row.title,
                      src: row.videoSrc,
                      exportTaskId: row.exportTaskId,
                      rowKey: row.key,
                    });
                  } else if (timelineRow) {
                    onOpenTimeline(timelineRow.id);
                  }
                };

                return (
                  <article
                    key={row.key}
                    className="ui-transition flex items-start gap-3 p-3 hover:bg-muted/50 sm:items-center sm:px-4"
                  >
                    <button
                      type="button"
                      disabled={!row.videoSrc && !timelineRow}
                      aria-label={row.videoSrc ? `Xem thử ${row.title}` : `Mở ${row.title}`}
                      onClick={handleThumbActivate}
                      className={[
                        "group/thumb relative shrink-0 overflow-hidden rounded-[8px] border border-border bg-stage focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none disabled:cursor-default",
                        thumbSizeClass,
                      ].join(" ")}
                    >
                      {row.thumbnailSrc && failedThumbKeys[row.key] !== row.thumbnailSrc ? (
                        <img
                          src={row.thumbnailSrc}
                          alt={row.title}
                          loading="lazy"
                          onError={() =>
                            setFailedThumbKeys((prev) => ({
                              ...prev,
                              [row.key]: row.thumbnailSrc,
                            }))
                          }
                          className="size-full object-cover"
                        />
                      ) : (
                        <span className="flex size-full items-center justify-center text-muted-foreground">
                          <Film className="size-4" />
                        </span>
                      )}
                      {row.videoSrc && (
                        <span className="absolute right-1 bottom-1 inline-flex size-5 items-center justify-center rounded-full bg-black/70 text-white transition-transform group-hover/thumb:scale-105">
                          <Play className="size-2.5 fill-current" />
                        </span>
                      )}
                    </button>

                    <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0 flex-1 space-y-1">
                        {editingKey === row.key ? (
                          <form
                            className="flex items-center gap-1.5"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleSaveRowTitle(row);
                            }}
                          >
                            <input
                              ref={renameInputRef}
                              type="text"
                              name="video-title"
                              autoComplete="off"
                              aria-label="Tên video"
                              maxLength={80}
                              disabled={renameBusyKey === row.key}
                              value={editingTitle}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancelRenameRow();
                                }
                              }}
                              className="ui-transition h-[var(--ctrl-sm-h)] min-w-0 flex-1 rounded-ctrl-sm border border-input bg-input-bg px-2.5 text-ctrl-sm font-medium text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none sm:max-w-xs"
                            />
                            <AppButton
                              type="submit"
                              size="sm"
                              variant="primary"
                              loading={renameBusyKey === row.key}
                              aria-label="Lưu tên video"
                              iconLeft={<Check className="size-3.5" />}
                            />
                            <AppButton
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={renameBusyKey === row.key}
                              aria-label="Hủy đổi tên"
                              iconLeft={<X className="size-3.5" />}
                              onClick={cancelRenameRow}
                            />
                          </form>
                        ) : (
                          <div className="flex items-start justify-between gap-1.5 sm:justify-start">
                            {timelineRow ? (
                              <button
                                type="button"
                                onClick={() => onOpenTimeline(timelineRow.id)}
                                className="group min-w-0 text-left focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none"
                              >
                                <span className="line-clamp-2 text-[13px] leading-snug font-semibold tracking-[-0.01em] text-foreground group-hover:text-primary sm:line-clamp-1 sm:text-sm">
                                  {row.title}
                                </span>
                              </button>
                            ) : (
                              <span className="line-clamp-2 text-[13px] leading-snug font-semibold tracking-[-0.01em] text-foreground sm:line-clamp-1 sm:text-sm">
                                {row.title}
                              </span>
                            )}

                            <div className="flex shrink-0 items-center gap-0.5 sm:ml-1">
                              <button
                                type="button"
                                aria-label={`Đổi tên ${row.title}`}
                                title="Đổi tên video"
                                onClick={() => startRenameRow(row)}
                                className="ui-transition inline-flex size-8 items-center justify-center rounded-[7px] text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none md:size-7"
                              >
                                <Pencil className="size-3.5" />
                              </button>
                              <span data-confirm-delete className="inline-flex sm:hidden">
                                {confirmDel ? (
                                  <AppButton
                                    size="sm"
                                    variant="danger"
                                    loading={busyDel}
                                    aria-label="Xác nhận xóa"
                                    iconLeft={<Trash2 className="size-3.5" />}
                                    onClick={() => void handleDeleteRow(row)}
                                  >
                                    Xóa
                                  </AppButton>
                                ) : (
                                  <button
                                    type="button"
                                    aria-label={`Xóa ${row.title}`}
                                    title="Xóa video"
                                    onClick={() => void handleDeleteRow(row)}
                                    className="ui-transition inline-flex size-8 items-center justify-center rounded-[7px] text-muted-foreground hover:bg-secondary hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none"
                                  >
                                    <Trash2 className="size-3.5" />
                                  </button>
                                )}
                              </span>
                            </div>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
                          <AppBadge size="sm" variant={row.badgeVariant} label={row.badgeLabel} />
                          <span className="truncate">{row.metaText}</span>
                          {row.publishLinks.map((entry) => (
                            <button
                              key={entry.platform}
                              type="button"
                              onClick={() => void openExternalUrl(entry.url)}
                              className="ui-transition inline-flex h-6 items-center gap-1 rounded-[5px] border border-border bg-muted px-1.5 text-[11px] font-medium text-foreground hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none"
                            >
                              <span>{formatPlatformShortLabel(entry.platform)}</span>
                              <ExternalLink className="size-2.5 text-muted-foreground" />
                            </button>
                          ))}
                        </div>

                        {row.isRendering && (
                          <div className="flex max-w-xs items-center gap-2 pt-0.5">
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
                              <div
                                style={{ width: `${row.progress}%` }}
                                className="h-full rounded-full bg-primary transition-[width] duration-200 motion-reduce:transition-none"
                              />
                            </div>
                            <span className="text-[11px] font-medium text-foreground tabular-nums">
                              {row.progress}%
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {timelineRow && (
                          <AppButton
                            size="sm"
                            variant={canPublish && row.hasDraftToReview ? "secondary" : "primary"}
                            iconLeft={<FolderOpen className="size-3.5" />}
                            onClick={() => onOpenTimeline(timelineRow.id)}
                          >
                            Mở Canvas
                          </AppButton>
                        )}
                        {canPublish && (
                          <AppButton
                            size="sm"
                            variant={row.hasDraftToReview ? "primary" : "outline"}
                            iconLeft={<Share2 className="size-3.5" />}
                            onClick={() => setPublishTarget(row)}
                          >
                            {row.hasDraftToReview ? "Duyệt đăng" : "Đăng"}
                          </AppButton>
                        )}
                        {row.videoSrc && (
                          <AppButton
                            size="sm"
                            variant="outline"
                            aria-label="Xem"
                            title="Xem video"
                            iconLeft={<Eye className="size-3.5" />}
                            onClick={() =>
                              setPreviewRow({
                                title: row.title,
                                src: row.videoSrc,
                                exportTaskId: row.exportTaskId,
                                rowKey: row.key,
                              })
                            }
                          >
                            <span className="hidden lg:inline">Xem</span>
                          </AppButton>
                        )}
                        {row.isDone && row.exportTaskId && backendInfo && (
                          <AppButton
                            size="sm"
                            variant="outline"
                            loading={downloadingKey === row.key}
                            aria-label="Tải xuống"
                            title="Tải gói ZIP"
                            iconLeft={<Download className="size-3.5" />}
                            onClick={() =>
                              void handleDownloadZip(row.exportTaskId, row.title, row.key)
                            }
                          >
                            <span className="hidden lg:inline">Tải xuống</span>
                          </AppButton>
                        )}
                        <span data-confirm-delete className="hidden sm:inline-flex">
                          {confirmDel ? (
                            <AppButton
                              size="sm"
                              variant="danger"
                              loading={busyDel}
                              aria-label="Xác nhận xóa"
                              iconLeft={<Trash2 className="size-3.5" />}
                              onClick={() => void handleDeleteRow(row)}
                            >
                              Xác nhận
                            </AppButton>
                          ) : (
                            <button
                              type="button"
                              aria-label={`Xóa ${row.title}`}
                              title="Xóa video"
                              onClick={() => void handleDeleteRow(row)}
                              className="ui-transition inline-flex size-8 items-center justify-center rounded-[7px] text-muted-foreground hover:bg-secondary hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          )}
                        </span>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <AppDialog
        open={Boolean(previewRow)}
        onClose={() => setPreviewRow(null)}
        size="md"
        title={previewRow?.title ?? ""}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            {previewRow?.exportTaskId && backendInfo ? (
              <AppButton
                size="sm"
                variant="primary"
                loading={downloadingKey === previewRow.rowKey}
                iconLeft={<Download className="size-3.5" />}
                onClick={() =>
                  void handleDownloadZip(
                    previewRow.exportTaskId,
                    previewRow.title,
                    previewRow.rowKey,
                  )
                }
              >
                Tải xuống
              </AppButton>
            ) : (
              <span />
            )}
            <AppButton size="sm" variant="secondary" onClick={() => setPreviewRow(null)}>
              Đóng
            </AppButton>
          </div>
        }
      >
        {previewRow && (
          <video
            controls
            autoPlay
            src={previewRow.src}
            className="max-h-[68vh] w-full rounded-[8px] bg-black"
          >
            <track kind="captions" />
          </video>
        )}
      </AppDialog>

      <PublishVideoDialog
        open={Boolean(publishTarget?.task)}
        serverId={serverId}
        taskId={publishTarget?.task?.task_id ?? null}
        task={publishTarget?.task}
        paramsSnapshot={publishTarget?.link?.params_snapshot}
        publishDraft={publishTarget?.link?.publish_draft}
        projectSocialDefaults={project.social_defaults}
        onClose={() => setPublishTarget(null)}
        onOpenProjectSettings={() => {
          setPublishTarget(null);
          onEditProject();
        }}
        onOpenSocialSettings={onOpenSocialSettings}
        onPublished={() => {
          void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
        }}
      />

      <CostLedgerDialog
        open={costLedgerOpen}
        mode="project"
        project={project}
        serverId={serverId}
        onClose={() => setCostLedgerOpen(false)}
      />

      {hasMuseGenerator && (
        <MusePromptDialog
          open={museCreateOpen}
          projectId={project.id}
          timeline={null}
          ingredients={ingredients}
          selectedIngredientIds={project.pinned_ingredient_ids ?? []}
          generators={generators}
          defaultGenerator={
            project.default_video_generator === "muse2api_image"
              ? "muse2api_image"
              : "muse2api_video"
          }
          defaultExecutionMode={project.default_execution_mode ?? "parallel"}
          submitting={museCreating}
          onClose={() => setMuseCreateOpen(false)}
          onSubmitPrompt={handleCreateWithMuse}
        />
      )}
    </div>
  );
}

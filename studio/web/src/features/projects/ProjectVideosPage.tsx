import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  Pencil,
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
import { AppCard } from "../../components/ui/AppCard";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  createTimeline,
  deleteTask,
  deleteTimeline,
  fetchTaskLinks,
  fetchTasks,
  fetchTimelines,
  linkTaskToProject,
  patchProject,
  patchTimeline,
  type StudioIngredient,
  type StudioProject,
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
import { FlowIngredientPicker } from "../canvas/FlowIngredientPicker";
import { PublishVideoDialog } from "../tasks/dialog/PublishVideoDialog";
import { formatPlatformShortLabel, formatShortScheduleVi } from "../tasks/utils/publishPlatforms";

interface ProjectVideosPageProps {
  serverId: string;
  project: StudioProject;
  ingredients: StudioIngredient[];
  backendInfo: BackendInfo | null;
  onBackToProjects: () => void;
  onOpenTimeline: (timelineId: string) => void;
  onEditProject: () => void;
  onCreateIngredient?: (onCreated?: (saved: StudioIngredient) => void) => void;
  onOpenIngredients: () => void;
  onOpenQuickStudio?: () => void;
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
  subtitle: string;
  scenesText: string;
  statusLabel: string;
  statusVariant: AppBadgeVariant;
  progress: number;
  isDone: boolean;
  isPublished: boolean;
  publishLabel: string;
  publishVariant: AppBadgeVariant;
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
      statusLabel = "Đang xuất";
      statusVariant = "warning";
      progress = Math.max(10, Math.min(99, Number(task.progress) || 0));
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

  let isPublished = false;
  let publishLabel = "Chưa đăng";
  let publishVariant: AppBadgeVariant = "neutral";

  if (task?.cross_post_state === "complete" || successLinks.length > 0) {
    isPublished = true;
    publishLabel =
      task?.cross_post_scheduled_at || link?.publish_draft?.approval_state === "scheduled"
        ? "Đã hẹn giờ"
        : "Đã đăng";
    publishVariant = "success";
  } else if (task?.cross_post_state === "processing" || task?.cross_post_state === "pending") {
    publishLabel = "Đang đăng";
    publishVariant = "warning";
  } else if (task?.cross_post_state === "failed") {
    publishLabel = "Lỗi đăng";
    publishVariant = "danger";
  } else if (link?.publish_draft?.approval_state === "approved") {
    publishLabel = "Đã duyệt chờ hẹn";
    publishVariant = "outline";
  } else if (link?.publish_draft) {
    publishLabel = link.publish_draft.scheduled_at
      ? `Nháp hẹn ${formatShortScheduleVi(link.publish_draft.scheduled_at)}`
      : "Chờ duyệt";
    publishVariant = "default";
  }

  const exportTaskId = tl?.last_task_id || task?.task_id || "";
  const rawVideo = tl?.exported_video_url || task?.videos?.[0] || task?.combined_videos?.[0] || "";
  const videoSrc = rawVideo && backendInfo ? resolveMediaSrc(rawVideo, backendInfo) : "";
  const rawThumb = tl?.thumbnail_url || tl?.exported_thumbnail_url || "";
  const thumbnailSrc = rawThumb && backendInfo ? resolveMediaSrc(rawThumb, backendInfo) : "";

  const duration = Math.round(tl?.total_duration || tl?.target_duration_sec || 0);
  const aspect = tl?.aspect || String(task?.params?.video_aspect || "9:16");
  const resolution = (tl?.resolution || "1080p").toUpperCase();

  const fallbackSubject =
    String(link?.params_snapshot?.video_subject || task?.params?.video_subject || "").trim() ||
    (task ? "Video không tiêu đề" : "Video mới");

  const updatedAt = tl?.updated_at || resolveTaskTimestamp(task, link) || 0;
  const formattedUpdatedAt = updatedAt > 0 ? formatDateTime(updatedAt) : "";

  return {
    key: tl ? `tl:${tl.id}` : `task:${task?.task_id ?? "unknown"}`,
    timeline: tl,
    task,
    link,
    title: tl?.name || fallbackSubject,
    subtitle: `${aspect} · ${resolution}${duration > 0 ? ` · ~${duration}s` : ""}${formattedUpdatedAt && formattedUpdatedAt !== "-" ? ` · ${formattedUpdatedAt}` : ""}`,
    scenesText:
      slotsCount > 0 ? `${matchedCount}/${slotsCount}` : v1Count > 0 ? `${v1Count} clip` : "-",
    statusLabel,
    statusVariant,
    progress,
    isDone,
    isPublished,
    publishLabel,
    publishVariant,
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
  ingredients,
  backendInfo,
  onBackToProjects,
  onOpenTimeline,
  onEditProject,
  onCreateIngredient,
  onOpenIngredients,
  onOpenQuickStudio,
  onOpenSocialSettings,
}: ProjectVideosPageProps) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<VideoFilter>(() => readInitialVideoFilter());
  const [creating, setCreating] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [renameBusyKey, setRenameBusyKey] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [deleteBusyKey, setDeleteBusyKey] = useState<string | null>(null);
  const [previewRow, setPreviewRow] = useState<{
    title: string;
    src: string;
    exportTaskId: string;
    rowKey: string;
  } | null>(null);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [publishTarget, setPublishTarget] = useState<ProjectVideoRow | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!editingKey) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [editingKey]);

  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (filter === "all") params.delete("vfilter");
      else params.set("vfilter", filter);
      const nextSearch = params.toString();
      const targetUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
      const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (targetUrl !== currentUrl) {
        window.history.replaceState(null, "", targetUrl);
      }
    } catch {
      // Ignore history errors.
    }
  }, [filter]);

  useEffect(() => {
    if (!confirmDeleteKey) return;
    const timer = window.setTimeout(() => setConfirmDeleteKey(null), 4_000);
    function onDocPointerDown(e: PointerEvent) {
      if (!(e.target as HTMLElement | null)?.closest("[data-confirm-delete]")) {
        setConfirmDeleteKey(null);
      }
    }
    document.addEventListener("pointerdown", onDocPointerDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", onDocPointerDown);
    };
  }, [confirmDeleteKey]);

  const timelinesQuery = useQuery({
    queryKey: ["studio-timelines", serverId, project.id],
    queryFn: () => fetchTimelines(project.id),
    refetchInterval: 5_000,
  });

  const tasksQuery = useQuery({
    queryKey: ["tasks-list", serverId],
    queryFn: () => fetchTasks(1, 100),
    refetchInterval: (query) => {
      const list = query.state.data?.tasks ?? [];
      return list.some((t) => t.state !== 1 && t.state !== -1) ? 3_000 : false;
    },
  });

  const linksQuery = useQuery({
    queryKey: ["studio-task-links", serverId],
    queryFn: fetchTaskLinks,
  });

  const timelines = timelinesQuery.data?.timelines ?? [];
  const tasks = tasksQuery.data?.tasks ?? [];
  const taskLinks = linksQuery.data?.links ?? {};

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

  const pinnedIdsRef = useRef<string[]>(project.pinned_ingredient_ids ?? []);
  pinnedIdsRef.current = project.pinned_ingredient_ids ?? [];

  async function handleChangePinnedIngredients(nextIds: string[]) {
    try {
      await patchProject(project.id, { pinned_ingredient_ids: nextIds });
      await queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể cập nhật nguyên liệu");
    }
  }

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
      <header className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5 sm:px-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <AppButton
            size="sm"
            variant="ghost"
            iconLeft={<ArrowLeft className="size-3.5" />}
            onClick={onBackToProjects}
          >
            Dự án
          </AppButton>

          <h1 className="m-0 max-w-64 truncate text-sm font-semibold tracking-[-0.01em] text-foreground">
            {project.name}
          </h1>

          <div className="flex flex-wrap items-center gap-1">
            <AppBadge size="sm" variant="outline" label={aspect} />
            <AppBadge size="sm" variant="outline" label={resolution} />
            <AppBadge size="sm" variant="neutral" label={`~${duration}s`} />
          </div>

          <FlowIngredientPicker
            ingredients={ingredients}
            selectedIds={project.pinned_ingredient_ids ?? []}
            projectId={project.id}
            backendInfo={backendInfo}
            onChange={(nextIds) => void handleChangePinnedIngredients(nextIds)}
            onCreateIngredient={
              onCreateIngredient
                ? () =>
                    onCreateIngredient((saved) => {
                      const cur = pinnedIdsRef.current;
                      if (!cur.includes(saved.id)) {
                        void handleChangePinnedIngredients([...cur, saved.id]);
                      }
                    })
                : undefined
            }
            onOpenIngredients={onOpenIngredients}
          />

          <button
            type="button"
            aria-label="Cấu hình dự án"
            title="Cấu hình dự án"
            onClick={onEditProject}
            className="ui-transition inline-flex size-9 items-center justify-center rounded-[7px] border border-border bg-muted text-muted-foreground hover:bg-secondary hover:text-foreground md:size-7"
          >
            <Settings className="size-4 md:size-3.5" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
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
          {onOpenQuickStudio && (
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<Sparkles className="size-3.5" />}
              onClick={onOpenQuickStudio}
            >
              Stock · Phụ đề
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
        <AppCard noPadding>
          {filteredRows.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-8 text-center">
              <p className="m-0 text-xs font-medium text-muted-foreground">Chưa có video nào</p>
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
          ) : (
            <div className="md:overflow-x-auto">
              <table className="block w-full border-collapse text-xs tabular-nums md:table">
                <thead className="hidden md:table-header-group">
                  <tr className="border-b border-border bg-muted text-left text-xs font-medium text-muted-foreground">
                    <th scope="col" className="px-3 py-2">
                      Video
                    </th>
                    <th scope="col" className="px-3 py-2">
                      Cảnh
                    </th>
                    <th scope="col" className="px-3 py-2">
                      Trạng thái
                    </th>
                    <th scope="col" className="px-3 py-2">
                      Tiến độ
                    </th>
                    <th scope="col" className="px-3 py-2">
                      Đăng kênh
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="block divide-y divide-border md:table-row-group">
                  {filteredRows.map((row) => {
                    const confirmDel = confirmDeleteKey === row.key;
                    const busyDel = deleteBusyKey === row.key;
                    const timelineRow = row.timeline;
                    return (
                      <tr
                        key={row.key}
                        className="ui-transition flex flex-col gap-2.5 p-3 hover:bg-muted/60 md:table-row md:p-0"
                      >
                        <td className="block p-0 md:table-cell md:px-3 md:py-2">
                          {editingKey === row.key ? (
                            <div>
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
                                  className="ui-transition h-9 w-52 max-w-full rounded-[7px] border border-input bg-input-bg px-2.5 text-base font-medium text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none sm:w-64 md:h-8 md:text-[13px]"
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
                              <div className="mt-0.5 text-[11px] text-muted-foreground">
                                {row.subtitle}
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-start justify-between gap-2 md:justify-start">
                              {row.thumbnailSrc && (
                                <img
                                  src={row.thumbnailSrc}
                                  alt={row.title}
                                  className="h-11 w-7 shrink-0 rounded-[5px] border border-border object-cover"
                                />
                              )}
                              {timelineRow ? (
                                <button
                                  type="button"
                                  onClick={() => onOpenTimeline(timelineRow.id)}
                                  className="group min-w-0 text-left"
                                >
                                  <div className="font-semibold text-foreground group-hover:text-primary">
                                    {row.title}
                                  </div>
                                  <div className="text-[11px] text-muted-foreground">
                                    {row.subtitle}
                                  </div>
                                </button>
                              ) : (
                                <div className="min-w-0">
                                  <div className="font-semibold text-foreground">{row.title}</div>
                                  <div className="text-[11px] text-muted-foreground">
                                    {row.subtitle}
                                  </div>
                                </div>
                              )}
                              <button
                                type="button"
                                aria-label={`Đổi tên ${row.title}`}
                                title="Đổi tên video"
                                onClick={() => startRenameRow(row)}
                                className="ui-transition inline-flex size-8 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground hover:bg-secondary hover:text-foreground md:mt-0.5 md:size-7"
                              >
                                <Pencil className="size-3.5" />
                              </button>
                            </div>
                          )}
                        </td>

                        <td className="inline-flex items-center gap-1.5 p-0 font-medium text-foreground md:table-cell md:px-3 md:py-2">
                          <span className="text-[11px] text-muted-foreground md:hidden">Cảnh:</span>
                          <span>{row.scenesText}</span>
                        </td>

                        <td className="inline-flex items-center gap-1.5 p-0 md:table-cell md:px-3 md:py-2">
                          <AppBadge size="sm" variant={row.statusVariant} label={row.statusLabel} />
                        </td>

                        <td className="block p-0 md:table-cell md:px-3 md:py-2">
                          <div className="flex w-full items-center gap-2 md:w-32">
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
                              <div
                                style={{ width: `${row.progress}%` }}
                                className={[
                                  "h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none",
                                  row.statusVariant === "danger"
                                    ? "bg-destructive"
                                    : row.isDone
                                      ? "bg-success"
                                      : "bg-primary",
                                ].join(" ")}
                              />
                            </div>
                            <span className="w-9 text-right text-xs font-medium text-foreground">
                              {row.progress}%
                            </span>
                          </div>
                        </td>

                        <td className="block p-0 md:table-cell md:px-3 md:py-2">
                          <div className="inline-flex flex-wrap items-center gap-1.5">
                            <AppBadge
                              size="sm"
                              variant={row.publishVariant}
                              label={row.publishLabel}
                            />
                            {row.publishLinks.map((entry) => (
                              <AppButton
                                key={entry.platform}
                                size="sm"
                                variant="ghost"
                                iconRight={<ExternalLink className="size-3" />}
                                onClick={() => void openExternalUrl(entry.url)}
                              >
                                {formatPlatformShortLabel(entry.platform)}
                              </AppButton>
                            ))}
                          </div>
                        </td>

                        <td className="block p-0 md:table-cell md:px-3 md:py-2 md:text-right">
                          <div className="flex flex-wrap items-center gap-1.5 md:inline-flex md:justify-end">
                            {timelineRow && (
                              <AppButton
                                size="sm"
                                variant="primary"
                                iconLeft={<FolderOpen className="size-3.5" />}
                                onClick={() => onOpenTimeline(timelineRow.id)}
                              >
                                Mở Canvas
                              </AppButton>
                            )}
                            {row.videoSrc && (
                              <AppButton
                                size="sm"
                                variant="outline"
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
                                Xem
                              </AppButton>
                            )}
                            {row.isDone && row.exportTaskId && backendInfo && (
                              <AppButton
                                size="sm"
                                variant="outline"
                                loading={downloadingKey === row.key}
                                iconLeft={<Download className="size-3.5" />}
                                onClick={() =>
                                  void handleDownloadZip(row.exportTaskId, row.title, row.key)
                                }
                              >
                                Tải xuống
                              </AppButton>
                            )}
                            {row.task && row.task.state === 1 && row.videoSrc && (
                              <AppButton
                                size="sm"
                                variant="outline"
                                iconLeft={<Share2 className="size-3.5" />}
                                onClick={() => setPublishTarget(row)}
                              >
                                Đăng
                              </AppButton>
                            )}
                            <span data-confirm-delete className="inline-flex">
                              <AppButton
                                size="sm"
                                variant={confirmDel ? "danger" : "ghost"}
                                loading={busyDel}
                                aria-label={confirmDel ? "Xác nhận xóa" : `Xóa ${row.title}`}
                                iconLeft={<Trash2 className="size-3.5" />}
                                onClick={() => void handleDeleteRow(row)}
                              >
                                {confirmDel ? "Xác nhận" : ""}
                              </AppButton>
                            </span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </AppCard>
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
        onOpenSocialSettings={onOpenSocialSettings}
        onPublished={() => {
          void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
        }}
      />
    </div>
  );
}

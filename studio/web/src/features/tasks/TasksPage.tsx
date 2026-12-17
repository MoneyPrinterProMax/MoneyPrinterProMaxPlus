import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookmarkPlus,
  Download,
  ExternalLink,
  Eye,
  Film,
  RefreshCw,
  RotateCcw,
  Share2,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  deleteTask,
  fetchTaskLinks,
  fetchTasks,
  promoteMaterialToIngredient,
  type StudioProject,
  type TaskProjectLink,
  type TaskStatusRecord,
} from "../../shared/api";
import { formatDateTime, resolveTaskTimestamp } from "../../shared/dateTime";
import { CROSS_POST_STATE_VI, VI } from "../../shared/i18n";
import {
  type BackendInfo,
  downloadTaskExportZip,
  getBackendInfo,
  openExternalUrl,
  resolveMediaSrc,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { PublishVideoDialog } from "./dialog/PublishVideoDialog";
import { TaskDeleteDialog } from "./dialog/TaskDeleteDialog";
import { SocialAnalyticsPanel } from "./SocialAnalyticsPanel";
import { formatPlatformShortLabel, formatShortScheduleVi } from "./utils/publishPlatforms";
import { getTaskStateBadge } from "./utils/taskStatus";

type TasksViewMode = "videos" | "analytics";

interface TasksPageProps {
  serverId?: string;
  projects?: StudioProject[];
  activeProject?: StudioProject | null;
  view?: TasksViewMode;
  onViewChange?: (next: TasksViewMode) => void;
  onRemixTask?: (task: TaskStatusRecord, link?: TaskProjectLink | null) => void;
  onCreateNew?: () => void;
  onOpenTimeline?: (projectId: string, timelineId: string) => void;
  onOpenSocialSettings?: () => void;
}

type FilterKey = "all" | "processing" | "done" | "failed";
type ProjectScopeKey = "all" | "current";

function extractVideoBasename(raw: string): string {
  const withoutQuery = raw.split("?")[0] ?? raw;
  const parts = withoutQuery.split(/[/\\]/);
  return parts[parts.length - 1] || withoutQuery;
}

export function TasksPage({
  serverId = "local",
  projects = [],
  activeProject = null,
  view,
  onViewChange,
  onRemixTask,
  onCreateNew,
  onOpenTimeline,
  onOpenSocialSettings,
}: TasksPageProps) {
  const queryClient = useQueryClient();
  const [internalView, setInternalView] = useState<TasksViewMode>(() => {
    try {
      return new URLSearchParams(window.location.search).get("view") === "analytics"
        ? "analytics"
        : "videos";
    } catch {
      return "videos";
    }
  });
  const activeView: TasksViewMode = view ?? internalView;
  const handleViewChange = (next: TasksViewMode) => {
    if (view === undefined) setInternalView(next);
    onViewChange?.(next);
  };
  const [filter, setFilter] = useState<FilterKey>("all");
  const [projectScope, setProjectScope] = useState<ProjectScopeKey>("all");
  const [deleteTarget, setDeleteTarget] = useState<{
    taskId: string;
    title: string;
    publishedAt: number | null;
  } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [downloadingTaskId, setDownloadingTaskId] = useState<string | null>(null);
  const [publishTask, setPublishTask] = useState<TaskStatusRecord | null>(null);
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [previewTask, setPreviewTask] = useState<{
    task: TaskStatusRecord;
    subject: string;
    src: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void getBackendInfo().then((info) => {
      if (active) setBackendInfo(info);
    });
    return () => {
      active = false;
    };
  }, []);

  const tasksQuery = useQuery({
    queryKey: ["tasks-list", serverId],
    queryFn: () => fetchTasks(1, 50),
    refetchInterval: (query) => {
      const list = query.state.data?.tasks ?? [];
      return list.some(
        (item) =>
          (item.state !== 1 && item.state !== -1) ||
          item.cross_post_state === "pending" ||
          item.cross_post_state === "processing",
      )
        ? 3_000
        : false;
    },
  });

  const linksQuery = useQuery({
    queryKey: ["studio-task-links", serverId],
    queryFn: fetchTaskLinks,
  });

  const taskLinks = linksQuery.data?.links ?? {};
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const tasks = tasksQuery.data?.tasks ?? [];
  const filteredTasks = useMemo(() => {
    const scoped =
      projectScope === "current" && activeProject
        ? tasks.filter((item) => taskLinks[item.task_id]?.project_id === activeProject.id)
        : tasks;
    if (filter === "all") return scoped;
    if (filter === "done") return scoped.filter((item) => item.state === 1);
    if (filter === "failed") return scoped.filter((item) => item.state === -1);
    return scoped.filter((item) => item.state !== 1 && item.state !== -1);
  }, [tasks, filter, projectScope, activeProject, taskLinks]);

  async function handleOpenPreview(task: TaskStatusRecord, subject: string) {
    const raw = task.videos?.[0] ?? task.combined_videos?.[0];
    if (!raw) return;
    const info = await getBackendInfo();
    setBackendInfo(info);
    setPreviewTask({
      task,
      subject,
      src: resolveMediaSrc(raw, info),
    });
  }

  async function handleDownloadZip(taskId: string, title: string) {
    if (!taskId || downloadingTaskId) return;
    setDownloadingTaskId(taskId);
    try {
      const info = backendInfo ?? (await getBackendInfo());
      setBackendInfo(info);
      await downloadTaskExportZip(taskId, title, info);
      toast.success("Đã tải xuống gói ZIP");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải xuống gói ZIP thất bại");
    } finally {
      setDownloadingTaskId(null);
    }
  }

  async function handlePromoteTaskVideo(
    task: TaskStatusRecord,
    rawVideo: string,
    subject: string,
    link?: TaskProjectLink,
  ) {
    setPromotingId(task.task_id);
    try {
      await promoteMaterialToIngredient({
        source_type: "task_video",
        task_id: task.task_id,
        filename: extractVideoBasename(rawVideo),
        name: subject && subject !== "-" ? subject.slice(0, 60) : task.task_id.slice(0, 8),
        kind: "footage",
        project_id: link?.project_id ?? activeProject?.id,
      });
      await queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
      await queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      toast.success("Đã lưu thành nguyên liệu");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể lưu nguyên liệu");
    } finally {
      setPromotingId(null);
    }
  }

  async function handleConfirmDelete(taskId: string) {
    setDeleteBusy(true);
    try {
      await deleteTask(taskId);
      await tasksQuery.refetch();
      toast.success("Đã xóa tác vụ");
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa tác vụ");
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="m-0 text-page font-semibold tracking-[-0.015em] text-foreground">
            {VI.tabTasks}
          </h1>
          <AppTabs<TasksViewMode>
            size="sm"
            variant="segmented"
            aria-label="Chế độ xem lịch sử"
            value={activeView}
            onChange={handleViewChange}
            items={[
              { key: "videos", label: "Video đã xuất" },
              { key: "analytics", label: "Phân tích kênh" },
            ]}
          />
        </div>
        {activeView === "videos" && (
          <div className="flex flex-wrap items-center gap-1.5">
            {activeProject && (
              <AppTabs
                size="sm"
                value={projectScope}
                onChange={setProjectScope}
                items={[
                  { key: "all", label: VI.allProjectsFilter },
                  { key: "current", label: VI.currentProjectFilter },
                ]}
              />
            )}
            <AppTabs
              size="sm"
              value={filter}
              onChange={setFilter}
              items={[
                { key: "all", label: `Tất cả (${tasks.length})` },
                { key: "processing", label: "Đang xử lý" },
                { key: "done", label: "Hoàn tất" },
                { key: "failed", label: "Thất bại" },
              ]}
            />
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<RefreshCw className="size-3.5" />}
              loading={tasksQuery.isFetching}
              onClick={() => {
                void tasksQuery.refetch();
                void linksQuery.refetch();
              }}
            >
              {VI.refreshBtn}
            </AppButton>
          </div>
        )}
      </div>

      {activeView === "analytics" ? (
        <SocialAnalyticsPanel
          serverId={serverId}
          projects={projects}
          activeProject={activeProject}
          projectScope={projectScope}
          onProjectScopeChange={setProjectScope}
          onOpenTimeline={onOpenTimeline}
          onOpenSocialSettings={onOpenSocialSettings}
        />
      ) : (
        <AppCard noPadding>
          {tasksQuery.isError && tasks.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-8 text-center">
              <p className="m-0 text-xs font-medium text-destructive-fg">
                Không tải được danh sách video
              </p>
              <AppButton variant="outline" size="sm" onClick={() => void tasksQuery.refetch()}>
                Thử lại
              </AppButton>
            </div>
          ) : filteredTasks.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-8 text-center">
              <Film className="size-4 text-muted-foreground" />
              <p className="m-0 text-xs font-medium text-muted-foreground">{VI.noTasks}</p>
              {filter === "all" && onCreateNew && (
                <AppButton variant="primary" size="sm" onClick={onCreateNew}>
                  {VI.createFirstVideoBtn}
                </AppButton>
              )}
            </div>
          ) : (
            <div className="md:overflow-x-auto">
              <table className="block w-full border-collapse text-xs tabular-nums md:table">
                <thead className="hidden md:table-header-group">
                  <tr className="border-b border-border bg-muted text-left text-xs font-medium text-muted-foreground">
                    <th scope="col" className="px-3 py-2 whitespace-nowrap">
                      Thời gian xuất bản
                    </th>
                    <th scope="col" className="px-3 py-2">
                      {VI.subjectLabel}
                    </th>
                    <th scope="col" className="px-3 py-2">
                      {VI.projectLabel}
                    </th>
                    <th scope="col" className="px-3 py-2">
                      {VI.statusLabel}
                    </th>
                    <th scope="col" className="px-3 py-2">
                      Tiến độ
                    </th>
                    <th scope="col" className="px-3 py-2">
                      Đăng chéo
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="block divide-y divide-border md:table-row-group">
                  {filteredTasks.map((task) => {
                    const badge = getTaskStateBadge(task.state);
                    const link = taskLinks[task.task_id];
                    const linkedProject = link?.project_id
                      ? projectMap.get(link.project_id)
                      : undefined;
                    const fallbackScript =
                      typeof task.script === "string" && task.script.trim()
                        ? task.script.trim().slice(0, 64)
                        : "-";
                    const subject = String(
                      link?.params_snapshot?.video_subject ||
                        task.params?.video_subject ||
                        fallbackScript,
                    );
                    const rawVideo = task.videos?.[0] ?? task.combined_videos?.[0];
                    const hasVideo = Boolean(rawVideo);
                    const isBusy = task.state !== 1 && task.state !== -1;
                    const crossPostLabel = task.cross_post_state
                      ? (CROSS_POST_STATE_VI[task.cross_post_state] ?? task.cross_post_state)
                      : null;
                    const crossLinks = (task.cross_post_results ?? []).filter(
                      (item) => item.success && Boolean(item.url),
                    );
                    const publishedAt = resolveTaskTimestamp(task, link);
                    return (
                      <tr
                        key={task.task_id}
                        className="ui-transition flex flex-col gap-2 p-3 hover:bg-muted/60 md:table-row md:p-0"
                      >
                        <td className="block p-0 whitespace-nowrap text-[11px] text-muted-foreground tabular-nums md:table-cell md:px-3 md:py-2 md:text-xs">
                          {formatDateTime(publishedAt)}
                        </td>
                        <td className="block p-0 font-semibold text-foreground md:table-cell md:max-w-xs md:truncate md:px-3 md:py-2 md:font-medium">
                          {subject}
                        </td>
                        <td className="inline-flex items-center gap-1.5 p-0 md:table-cell md:px-3 md:py-2">
                          {linkedProject ? (
                            <AppBadge size="sm" variant="outline" label={linkedProject.name} />
                          ) : (
                            <span className="hidden text-muted-foreground md:inline">-</span>
                          )}
                        </td>
                        <td className="inline-flex items-center gap-1.5 p-0 md:table-cell md:px-3 md:py-2">
                          <AppBadge size="sm" variant={badge.variant} label={badge.label} />
                        </td>
                        <td className="inline-flex items-center gap-1.5 p-0 font-medium text-foreground md:table-cell md:px-3 md:py-2">
                          <span className="text-[11px] text-muted-foreground md:hidden">
                            Tiến độ:
                          </span>
                          <span>{task.progress}%</span>
                        </td>
                        <td className="block p-0 md:table-cell md:px-3 md:py-2">
                          <div className="inline-flex flex-wrap items-center gap-1.5">
                            {crossPostLabel ? (
                              <AppBadge
                                size="sm"
                                variant={
                                  task.cross_post_state === "complete"
                                    ? "success"
                                    : task.cross_post_state === "failed"
                                      ? "danger"
                                      : "outline"
                                }
                                label={
                                  task.cross_post_state === "complete" &&
                                  (task.cross_post_scheduled_at ||
                                    link?.publish_draft?.approval_state === "scheduled")
                                    ? "Đã hẹn giờ"
                                    : crossPostLabel
                                }
                              />
                            ) : link?.publish_draft?.approval_state === "approved" ? (
                              <AppBadge size="sm" variant="outline" label="Đã duyệt chờ hẹn" />
                            ) : link?.publish_draft ? (
                              <AppBadge
                                size="sm"
                                variant="default"
                                label={
                                  link.publish_draft.scheduled_at
                                    ? `Nháp hẹn ${formatShortScheduleVi(link.publish_draft.scheduled_at)}`
                                    : VI.publishDraftBadge
                                }
                              />
                            ) : (
                              <span className="hidden text-muted-foreground md:inline">-</span>
                            )}
                            {crossLinks.map((entry) => (
                              <AppButton
                                key={entry.platform}
                                size="sm"
                                variant="ghost"
                                iconRight={<ExternalLink className="size-3" />}
                                onClick={() => void openExternalUrl(entry.url ?? "")}
                              >
                                {formatPlatformShortLabel(entry.platform)}
                              </AppButton>
                            ))}
                          </div>
                        </td>
                        <td className="block p-0 md:table-cell md:px-3 md:py-2 md:text-right">
                          <div className="flex flex-wrap items-center gap-1.5 md:inline-flex md:justify-end">
                            {hasVideo && (
                              <AppButton
                                size="sm"
                                variant="outline"
                                iconLeft={<Eye className="size-3.5" />}
                                onClick={() => void handleOpenPreview(task, subject)}
                              >
                                Xem
                              </AppButton>
                            )}
                            {onRemixTask && (
                              <AppButton
                                size="sm"
                                variant="outline"
                                iconLeft={<RotateCcw className="size-3.5" />}
                                onClick={() => onRemixTask(task, link ?? null)}
                              >
                                {VI.reloadToStudioBtn}
                              </AppButton>
                            )}
                            {task.state === 1 && rawVideo && (
                              <AppButton
                                size="sm"
                                variant="outline"
                                title={VI.saveAsIngredientBtn}
                                aria-label={`${VI.saveAsIngredientBtn} ${subject}`}
                                loading={promotingId === task.task_id}
                                iconLeft={<BookmarkPlus className="size-3.5" />}
                                onClick={() =>
                                  void handlePromoteTaskVideo(task, rawVideo, subject, link)
                                }
                              />
                            )}
                            {task.state === 1 && hasVideo && (
                              <AppButton
                                size="sm"
                                variant={
                                  link?.publish_draft && !task.cross_post_state
                                    ? "primary"
                                    : "outline"
                                }
                                iconLeft={<Share2 className="size-3.5" />}
                                onClick={() => setPublishTask(task)}
                              >
                                {link?.publish_draft && !task.cross_post_state
                                  ? VI.publishReviewBtn
                                  : VI.publishShortBtn}
                              </AppButton>
                            )}
                            {task.state === 1 && hasVideo && (
                              <AppButton
                                size="sm"
                                variant="outline"
                                loading={downloadingTaskId === task.task_id}
                                aria-label={VI.downloadVideoBtn}
                                iconLeft={<Download className="size-3.5" />}
                                onClick={() => void handleDownloadZip(task.task_id, subject)}
                              />
                            )}
                            <AppButton
                              size="sm"
                              variant="danger"
                              disabled={isBusy}
                              iconLeft={<Trash2 className="size-3.5" />}
                              aria-label={VI.deleteBtn}
                              onClick={() =>
                                setDeleteTarget({
                                  taskId: task.task_id,
                                  title: subject,
                                  publishedAt,
                                })
                              }
                            />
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
      )}

      <TaskDeleteDialog
        open={Boolean(deleteTarget)}
        taskId={deleteTarget?.taskId ?? null}
        taskTitle={deleteTarget?.title}
        publishedAt={deleteTarget?.publishedAt}
        busy={deleteBusy}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
      />

      <PublishVideoDialog
        open={Boolean(publishTask)}
        serverId={serverId}
        taskId={publishTask?.task_id ?? null}
        task={publishTask}
        paramsSnapshot={publishTask ? taskLinks[publishTask.task_id]?.params_snapshot : null}
        publishDraft={publishTask ? taskLinks[publishTask.task_id]?.publish_draft : null}
        projectSocialDefaults={
          (publishTask
            ? projectMap.get(taskLinks[publishTask.task_id]?.project_id ?? "")?.social_defaults
            : null) ?? activeProject?.social_defaults
        }
        onClose={() => setPublishTask(null)}
        onOpenSocialSettings={onOpenSocialSettings}
        onPublished={() => void tasksQuery.refetch()}
      />

      <AppDialog
        open={Boolean(previewTask)}
        onClose={() => setPreviewTask(null)}
        size="md"
        title={
          previewTask?.subject && previewTask.subject !== "-" ? previewTask.subject : "Xem video"
        }
        footer={
          <>
            {previewTask && previewTask.task.state === 1 && (
              <AppButton
                size="sm"
                variant="primary"
                loading={downloadingTaskId === previewTask.task.task_id}
                iconLeft={<Download className="size-3.5" />}
                onClick={() =>
                  void handleDownloadZip(previewTask.task.task_id, previewTask.subject)
                }
              >
                {VI.downloadVideoBtn}
              </AppButton>
            )}
            <AppButton size="sm" variant="secondary" onClick={() => setPreviewTask(null)}>
              {VI.closeLabel}
            </AppButton>
          </>
        }
      >
        {previewTask && (
          <video
            controls
            autoPlay
            src={previewTask.src}
            className="max-h-[65vh] w-full rounded-[8px] bg-black"
          >
            <track kind="captions" />
          </video>
        )}
      </AppDialog>
    </div>
  );
}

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
import { CROSS_POST_STATE_VI, VI } from "../../shared/i18n";
import {
  type BackendInfo,
  getBackendInfo,
  openExternalUrl,
  resolveDownloadUrl,
  resolveMediaSrc,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { PublishVideoDialog } from "./dialog/PublishVideoDialog";
import { TaskDeleteDialog } from "./dialog/TaskDeleteDialog";
import { getTaskStateBadge } from "./utils/taskStatus";

interface TasksPageProps {
  serverId?: string;
  projects?: StudioProject[];
  activeProject?: StudioProject | null;
  onRemixTask?: (task: TaskStatusRecord, link?: TaskProjectLink | null) => void;
  onCreateNew?: () => void;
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
  onRemixTask,
  onCreateNew,
  onOpenSocialSettings,
}: TasksPageProps) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<FilterKey>("all");
  const [projectScope, setProjectScope] = useState<ProjectScopeKey>("all");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [publishTask, setPublishTask] = useState<TaskStatusRecord | null>(null);
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [previewTask, setPreviewTask] = useState<{
    task: TaskStatusRecord;
    subject: string;
    src: string;
    downloadUrl: string;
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
      downloadUrl: resolveDownloadUrl(raw, info),
    });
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
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-xl font-semibold tracking-[-0.02em] text-foreground">
          {VI.tabTasks}
        </h1>
        <div className="flex flex-wrap items-center gap-2">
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
      </div>

      <AppCard noPadding>
        {filteredTasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
            <div className="flex size-11 items-center justify-center rounded-full bg-secondary text-muted-foreground">
              <Film className="size-5" />
            </div>
            <p className="m-0 text-sm font-medium text-foreground">{VI.noTasks}</p>
            {filter === "all" && onCreateNew && (
              <AppButton variant="primary" size="sm" onClick={onCreateNew}>
                {VI.createFirstVideoBtn}
              </AppButton>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[13px] tabular-nums">
              <thead>
                <tr className="border-b border-border bg-muted text-left text-xs font-medium text-muted-foreground">
                  <th scope="col" className="px-4 py-3">
                    Mã
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {VI.subjectLabel}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {VI.projectLabel}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {VI.statusLabel}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Tiến độ
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Đăng chéo
                  </th>
                  <th scope="col" className="px-4 py-3 text-right">
                    Thao tác
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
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
                  const downloadHref =
                    rawVideo && backendInfo ? resolveDownloadUrl(rawVideo, backendInfo) : "";
                  const isBusy = task.state !== 1 && task.state !== -1;
                  const crossPostLabel = task.cross_post_state
                    ? (CROSS_POST_STATE_VI[task.cross_post_state] ?? task.cross_post_state)
                    : null;
                  const crossLinks = (task.cross_post_results ?? []).filter(
                    (item) => item.success && Boolean(item.url),
                  );
                  return (
                    <tr key={task.task_id} className="ui-transition hover:bg-muted/60">
                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                        {task.task_id.slice(0, 12)}
                      </td>
                      <td className="max-w-xs truncate px-4 py-3 font-medium text-foreground">
                        {subject}
                      </td>
                      <td className="px-4 py-3">
                        {linkedProject ? (
                          <AppBadge size="sm" variant="outline" label={linkedProject.name} />
                        ) : (
                          <span className="text-muted-foreground">-</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <AppBadge size="sm" variant={badge.variant} label={badge.label} />
                      </td>
                      <td className="px-4 py-3 font-medium text-foreground">{task.progress}%</td>
                      <td className="px-4 py-3">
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
                              label={crossPostLabel}
                            />
                          ) : link?.publish_draft ? (
                            <AppBadge size="sm" variant="default" label={VI.publishDraftBadge} />
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                          {crossLinks.map((entry) => (
                            <AppButton
                              key={entry.platform}
                              size="sm"
                              variant="ghost"
                              iconRight={<ExternalLink className="size-3" />}
                              onClick={() => void openExternalUrl(entry.url ?? "")}
                            >
                              {entry.platform === "youtube" ? "YT" : "FB"}
                            </AppButton>
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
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
                          {downloadHref && (
                            <AppButton
                              size="sm"
                              variant="outline"
                              href={downloadHref}
                              download
                              aria-label={VI.downloadVideoBtn}
                              iconLeft={<Download className="size-3.5" />}
                            />
                          )}
                          <AppButton
                            size="sm"
                            variant="danger"
                            disabled={isBusy}
                            iconLeft={<Trash2 className="size-3.5" />}
                            aria-label={VI.deleteBtn}
                            onClick={() => setDeleteTarget(task.task_id)}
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

      <TaskDeleteDialog
        open={Boolean(deleteTarget)}
        taskId={deleteTarget}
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
        title={previewTask?.subject || previewTask?.task.task_id || ""}
        footer={
          <>
            {previewTask?.downloadUrl && (
              <AppButton
                size="sm"
                variant="primary"
                href={previewTask.downloadUrl}
                download
                iconLeft={<Download className="size-3.5" />}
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

import { useQuery } from "@tanstack/react-query";
import { Download, ExternalLink, Eye, Film, RefreshCw, Share2, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppTabs } from "../../components/ui/AppTabs";
import { deleteTask, fetchTasks, type TaskStatusRecord } from "../../shared/api";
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
  onCreateNew?: () => void;
  onOpenSocialSettings?: () => void;
}

type FilterKey = "all" | "processing" | "done" | "failed";

export function TasksPage({
  serverId = "local",
  onCreateNew,
  onOpenSocialSettings,
}: TasksPageProps) {
  const [filter, setFilter] = useState<FilterKey>("all");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [publishTask, setPublishTask] = useState<TaskStatusRecord | null>(null);
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [previewTask, setPreviewTask] = useState<{
    task: TaskStatusRecord;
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

  const tasks = tasksQuery.data?.tasks ?? [];
  const filteredTasks = useMemo(() => {
    if (filter === "all") return tasks;
    if (filter === "done") return tasks.filter((item) => item.state === 1);
    if (filter === "failed") return tasks.filter((item) => item.state === -1);
    return tasks.filter((item) => item.state !== 1 && item.state !== -1);
  }, [tasks, filter]);

  async function handleOpenPreview(task: TaskStatusRecord) {
    const raw = task.videos?.[0] ?? task.combined_videos?.[0];
    if (!raw) return;
    const info = await getBackendInfo();
    setBackendInfo(info);
    setPreviewTask({
      task,
      src: resolveMediaSrc(raw, info),
      downloadUrl: resolveDownloadUrl(raw, info),
    });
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
            onClick={() => tasksQuery.refetch()}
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
                  const subject = String(task.params?.video_subject ?? "-");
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
                              onClick={() => handleOpenPreview(task)}
                            >
                              Xem
                            </AppButton>
                          )}
                          {task.state === 1 && hasVideo && (
                            <AppButton
                              size="sm"
                              variant="outline"
                              iconLeft={<Share2 className="size-3.5" />}
                              onClick={() => setPublishTask(task)}
                            >
                              {VI.publishShortBtn}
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
        onClose={() => setPublishTask(null)}
        onOpenSocialSettings={onOpenSocialSettings}
        onPublished={() => void tasksQuery.refetch()}
      />

      <AppDialog
        open={Boolean(previewTask)}
        onClose={() => setPreviewTask(null)}
        size="md"
        title={String(previewTask?.task.params?.video_subject || previewTask?.task.task_id || "")}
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

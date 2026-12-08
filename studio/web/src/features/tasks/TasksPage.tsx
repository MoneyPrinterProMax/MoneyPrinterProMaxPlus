import { useQuery } from "@tanstack/react-query";
import { Eye, RefreshCw, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppTabs } from "../../components/ui/AppTabs";
import { deleteTask, fetchTasks, type TaskStatusRecord } from "../../shared/api";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { getBackendInfo, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { TaskDeleteDialog } from "./dialog/TaskDeleteDialog";
import { getTaskStateBadge } from "./utils/taskStatus";

interface TasksPageProps {
  locale: Locale;
}

type FilterKey = "all" | "processing" | "done" | "failed";

export function TasksPage({ locale }: TasksPageProps) {
  const t = MESSAGES[locale];
  const [filter, setFilter] = useState<FilterKey>("all");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [previewTask, setPreviewTask] = useState<{ task: TaskStatusRecord; src: string } | null>(
    null,
  );

  const tasksQuery = useQuery({
    queryKey: ["tasks-list"],
    queryFn: () => fetchTasks(1, 50),
    refetchInterval: 4000,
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
    setPreviewTask({ task, src: resolveMediaSrc(raw, info) });
  }

  async function handleConfirmDelete(taskId: string) {
    setDeleteBusy(true);
    try {
      await deleteTask(taskId);
      await tasksQuery.refetch();
      toast.success(locale === "vi" ? "Đã xóa tác vụ" : "Task deleted");
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <>
      <AppCard
        title={t.tabTasks}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <AppTabs
              size="sm"
              value={filter}
              onChange={setFilter}
              items={[
                {
                  key: "all",
                  label: locale === "vi" ? `Tất cả (${tasks.length})` : `All (${tasks.length})`,
                },
                { key: "processing", label: locale === "vi" ? "Đang chạy" : "Active" },
                { key: "done", label: locale === "vi" ? "Hoàn tất" : "Done" },
                { key: "failed", label: locale === "vi" ? "Lỗi" : "Failed" },
              ]}
            />
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<RefreshCw className="size-3.5" />}
              loading={tasksQuery.isFetching}
              onClick={() => tasksQuery.refetch()}
            >
              {t.refreshBtn}
            </AppButton>
          </div>
        }
        noPadding
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs tabular-nums">
            <thead>
              <tr className="border-b-[1.5px] border-border-strong bg-muted text-left text-[11px] font-bold uppercase text-muted-foreground">
                <th scope="col" className="px-3 py-2">
                  Task ID
                </th>
                <th scope="col" className="px-3 py-2">
                  {t.subjectLabel}
                </th>
                <th scope="col" className="px-3 py-2">
                  {t.statusLabel}
                </th>
                <th scope="col" className="px-3 py-2">
                  %
                </th>
                <th scope="col" className="px-3 py-2">
                  Cross-post
                </th>
                <th scope="col" className="px-3 py-2 text-right">
                  {locale === "vi" ? "Thao tác" : "Actions"}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filteredTasks.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                    {t.noTasks}
                  </td>
                </tr>
              ) : (
                filteredTasks.map((task) => {
                  const badge = getTaskStateBadge(task.state, locale);
                  const subject = String(task.params?.video_subject ?? "-");
                  const hasVideo = Boolean(task.videos?.[0] ?? task.combined_videos?.[0]);
                  const isBusy = task.state !== 1 && task.state !== -1;
                  return (
                    <tr key={task.task_id} className="hover:bg-muted/60">
                      <td className="px-3 py-2 font-mono text-[11px]">
                        {task.task_id.slice(0, 12)}
                      </td>
                      <td className="max-w-xs truncate px-3 py-2 font-semibold">{subject}</td>
                      <td className="px-3 py-2">
                        <AppBadge size="sm" variant={badge.variant} label={badge.label} />
                      </td>
                      <td className="px-3 py-2 font-bold">{task.progress}%</td>
                      <td className="px-3 py-2">
                        {task.cross_post_state ? (
                          <AppBadge size="sm" variant="outline" label={task.cross_post_state} />
                        ) : (
                          "-"
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex items-center gap-1">
                          {hasVideo && (
                            <AppButton
                              size="sm"
                              variant="outline"
                              iconLeft={<Eye className="size-3.5" />}
                              onClick={() => handleOpenPreview(task)}
                            >
                              {locale === "vi" ? "Xem" : "Play"}
                            </AppButton>
                          )}
                          <AppButton
                            size="sm"
                            variant="danger"
                            disabled={isBusy}
                            iconLeft={<Trash2 className="size-3.5" />}
                            aria-label={t.deleteBtn}
                            onClick={() => setDeleteTarget(task.task_id)}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </AppCard>

      <TaskDeleteDialog
        open={Boolean(deleteTarget)}
        taskId={deleteTarget}
        locale={locale}
        busy={deleteBusy}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
      />

      <AppDialog
        open={Boolean(previewTask)}
        onClose={() => setPreviewTask(null)}
        size="md"
        title={String(previewTask?.task.params?.video_subject || previewTask?.task.task_id || "")}
      >
        {previewTask && (
          <video
            controls
            autoPlay
            src={previewTask.src}
            className="max-h-[65vh] w-full rounded-[3px] bg-sign-ink"
          >
            <track kind="captions" />
          </video>
        )}
      </AppDialog>
    </>
  );
}

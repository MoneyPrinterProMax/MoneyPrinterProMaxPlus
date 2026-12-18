import { useQuery } from "@tanstack/react-query";
import {
  Bell,
  CheckCircle2,
  Cloud,
  ExternalLink,
  Film,
  HardDrive,
  KeyRound,
  RefreshCw,
  Share2,
} from "lucide-react";
import { useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  type BootstrapInfo,
  fetchMcpEvents,
  fetchStorageStatus,
  fetchTaskLinks,
  fetchTasks,
  fetchTimelines,
  fetchWorkerStatus,
  type TaskProjectLink,
  type TaskStatusRecord,
  type TimelineSummary,
} from "../../shared/api";
import { formatDateTime, resolveTaskTimestamp } from "../../shared/dateTime";
import { VI } from "../../shared/i18n";
import { formatPlatformFullLabel } from "../tasks/utils/publishPlatforms";

type HubFilter = "all" | "flow" | "publish" | "events";

interface AgentHubPageProps {
  serverKey?: string;
  enabled?: boolean;
  bootstrap?: BootstrapInfo;
  onOpenTimelineDeck: (timeline: TimelineSummary) => void;
  onOpenPublishTask: (task: TaskStatusRecord, link?: TaskProjectLink) => void;
  onOpenSettingsSection: (section: "mcp" | "providers" | "security" | "notifications") => void;
}

function formatTime(epochSec: number): string {
  try {
    return new Date(epochSec * 1000).toLocaleTimeString("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function AgentHubPage({
  serverKey = "local",
  enabled = true,
  bootstrap,
  onOpenTimelineDeck,
  onOpenPublishTask,
  onOpenSettingsSection,
}: AgentHubPageProps) {
  const eventsQuery = useQuery({
    queryKey: ["studio-agent-hub-events", serverKey],
    queryFn: () => fetchMcpEvents(0),
    enabled,
    refetchInterval: enabled ? 4_000 : false,
  });

  const timelinesQuery = useQuery({
    queryKey: ["studio-timelines-all", serverKey],
    queryFn: () => fetchTimelines(""),
    enabled,
    refetchInterval: enabled ? 8_000 : false,
  });

  const tasksQuery = useQuery({
    queryKey: ["studio-tasks-recent-hub", serverKey],
    queryFn: () => fetchTasks(1, 30),
    enabled,
    refetchInterval: enabled ? 8_000 : false,
  });

  const taskLinksQuery = useQuery({
    queryKey: ["studio-task-links", serverKey],
    queryFn: fetchTaskLinks,
    enabled,
    refetchInterval: enabled ? 8_000 : false,
  });

  const storageQuery = useQuery({
    queryKey: ["studio-storage-status", serverKey],
    queryFn: fetchStorageStatus,
    enabled,
    refetchInterval: enabled ? 15_000 : false,
  });

  const workerQuery = useQuery({
    queryKey: ["studio-worker-status", serverKey],
    queryFn: fetchWorkerStatus,
    enabled,
    refetchInterval: enabled ? 10_000 : false,
  });

  const [filter, setFilter] = useState<HubFilter>("all");

  const mcp = eventsQuery.data;
  const activeEvent = mcp?.active_event ?? null;
  const events = mcp?.events ?? [];

  const timelines = timelinesQuery.data?.timelines ?? [];
  const manualPendingTimelines = timelines.filter((tl) => {
    const slots = tl.flow_slots_count ?? 0;
    const matched = tl.flow_matched_count ?? 0;
    if (tl.flow_generator === "manual" && (slots === 0 || matched < slots)) return true;
    return slots > 0 && matched < slots;
  });

  const linksByTask = taskLinksQuery.data?.links ?? {};
  const tasks = tasksQuery.data?.tasks ?? [];
  const draftTasks = tasks.filter((t) => {
    const draft = linksByTask[t.task_id]?.publish_draft;
    if (!draft) return false;
    if (t.cross_post_state === "complete") return false;
    return draft.approval_state !== "scheduled" && draft.approval_state !== "published";
  });

  const r2Enabled = storageQuery.data?.r2.enabled ?? bootstrap?.r2?.enabled ?? false;
  const workerOnline = workerQuery.data?.online_count ?? bootstrap?.workers?.online_count ?? 0;
  const workerQueued = workerQuery.data?.queued_jobs ?? bootstrap?.workers?.queued_jobs ?? 0;

  const showFlow = filter === "all" || filter === "flow";
  const showPublish = filter === "all" || filter === "publish";
  const showEvents = filter === "all" || filter === "events";
  const visibleCount =
    (showFlow ? manualPendingTimelines.length : 0) +
    (showPublish ? draftTasks.length : 0) +
    (showEvents ? events.length : 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5 sm:px-4">
        <AppTabs<HubFilter>
          size="sm"
          variant="segmented"
          aria-label="Bộ lọc Agent Hub"
          value={filter}
          onChange={setFilter}
          items={[
            {
              key: "all",
              label:
                manualPendingTimelines.length + draftTasks.length + events.length > 0
                  ? `Tất cả (${manualPendingTimelines.length + draftTasks.length + events.length})`
                  : "Tất cả",
            },
            {
              key: "flow",
              label:
                manualPendingTimelines.length > 0
                  ? `Flow (${manualPendingTimelines.length})`
                  : "Flow",
            },
            {
              key: "publish",
              label: draftTasks.length > 0 ? `Nháp (${draftTasks.length})` : "Nháp",
            },
            {
              key: "events",
              label: events.length > 0 ? `Sự kiện (${events.length})` : "Sự kiện",
            },
          ]}
        />

        <div className="flex flex-wrap items-center gap-1.5">
          <AppBadge
            size="sm"
            variant={mcp?.server_ready ? "success" : "neutral"}
            label={`MCP ${mcp?.http_tools_count ?? 27}/${mcp?.stdio_tools_count ?? 30}`}
          />
          {r2Enabled && (
            <AppBadge
              size="sm"
              variant="success"
              iconLeft={<Cloud className="size-3" />}
              label="R2"
            />
          )}
          {workerOnline > 0 && (
            <AppBadge
              size="sm"
              variant="success"
              iconLeft={<HardDrive className="size-3" />}
              label={`Máy trạm ${workerOnline}${workerQueued > 0 ? ` (${workerQueued})` : ""}`}
            />
          )}
          <AppButton
            size="sm"
            variant="ghost"
            iconLeft={<Bell className="size-3.5" />}
            onClick={() => onOpenSettingsSection("notifications")}
          >
            Thông báo
          </AppButton>
          <AppButton
            size="sm"
            variant="ghost"
            iconLeft={<KeyRound className="size-3.5" />}
            onClick={() => onOpenSettingsSection("mcp")}
          >
            MCP
          </AppButton>
          <AppButton size="sm" variant="ghost" onClick={() => onOpenSettingsSection("providers")}>
            API
          </AppButton>
          <AppButton
            size="sm"
            variant="ghost"
            aria-label={VI.refreshBtn}
            title={VI.refreshBtn}
            iconLeft={<RefreshCw className="size-3.5" />}
            onClick={() => {
              void eventsQuery.refetch();
              void timelinesQuery.refetch();
              void tasksQuery.refetch();
            }}
          />
        </div>
      </header>

      <div className="flex w-full flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4">
        {activeEvent ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-primary/40 bg-accent-soft px-3 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 font-semibold text-accent-fg">
                {activeEvent.client_name}: {activeEvent.tool_name}
              </span>
              <span className="truncate text-foreground">{activeEvent.summary}</span>
            </div>
            {typeof activeEvent.progress_pct === "number" ? (
              <AppBadge size="sm" variant="default" label={`${activeEvent.progress_pct}%`} />
            ) : null}
          </div>
        ) : null}

        <AppCard noPadding>
          {eventsQuery.isError && timelinesQuery.isError && tasksQuery.isError ? (
            <div className="flex items-center justify-between gap-3 px-3.5 py-3 text-xs text-destructive-fg">
              <span>Không tải được dữ liệu Agent Hub</span>
              <AppButton
                size="sm"
                variant="outline"
                onClick={() => {
                  void eventsQuery.refetch();
                  void timelinesQuery.refetch();
                  void tasksQuery.refetch();
                }}
              >
                Thử lại
              </AppButton>
            </div>
          ) : visibleCount === 0 ? (
            <div className="flex items-center justify-between gap-3 px-3.5 py-3 text-xs text-muted-foreground">
              <span>Chưa có hoạt động</span>
              <AppButton
                size="sm"
                variant="secondary"
                iconLeft={<KeyRound className="size-3.5" />}
                onClick={() => onOpenSettingsSection("mcp")}
              >
                Cài đặt MCP
              </AppButton>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {showFlow &&
                manualPendingTimelines.map((tl) => {
                  const total = tl.flow_slots_count ?? 0;
                  const done = tl.flow_matched_count ?? 0;
                  return (
                    <div
                      key={`flow-${tl.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <Film className="size-3.5 shrink-0 text-primary" />
                        <span className="truncate font-medium text-foreground">{tl.name}</span>
                        <span className="shrink-0 text-muted-foreground tabular-nums">
                          {done}/{total} cảnh · {tl.aspect} · {tl.resolution || "1080p"}
                          {tl.updated_at > 0 ? ` · ${formatDateTime(tl.updated_at)}` : ""}
                        </span>
                      </div>
                      <AppButton
                        size="sm"
                        variant="primary"
                        iconLeft={<ExternalLink className="size-3.5" />}
                        onClick={() => onOpenTimelineDeck(tl)}
                      >
                        Mở
                      </AppButton>
                    </div>
                  );
                })}

              {showPublish &&
                draftTasks.map((task) => {
                  const link = linksByTask[task.task_id];
                  const draft = link?.publish_draft;
                  const draftTime = formatDateTime(resolveTaskTimestamp(task, link));
                  return (
                    <div
                      key={`draft-${task.task_id}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <Share2 className="size-3.5 shrink-0 text-accent-fg" />
                        <span className="truncate font-medium text-foreground">
                          {draft?.title ||
                            link?.params_snapshot?.video_subject ||
                            task.params?.video_subject ||
                            "Video chờ đăng"}
                        </span>
                        <span className="truncate text-muted-foreground tabular-nums">
                          {(draft?.platforms || []).map(formatPlatformFullLabel).join(" · ") ||
                            "Kênh đã liên kết"}
                          {draftTime !== "-" ? ` · ${draftTime}` : ""}
                        </span>
                      </div>
                      <AppButton
                        size="sm"
                        variant="secondary"
                        iconLeft={<CheckCircle2 className="size-3.5" />}
                        onClick={() => onOpenPublishTask(task, link)}
                      >
                        {VI.publishReviewBtn}
                      </AppButton>
                    </div>
                  );
                })}

              {showEvents &&
                [...events].reverse().map((ev) => (
                  <div
                    key={`${ev.seq}-${ev.ts}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <AppBadge
                        size="sm"
                        variant={
                          ev.phase === "error"
                            ? "danger"
                            : ev.phase === "completed"
                              ? "success"
                              : "neutral"
                        }
                        label={ev.tool_name}
                      />
                      <span className="truncate font-medium text-foreground">{ev.summary}</span>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                      {formatTime(ev.ts)}
                    </span>
                  </div>
                ))}
            </div>
          )}
        </AppCard>
      </div>
    </div>
  );
}

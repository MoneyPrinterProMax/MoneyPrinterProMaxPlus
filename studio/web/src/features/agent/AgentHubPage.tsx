import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  CheckCircle2,
  Cloud,
  Cpu,
  ExternalLink,
  Film,
  HardDrive,
  KeyRound,
  RefreshCw,
  Share2,
  SlidersHorizontal,
} from "lucide-react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import {
  type BootstrapInfo,
  fetchCustomProviders,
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
import { VI } from "../../shared/i18n";

interface AgentHubPageProps {
  bootstrap?: BootstrapInfo;
  onOpenTimelineDeck: (timeline: TimelineSummary) => void;
  onOpenPublishTask: (task: TaskStatusRecord, link?: TaskProjectLink) => void;
  onOpenSettingsSection: (section: "mcp" | "providers" | "security") => void;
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
  bootstrap,
  onOpenTimelineDeck,
  onOpenPublishTask,
  onOpenSettingsSection,
}: AgentHubPageProps) {
  const eventsQuery = useQuery({
    queryKey: ["studio-agent-hub-events"],
    queryFn: () => fetchMcpEvents(0),
    refetchInterval: 4_000,
  });

  const timelinesQuery = useQuery({
    queryKey: ["studio-timelines-all"],
    queryFn: () => fetchTimelines(""),
    refetchInterval: 8_000,
  });

  const tasksQuery = useQuery({
    queryKey: ["studio-tasks-recent-hub"],
    queryFn: () => fetchTasks(1, 30),
    refetchInterval: 8_000,
  });

  const taskLinksQuery = useQuery({
    queryKey: ["studio-task-links"],
    queryFn: fetchTaskLinks,
    refetchInterval: 8_000,
  });

  const storageQuery = useQuery({
    queryKey: ["studio-storage-status"],
    queryFn: fetchStorageStatus,
    refetchInterval: 15_000,
  });

  const workerQuery = useQuery({
    queryKey: ["studio-worker-status"],
    queryFn: fetchWorkerStatus,
    refetchInterval: 10_000,
  });

  const providersQuery = useQuery({
    queryKey: ["studio-custom-providers", ""],
    queryFn: () => fetchCustomProviders(""),
  });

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
  const draftTasks = tasks.filter((t) => Boolean(linksByTask[t.task_id]?.publish_draft));

  const r2Enabled = storageQuery.data?.r2.enabled ?? bootstrap?.r2?.enabled ?? false;
  const workerOnline = workerQuery.data?.online_count ?? bootstrap?.workers?.online_count ?? 0;
  const workerQueued = workerQuery.data?.queued_jobs ?? bootstrap?.workers?.queued_jobs ?? 0;
  const customProviderCount =
    providersQuery.data?.providers.length ?? bootstrap?.custom_provider_count ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Bot className="size-4 shrink-0 text-primary" />
          <h1 className="m-0 text-sm font-semibold tracking-[-0.01em] text-foreground">
            Trung tâm MCP Agent
          </h1>
          <AppBadge
            size="sm"
            variant={mcp?.server_ready ? "success" : "neutral"}
            label={`MCP ${mcp?.http_tools_count ?? 27}/${mcp?.stdio_tools_count ?? 30}`}
          />
          <AppBadge
            size="sm"
            variant={r2Enabled ? "success" : "neutral"}
            iconLeft={<Cloud className="size-3" />}
            label={r2Enabled ? VI.r2ConnectedLabel : VI.r2OfflineLabel}
          />
          <AppBadge
            size="sm"
            variant={workerOnline > 0 ? "success" : "neutral"}
            iconLeft={<HardDrive className="size-3" />}
            label={`Máy trạm: ${workerOnline}${workerQueued > 0 ? ` (${workerQueued} chờ)` : ""}`}
          />
          <AppBadge
            size="sm"
            variant="neutral"
            iconLeft={<Cpu className="size-3" />}
            label={`API tùy chỉnh: ${customProviderCount}`}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <AppButton
            size="sm"
            variant="secondary"
            iconLeft={<KeyRound className="size-3.5" />}
            onClick={() => onOpenSettingsSection("mcp")}
          >
            Cài đặt MCP
          </AppButton>
          <AppButton
            size="sm"
            variant="secondary"
            iconLeft={<SlidersHorizontal className="size-3.5" />}
            onClick={() => onOpenSettingsSection("providers")}
          >
            {VI.customProvidersTitle}
          </AppButton>
        </div>
      </header>

      <div className="flex w-full flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
        {activeEvent ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-primary/40 bg-accent-soft px-4 py-3 text-xs">
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold text-accent-fg">
                {activeEvent.client_name}: {activeEvent.tool_name}
              </div>
              <p className="m-0 text-foreground">{activeEvent.summary}</p>
            </div>
            {typeof activeEvent.progress_pct === "number" ? (
              <AppBadge size="sm" variant="default" label={`${activeEvent.progress_pct}%`} />
            ) : null}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <AppCard
            noPadding
            title="Cảnh chờ Google Flow"
            actions={
              <AppBadge
                size="sm"
                variant="neutral"
                iconLeft={<Film className="size-3" />}
                label={`${manualPendingTimelines.length} video`}
              />
            }
          >
            {manualPendingTimelines.length === 0 ? (
              <p className="m-0 p-6 text-center text-xs text-muted-foreground">
                Chưa có cảnh thủ công nào đang chờ
              </p>
            ) : (
              <div className="divide-y divide-border">
                {manualPendingTimelines.map((tl) => {
                  const total = tl.flow_slots_count ?? 0;
                  const done = tl.flow_matched_count ?? 0;
                  return (
                    <div
                      key={tl.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-foreground">
                          {tl.name}
                        </div>
                        <div className="text-xs text-muted-foreground tabular-nums">
                          {done}/{total} cảnh · {tl.aspect} · {tl.resolution || "1080p"}
                        </div>
                      </div>
                      <AppButton
                        size="sm"
                        variant="primary"
                        iconLeft={<ExternalLink className="size-3.5" />}
                        onClick={() => onOpenTimelineDeck(tl)}
                      >
                        Mở Thẻ cảnh
                      </AppButton>
                    </div>
                  );
                })}
              </div>
            )}
          </AppCard>

          <AppCard
            noPadding
            title="Nháp chờ duyệt đăng"
            actions={
              <AppBadge
                size="sm"
                variant="neutral"
                iconLeft={<Share2 className="size-3" />}
                label={`${draftTasks.length} video`}
              />
            }
          >
            {draftTasks.length === 0 ? (
              <p className="m-0 p-6 text-center text-xs text-muted-foreground">
                Chưa có nháp đăng nào từ Agent
              </p>
            ) : (
              <div className="divide-y divide-border">
                {draftTasks.map((task) => {
                  const link = linksByTask[task.task_id];
                  const draft = link?.publish_draft;
                  return (
                    <div
                      key={task.task_id}
                      className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-foreground">
                          {draft?.title || task.task_id}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {(draft?.platforms || []).join(", ") || "Kênh đã liên kết"}
                        </div>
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
              </div>
            )}
          </AppCard>
        </div>

        <AppCard
          noPadding
          title={VI.mcpActivityLog}
          actions={
            <AppButton
              size="sm"
              variant="ghost"
              iconLeft={<RefreshCw className="size-3.5" />}
              onClick={() => void eventsQuery.refetch()}
            >
              {VI.refreshBtn}
            </AppButton>
          }
        >
          {events.length === 0 ? (
            <p className="m-0 py-8 text-center text-xs text-muted-foreground">
              Chưa có sự kiện nào từ MCP Agent
            </p>
          ) : (
            <div className="max-h-80 divide-y divide-border overflow-y-auto overscroll-contain">
              {[...events].reverse().map((ev) => (
                <div
                  key={`${ev.seq}-${ev.ts}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-xs"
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

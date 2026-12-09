import { useQuery } from "@tanstack/react-query";
import { Activity, Bot, ChevronDown, Eye, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { fetchMcpEvents, type McpActivityEvent, type McpEventsResponse } from "../../shared/api";
import { VI } from "../../shared/i18n";

interface McpLiveBarProps {
  serverKey: string;
  enabled: boolean;
  followAgent: boolean;
  onToggleFollow: (next: boolean) => void;
  onEvents: (events: McpActivityEvent[], snapshot: McpEventsResponse) => void;
}

function formatTime(ts: number): string {
  try {
    return new Date(ts * 1000).toLocaleTimeString("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function McpLiveBar({
  serverKey,
  enabled,
  followAgent,
  onToggleFollow,
  onEvents,
}: McpLiveBarProps) {
  const lastSeqRef = useRef(0);
  const [recentEvents, setRecentEvents] = useState<McpActivityEvent[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const eventsQuery = useQuery({
    queryKey: ["mcp-live-events", serverKey],
    queryFn: async () => {
      const res = await fetchMcpEvents(lastSeqRef.current);
      if (res.latest_seq > lastSeqRef.current) {
        lastSeqRef.current = res.latest_seq;
      }
      return res;
    },
    enabled,
    refetchInterval: 1_800,
  });

  const onEventsRef = useRef(onEvents);
  onEventsRef.current = onEvents;

  useEffect(() => {
    const data = eventsQuery.data;
    if (!data || data.events.length === 0) return;
    setRecentEvents((prev) => {
      const seen = new Set(prev.map((e) => e.seq));
      const fresh = data.events.filter((e) => !seen.has(e.seq));
      if (fresh.length === 0) return prev;
      return [...fresh.reverse(), ...prev].slice(0, 15);
    });
    onEventsRef.current(data.events, data);
  }, [eventsQuery.data]);

  const data = eventsQuery.data;
  const activeEv = data?.active_event ?? null;
  const latestEv = data?.latest_event ?? recentEvents[0] ?? null;
  const connected = (data?.connected_count ?? 0) > 0;
  const isFresh = Boolean(latestEv && Date.now() / 1000 - latestEv.ts < 180);

  if (!connected && !activeEv && !isFresh && recentEvents.length === 0) {
    return null;
  }

  const displayEv = activeEv ?? latestEv;
  const isError = displayEv?.phase === "error";
  const isRunning = Boolean(activeEv);
  const clientLabel = displayEv?.client_name || data?.sessions[0]?.client_name || "MCP Agent";

  return (
    <div className="relative z-30 shrink-0 border-b border-border bg-card/90 px-3 py-1.5 text-xs backdrop-blur sm:px-5">
      <div className="mx-auto flex w-full max-w-[1560px] flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={[
              "inline-flex size-2 shrink-0 rounded-full",
              isError
                ? "bg-destructive"
                : isRunning
                  ? "animate-pulse bg-emerald-500"
                  : connected
                    ? "bg-emerald-500"
                    : "bg-muted-foreground",
            ].join(" ")}
          />
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground">
            <Bot className="size-3 text-accent-fg" />
            <span className="max-w-28 truncate">{clientLabel}</span>
          </span>
          <span className="min-w-0 truncate font-medium text-foreground">
            {displayEv ? displayEv.summary : "Đang kết nối sẵn sàng"}
          </span>
          {typeof displayEv?.progress_pct === "number" && (
            <span className="tabular-nums shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[11px] font-semibold text-accent-fg">
              {displayEv.progress_pct}%
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            aria-pressed={followAgent}
            onClick={() => onToggleFollow(!followAgent)}
            className={[
              "ui-transition inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] font-medium",
              followAgent
                ? "border-accent bg-accent-soft text-accent-fg"
                : "border-border bg-secondary text-muted-foreground hover:text-foreground",
            ].join(" ")}
          >
            <Eye className="size-3" />
            <span>{VI.mcpFollowAgent}</span>
          </button>

          {recentEvents.length > 0 && (
            <button
              type="button"
              onClick={() => setDrawerOpen((prev) => !prev)}
              className="ui-transition inline-flex h-6 items-center gap-1 rounded-full border border-border bg-secondary px-2 text-[11px] font-medium text-foreground hover:bg-secondary-hover"
            >
              <Activity className="size-3" />
              <span className="tabular-nums">{recentEvents.length}</span>
              <ChevronDown
                className={["size-3 transition-transform", drawerOpen ? "rotate-180" : ""].join(
                  " ",
                )}
              />
            </button>
          )}
        </div>
      </div>

      {drawerOpen && recentEvents.length > 0 && (
        <div className="mx-auto mt-1.5 max-h-52 w-full max-w-[1560px] overflow-y-auto rounded-[8px] border border-border bg-background p-2 shadow-sm">
          <div className="mb-1 flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
            <span>{VI.mcpActivityLog}</span>
            <span>{data?.connected_count ?? 0} phiên</span>
          </div>
          <div className="flex flex-col gap-1">
            {recentEvents.map((ev) => (
              <div
                key={ev.seq}
                className="flex items-center justify-between gap-2 rounded px-2 py-1 text-[11px] hover:bg-muted"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  {ev.phase === "error" ? (
                    <XCircle className="size-3 shrink-0 text-destructive" />
                  ) : (
                    <span
                      className={[
                        "size-1.5 shrink-0 rounded-full",
                        ev.phase === "started" ? "bg-amber-400" : "bg-emerald-500",
                      ].join(" ")}
                    />
                  )}
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {ev.tool_name}
                  </span>
                  <span className="truncate text-foreground">{ev.summary}</span>
                </div>
                <span className="tabular-nums shrink-0 text-[10px] text-muted-foreground">
                  {formatTime(ev.ts)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

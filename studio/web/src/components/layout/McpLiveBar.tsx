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
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastSeqRef = useRef(0);
  const [recentEvents, setRecentEvents] = useState<McpActivityEvent[]>([]);
  const [popoverOpen, setPopoverOpen] = useState(false);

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

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPopoverOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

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
  const triggerLabel =
    isRunning || isError ? (displayEv?.summary ?? clientLabel) : `${clientLabel}`;

  return (
    <div ref={rootRef} className="relative flex items-center" data-no-drag="true">
      <button
        type="button"
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
        aria-label={
          isRunning || isError
            ? `MCP ${clientLabel}: ${displayEv?.summary ?? ""}`
            : `MCP ${clientLabel} (${data?.connected_count ?? 0} phiên)`
        }
        title={
          displayEv ? displayEv.summary : `${clientLabel} - ${data?.connected_count ?? 0} phiên`
        }
        onClick={() => setPopoverOpen((prev) => !prev)}
        className={[
          "ui-transition inline-flex h-7 items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium",
          isError
            ? "border-destructive/60 bg-destructive-soft text-destructive-fg"
            : isRunning
              ? "border-primary/60 bg-accent-soft text-accent-fg"
              : "border-border bg-secondary text-foreground hover:bg-secondary-hover",
        ].join(" ")}
      >
        <span
          className={[
            "inline-flex size-1.5 shrink-0 rounded-full",
            isError
              ? "bg-destructive"
              : isRunning
                ? "animate-pulse bg-success"
                : connected
                  ? "bg-success"
                  : "bg-muted-foreground",
          ].join(" ")}
        />
        <Bot className="size-3 shrink-0 text-accent-fg" />
        <span
          className={
            isRunning || isError
              ? "hidden max-w-44 truncate sm:inline"
              : "hidden max-w-28 truncate xl:inline"
          }
        >
          {triggerLabel}
        </span>
        {typeof displayEv?.progress_pct === "number" && (isRunning || isError) && (
          <span className="tabular-nums shrink-0 rounded bg-accent-soft px-1 text-[10px] font-semibold text-accent-fg">
            {displayEv.progress_pct}%
          </span>
        )}
        <ChevronDown
          className={[
            "size-3 shrink-0 opacity-70 transition-transform",
            popoverOpen ? "rotate-180" : "",
          ].join(" ")}
        />
      </button>

      {popoverOpen && (
        <div
          role="dialog"
          aria-label={VI.mcpActivityLog}
          className="absolute right-0 top-full z-50 mt-1.5 w-80 max-w-[calc(100vw-20px)] rounded-[10px] border border-border-strong bg-popover p-2.5 text-xs text-popover-foreground shadow-xl"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={[
                  "size-2 shrink-0 rounded-full",
                  isError
                    ? "bg-destructive"
                    : isRunning || connected
                      ? "bg-success"
                      : "bg-muted-foreground",
                ].join(" ")}
              />
              <span className="truncate font-semibold text-foreground">{clientLabel}</span>
              <span className="tabular-nums shrink-0 text-[11px] text-muted-foreground">
                {data?.connected_count ?? 0} phiên
              </span>
            </div>

            <button
              type="button"
              aria-pressed={followAgent}
              onClick={() => onToggleFollow(!followAgent)}
              className={[
                "ui-transition inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] font-medium",
                followAgent
                  ? "border-primary bg-accent-soft text-accent-fg"
                  : "border-border bg-secondary text-muted-foreground hover:text-foreground",
              ].join(" ")}
            >
              <Eye className="size-3" />
              <span>{VI.mcpFollowAgent}</span>
            </button>
          </div>

          <p className="m-0 mt-1.5 truncate text-[11px] text-muted-foreground">
            {displayEv ? displayEv.summary : "Đang kết nối sẵn sàng"}
          </p>

          <div className="mt-2 border-t border-border pt-2">
            <div className="mb-1 flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <Activity className="size-3" />
                <span>{VI.mcpActivityLog}</span>
              </span>
              <span className="tabular-nums">{recentEvents.length}</span>
            </div>

            {recentEvents.length === 0 ? (
              <p className="m-0 py-2 text-[11px] text-muted-foreground">
                Chưa có tác vụ Agent nào gần đây
              </p>
            ) : (
              <div className="flex max-h-56 flex-col gap-1 overflow-y-auto overscroll-contain">
                {recentEvents.map((ev) => (
                  <div
                    key={ev.seq}
                    className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-[11px] hover:bg-muted"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {ev.phase === "error" ? (
                        <XCircle className="size-3 shrink-0 text-destructive" />
                      ) : (
                        <span
                          className={[
                            "size-1.5 shrink-0 rounded-full",
                            ev.phase === "started" ? "bg-warning" : "bg-success",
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
            )}
          </div>
        </div>
      )}
    </div>
  );
}

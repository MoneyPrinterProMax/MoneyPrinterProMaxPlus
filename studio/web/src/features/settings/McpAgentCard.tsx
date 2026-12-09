import { useQuery } from "@tanstack/react-query";
import { Bot, Check, Copy, RefreshCw, Terminal } from "lucide-react";
import { useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppTabs } from "../../components/ui/AppTabs";
import { type BootstrapInfo, fetchMcpStatus, type McpSessionRecord } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { type BackendInfo, DEFAULT_LOCAL_BACKEND_URL } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import {
  buildClientMcpGuide,
  buildStudioMcpSetupPrompt,
  MCP_CLIENT_TABS,
  type McpClientId,
} from "./utils/mcpSetup";

type McpViewMode = "prompt" | "manual";

interface McpAgentCardProps {
  bootstrap?: BootstrapInfo;
  backendInfo?: BackendInfo;
}

function formatRelativeAge(epochSeconds: number): string {
  const diff = Math.max(0, Math.round(Date.now() / 1000 - epochSeconds));
  if (diff < 10) return "vừa xong";
  if (diff < 60) return `${diff} giây trước`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins} phút trước`;
  const hours = Math.floor(mins / 60);
  return `${hours} giờ trước`;
}

function sessionStateMeta(state: McpSessionRecord["state"]) {
  if (state === "connected") {
    return { variant: "success" as const, label: VI.mcpStateConnected };
  }
  if (state === "idle") {
    return { variant: "neutral" as const, label: VI.mcpStateIdle };
  }
  return { variant: "outline" as const, label: VI.mcpStateDisconnected };
}

export function McpAgentCard({ bootstrap, backendInfo }: McpAgentCardProps) {
  const [viewMode, setViewMode] = useState<McpViewMode>("prompt");
  const [client, setClient] = useState<McpClientId>("antigravity");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const isRemote = backendInfo?.isRemote ?? bootstrap?.remote_mode ?? false;
  const httpOrigin =
    (backendInfo?.baseUrl ? backendInfo.baseUrl.replace(/\/+$/, "") : "") ||
    DEFAULT_LOCAL_BACKEND_URL;
  const mcpHttpUrl = `${httpOrigin}/mcp`;
  const needsToken = Boolean(backendInfo?.token) || Boolean(isRemote);

  const rawRoot = (bootstrap?.runtime_root || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const stdioScriptPath =
    !isRemote && rawRoot ? `${rawRoot}/studio/mcp/server.py` : "studio/mcp/server.py";
  const stdioCommand = `python "${stdioScriptPath}"`;

  const statusQuery = useQuery({
    queryKey: ["studio-mcp-status", httpOrigin],
    queryFn: fetchMcpStatus,
    refetchInterval: 5_000,
    retry: 1,
  });

  const status = statusQuery.data;
  const connectedCount = status?.connected_count ?? 0;
  const httpTools = status?.http_tools_count ?? 26;
  const stdioTools = status?.stdio_tools_count ?? 29;
  const sessions = status?.sessions ?? [];

  const setupOpts = {
    httpOrigin,
    stdioScriptPath,
    isRemote,
    needsToken,
  };
  const setupPrompt = buildStudioMcpSetupPrompt(setupOpts);
  const manualGuide = buildClientMcpGuide(client, setupOpts);

  async function copyText(text: string, key: string, toastMessage: string = VI.mcpCopiedBtn) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
      toast.success(toastMessage);
    } catch {
      toast.error("Không thể sao chép vào khay nhớ");
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2 sm:px-5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 text-sm font-semibold tracking-[-0.01em] text-foreground">
            {VI.mcpCardTitle}
          </h2>
          {statusQuery.isLoading ? (
            <AppBadge size="sm" variant="neutral" label="Đang kiểm tra" />
          ) : status?.server_ready ? (
            <AppBadge size="sm" variant="success" label={VI.mcpServerReady} />
          ) : (
            <AppBadge size="sm" variant="danger" label={VI.mcpServerOffline} />
          )}
          <AppBadge
            size="sm"
            variant={connectedCount > 0 ? "success" : "neutral"}
            label={`${connectedCount} phiên`}
          />
          <AppBadge size="sm" variant="outline" label={`${httpTools} HTTP · ${stdioTools} stdio`} />
        </div>

        <div className="flex items-center gap-2">
          <AppButton
            size="sm"
            variant="ghost"
            iconLeft={
              <RefreshCw
                className={statusQuery.isFetching ? "size-3.5 animate-spin" : "size-3.5"}
              />
            }
            onClick={() => void statusQuery.refetch()}
          >
            {VI.refreshBtn}
          </AppButton>
          <AppButton
            size="sm"
            variant="primary"
            iconLeft={
              copiedKey === "prompt" ? (
                <Check className="size-3.5" />
              ) : (
                <Terminal className="size-3.5" />
              )
            }
            onClick={() => void copyText(setupPrompt, "prompt", VI.mcpCopiedPromptBtn)}
          >
            {copiedKey === "prompt" ? VI.mcpCopiedPromptBtn : VI.mcpCopyPromptBtn}
          </AppButton>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
          <AppCard title="Phiên kết nối & Đầu cuối">
            <div className="flex flex-col gap-3.5">
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    Phiên trực tuyến ({connectedCount} đang kết nối)
                  </span>
                </div>
                {sessions.length === 0 ? (
                  <p className="m-0 rounded-[8px] border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
                    Chưa có Agent nào mở phiên kết nối từ lúc bật backend
                  </p>
                ) : (
                  <div className="flex flex-col divide-y divide-border rounded-[8px] border border-border bg-muted/30">
                    {sessions.map((session) => {
                      const stateMeta = sessionStateMeta(session.state);
                      return (
                        <div
                          key={session.session_id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-semibold text-foreground">
                              {session.client_name}
                              {session.client_version
                                ? ` ${session.client_version.replace(/^v*/i, "v")}`
                                : ""}
                            </span>
                            <AppBadge
                              size="sm"
                              variant="outline"
                              label={session.transport === "stdio" ? "stdio" : "HTTP"}
                            />
                            <AppBadge
                              size="sm"
                              variant={stateMeta.variant}
                              label={stateMeta.label}
                            />
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-muted-foreground tabular-nums">
                            <code className="font-mono text-[11px] text-foreground">
                              {session.last_activity}
                            </code>
                            <span>{`${session.call_count} lệnh`}</span>
                            <span>{formatRelativeAge(session.last_seen_at)}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-muted px-3 py-2 text-xs">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Bot className="size-4 shrink-0 text-muted-foreground" />
                    <span className="shrink-0 font-medium text-muted-foreground">
                      {VI.mcpEndpointLabel}
                    </span>
                    <code className="min-w-0 flex-1 truncate font-mono text-foreground">
                      {mcpHttpUrl}
                    </code>
                  </div>
                  <AppButton
                    size="sm"
                    variant="outline"
                    iconLeft={
                      copiedKey === "url" ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )
                    }
                    onClick={() => void copyText(mcpHttpUrl, "url")}
                  >
                    {copiedKey === "url" ? VI.mcpCopiedBtn : "Sao chép URL"}
                  </AppButton>
                </div>

                {!isRemote && rawRoot && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-muted px-3 py-2 text-xs">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Terminal className="size-4 shrink-0 text-muted-foreground" />
                      <span className="shrink-0 font-medium text-muted-foreground">
                        {VI.mcpStdioLabel}
                      </span>
                      <code className="min-w-0 flex-1 truncate font-mono text-foreground">
                        {stdioCommand}
                      </code>
                    </div>
                    <AppButton
                      size="sm"
                      variant="outline"
                      iconLeft={
                        copiedKey === "cmd" ? (
                          <Check className="size-3.5" />
                        ) : (
                          <Copy className="size-3.5" />
                        )
                      }
                      onClick={() => void copyText(stdioCommand, "cmd")}
                    >
                      {copiedKey === "cmd" ? VI.mcpCopiedBtn : "Sao chép lệnh"}
                    </AppButton>
                  </div>
                )}
              </div>
            </div>
          </AppCard>

          <AppCard
            title="Hướng dẫn cài đặt nhanh"
            actions={
              <AppTabs<McpViewMode>
                size="sm"
                variant="segmented"
                value={viewMode}
                onChange={setViewMode}
                aria-label={VI.mcpCardTitle}
                items={[
                  { key: "prompt", label: VI.mcpModePromptTab },
                  { key: "manual", label: VI.mcpModeManualTab },
                ]}
              />
            }
          >
            {viewMode === "prompt" ? (
              <div className="flex flex-col gap-3">
                <pre className="m-0 max-h-[420px] overflow-auto whitespace-pre-wrap rounded-[8px] border border-border bg-muted p-3 font-mono text-xs leading-relaxed text-foreground">
                  {setupPrompt}
                </pre>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    {needsToken
                      ? "Dán prompt vào khung chat rồi tự điền token thật ngoài khung chat"
                      : "Dán prompt vào Antigravity, Claude Code, Cursor hoặc Codex để cài tự động"}
                  </span>
                  <AppButton
                    size="sm"
                    variant="secondary"
                    iconLeft={
                      copiedKey === "prompt" ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )
                    }
                    onClick={() => void copyText(setupPrompt, "prompt", VI.mcpCopiedPromptBtn)}
                  >
                    {copiedKey === "prompt" ? VI.mcpCopiedPromptBtn : VI.mcpCopyPromptBtn}
                  </AppButton>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <AppTabs<McpClientId>
                  size="sm"
                  variant="segmented"
                  value={client}
                  onChange={setClient}
                  aria-label={VI.mcpModeManualTab}
                  items={MCP_CLIENT_TABS}
                />

                <div className="flex flex-col gap-2.5 rounded-[8px] border border-border bg-muted/40 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        {manualGuide.label}
                      </span>
                      <code className="break-all font-mono text-xs text-accent-fg">
                        {manualGuide.configPath}
                      </code>
                    </div>
                    <AppButton
                      size="sm"
                      variant="outline"
                      iconLeft={
                        copiedKey === `manual-${client}` ? (
                          <Check className="size-3.5" />
                        ) : (
                          <Copy className="size-3.5" />
                        )
                      }
                      onClick={() => void copyText(manualGuide.snippet, `manual-${client}`)}
                    >
                      {copiedKey === `manual-${client}` ? VI.mcpCopiedBtn : VI.mcpCopyBtn}
                    </AppButton>
                  </div>

                  <p className="m-0 text-xs text-muted-foreground">{manualGuide.summary}</p>

                  <ol className="m-0 list-decimal space-y-1 pl-4 text-xs text-foreground">
                    {manualGuide.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>

                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {manualGuide.snippetLabel}
                    </span>
                    <pre className="m-0 max-h-64 overflow-auto rounded-[8px] border border-border bg-muted p-2.5 font-mono text-xs leading-relaxed text-foreground">
                      {manualGuide.snippet}
                    </pre>
                  </div>
                </div>
              </div>
            )}
          </AppCard>
        </div>
      </div>
    </div>
  );
}

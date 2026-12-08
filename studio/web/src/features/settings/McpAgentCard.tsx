import { Bot, Check, Copy, Terminal } from "lucide-react";
import { useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppTabs } from "../../components/ui/AppTabs";
import type { BootstrapInfo } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { type BackendInfo, DEFAULT_LOCAL_BACKEND_URL } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import {
  buildClientMcpGuide,
  buildStudioMcpSetupPrompt,
  MCP_CLIENT_TABS,
  MCP_SETUP_OVERVIEW_ITEMS,
  type McpClientId,
} from "./utils/mcpSetup";

type McpViewMode = "prompt" | "manual";

interface McpAgentCardProps {
  bootstrap?: BootstrapInfo;
  backendInfo?: BackendInfo;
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
    <AppCard
      title={VI.mcpCardTitle}
      actions={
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
      }
    >
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-muted px-3 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <Bot className="size-4 shrink-0 text-muted-foreground" />
              <span className="shrink-0 font-medium text-muted-foreground">
                {VI.mcpEndpointLabel}
              </span>
              <code className="truncate font-mono text-foreground">{mcpHttpUrl}</code>
            </div>
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={
                copiedKey === "url" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
              }
              onClick={() => void copyText(mcpHttpUrl, "url")}
            >
              {copiedKey === "url" ? VI.mcpCopiedBtn : "Sao chép URL"}
            </AppButton>
          </div>

          {!isRemote && rawRoot && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-muted px-3 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <Terminal className="size-4 shrink-0 text-muted-foreground" />
                <span className="shrink-0 font-medium text-muted-foreground">
                  {VI.mcpStdioLabel}
                </span>
                <code className="truncate font-mono text-foreground">{stdioCommand}</code>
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

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {MCP_SETUP_OVERVIEW_ITEMS.map((item) => (
            <div
              key={item.key}
              className="rounded-[8px] border border-border bg-muted/40 px-3 py-2.5"
            >
              <p className="m-0 text-xs font-semibold text-foreground">{item.title}</p>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">{item.detail}</p>
            </div>
          ))}
        </div>

        <AppTabs<McpViewMode>
          size="sm"
          variant="underline"
          value={viewMode}
          onChange={setViewMode}
          aria-label={VI.mcpCardTitle}
          items={[
            { key: "prompt", label: VI.mcpModePromptTab },
            { key: "manual", label: VI.mcpModeManualTab },
          ]}
        />

        {viewMode === "prompt" ? (
          <div className="flex flex-col gap-3">
            <pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap rounded-[8px] border border-border bg-muted p-3 font-mono text-xs leading-relaxed text-foreground">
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
                  <span className="text-xs font-semibold text-foreground">{manualGuide.label}</span>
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
                <pre className="m-0 max-h-56 overflow-auto rounded-[8px] border border-border bg-muted p-2.5 font-mono text-xs leading-relaxed text-foreground">
                  {manualGuide.snippet}
                </pre>
              </div>
            </div>
          </div>
        )}
      </div>
    </AppCard>
  );
}

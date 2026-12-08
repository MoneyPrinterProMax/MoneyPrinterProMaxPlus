import { Bot, Check, Copy, Terminal } from "lucide-react";
import { useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppTabs } from "../../components/ui/AppTabs";
import type { BootstrapInfo } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { type BackendInfo, DEFAULT_LOCAL_BACKEND_URL } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";

type AgentTarget = "claude_code" | "antigravity" | "codex" | "claude_desktop";

interface McpAgentCardProps {
  bootstrap?: BootstrapInfo;
  backendInfo?: BackendInfo;
}

function buildAgentConfig(
  target: AgentTarget,
  httpOrigin: string,
  mcpHttpUrl: string,
  stdioScriptPath: string,
  needsToken: boolean,
): string {
  if (target === "claude_code") {
    return needsToken
      ? `claude mcp add --transport http moneyprinter ${mcpHttpUrl} --header "Authorization: Bearer <STUDIO_SESSION_TOKEN>"`
      : `claude mcp add --transport http moneyprinter ${mcpHttpUrl}`;
  }

  if (target === "codex") {
    const lines = ["[mcp_servers.moneyprinter]", `url = "${mcpHttpUrl}"`];
    if (needsToken) {
      lines.push('bearer_token_env_var = "STUDIO_SESSION_TOKEN"');
    }
    return lines.join("\n");
  }

  if (target === "claude_desktop") {
    const env: Record<string, string> = { STUDIO_API_URL: httpOrigin };
    if (needsToken) {
      env.STUDIO_SESSION_TOKEN = "<STUDIO_SESSION_TOKEN>";
    }
    return JSON.stringify(
      {
        mcpServers: {
          moneyprinter: {
            command: "python",
            args: [stdioScriptPath],
            env,
          },
        },
      },
      null,
      2,
    );
  }

  const remoteEntry: Record<string, unknown> = {
    serverUrl: mcpHttpUrl,
  };
  if (needsToken) {
    remoteEntry.headers = {
      Authorization: "Bearer <STUDIO_SESSION_TOKEN>",
    };
  }
  return JSON.stringify(
    {
      mcpServers: {
        moneyprinter: remoteEntry,
      },
    },
    null,
    2,
  );
}

export function McpAgentCard({ bootstrap, backendInfo }: McpAgentCardProps) {
  const [target, setTarget] = useState<AgentTarget>("claude_code");
  const [copiedKey, setCopiedKey] = useState<"url" | "cmd" | "config" | null>(null);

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

  const configText = buildAgentConfig(target, httpOrigin, mcpHttpUrl, stdioScriptPath, needsToken);

  async function copyText(text: string, key: "url" | "cmd" | "config") {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
      toast.success(VI.mcpCopiedBtn);
    } catch {
      toast.error("Không thể sao chép vào khay nhớ");
    }
  }

  return (
    <AppCard
      title={VI.mcpCardTitle}
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <AppBadge size="sm" variant="neutral" label="10 công cụ HTTP" />
          <AppBadge size="sm" variant="neutral" label="12 công cụ stdio" />
          <AppBadge size="sm" variant="success" label="Khóa API key" />
        </div>
      }
    >
      <div className="flex flex-col gap-3">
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
              <span className="shrink-0 font-medium text-muted-foreground">{VI.mcpStdioLabel}</span>
              <code className="truncate font-mono text-foreground">{stdioCommand}</code>
            </div>
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={
                copiedKey === "cmd" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
              }
              onClick={() => void copyText(stdioCommand, "cmd")}
            >
              {copiedKey === "cmd" ? VI.mcpCopiedBtn : "Sao chép lệnh"}
            </AppButton>
          </div>
        )}

        <AppTabs
          size="sm"
          variant="segmented"
          value={target}
          onChange={setTarget}
          aria-label={VI.mcpCardTitle}
          items={[
            { key: "claude_code", label: "Claude Code" },
            { key: "antigravity", label: "Antigravity / Cursor" },
            { key: "codex", label: "Codex" },
            { key: "claude_desktop", label: "Claude Desktop" },
          ]}
        />

        <pre className="m-0 max-h-60 overflow-auto rounded-[8px] border border-border bg-muted p-3 font-mono text-xs leading-relaxed text-foreground">
          {configText}
        </pre>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {needsToken
              ? "Thay <STUDIO_SESSION_TOKEN> bằng token phiên backend đang chạy"
              : "Không cho phép Agent đọc API key hay cấu hình proxy"}
          </span>
          <AppButton
            size="sm"
            variant="secondary"
            iconLeft={
              copiedKey === "config" ? (
                <Check className="size-3.5" />
              ) : (
                <Copy className="size-3.5" />
              )
            }
            onClick={() => void copyText(configText, "config")}
          >
            {copiedKey === "config" ? VI.mcpCopiedBtn : VI.mcpCopyBtn}
          </AppButton>
        </div>
      </div>
    </AppCard>
  );
}

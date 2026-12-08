import { useQuery } from "@tanstack/react-query";
import { Moon, Sun } from "lucide-react";
import { AppTabs } from "../../components/ui/AppTabs";
import { type BootstrapInfo, type CatalogsResponse, fetchSettings } from "../../shared/api";
import { VI } from "../../shared/i18n";
import type { BackendInfo } from "../../shared/tauri";
import { LlmProviderForm } from "./LlmProviderForm";
import { McpAgentCard } from "./McpAgentCard";
import { SocialAccountsForm } from "./SocialAccountsForm";
import { StorageSystemForm } from "./StorageSystemForm";
import { TtsProviderForm } from "./TtsProviderForm";

export type SettingsSection = "llm" | "tts" | "social" | "mcp" | "system";

interface SettingsPageProps {
  serverId?: string;
  section?: SettingsSection;
  onSectionChange?: (next: SettingsSection) => void;
  catalogs?: CatalogsResponse;
  bootstrap?: BootstrapInfo;
  backendInfo?: BackendInfo;
  theme: "dark" | "light";
  onThemeChange: (next: "dark" | "light") => void;
  onSettingsChanged: () => void;
  onOpenConnection?: () => void;
  onDisconnectRemote?: () => void;
}

export function SettingsPage({
  serverId = "local",
  section = "llm",
  onSectionChange,
  catalogs,
  bootstrap,
  backendInfo,
  theme,
  onThemeChange,
  onSettingsChanged,
  onOpenConnection,
  onDisconnectRemote,
}: SettingsPageProps) {
  const settingsQuery = useQuery({
    queryKey: ["studio-settings", serverId],
    queryFn: fetchSettings,
  });

  const isRemote = backendInfo?.isRemote ?? bootstrap?.remote_mode ?? false;
  const chatGptOAuthSupported =
    !isRemote && (bootstrap?.capabilities?.chatgpt_oauth_supported ?? true);

  function handleSaved() {
    void settingsQuery.refetch();
    onSettingsChanged();
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="m-0 text-xl font-semibold tracking-[-0.02em] text-foreground">
            {VI.tabSettings}
          </h1>
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">{VI.themeLabel}</span>
            <fieldset
              aria-label={VI.themeLabel}
              className="m-0 inline-flex items-center rounded-[8px] border border-border bg-card p-0.5"
            >
              {(
                [
                  { key: "dark", label: VI.themeDark, icon: <Moon className="size-3.5" /> },
                  { key: "light", label: VI.themeLight, icon: <Sun className="size-3.5" /> },
                ] as const
              ).map((opt) => {
                const active = theme === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onThemeChange(opt.key)}
                    className={[
                      "ui-transition inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 text-xs",
                      active
                        ? "bg-accent-soft font-semibold text-accent-fg"
                        : "font-medium text-muted-foreground hover:text-foreground",
                    ].join(" ")}
                  >
                    {opt.icon}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </fieldset>
          </div>
        </div>
        <AppTabs
          variant="underline"
          value={section}
          onChange={(next) => onSectionChange?.(next)}
          items={[
            { key: "llm", label: VI.llmTab },
            { key: "tts", label: VI.ttsTab },
            { key: "social", label: VI.socialTab },
            { key: "mcp", label: VI.mcpTab },
            { key: "system", label: VI.systemTab },
          ]}
        />
      </div>

      {section === "llm" && (
        <LlmProviderForm
          providers={catalogs?.llm_providers ?? []}
          settings={settingsQuery.data}
          chatGptOAuthSupported={chatGptOAuthSupported}
          onSaved={handleSaved}
        />
      )}
      {section === "tts" && <TtsProviderForm settings={settingsQuery.data} onSaved={handleSaved} />}
      {section === "social" && <SocialAccountsForm serverId={serverId} backendInfo={backendInfo} />}
      {section === "mcp" && <McpAgentCard bootstrap={bootstrap} backendInfo={backendInfo} />}
      {section === "system" && (
        <StorageSystemForm
          settings={settingsQuery.data}
          bootstrap={bootstrap}
          backendInfo={backendInfo}
          onOpenConnection={onOpenConnection}
          onDisconnectRemote={onDisconnectRemote}
          onSaved={handleSaved}
        />
      )}
    </div>
  );
}

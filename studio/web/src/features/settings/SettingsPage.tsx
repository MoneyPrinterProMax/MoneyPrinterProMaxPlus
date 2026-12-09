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

  const navSections: Array<{ key: SettingsSection; label: string }> = [
    { key: "llm", label: VI.llmTab },
    { key: "tts", label: VI.ttsTab },
    { key: "social", label: VI.socialTab },
    { key: "mcp", label: VI.mcpTab },
    { key: "system", label: VI.systemTab },
  ];

  return (
    <div className="flex w-full flex-col gap-5">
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
        <div className="lg:hidden">
          <AppTabs
            variant="underline"
            value={section}
            onChange={(next) => onSectionChange?.(next)}
            items={navSections}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[220px_minmax(0,1fr)]">
        <nav
          aria-label="Mục cài đặt"
          className="hidden flex-col gap-1 rounded-[12px] border border-border bg-card p-2 lg:sticky lg:top-0 lg:flex"
        >
          {navSections.map((item) => {
            const active = section === item.key;
            return (
              <button
                key={item.key}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => onSectionChange?.(item.key)}
                className={[
                  "ui-transition flex h-9 w-full items-center rounded-[8px] px-3 text-left text-[13px]",
                  active
                    ? "bg-accent-soft font-semibold text-accent-fg"
                    : "font-medium text-muted-foreground hover:bg-secondary hover:text-foreground",
                ].join(" ")}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="min-w-0">
          {section === "llm" && (
            <LlmProviderForm
              providers={catalogs?.llm_providers ?? []}
              settings={settingsQuery.data}
              chatGptOAuthSupported={chatGptOAuthSupported}
              onSaved={handleSaved}
            />
          )}
          {section === "tts" && (
            <TtsProviderForm settings={settingsQuery.data} onSaved={handleSaved} />
          )}
          {section === "social" && (
            <SocialAccountsForm serverId={serverId} backendInfo={backendInfo} />
          )}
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
      </div>
    </div>
  );
}

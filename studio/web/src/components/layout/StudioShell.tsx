import { Clapperboard, Globe, History, Settings } from "lucide-react";
import type { ReactNode } from "react";
import type { BootstrapInfo } from "../../shared/api";
import { STUDIO_ENV } from "../../shared/env";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { AppLogo } from "../ui/AppLogo";
import { ThemeToggle } from "../ui/ThemeToggle";

export type StudioTab = "studio" | "tasks" | "settings";

interface StudioShellProps {
  activeTab: StudioTab;
  onTabChange: (tab: StudioTab) => void;
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  theme: "dark" | "light";
  onThemeChange: (next: "dark" | "light") => void;
  bootstrap?: BootstrapInfo;
  backendError?: boolean;
  children: ReactNode;
}

export function StudioShell({
  activeTab,
  onTabChange,
  locale,
  onLocaleChange,
  theme,
  onThemeChange,
  bootstrap,
  backendError = false,
  children,
}: StudioShellProps) {
  const t = MESSAGES[locale];

  const navItems: Array<{ key: StudioTab; label: string; icon: ReactNode }> = [
    { key: "studio", label: t.tabStudio, icon: <Clapperboard className="size-3.5" /> },
    {
      key: "tasks",
      label: bootstrap ? `${t.tabTasks} (${bootstrap.total_task_count})` : t.tabTasks,
      icon: <History className="size-3.5" />,
    },
    { key: "settings", label: t.tabSettings, icon: <Settings className="size-3.5" /> },
  ];

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-30 border-b-[3px] border-sign-ink bg-sign-yellow text-sign-ink">
        <div className="mx-auto flex min-h-11 max-w-[1600px] items-center justify-between gap-2 px-3 py-1.5 sm:min-h-12">
          <AppLogo onClick={() => onTabChange("studio")} />

          <nav aria-label="Primary" className="hidden items-center gap-1 md:flex">
            {navItems.map((item) => {
              const active = activeTab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => onTabChange(item.key)}
                  className={[
                    "signage-snap inline-flex h-8 items-center gap-1.5 rounded-[3px] border-[1.5px] px-3 text-xs font-bold whitespace-nowrap tabular-nums",
                    active
                      ? "border-sign-ink bg-sign-ink text-sign-yellow"
                      : "border-transparent bg-transparent text-sign-ink hover:border-sign-ink",
                  ].join(" ")}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onLocaleChange(locale === "vi" ? "en" : "vi")}
              className="signage-snap inline-flex h-7 items-center gap-1 rounded-[3px] border-[1.5px] border-sign-ink bg-sign-yellow px-2 text-xs font-bold text-sign-ink hover:bg-sign-ink hover:text-sign-yellow"
            >
              <Globe className="size-3.5" />
              <span>{locale.toUpperCase()}</span>
            </button>
            <ThemeToggle
              mode={theme}
              onModeChange={onThemeChange}
              lightLabel={t.themeLight}
              darkLabel={t.themeDark}
            />
          </div>
        </div>
      </header>

      <div className="border-b border-border-strong bg-subband-bg text-subband-fg">
        <div className="tabular-nums mx-auto flex max-w-[1600px] items-center gap-4 overflow-x-auto px-3 py-1.5 text-xs whitespace-nowrap">
          <div className="flex items-center gap-1.5 pr-4 border-r border-subband-divider">
            <span className="text-[11px] font-bold uppercase text-subband-muted">Engine</span>
            <span className="font-bold text-sign-yellow">
              {backendError
                ? t.engineOffline
                : `${t.engineOnline} (${bootstrap?.desktop_mode ? "LOCAL" : STUDIO_ENV.apiPort})`}
            </span>
          </div>
          <div className="flex items-center gap-1.5 pr-4 border-r border-subband-divider">
            <span className="text-[11px] font-bold uppercase text-subband-muted">LLM</span>
            <span className="font-bold text-sign-yellow uppercase">
              {bootstrap?.active_llm_provider || "-"}
            </span>
          </div>
          <div className="flex items-center gap-1.5 pr-4 border-r border-subband-divider">
            <span className="text-[11px] font-bold uppercase text-subband-muted">TTS</span>
            <span className="font-bold text-subband-fg">
              {bootstrap?.active_voice_name || "Edge TTS"}
            </span>
          </div>
          <div className="flex items-center gap-1.5 pr-4 border-r border-subband-divider">
            <span className="text-[11px] font-bold uppercase text-subband-muted">FFmpeg</span>
            <span className="font-bold text-sign-yellow">
              {bootstrap?.ffmpeg_ready ? "READY" : "MISSING"}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-bold uppercase text-subband-muted">Queue</span>
            <span className="font-bold text-sign-yellow">
              {bootstrap
                ? `${bootstrap.active_task_count} / ${bootstrap.total_task_count}`
                : "0 / 0"}
            </span>
          </div>
        </div>
      </div>

      <main className="mx-auto w-full max-w-[1600px] flex-1 p-2.5 pb-16 sm:p-3 md:pb-4">
        {children}
      </main>

      <nav
        aria-label="Mobile"
        className="fixed inset-x-0 bottom-0 z-30 flex border-t-2 border-border-strong bg-sign-ink md:hidden"
      >
        {navItems.map((item) => {
          const active = activeTab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onTabChange(item.key)}
              className={[
                "flex flex-1 items-center justify-center gap-1.5 py-2.5 text-xs font-bold tabular-nums",
                active ? "bg-sign-yellow text-sign-ink" : "text-subband-fg",
              ].join(" ")}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

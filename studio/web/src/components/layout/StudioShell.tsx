import { Clapperboard, History, Settings } from "lucide-react";
import type { ReactNode } from "react";
import type { BootstrapInfo } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { AppLogo } from "../ui/AppLogo";
import { ThemeToggle } from "../ui/ThemeToggle";

export type StudioTab = "studio" | "tasks" | "settings";

interface StudioShellProps {
  activeTab: StudioTab;
  onTabChange: (tab: StudioTab) => void;
  theme: "dark" | "light";
  onThemeChange: (next: "dark" | "light") => void;
  bootstrap?: BootstrapInfo;
  backendError?: boolean;
  children: ReactNode;
}

export function StudioShell({
  activeTab,
  onTabChange,
  theme,
  onThemeChange,
  bootstrap,
  backendError = false,
  children,
}: StudioShellProps) {
  const navItems: Array<{ key: StudioTab; label: string; count?: number; icon: ReactNode }> = [
    { key: "studio", label: VI.tabStudio, icon: <Clapperboard className="size-4 shrink-0" /> },
    {
      key: "tasks",
      label: VI.tabTasks,
      count: bootstrap?.total_task_count,
      icon: <History className="size-4 shrink-0" />,
    },
    { key: "settings", label: VI.tabSettings, icon: <Settings className="size-4 shrink-0" /> },
  ];

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground md:flex-row">
      <aside className="hidden md:sticky md:top-0 md:flex md:h-dvh md:w-[236px] md:shrink-0 md:flex-col md:border-r md:border-border md:bg-sidebar">
        <div className="flex h-14 items-center border-b border-border px-4">
          <AppLogo size="sm" onClick={() => onTabChange("studio")} />
        </div>

        <nav aria-label="Điều hướng chính" className="flex flex-1 flex-col gap-1 p-3">
          {navItems.map((item) => {
            const active = activeTab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => onTabChange(item.key)}
                className={[
                  "ui-transition flex h-9 items-center justify-between gap-2 rounded-[8px] px-3 text-[13px]",
                  active
                    ? "bg-accent-soft font-semibold text-accent-fg"
                    : "font-medium text-muted-foreground hover:bg-secondary hover:text-foreground",
                ].join(" ")}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                </span>
                {typeof item.count === "number" && item.count > 0 && (
                  <span className="tabular-nums rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex flex-col gap-2 border-t border-border p-3">
          <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className={`size-2 rounded-full ${backendError ? "bg-destructive" : "bg-success"}`}
              />
              <span>{backendError ? VI.engineOffline : VI.engineOnline}</span>
            </span>
            {bootstrap && !bootstrap.ffmpeg_ready && (
              <span className="rounded-full bg-warning-soft px-2 py-0.5 text-[11px] font-medium text-warning-fg">
                {VI.ffmpegMissing}
              </span>
            )}
          </div>
          <ThemeToggle mode={theme} onModeChange={onThemeChange} fullWidth />
        </div>
      </aside>

      <header className="sticky top-0 z-30 flex h-13 items-center justify-between border-b border-border bg-sidebar px-4 md:hidden">
        <AppLogo size="sm" onClick={() => onTabChange("studio")} />
        <div className="flex items-center gap-2">
          <span
            role="status"
            aria-label={backendError ? VI.engineOffline : VI.engineOnline}
            title={backendError ? VI.engineOffline : VI.engineOnline}
            className={`size-2 rounded-full ${backendError ? "bg-destructive" : "bg-success"}`}
          />
          <ThemeToggle mode={theme} onModeChange={onThemeChange} compact />
        </div>
      </header>

      <main className="min-w-0 flex-1 px-4 py-5 pb-20 sm:px-6 sm:py-6 md:pb-8 lg:px-8">
        <div className="mx-auto w-full max-w-[1160px]">{children}</div>
      </main>

      <nav
        aria-label="Điều hướng di động"
        className="fixed inset-x-0 bottom-0 z-30 flex border-t border-border bg-sidebar md:hidden"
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
                "ui-transition flex flex-1 flex-col items-center justify-center gap-1 py-2 text-[11px]",
                active ? "font-semibold text-accent-fg" : "font-medium text-muted-foreground",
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

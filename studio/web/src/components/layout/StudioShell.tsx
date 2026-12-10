import { Bot, Cloud, FolderKanban, History, Layers, LogOut, Server, Settings } from "lucide-react";
import type { ReactNode } from "react";
import type { BootstrapInfo } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { AppButton } from "../ui/AppButton";
import { AppLogo } from "../ui/AppLogo";

export type StudioTab =
  | "agent"
  | "projects"
  | "studio"
  | "canvas"
  | "ingredients"
  | "tasks"
  | "settings";

interface StudioShellProps {
  activeTab: StudioTab;
  onTabChange: (tab: StudioTab) => void;
  edgeToEdge?: boolean;
  bootstrap?: BootstrapInfo;
  serverName?: string;
  backendStarting?: boolean;
  backendError?: boolean;
  isRemote?: boolean;
  onOpenConnection?: () => void;
  onLogout?: () => void;
  headerRightSlot?: ReactNode;
  children: ReactNode;
}

export function StudioShell({
  activeTab,
  onTabChange,
  edgeToEdge = false,
  bootstrap,
  serverName,
  backendStarting = false,
  backendError = false,
  onOpenConnection,
  onLogout,
  headerRightSlot,
  children,
}: StudioShellProps) {
  const navItems: Array<{ key: StudioTab; label: string; icon: ReactNode; count?: number }> = [
    { key: "agent", label: VI.tabAgent, icon: <Bot className="size-4 shrink-0" /> },
    {
      key: "projects",
      label: VI.tabProjects,
      icon: <FolderKanban className="size-4 shrink-0" />,
      count: bootstrap?.project_count,
    },
    {
      key: "ingredients",
      label: VI.tabIngredients,
      icon: <Layers className="size-4 shrink-0" />,
      count: bootstrap?.ingredient_count,
    },
    {
      key: "tasks",
      label: VI.tabTasks,
      icon: <History className="size-4 shrink-0" />,
      count: bootstrap?.total_task_count,
    },
    { key: "settings", label: VI.tabSettings, icon: <Settings className="size-4 shrink-0" /> },
  ];

  const isEdgeLayout = edgeToEdge || activeTab === "canvas" || activeTab === "settings";
  const r2Enabled = bootstrap?.r2?.enabled ?? false;
  const workerOnline = bootstrap?.workers?.online_count ?? 0;
  const activeServerLabel = serverName || bootstrap?.machine?.hostname || VI.localServerName;
  const serverPillText = r2Enabled
    ? `R2 · ${workerOnline > 0 ? `${workerOnline} Worker` : "Cloud"}`
    : bootstrap?.video_codec_effective
      ? `${activeServerLabel} · ${bootstrap.video_codec_effective}`
      : activeServerLabel;

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-[8px] focus:bg-primary focus:px-3 focus:py-1.5 focus:text-xs focus:font-semibold focus:text-primary-foreground"
      >
        Chuyển tới nội dung chính
      </a>

      <header className="z-40 flex h-11 w-full shrink-0 items-center justify-between border-b border-border bg-sidebar select-none">
        <div className="flex min-w-0 flex-1 items-center gap-1 pl-2 sm:gap-2 sm:pl-3.5">
          <AppLogo appName={VI.brandName} size="sm" onClick={() => onTabChange("agent")} />
          <span
            aria-hidden="true"
            className="mx-0.5 hidden h-4 w-px shrink-0 bg-border-strong md:block"
          />
          <nav
            aria-label="Điều hướng chính"
            className="hidden min-w-0 flex-1 items-center gap-1 overflow-x-auto md:flex"
          >
            {navItems.map((item) => {
              const active =
                activeTab === item.key ||
                (item.key === "projects" && (activeTab === "studio" || activeTab === "canvas"));
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => onTabChange(item.key)}
                  className={[
                    "ui-transition inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[7px] px-2.5 text-[13px] whitespace-nowrap",
                    active
                      ? "bg-accent-soft font-semibold text-accent-fg"
                      : "font-medium text-muted-foreground hover:bg-secondary hover:text-foreground",
                  ].join(" ")}
                >
                  <span>{item.label}</span>
                  {typeof item.count === "number" && item.count > 0 && (
                    <span className="tabular-nums rounded-full bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                      {item.count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex h-full shrink-0 items-center gap-1 px-2 sm:gap-1.5 sm:px-3">
          {headerRightSlot}

          {backendStarting && !backendError && (
            <span
              role="status"
              className="hidden rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground sm:inline-flex"
            >
              {VI.engineStarting}
            </span>
          )}

          {bootstrap && !bootstrap.ffmpeg_ready && (
            <span className="rounded-full bg-warning-soft px-2 py-0.5 text-[11px] font-medium text-warning-fg">
              {VI.ffmpegMissing}
            </span>
          )}

          {onOpenConnection && !backendError && (
            <button
              type="button"
              title={serverPillText}
              aria-label={serverPillText}
              onClick={onOpenConnection}
              className="ui-transition inline-flex h-8 items-center gap-1 rounded-full border border-border bg-secondary px-2.5 text-[11px] font-medium text-foreground hover:bg-secondary-hover"
            >
              {r2Enabled ? (
                <Cloud className="size-3.5 shrink-0 text-success" />
              ) : (
                <Server className="size-3.5 shrink-0" />
              )}
              <span className="hidden max-w-40 truncate sm:inline">{serverPillText}</span>
            </button>
          )}

          {backendError &&
            (onOpenConnection ? (
              <button
                type="button"
                title={`${activeServerLabel} · ${VI.engineOffline}`}
                aria-label={`${activeServerLabel} · ${VI.engineOffline}`}
                onClick={onOpenConnection}
                className="ui-transition inline-flex h-8 items-center gap-1 rounded-full bg-destructive-soft px-2.5 text-[11px] font-medium text-destructive-fg hover:opacity-90"
              >
                <Server className="size-3.5 shrink-0" />
                <span className="hidden max-w-40 truncate sm:inline">{VI.engineOffline}</span>
              </button>
            ) : (
              <span
                role="status"
                className="hidden rounded-full bg-destructive-soft px-2 py-0.5 text-[11px] font-medium text-destructive-fg sm:inline-flex"
              >
                {VI.engineOffline}
              </span>
            ))}

          {onLogout && (
            <AppButton
              size="sm"
              variant="outline"
              aria-label={VI.logoutBtn}
              title={VI.logoutBtn}
              iconLeft={<LogOut className="size-3.5" />}
              onClick={onLogout}
            >
              <span className="hidden lg:inline">{VI.logoutBtn}</span>
            </AppButton>
          )}
        </div>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className={[
          "min-h-0 min-w-0 flex-1 pb-[calc(3.5rem+env(safe-area-inset-bottom))] focus:outline-none md:pb-0",
          isEdgeLayout ? "flex flex-col overflow-hidden p-0" : "overflow-y-auto px-4 py-4 sm:px-6",
        ].join(" ")}
      >
        {isEdgeLayout ? children : <div className="mx-auto w-full max-w-[1440px]">{children}</div>}
      </main>

      {/* Mobile PWA Bottom Navigation */}
      <nav
        aria-label="Điều hướng di động"
        className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-border bg-sidebar pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {navItems.map((item) => {
          const active =
            activeTab === item.key ||
            (item.key === "projects" && (activeTab === "studio" || activeTab === "canvas"));
          return (
            <button
              key={item.key}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onTabChange(item.key)}
              className={[
                "flex min-h-[52px] flex-col items-center justify-center gap-0.5 px-1 text-[10px] font-medium [-webkit-tap-highlight-color:transparent]",
                active ? "text-accent-fg" : "text-muted-foreground",
              ].join(" ")}
            >
              {item.icon}
              <span className="truncate max-w-full">{item.label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

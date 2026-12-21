import {
  AlertTriangle,
  BarChart3,
  Bot,
  Cloud,
  FolderKanban,
  History,
  Layers,
  LogOut,
  Server,
  Settings,
} from "lucide-react";
import type { ReactNode } from "react";
import type { BootstrapInfo } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { AppButton } from "../ui/AppButton";
import { AppLogo } from "../ui/AppLogo";

export type StudioTab =
  | "agent"
  | "projects"
  | "canvas"
  | "ingredients"
  | "tasks"
  | "analytics"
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
  onOpenModuleAlert?: () => void;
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
  onOpenModuleAlert,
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
    {
      key: "analytics",
      label: VI.tabAnalytics,
      icon: <BarChart3 className="size-4 shrink-0" />,
    },
    { key: "settings", label: VI.tabSettings, icon: <Settings className="size-4 shrink-0" /> },
  ];

  const isEdgeLayout = edgeToEdge || activeTab === "canvas" || activeTab === "settings";
  const r2Enabled = bootstrap?.r2?.enabled ?? false;
  const workerOnline = bootstrap?.workers?.online_count ?? 0;
  const activeServerLabel = serverName || bootstrap?.machine?.hostname || VI.localServerName;
  const serverPillText = r2Enabled
    ? workerOnline > 0
      ? `R2 · ${workerOnline}W`
      : "R2"
    : activeServerLabel;

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-[8px] focus:bg-primary focus:px-3 focus:py-1.5 focus:text-xs focus:font-semibold focus:text-primary-foreground"
      >
        Chuyển tới nội dung chính
      </a>

      <header className="z-40 flex h-10 w-full shrink-0 items-center justify-between border-b border-border bg-sidebar select-none">
        <div className="flex min-w-0 flex-1 items-center gap-1 pl-2 sm:gap-1.5 sm:pl-3">
          <AppLogo appName={VI.brandName} size="sm" onClick={() => onTabChange("agent")} />
          <span
            aria-hidden="true"
            className="mx-0.5 hidden h-3.5 w-px shrink-0 bg-border-strong md:block"
          />
          <nav
            aria-label="Điều hướng chính"
            className="hidden min-w-0 flex-1 items-center gap-0.5 overflow-x-auto md:flex"
          >
            {navItems.map((item) => {
              const active =
                activeTab === item.key || (item.key === "projects" && activeTab === "canvas");
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => onTabChange(item.key)}
                  className={[
                    "ui-transition inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] px-2 text-xs whitespace-nowrap",
                    active
                      ? "bg-accent-soft font-semibold text-accent-fg"
                      : "font-medium text-muted-foreground hover:bg-secondary hover:text-foreground",
                  ].join(" ")}
                >
                  <span>{item.label}</span>
                  {typeof item.count === "number" && item.count > 0 && (
                    <span className="tabular-nums text-[11px] font-medium text-muted-foreground">
                      {item.count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex h-full shrink-0 items-center gap-1 px-2 sm:px-2.5">
          {headerRightSlot}

          {backendStarting && !backendError && (
            <span
              role="status"
              className="hidden rounded-[5px] bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground sm:inline-flex"
            >
              {VI.engineStarting}
            </span>
          )}

          {bootstrap && !bootstrap.ffmpeg_ready && (
            <span className="rounded-[5px] bg-warning-soft px-1.5 py-0.5 text-[11px] font-medium text-warning-fg">
              {VI.ffmpegMissing}
            </span>
          )}

          {bootstrap?.modules?.muse2api?.enabled &&
            bootstrap?.modules?.muse2api?.quota_exhausted &&
            onOpenModuleAlert && (
              <button
                type="button"
                title={bootstrap.modules.muse2api.quota_message || "muse.ai hết quota"}
                aria-label="muse.ai hết quota"
                onClick={onOpenModuleAlert}
                className="ui-transition inline-flex h-7 items-center gap-1 rounded-[6px] bg-destructive-soft px-2 text-[11px] font-medium whitespace-nowrap text-destructive-fg hover:opacity-90"
              >
                <AlertTriangle className="size-3 shrink-0" />
                <span>muse.ai hết quota</span>
              </button>
            )}

          {bootstrap?.modules?.muse2api?.enabled &&
            bootstrap?.modules?.muse2api?.update_available &&
            onOpenModuleAlert && (
              <button
                type="button"
                title="muse2api có bản cập nhật mới"
                aria-label="muse2api có bản cập nhật mới"
                onClick={onOpenModuleAlert}
                className="ui-transition inline-flex h-7 items-center gap-1 rounded-[6px] bg-warning-soft px-2 text-[11px] font-medium whitespace-nowrap text-warning-fg hover:opacity-90"
              >
                <AlertTriangle className="size-3 shrink-0" />
                <span>muse2api mới</span>
              </button>
            )}

          {onOpenConnection && !backendError && (
            <button
              type="button"
              title={serverPillText}
              aria-label={serverPillText}
              onClick={onOpenConnection}
              className="ui-transition inline-flex h-7 items-center gap-1 rounded-[6px] border border-border bg-secondary px-2 text-[11px] font-medium text-foreground hover:bg-secondary-hover"
            >
              {r2Enabled ? (
                <Cloud className="size-3 shrink-0 text-success" />
              ) : (
                <Server className="size-3 shrink-0" />
              )}
              <span className="hidden max-w-32 truncate sm:inline">{serverPillText}</span>
            </button>
          )}

          {backendError &&
            (onOpenConnection ? (
              <button
                type="button"
                title={`${activeServerLabel} · ${VI.engineOffline}`}
                aria-label={`${activeServerLabel} · ${VI.engineOffline}`}
                onClick={onOpenConnection}
                className="ui-transition inline-flex h-7 items-center gap-1 rounded-[6px] bg-destructive-soft px-2 text-[11px] font-medium text-destructive-fg hover:opacity-90"
              >
                <Server className="size-3 shrink-0" />
                <span className="hidden max-w-32 truncate sm:inline">{VI.engineOffline}</span>
              </button>
            ) : (
              <span
                role="status"
                className="hidden rounded-[5px] bg-destructive-soft px-1.5 py-0.5 text-[11px] font-medium text-destructive-fg sm:inline-flex"
              >
                {VI.engineOffline}
              </span>
            ))}

          {onLogout && (
            <AppButton
              size="sm"
              variant="ghost"
              aria-label={VI.logoutBtn}
              title={VI.logoutBtn}
              iconLeft={<LogOut className="size-3.5" />}
              onClick={onLogout}
            />
          )}
        </div>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className={[
          "min-h-0 min-w-0 flex-1 pb-[calc(3rem+env(safe-area-inset-bottom))] focus:outline-none md:pb-0",
          isEdgeLayout ? "flex flex-col overflow-hidden p-0" : "overflow-y-auto px-3 py-3 sm:px-4",
        ].join(" ")}
      >
        {isEdgeLayout ? children : <div className="mx-auto w-full max-w-[1440px]">{children}</div>}
      </main>

      {/* Mobile PWA Bottom Navigation */}
      <nav
        aria-label="Điều hướng di động"
        className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-6 border-t border-border bg-sidebar pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {navItems.map((item) => {
          const active =
            activeTab === item.key || (item.key === "projects" && activeTab === "canvas");
          return (
            <button
              key={item.key}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onTabChange(item.key)}
              className={[
                "flex min-h-11 flex-col items-center justify-center gap-0.5 px-0.5 text-[10px] font-medium [-webkit-tap-highlight-color:transparent]",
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

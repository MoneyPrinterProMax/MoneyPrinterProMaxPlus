import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Server, Square, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ProjectSwitcher } from "../../features/projects/ProjectSwitcher";
import type { BootstrapInfo, StudioProject } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { isTauriRuntime, startWindowDrag } from "../../shared/tauri";
import { AppLogo } from "../ui/AppLogo";

export type StudioTab = "projects" | "studio" | "canvas" | "ingredients" | "tasks" | "settings";

interface StudioShellProps {
  activeTab: StudioTab;
  onTabChange: (tab: StudioTab) => void;
  edgeToEdge?: boolean;
  hideProjectSwitcher?: boolean;
  bootstrap?: BootstrapInfo;
  serverName?: string;
  backendStarting?: boolean;
  backendError?: boolean;
  isRemote?: boolean;
  projects?: StudioProject[];
  activeProject?: StudioProject | null;
  projectTaskCounts?: Record<string, number>;
  onSelectProject?: (projectId: string) => void;
  onCreateProject?: () => void;
  onEditProject?: () => void;
  onOpenConnection?: () => void;
  headerRightSlot?: ReactNode;
  children: ReactNode;
}

export function StudioShell({
  activeTab,
  onTabChange,
  edgeToEdge = false,
  hideProjectSwitcher = false,
  bootstrap,
  serverName,
  backendStarting = false,
  backendError = false,
  projects = [],
  activeProject = null,
  projectTaskCounts = {},
  onSelectProject,
  onCreateProject,
  onEditProject,
  onOpenConnection,
  headerRightSlot,
  children,
}: StudioShellProps) {
  const isDesktop = isTauriRuntime();
  const [isMaximized, setIsMaximized] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    let rafId = 0;
    let unlisten: (() => void) | undefined;

    try {
      const appWindow = getCurrentWindow();
      const syncMaximized = () => {
        if (rafId) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          void appWindow
            .isMaximized()
            .then((maximized) => {
              if (active) setIsMaximized(maximized);
            })
            .catch(() => {});
        });
      };

      syncMaximized();
      void appWindow
        .onResized(syncMaximized)
        .then((fn) => {
          if (active) {
            unlisten = fn;
          } else {
            fn();
          }
        })
        .catch(() => {});
    } catch {
      // Ignore outside Tauri runtime.
    }

    return () => {
      active = false;
      if (rafId) window.cancelAnimationFrame(rafId);
      unlisten?.();
    };
  }, [isDesktop]);

  useEffect(() => {
    const headerEl = headerRef.current;
    if (!isDesktop || !headerEl) return;

    const handleMouseDown = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("button, a, input, select, textarea, [role='button'], [data-no-drag]")) {
        return;
      }
      event.preventDefault();
      if (event.detail === 2) {
        void getCurrentWindow().toggleMaximize();
        return;
      }
      if (event.detail === 1) {
        void startWindowDrag().catch(() => {});
      }
    };

    headerEl.addEventListener("mousedown", handleMouseDown);
    return () => {
      headerEl.removeEventListener("mousedown", handleMouseDown);
    };
  }, [isDesktop]);

  const navItems: Array<{ key: StudioTab; label: string; count?: number }> = [
    { key: "projects", label: VI.projectLabel, count: bootstrap?.project_count },
    { key: "ingredients", label: VI.tabIngredients, count: bootstrap?.ingredient_count },
    { key: "tasks", label: VI.tabTasks, count: bootstrap?.total_task_count },
    { key: "settings", label: VI.tabSettings },
  ];

  const isEdgeLayout = edgeToEdge || activeTab === "canvas" || activeTab === "settings";

  const activeServerLabel = serverName || bootstrap?.machine?.hostname || VI.localServerName;
  const serverPillText = bootstrap?.video_codec_effective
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
      <header
        ref={headerRef}
        className="z-40 flex h-11 w-full shrink-0 items-center border-b border-border bg-sidebar select-none"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 pl-2 sm:gap-2 sm:pl-3.5">
          <AppLogo appName={VI.brandName} size="sm" onClick={() => onTabChange("projects")} />
          {!hideProjectSwitcher && onSelectProject && onCreateProject && onEditProject && (
            <ProjectSwitcher
              projects={projects}
              activeProject={activeProject}
              taskCounts={projectTaskCounts}
              onSelectProject={onSelectProject}
              onCreateProject={onCreateProject}
              onEditActiveProject={onEditProject}
            />
          )}
          <span
            aria-hidden="true"
            className="mx-0.5 hidden h-4 w-px shrink-0 bg-border-strong sm:block"
          />
          <nav
            aria-label="Điều hướng chính"
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto sm:gap-1"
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
                    "ui-transition inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] px-1.5 text-xs whitespace-nowrap sm:h-8 sm:px-2.5 sm:text-[13px]",
                    active
                      ? "bg-accent-soft font-semibold text-accent-fg"
                      : "font-medium text-muted-foreground hover:bg-secondary hover:text-foreground",
                  ].join(" ")}
                >
                  <span>{item.label}</span>
                  {typeof item.count === "number" && item.count > 0 && (
                    <span className="tabular-nums hidden rounded-full bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground sm:inline-block">
                      {item.count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex h-full shrink-0 items-center">
          {(headerRightSlot ||
            backendStarting ||
            backendError ||
            Boolean(onOpenConnection) ||
            (bootstrap && !bootstrap.ffmpeg_ready)) && (
            <div className="flex items-center gap-1 px-1.5 sm:gap-1.5 sm:px-2.5">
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
                  className="ui-transition inline-flex h-7 items-center gap-1 rounded-full border border-border bg-secondary px-2 text-[11px] font-medium text-foreground hover:bg-secondary-hover"
                >
                  <Server className="size-3 shrink-0" />
                  <span className="hidden max-w-40 truncate md:inline">{serverPillText}</span>
                </button>
              )}
              {backendError &&
                (onOpenConnection ? (
                  <span role="status" className="inline-flex">
                    <button
                      type="button"
                      title={`${activeServerLabel} · ${VI.engineOffline}`}
                      aria-label={`${activeServerLabel} · ${VI.engineOffline}`}
                      onClick={onOpenConnection}
                      className="ui-transition inline-flex h-7 items-center gap-1 rounded-full bg-destructive-soft px-2 text-[11px] font-medium text-destructive-fg hover:opacity-90"
                    >
                      <Server className="size-3 shrink-0" />
                      <span className="hidden max-w-40 truncate md:inline">
                        {activeServerLabel} · {VI.engineOffline}
                      </span>
                    </button>
                  </span>
                ) : (
                  <span
                    role="status"
                    className="hidden rounded-full bg-destructive-soft px-2 py-0.5 text-[11px] font-medium text-destructive-fg sm:inline-flex"
                  >
                    {VI.engineOffline}
                  </span>
                ))}
            </div>
          )}

          {isDesktop && (
            <div className="flex h-full items-center border-l border-border">
              <button
                type="button"
                aria-label={VI.windowMinimize}
                title={VI.windowMinimize}
                onClick={() => {
                  void getCurrentWindow().minimize();
                }}
                className="ui-transition inline-flex h-full w-11 items-center justify-center text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <Minus className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label={isMaximized ? VI.windowRestore : VI.windowMaximize}
                title={isMaximized ? VI.windowRestore : VI.windowMaximize}
                onClick={() => {
                  void getCurrentWindow().toggleMaximize();
                }}
                className="ui-transition inline-flex h-full w-11 items-center justify-center text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                {isMaximized ? <Copy className="size-3" /> : <Square className="size-3" />}
              </button>
              <button
                type="button"
                aria-label={VI.windowClose}
                title={VI.windowClose}
                onClick={() => {
                  void getCurrentWindow().close();
                }}
                className="ui-transition inline-flex h-full w-11 items-center justify-center text-muted-foreground hover:bg-destructive hover:text-destructive-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
          )}
        </div>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className={[
          "min-h-0 min-w-0 flex-1 focus:outline-none",
          isEdgeLayout
            ? "flex flex-col overflow-y-auto p-0 md:overflow-hidden"
            : "overflow-y-auto px-4 py-4 sm:px-6 sm:py-5 [scrollbar-gutter:stable]",
        ].join(" ")}
      >
        <div className={isEdgeLayout ? "flex min-h-0 w-full flex-1 flex-col" : "w-full"}>
          {children}
        </div>
      </main>
    </div>
  );
}

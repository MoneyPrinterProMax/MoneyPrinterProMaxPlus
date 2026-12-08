import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Server, Square, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { BootstrapInfo } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { isTauriRuntime } from "../../shared/tauri";
import { AppLogo } from "../ui/AppLogo";

export type StudioTab = "studio" | "tasks" | "settings";

interface StudioShellProps {
  activeTab: StudioTab;
  onTabChange: (tab: StudioTab) => void;
  bootstrap?: BootstrapInfo;
  backendError?: boolean;
  isRemote?: boolean;
  onOpenConnection?: () => void;
  children: ReactNode;
}

export function StudioShell({
  activeTab,
  onTabChange,
  bootstrap,
  backendError = false,
  isRemote = false,
  onOpenConnection,
  children,
}: StudioShellProps) {
  const isDesktop = isTauriRuntime();
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    let unlisten: (() => void) | undefined;

    try {
      const appWindow = getCurrentWindow();
      void appWindow
        .isMaximized()
        .then((maximized) => {
          if (active) setIsMaximized(maximized);
        })
        .catch(() => {});

      void appWindow
        .onResized(async () => {
          try {
            const maximized = await appWindow.isMaximized();
            if (active) setIsMaximized(maximized);
          } catch {
            // Ignore resize query errors.
          }
        })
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
      unlisten?.();
    };
  }, [isDesktop]);

  const navItems: Array<{ key: StudioTab; label: string; count?: number }> = [
    { key: "studio", label: VI.tabStudio },
    { key: "tasks", label: VI.tabTasks, count: bootstrap?.total_task_count },
    { key: "settings", label: VI.tabSettings },
  ];

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-40 flex h-11 shrink-0 items-center border-b border-border bg-sidebar select-none">
        <div className="flex min-w-0 items-center gap-1.5 pl-3 sm:gap-2 sm:pl-4">
          <AppLogo appName={VI.brandName} size="sm" onClick={() => onTabChange("studio")} />
          <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border-strong" />
          <nav aria-label="Điều hướng chính" className="flex items-center gap-0.5 sm:gap-1">
            {navItems.map((item) => {
              const active = activeTab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => onTabChange(item.key)}
                  className={[
                    "ui-transition inline-flex h-7 items-center gap-1.5 rounded-[7px] px-2.5 text-[13px] whitespace-nowrap sm:h-8 sm:px-3",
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

        <div data-tauri-drag-region className="h-full min-w-2 flex-1" />

        <div className="flex h-full shrink-0 items-center">
          {(backendError || isRemote || (bootstrap && !bootstrap.ffmpeg_ready)) && (
            <div className="flex items-center gap-2 px-3">
              {bootstrap && !bootstrap.ffmpeg_ready && (
                <span className="rounded-full bg-warning-soft px-2 py-0.5 text-[11px] font-medium text-warning-fg">
                  {VI.ffmpegMissing}
                </span>
              )}
              {isRemote && onOpenConnection && !backendError && (
                <button
                  type="button"
                  onClick={onOpenConnection}
                  className="ui-transition inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-secondary-hover"
                >
                  <Server className="size-3" />
                  <span>{VI.remoteServerBtn}</span>
                </button>
              )}
              {backendError &&
                (onOpenConnection ? (
                  <span role="status" className="inline-flex">
                    <button
                      type="button"
                      onClick={onOpenConnection}
                      className="ui-transition rounded-full bg-destructive-soft px-2 py-0.5 text-[11px] font-medium text-destructive-fg hover:opacity-90"
                    >
                      {VI.engineOffline}
                    </button>
                  </span>
                ) : (
                  <span
                    role="status"
                    className="rounded-full bg-destructive-soft px-2 py-0.5 text-[11px] font-medium text-destructive-fg"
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

      <main className="min-w-0 flex-1 px-4 py-5 sm:px-6 sm:py-6 lg:px-8">
        <div className="mx-auto w-full max-w-[1160px]">{children}</div>
      </main>
    </div>
  );
}

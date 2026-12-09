import { Check, ChevronDown, FolderKanban, Pencil, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { StudioProject } from "../../shared/api";
import { VI } from "../../shared/i18n";

interface ProjectSwitcherProps {
  projects: StudioProject[];
  activeProject: StudioProject | null;
  taskCounts: Record<string, number>;
  onSelectProject: (projectId: string) => void;
  onCreateProject: () => void;
  onEditActiveProject: () => void;
}

export function ProjectSwitcher({
  projects,
  activeProject,
  taskCounts,
  onSelectProject,
  onCreateProject,
  onEditActiveProject,
}: ProjectSwitcherProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    function handleClick(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    window.addEventListener("keydown", handleKey);
    window.addEventListener("mousedown", handleClick);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("mousedown", handleClick);
    };
  }, [open]);

  return (
    <div ref={containerRef} data-no-drag="true" className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={VI.projectLabel}
        onClick={() => setOpen((prev) => !prev)}
        className="ui-transition inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-secondary px-2 text-xs font-medium text-foreground hover:bg-secondary-hover sm:h-8 sm:px-2.5"
      >
        <FolderKanban className="size-3.5 shrink-0 text-accent-fg" />
        <span className="max-w-24 truncate sm:max-w-36">{activeProject?.name ?? "Mặc định"}</span>
        <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute left-0 top-full z-50 mt-1.5 w-64 rounded-[10px] border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
        >
          <div className="max-h-60 overflow-y-auto">
            {projects.map((proj) => {
              const selected = proj.id === activeProject?.id;
              const count = taskCounts[proj.id] ?? 0;
              return (
                <button
                  key={proj.id}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onSelectProject(proj.id);
                    setOpen(false);
                  }}
                  className={[
                    "ui-transition flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-2 text-left text-xs",
                    selected
                      ? "bg-accent-soft font-semibold text-accent-fg"
                      : "text-foreground hover:bg-secondary",
                  ].join(" ")}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    {selected ? (
                      <Check className="size-3.5 shrink-0" />
                    ) : (
                      <span className="size-3.5 shrink-0" />
                    )}
                    <span className="truncate">{proj.name}</span>
                  </span>
                  {count > 0 && (
                    <span className="tabular-nums shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="mt-1.5 flex flex-col gap-1 border-t border-border pt-1.5">
            {activeProject && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onEditActiveProject();
                }}
                className="ui-transition flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <Pencil className="size-3.5" />
                <span>{VI.editProjectBtn}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onCreateProject();
              }}
              className="ui-transition flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-xs font-medium text-accent-fg hover:bg-accent-soft"
            >
              <Plus className="size-3.5" />
              <span>{VI.newProjectBtn}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

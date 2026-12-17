import { Plus, Search, Settings } from "lucide-react";
import { useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import type { StudioProject, TimelineSummary } from "../../shared/api";

interface ProjectHubPageProps {
  projects: StudioProject[];
  activeProjectId: string;
  taskCounts: Record<string, number>;
  timelines: TimelineSummary[];
  onOpenProject: (projectId: string) => void;
  onCreateProject: () => void;
  onEditProject: (projectId: string) => void;
}

export function ProjectHubPage({
  projects,
  activeProjectId,
  taskCounts,
  timelines,
  onOpenProject,
  onCreateProject,
  onEditProject,
}: ProjectHubPageProps) {
  const [search, setSearch] = useState("");

  const timelinesByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const tl of timelines) {
      map.set(tl.project_id, (map.get(tl.project_id) ?? 0) + 1);
    }
    return map;
  }, [timelines]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.template_id.toLowerCase().includes(q),
    );
  }, [projects, search]);

  const showSearch = projects.length >= 4 || search.trim().length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5 sm:px-4">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <h1 className="m-0 text-sm font-semibold tracking-[-0.015em] text-foreground">Dự án</h1>
          <span className="text-xs text-muted-foreground tabular-nums">({projects.length})</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {showSearch && (
            <div className="ui-transition flex h-9 w-40 items-center gap-1.5 rounded-[8px] border border-input bg-input-bg px-2.5 text-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30 sm:w-52 md:h-8 md:rounded-[7px]">
              <Search className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                type="search"
                name="project-search"
                autoComplete="off"
                aria-label="Tìm dự án"
                placeholder="Tìm dự án..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="min-w-0 flex-1 bg-transparent text-base text-foreground placeholder:text-muted-foreground focus:outline-none md:text-xs"
              />
            </div>
          )}
          <AppButton
            size="sm"
            variant="primary"
            iconLeft={<Plus className="size-3.5" />}
            onClick={onCreateProject}
          >
            Dự án mới
          </AppButton>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((proj) => {
            const aspect = String(proj.default_params?.video_aspect ?? "9:16");
            const resolution = String(proj.resolution ?? "1080p").toUpperCase();
            const duration = proj.target_duration_sec ?? 60;
            const flowCount = timelinesByProject.get(proj.id) ?? 0;
            const renderCount = taskCounts[proj.id] ?? 0;
            const isCurrent = proj.id === activeProjectId && projects.length > 1;
            const metaParts = [
              aspect,
              resolution,
              `~${duration}s`,
              `${flowCount} video`,
              ...(renderCount > 0 ? [`${renderCount} đã xuất`] : []),
            ];

            return (
              <article
                key={proj.id}
                className={[
                  "ui-transition group flex items-center justify-between gap-1 rounded-[12px] border bg-card",
                  isCurrent ? "border-primary/60" : "border-border hover:border-border-strong",
                ].join(" ")}
              >
                <button
                  type="button"
                  aria-label={`Mở dự án ${proj.name}`}
                  onClick={() => onOpenProject(proj.id)}
                  className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-l-[12px] py-3 pl-3.5 pr-2 text-left focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h2 className="m-0 truncate text-sm font-semibold tracking-[-0.015em] text-foreground group-hover:text-primary">
                        {proj.name}
                      </h2>
                      {isCurrent && <AppBadge size="sm" variant="default" label="Đang chọn" />}
                    </div>
                    <p className="m-0 mt-1 truncate text-xs text-muted-foreground tabular-nums">
                      {metaParts.join(" · ")}
                    </p>
                  </div>
                </button>

                <div className="pr-2.5">
                  <button
                    type="button"
                    aria-label={`Thiết lập dự án ${proj.name}`}
                    title="Cấu hình dự án"
                    onClick={() => onEditProject(proj.id)}
                    className="ui-transition inline-flex size-9 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none md:size-8"
                  >
                    <Settings className="size-4 md:size-3.5" />
                  </button>
                </div>
              </article>
            );
          })}

          {projects.length === 0 && (
            <button
              type="button"
              onClick={onCreateProject}
              className="ui-transition flex min-h-[112px] flex-col items-center justify-center gap-1.5 rounded-[12px] border border-dashed border-border-strong bg-card/40 p-4 text-center hover:border-primary hover:bg-card"
            >
              <span className="inline-flex size-8 items-center justify-center rounded-[7px] bg-secondary text-foreground">
                <Plus className="size-4" />
              </span>
              <span className="text-xs font-semibold text-foreground">Dự án mới</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

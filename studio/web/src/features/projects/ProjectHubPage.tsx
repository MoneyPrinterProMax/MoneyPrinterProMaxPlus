import { Film, FolderOpen, Plus, Search, Settings, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import type {
  FlowGeneratorInfo,
  StudioIngredient,
  StudioProject,
  TimelineSummary,
} from "../../shared/api";
import { type BackendInfo, resolveMediaSrc } from "../../shared/tauri";

interface ProjectHubPageProps {
  projects: StudioProject[];
  activeProjectId: string;
  taskCounts: Record<string, number>;
  timelines: TimelineSummary[];
  ingredients: StudioIngredient[];
  generators: FlowGeneratorInfo[];
  backendInfo: BackendInfo | null;
  onOpenProject: (projectId: string) => void;
  onCreateProject: () => void;
  onEditProject: (projectId: string) => void;
}

export function ProjectHubPage({
  projects,
  activeProjectId,
  taskCounts,
  timelines,
  ingredients,
  generators,
  backendInfo,
  onOpenProject,
  onCreateProject,
  onEditProject,
}: ProjectHubPageProps) {
  const [search, setSearch] = useState("");

  const generatorMap = useMemo(() => new Map(generators.map((g) => [g.id, g])), [generators]);
  const ingredientById = useMemo(() => new Map(ingredients.map((i) => [i.id, i])), [ingredients]);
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

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-4 py-2.5 sm:px-6">
        <div className="flex items-center gap-2.5">
          <h1 className="m-0 text-base font-semibold tracking-[-0.01em] text-foreground">Dự án</h1>
          <AppBadge size="sm" variant="neutral" label={`${projects.length} kênh`} />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="ui-transition flex h-9 w-56 items-center gap-2 rounded-[8px] border border-input bg-input-bg px-2.5 text-[13px] focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="search"
              name="project-search"
              autoComplete="off"
              aria-label="Tìm dự án"
              placeholder="Tìm dự án…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
          </div>
          <AppButton
            size="md"
            variant="primary"
            iconLeft={<Plus className="size-4" />}
            onClick={onCreateProject}
          >
            Tạo dự án mới
          </AppButton>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {filtered.map((proj) => {
            const aspect = String(proj.default_params?.video_aspect ?? "9:16");
            const resolution = String(proj.resolution ?? "1080p").toUpperCase();
            const duration = proj.target_duration_sec ?? 60;
            const genId = proj.default_video_generator ?? "manual";
            const genMeta = generatorMap.get(genId);
            const genLabel = genMeta?.label ?? (genId === "manual" ? "Thủ công Flow" : genId);
            const execModeLabel =
              proj.default_execution_mode === "chained" ? "Nối End-Frame" : "Đồng loạt";
            const pinnedList = (proj.pinned_ingredient_ids ?? [])
              .map((id) => ingredientById.get(id))
              .filter((x): x is StudioIngredient => Boolean(x));
            const projectIngredients =
              pinnedList.length > 0
                ? pinnedList
                : ingredients.filter((ing) => ing.project_id === proj.id).slice(0, 4);
            const flowCount = timelinesByProject.get(proj.id) ?? 0;
            const renderCount = taskCounts[proj.id] ?? 0;
            const isCurrent = proj.id === activeProjectId;

            return (
              <article
                key={proj.id}
                className={[
                  "ui-transition group flex flex-col justify-between gap-3 rounded-[12px] border bg-card p-4",
                  isCurrent ? "border-primary/60" : "border-border hover:border-border-strong",
                ].join(" ")}
              >
                <div className="flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onOpenProject(proj.id)}
                          className="min-w-0 text-left"
                        >
                          <h2 className="m-0 truncate text-[15px] font-semibold tracking-[-0.01em] text-foreground hover:text-primary">
                            {proj.name}
                          </h2>
                        </button>
                        {isCurrent && <AppBadge size="sm" variant="default" label="Đang chọn" />}
                      </div>
                      {proj.description && (
                        <p className="m-0 mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {proj.description}
                        </p>
                      )}
                    </div>

                    <button
                      type="button"
                      aria-label={`Thiết lập dự án ${proj.name}`}
                      title="Cấu hình dự án"
                      onClick={() => onEditProject(proj.id)}
                      className="ui-transition inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] border border-border bg-muted text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      <Settings className="size-3.5" />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <AppBadge size="sm" variant="outline" label={aspect} />
                    <AppBadge size="sm" variant="outline" label={resolution} />
                    <AppBadge size="sm" variant="neutral" label={`~${duration}s`} />
                    <AppBadge size="sm" variant="neutral" label={execModeLabel} />
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <AppBadge
                      size="sm"
                      variant={genId !== "manual" && genMeta?.configured ? "success" : "soft"}
                      iconLeft={<Sparkles className="size-3" />}
                      label={genLabel}
                    />
                  </div>

                  {projectIngredients.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {projectIngredients.slice(0, 4).map((ing) => {
                        const primary =
                          ing.reference_assets.find((a) => a.is_primary) ?? ing.reference_assets[0];
                        const thumbUrl =
                          primary && backendInfo
                            ? resolveMediaSrc(primary.thumb_url || primary.media_url, backendInfo)
                            : "";
                        return (
                          <span
                            key={ing.id}
                            className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground"
                          >
                            {thumbUrl && (
                              <img
                                src={thumbUrl}
                                alt={ing.name}
                                width={16}
                                height={16}
                                loading="lazy"
                                className="size-4 rounded-full object-cover"
                              />
                            )}
                            <span>@{ing.tag}</span>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
                  <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
                    <span className="inline-flex items-center gap-1">
                      <Film className="size-3.5" />
                      {flowCount} video
                    </span>
                    <span>{renderCount} đã xuất</span>
                  </div>
                  <AppButton
                    size="sm"
                    variant="primary"
                    iconLeft={<FolderOpen className="size-3.5" />}
                    onClick={() => onOpenProject(proj.id)}
                  >
                    Mở dự án
                  </AppButton>
                </div>
              </article>
            );
          })}

          <button
            type="button"
            onClick={onCreateProject}
            className="ui-transition flex min-h-[190px] flex-col items-center justify-center gap-2 rounded-[12px] border border-dashed border-border-strong bg-card/40 p-6 text-center hover:border-primary hover:bg-card"
          >
            <span className="inline-flex size-10 items-center justify-center rounded-full bg-secondary text-foreground">
              <Plus className="size-5" />
            </span>
            <span className="text-sm font-semibold text-foreground">Tạo dự án mới</span>
          </button>
        </div>
      </div>
    </div>
  );
}

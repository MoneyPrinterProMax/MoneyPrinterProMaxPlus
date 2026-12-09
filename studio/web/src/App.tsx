import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { BackendConnectDialog } from "./components/layout/BackendConnectDialog";
import { McpLiveBar } from "./components/layout/McpLiveBar";
import { StudioShell, type StudioTab } from "./components/layout/StudioShell";
import { Toaster } from "./components/ui/Toaster";
import { CanvasEditorPage } from "./features/canvas/CanvasEditorPage";
import { IngredientDialog } from "./features/ingredients/IngredientDialog";
import { IngredientsPage } from "./features/ingredients/IngredientsPage";
import { ProjectDialog } from "./features/projects/ProjectDialog";
import { ProjectHubPage } from "./features/projects/ProjectHubPage";
import { ProjectVideosPage } from "./features/projects/ProjectVideosPage";
import { SettingsPage, type SettingsSection } from "./features/settings/SettingsPage";
import { TasksPage } from "./features/tasks/TasksPage";
import {
  ApiError,
  fetchBootstrap,
  fetchCatalogs,
  fetchFlowGenerators,
  fetchIngredients,
  fetchProjects,
  fetchTimelines,
  type McpActivityEvent,
  type StudioIngredient,
  setActiveProject,
  type TaskProjectLink,
  type TaskStatusRecord,
} from "./shared/api";
import {
  type BackendInfo,
  clearRemoteBackend,
  getBackendInfo,
  isTauriRuntime,
  LOCAL_SERVER_ID,
  resetBackendInfoCache,
} from "./shared/tauri";
import { toast } from "./shared/toastStore";

function readInitialTheme(): "dark" | "light" {
  try {
    return localStorage.getItem("mppm-theme") === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function readInitialFollowAgent(): boolean {
  try {
    return localStorage.getItem("mppm-follow-agent") !== "false";
  } catch {
    return true;
  }
}

const VALID_TABS: ReadonlySet<StudioTab> = new Set([
  "projects",
  "studio",
  "canvas",
  "ingredients",
  "tasks",
  "settings",
]);

function readInitialRouteFromUrl(): {
  tab: StudioTab;
  projectId: string | null;
  timelineId: string | null;
} {
  try {
    const params = new URLSearchParams(window.location.search);
    const rawTab = (params.get("tab") ?? "projects") as StudioTab;
    const tab: StudioTab = VALID_TABS.has(rawTab) ? rawTab : "projects";
    const projectId = params.get("project")?.trim() || null;
    const timelineId = params.get("video")?.trim() || null;
    return { tab, projectId, timelineId: projectId ? timelineId : null };
  } catch {
    return { tab: "projects", projectId: null, timelineId: null };
  }
}

export function App() {
  const queryClient = useQueryClient();
  const initialRouteRef = useRef(readInitialRouteFromUrl());
  const [activeTab, setActiveTab] = useState<StudioTab>(initialRouteRef.current.tab);
  const [openedProjectId, setOpenedProjectId] = useState<string | null>(
    initialRouteRef.current.projectId,
  );
  const [openedTimelineId, setOpenedTimelineId] = useState<string | null>(
    initialRouteRef.current.timelineId,
  );
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("llm");
  const [theme, setTheme] = useState<"dark" | "light">(() => readInitialTheme());
  const [followAgent, setFollowAgent] = useState<boolean>(() => readInitialFollowAgent());
  const [highlightIngredientId, setHighlightIngredientId] = useState("");
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [connectOpen, setConnectOpen] = useState(false);
  const [quickIngredientOpen, setQuickIngredientOpen] = useState(false);
  const quickIngredientCallbackRef = useRef<((saved: StudioIngredient) => void) | null>(null);

  function handleOpenCreateIngredient(onCreated?: (saved: StudioIngredient) => void) {
    quickIngredientCallbackRef.current = onCreated ?? null;
    setQuickIngredientOpen(true);
  }
  const [projectDialogMode, setProjectDialogMode] = useState<"create" | "edit" | null>(null);
  const promptedRevisionRef = useRef(-1);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const meta = document.getElementById("meta-theme-color");
    if (meta) {
      meta.setAttribute("content", theme === "light" ? "#f6f7f9" : "#0e1013");
    }
    try {
      localStorage.setItem("mppm-theme", theme);
    } catch {
      // Ignore storage write error.
    }
  }, [theme]);

  useEffect(() => {
    let active = true;
    void getBackendInfo().then((info) => {
      if (!active) return;
      setBackendInfo(info);
      if (info.isRemote && !info.baseUrl) {
        setConnectOpen(true);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const isDesktop = isTauriRuntime();
  const isRemote = backendInfo?.isRemote ?? false;
  const serverId = backendInfo?.serverId ?? LOCAL_SERVER_ID;
  const serverKey = `${serverId}:${connectionRevision}`;
  const backendStarting = Boolean(isDesktop && !backendInfo);
  const canQueryBackend = Boolean(
    backendInfo && !backendInfo.startupError && (!backendInfo.isRemote || backendInfo.baseUrl),
  );

  const bootstrapQuery = useQuery({
    queryKey: ["studio-bootstrap", serverKey],
    queryFn: fetchBootstrap,
    enabled: canQueryBackend,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data?.ffmpeg_ready && data.machine && !data.machine.codecs_probed) return 1_500;
      return (data?.active_task_count ?? 0) > 0 ? 5_000 : false;
    },
    retry: (failureCount, err) => {
      if (err instanceof ApiError && (err.status === 401 || err.code === "BACKEND_UNCONFIGURED")) {
        return false;
      }
      return failureCount < 1;
    },
  });

  const hasBackendError = Boolean(
    backendInfo?.startupError ||
      (backendInfo?.isRemote && !backendInfo.baseUrl) ||
      bootstrapQuery.isError,
  );

  const catalogsQuery = useQuery({
    queryKey: ["studio-catalogs", serverKey],
    queryFn: () => fetchCatalogs(false),
    enabled: canQueryBackend,
    staleTime: 60_000,
  });

  const projectsQuery = useQuery({
    queryKey: ["studio-projects", serverKey],
    queryFn: fetchProjects,
    enabled: canQueryBackend,
    staleTime: 30_000,
  });

  const ingredientsQuery = useQuery({
    queryKey: ["studio-ingredients", serverKey],
    queryFn: () => fetchIngredients({ include_global: true }),
    enabled: canQueryBackend,
    staleTime: 30_000,
  });

  const generatorsQuery = useQuery({
    queryKey: ["flow-generators", serverKey],
    queryFn: fetchFlowGenerators,
    enabled: canQueryBackend,
    staleTime: 30_000,
  });

  const allTimelinesQuery = useQuery({
    queryKey: ["studio-timelines-all", serverKey],
    queryFn: () => fetchTimelines(""),
    enabled: canQueryBackend,
    staleTime: 15_000,
  });

  const projects = projectsQuery.data?.projects ?? [];

  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      params.set("tab", activeTab);
      const inProjectsFlow =
        activeTab === "projects" || activeTab === "studio" || activeTab === "canvas";
      if (inProjectsFlow && openedProjectId) {
        params.set("project", openedProjectId);
        if (openedTimelineId) {
          params.set("video", openedTimelineId);
          params.delete("vfilter");
        } else {
          params.delete("video");
        }
      } else {
        params.delete("project");
        params.delete("video");
        params.delete("vfilter");
      }
      const nextSearch = params.toString();
      const targetUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
      const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (targetUrl !== currentUrl) {
        window.history.replaceState(null, "", targetUrl);
      }
    } catch {
      // Ignore history errors in restricted environments.
    }
  }, [activeTab, openedProjectId, openedTimelineId]);

  useEffect(() => {
    function handlePopState() {
      const next = readInitialRouteFromUrl();
      setActiveTab(next.tab);
      setOpenedProjectId(next.projectId);
      setOpenedTimelineId(next.timelineId);
    }
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  useEffect(() => {
    if (!projectsQuery.isSuccess || !openedProjectId || projects.length === 0) return;
    if (!projects.some((p) => p.id === openedProjectId)) {
      setOpenedTimelineId(null);
      setOpenedProjectId(null);
    }
  }, [projectsQuery.isSuccess, openedProjectId, projects]);
  const activeProject =
    projects.find((p) => p.id === (openedProjectId || projectsQuery.data?.active_project_id)) ??
    projects[0] ??
    null;
  const dialogTargetProject = projects.find((p) => p.id === editingProjectId) ?? activeProject;
  const projectTemplates = projectsQuery.data?.templates ?? [];
  const projectTaskCounts = projectsQuery.data?.task_counts ?? {};
  const ingredients = ingredientsQuery.data?.ingredients ?? [];
  const generators = generatorsQuery.data?.generators ?? [];
  const allTimelines = allTimelinesQuery.data?.timelines ?? [];

  async function handleSelectProject(projectId: string) {
    try {
      await setActiveProject(projectId);
      await queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
      await queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể chuyển dự án");
    }
  }

  async function handleOpenProject(projectId: string) {
    setOpenedTimelineId(null);
    setOpenedProjectId(projectId);
    setActiveTab("projects");
    if (projectId !== projectsQuery.data?.active_project_id) {
      await handleSelectProject(projectId);
    }
  }

  async function handleOpenProjectTimeline(projectId: string, timelineId?: string) {
    setOpenedProjectId(projectId);
    setOpenedTimelineId(timelineId ?? null);
    setActiveTab("projects");
    if (projectId !== projectsQuery.data?.active_project_id) {
      await handleSelectProject(projectId);
    }
  }

  async function handleRemixTask(_task: TaskStatusRecord, link?: TaskProjectLink | null) {
    const targetProject =
      (link?.project_id ? projects.find((p) => p.id === link.project_id) : null) ?? activeProject;
    if (targetProject) {
      await handleOpenProject(targetProject.id);
      toast.success(`Đã mở lại dự án ${targetProject.name}`);
    }
  }

  useEffect(() => {
    if (!bootstrapQuery.error) return;
    if (promptedRevisionRef.current !== connectionRevision) {
      promptedRevisionRef.current = connectionRevision;
      setConnectOpen(true);
    }
  }, [bootstrapQuery.error, connectionRevision]);

  function handleSettingsChanged() {
    void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
    void queryClient.invalidateQueries({ queryKey: ["studio-catalogs"] });
    void queryClient.invalidateQueries({ queryKey: ["flow-generators"] });
  }

  function handleToggleFollowAgent(next: boolean) {
    setFollowAgent(next);
    try {
      localStorage.setItem("mppm-follow-agent", next ? "true" : "false");
    } catch {
      // Ignore storage error.
    }
  }

  function handleMcpEvents(events: McpActivityEvent[]) {
    const types = new Set(events.map((e) => e.entity_type).filter(Boolean));
    if (types.has("project")) {
      void queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
    }
    if (types.has("ingredient")) {
      void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
    }
    if (types.has("timeline")) {
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-timeline"] });
    }
    if (types.has("task")) {
      void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
    }
    if (types.has("media")) {
      void queryClient.invalidateQueries({ queryKey: ["media-library"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-catalogs"] });
    }
    if (types.has("settings")) {
      void queryClient.invalidateQueries({ queryKey: ["studio-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      void queryClient.invalidateQueries({ queryKey: ["flow-generators"] });
    }

    if (!followAgent) return;
    const focused = document.activeElement as HTMLElement | null;
    if (
      focused &&
      (focused.tagName === "INPUT" ||
        focused.tagName === "TEXTAREA" ||
        focused.tagName === "SELECT" ||
        focused.isContentEditable)
    ) {
      return;
    }

    const latest = events[events.length - 1];
    if (!latest) return;
    if (latest.entity_type === "timeline") {
      setActiveTab("projects");
      if (latest.project_id) setOpenedProjectId(latest.project_id);
      else if (activeProject) setOpenedProjectId(activeProject.id);
      if (latest.entity_id) setOpenedTimelineId(latest.entity_id);
    } else if (latest.entity_type === "ingredient") {
      setActiveTab("ingredients");
      if (latest.entity_id) {
        setHighlightIngredientId(latest.entity_id);
        window.setTimeout(() => setHighlightIngredientId(""), 3_000);
      }
    } else if (latest.entity_type === "task" && latest.tool_name !== "studio_render_timeline") {
      setActiveTab("tasks");
    }
  }

  function handleTabChange(nextTab: StudioTab) {
    if (nextTab === "projects" && activeTab === "projects") {
      setOpenedTimelineId(null);
      setOpenedProjectId(null);
    }
    setActiveTab(nextTab);
  }

  function handleBackendConnected() {
    promptedRevisionRef.current = -1;
    setConnectionRevision((prev) => prev + 1);
    void getBackendInfo().then((info) => {
      setBackendInfo(info);
      void queryClient.invalidateQueries();
    });
  }

  function handleDisconnectRemote() {
    clearRemoteBackend();
    promptedRevisionRef.current = -1;
    setConnectionRevision((prev) => prev + 1);
    queryClient.removeQueries();
    void getBackendInfo().then((info) => {
      setBackendInfo(info);
      setConnectOpen(true);
    });
  }

  function handleOpenConnection() {
    if (isDesktop && !isRemote && backendInfo?.startupError) {
      resetBackendInfoCache();
      setBackendInfo(null);
      void getBackendInfo().then((info) => {
        setBackendInfo(info);
        setConnectionRevision((prev) => prev + 1);
      });
      return;
    }
    setConnectOpen(true);
  }

  const isProjectsWorkspace =
    activeTab === "projects" || activeTab === "studio" || activeTab === "canvas";

  return (
    <StudioShell
      activeTab={activeTab}
      onTabChange={handleTabChange}
      edgeToEdge={isProjectsWorkspace}
      hideProjectSwitcher={isProjectsWorkspace}
      bootstrap={bootstrapQuery.data}
      serverName={backendInfo?.serverName}
      backendStarting={backendStarting}
      backendError={hasBackendError}
      isRemote={isRemote}
      projects={projects}
      activeProject={activeProject}
      projectTaskCounts={projectTaskCounts}
      onSelectProject={(pid) => void handleOpenProject(pid)}
      onCreateProject={() => {
        setEditingProjectId(null);
        setProjectDialogMode("create");
      }}
      onEditProject={() => {
        setEditingProjectId(activeProject?.id ?? null);
        setProjectDialogMode("edit");
      }}
      onOpenConnection={handleOpenConnection}
      headerRightSlot={
        <McpLiveBar
          key={serverKey}
          serverKey={serverKey}
          enabled={canQueryBackend}
          followAgent={followAgent}
          onToggleFollow={handleToggleFollowAgent}
          onEvents={(events) => handleMcpEvents(events)}
        />
      }
    >
      {isProjectsWorkspace &&
        (openedProjectId === null || !activeProject ? (
          <ProjectHubPage
            projects={projects}
            activeProjectId={activeProject?.id ?? "default"}
            taskCounts={projectTaskCounts}
            timelines={allTimelines}
            ingredients={ingredients}
            generators={generators}
            backendInfo={backendInfo}
            onOpenProject={(pid) => void handleOpenProject(pid)}
            onCreateProject={() => {
              setEditingProjectId(null);
              setProjectDialogMode("create");
            }}
            onEditProject={(pid) => {
              setEditingProjectId(pid);
              setProjectDialogMode("edit");
            }}
          />
        ) : openedTimelineId === null ? (
          <ProjectVideosPage
            key={`${serverKey}:videos:${activeProject.id}`}
            serverId={serverId}
            project={activeProject}
            ingredients={ingredients}
            backendInfo={backendInfo}
            onBackToProjects={() => {
              setOpenedTimelineId(null);
              setOpenedProjectId(null);
            }}
            onOpenTimeline={(tid) => void handleOpenProjectTimeline(activeProject.id, tid)}
            onEditProject={() => {
              setEditingProjectId(activeProject.id);
              setProjectDialogMode("edit");
            }}
            onCreateIngredient={handleOpenCreateIngredient}
            onOpenIngredients={() => setActiveTab("ingredients")}
            onOpenSocialSettings={() => {
              setSettingsSection("social");
              setActiveTab("settings");
            }}
          />
        ) : (
          <CanvasEditorPage
            key={`${serverKey}:${activeProject.id}`}
            serverId={serverId}
            activeProject={activeProject}
            ingredients={ingredients}
            catalogs={catalogsQuery.data}
            generators={generators}
            requestedTimelineId={openedTimelineId}
            onSelectTimeline={(tid) => setOpenedTimelineId(tid)}
            onBackToVideos={() => setOpenedTimelineId(null)}
            onEditProject={() => {
              setEditingProjectId(activeProject.id);
              setProjectDialogMode("edit");
            }}
            onCreateIngredient={handleOpenCreateIngredient}
            onOpenIngredients={() => setActiveTab("ingredients")}
            onOpenSocialSettings={() => {
              setSettingsSection("social");
              setActiveTab("settings");
            }}
          />
        ))}

      {activeTab === "ingredients" && (
        <IngredientsPage
          key={serverKey}
          activeProject={activeProject}
          ingredients={ingredients}
          catalogs={catalogsQuery.data}
          highlightIngredientId={highlightIngredientId}
        />
      )}
      {activeTab === "tasks" && (
        <TasksPage
          key={serverKey}
          serverId={serverId}
          projects={projects}
          activeProject={activeProject}
          onRemixTask={(task, link) => void handleRemixTask(task, link)}
          onCreateNew={() => {
            setOpenedTimelineId(null);
            setOpenedProjectId(activeProject?.id ?? projects[0]?.id ?? null);
            setActiveTab("projects");
          }}
          onOpenSocialSettings={() => {
            setSettingsSection("social");
            setActiveTab("settings");
          }}
        />
      )}
      {activeTab === "settings" && (
        <SettingsPage
          key={serverKey}
          serverId={serverId}
          section={settingsSection}
          onSectionChange={setSettingsSection}
          catalogs={catalogsQuery.data}
          bootstrap={bootstrapQuery.data}
          backendInfo={backendInfo ?? undefined}
          theme={theme}
          onThemeChange={setTheme}
          onSettingsChanged={handleSettingsChanged}
          onOpenConnection={() => setConnectOpen(true)}
          onDisconnectRemote={handleDisconnectRemote}
        />
      )}
      <BackendConnectDialog
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
        onConnected={handleBackendConnected}
      />
      <ProjectDialog
        open={projectDialogMode !== null}
        mode={projectDialogMode ?? "create"}
        project={dialogTargetProject}
        templates={projectTemplates}
        ingredients={ingredients}
        generators={generators}
        canDelete={projects.length > 1}
        onOpenIngredients={() => {
          setProjectDialogMode(null);
          setActiveTab("ingredients");
        }}
        onClose={() => setProjectDialogMode(null)}
        onSaved={(savedId) => {
          void queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
          if (projectDialogMode === "create" && savedId) {
            setOpenedTimelineId(null);
            setOpenedProjectId(savedId);
            setActiveTab("projects");
          }
        }}
      />
      <IngredientDialog
        open={quickIngredientOpen}
        ingredient={null}
        activeProjectId={activeProject?.id ?? "default"}
        catalogs={catalogsQuery.data}
        onClose={() => {
          setQuickIngredientOpen(false);
          quickIngredientCallbackRef.current = null;
        }}
        onSaved={(saved) => {
          void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
          void queryClient.invalidateQueries({ queryKey: ["media-library"] });
          const cb = quickIngredientCallbackRef.current;
          quickIngredientCallbackRef.current = null;
          cb?.(saved);
        }}
      />
      <Toaster />
    </StudioShell>
  );
}

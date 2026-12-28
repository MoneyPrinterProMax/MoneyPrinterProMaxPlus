import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { BackendConnectDialog } from "./components/layout/BackendConnectDialog";
import { McpLiveBar } from "./components/layout/McpLiveBar";
import { StudioShell, type StudioTab } from "./components/layout/StudioShell";
import { AppButton } from "./components/ui/AppButton";
import { AppLogo } from "./components/ui/AppLogo";
import { Toaster } from "./components/ui/Toaster";
import { AgentHubPage } from "./features/agent/AgentHubPage";
import { AuthScreen } from "./features/auth/AuthScreen";
import { SecurityMfaForm } from "./features/auth/SecurityMfaForm";
import { CanvasEditorPage } from "./features/canvas/CanvasEditorPage";
import { IngredientDialog } from "./features/ingredients/IngredientDialog";
import { IngredientsPage } from "./features/ingredients/IngredientsPage";
import { ProjectDialog } from "./features/projects/ProjectDialog";
import { ProjectHubPage } from "./features/projects/ProjectHubPage";
import { ProjectVideosPage } from "./features/projects/ProjectVideosPage";
import { SettingsPage, type SettingsSection } from "./features/settings/SettingsPage";
import { PublishVideoDialog } from "./features/tasks/dialog/PublishVideoDialog";
import { SocialAnalyticsPanel } from "./features/tasks/SocialAnalyticsPanel";
import { TasksPage } from "./features/tasks/TasksPage";
import {
  ApiError,
  createMuse2ApiBridgePairing,
  fetchAuthStatus,
  fetchBootstrap,
  fetchCatalogs,
  fetchFlowGenerators,
  fetchIngredients,
  fetchNotificationEvents,
  fetchProjects,
  fetchTimelines,
  logoutSession,
  type McpActivityEvent,
  type StudioIngredient,
  setActiveProject,
  type TaskProjectLink,
  type TaskStatusRecord,
  type TimelineAspect,
} from "./shared/api";
import {
  type BackendInfo,
  clearRemoteBackend,
  getBackendInfo,
  invokeTauri,
  isTauriRuntime,
  LOCAL_SERVER_ID,
  resetBackendInfoCache,
  saveActiveBackendToken,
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
  "agent",
  "projects",
  "canvas",
  "ingredients",
  "tasks",
  "analytics",
  "settings",
]);

function readInitialRouteFromUrl(): {
  tab: StudioTab;
  projectId: string | null;
  timelineId: string | null;
} {
  try {
    const params = new URLSearchParams(window.location.search);
    const rawTab = (params.get("tab") ?? "agent") as StudioTab;
    const isLegacyAnalytics = params.get("tab") === "tasks" && params.get("view") === "analytics";
    const tab: StudioTab = isLegacyAnalytics
      ? "analytics"
      : VALID_TABS.has(rawTab)
        ? rawTab
        : "agent";
    const projectId = params.get("project")?.trim() || null;
    const timelineId = params.get("video")?.trim() || null;
    return { tab, projectId, timelineId: projectId ? timelineId : null };
  } catch {
    return { tab: "agent", projectId: null, timelineId: null };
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
  const [publishDialogTarget, setPublishDialogTarget] = useState<{
    task: TaskStatusRecord;
    link?: TaskProjectLink;
  } | null>(null);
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

  const authStatusQuery = useQuery({
    queryKey: ["studio-auth-status", serverKey],
    queryFn: fetchAuthStatus,
    enabled: canQueryBackend,
    retry: false,
  });

  const authNotFound =
    authStatusQuery.error instanceof ApiError && authStatusQuery.error.status === 404;
  const isAuthenticatedOrOpen = Boolean(
    authNotFound ||
      (authStatusQuery.data &&
        (!authStatusQuery.data.auth_enabled || authStatusQuery.data.authenticated)),
  );
  const studioQueriesEnabled = canQueryBackend && isAuthenticatedOrOpen;

  const bootstrapQuery = useQuery({
    queryKey: ["studio-bootstrap", serverKey],
    queryFn: fetchBootstrap,
    enabled: studioQueriesEnabled,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data?.ffmpeg_ready && data.machine && !data.machine.codecs_probed) return 1_500;
      return (data?.active_task_count ?? 0) > 0 ? 5_000 : false;
    },
    retry: (failureCount, err) => {
      if (
        err instanceof ApiError &&
        (err.status === 401 || err.status === 403 || err.code === "BACKEND_UNCONFIGURED")
      ) {
        return false;
      }
      return failureCount < 1;
    },
  });

  const bootstrapApiErr = bootstrapQuery.error instanceof ApiError ? bootstrapQuery.error : null;
  const isGateError = Boolean(
    bootstrapApiErr && (bootstrapApiErr.status === 401 || bootstrapApiErr.status === 403),
  );

  const hasBackendError = Boolean(
    backendInfo?.startupError ||
      (backendInfo?.isRemote && !backendInfo.baseUrl) ||
      (bootstrapQuery.isError && !isGateError),
  );

  const catalogsQuery = useQuery({
    queryKey: ["studio-catalogs", serverKey],
    queryFn: () => fetchCatalogs(false),
    enabled: studioQueriesEnabled && !isGateError,
    staleTime: 60_000,
  });

  const projectsQuery = useQuery({
    queryKey: ["studio-projects", serverKey],
    queryFn: fetchProjects,
    enabled: studioQueriesEnabled && !isGateError,
    staleTime: 30_000,
  });

  const ingredientsQuery = useQuery({
    queryKey: ["studio-ingredients", serverKey],
    queryFn: () => fetchIngredients({ include_global: true }),
    enabled: studioQueriesEnabled && !isGateError,
    staleTime: 30_000,
  });

  const generatorsQuery = useQuery({
    queryKey: ["flow-generators", serverKey],
    queryFn: fetchFlowGenerators,
    enabled: studioQueriesEnabled && !isGateError,
    staleTime: 30_000,
  });

  const allTimelinesQuery = useQuery({
    queryKey: ["studio-timelines-all", serverKey],
    queryFn: () => fetchTimelines(""),
    enabled: studioQueriesEnabled && !isGateError,
    staleTime: 15_000,
  });

  const projects = projectsQuery.data?.projects ?? [];

  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      params.set("tab", activeTab);
      const inProjectsFlow = activeTab === "projects" || activeTab === "canvas";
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
      params.delete("view");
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

  useEffect(() => {
    function handleUnauthorized() {
      if (isTauriRuntime() && backendInfo?.token?.startsWith("mppm_sess_")) {
        saveActiveBackendToken("");
        void getBackendInfo().then((info) => setBackendInfo(info));
      }
      void queryClient.invalidateQueries({ queryKey: ["studio-auth-status"] });
    }
    window.addEventListener("mppm:auth-unauthorized", handleUnauthorized);
    return () => window.removeEventListener("mppm:auth-unauthorized", handleUnauthorized);
  }, [backendInfo, queryClient]);

  const museAutoPairedRef = useRef("");
  useEffect(() => {
    if (
      !isDesktop ||
      !studioQueriesEnabled ||
      isGateError ||
      !bootstrapQuery.data ||
      bootstrapQuery.data.modules?.muse2api?.enabled === false
    ) {
      return;
    }
    const targetUrl = (backendInfo?.baseUrl || "").replace(/\/+$/, "");
    const workerAlreadyOnline = Boolean(
      bootstrapQuery.data.modules?.muse2api?.worker_connected &&
        bootstrapQuery.data.modules?.muse2api?.worker_id?.startsWith("cmp_"),
    );
    const pairKey = `${serverKey}:${targetUrl}:${workerAlreadyOnline ? "on" : "off"}`;
    if (museAutoPairedRef.current === pairKey) return;

    let cancelled = false;
    void invokeTauri<{ connected: boolean; gatewayUrl: string; hasToken: boolean }>(
      "get_muse_worker_state",
    )
      .then(async (localState) => {
        if (cancelled) return;
        const urlMatches = !targetUrl || localState.gatewayUrl.replace(/\/+$/, "") === targetUrl;
        if (localState.connected && localState.hasToken && urlMatches && workerAlreadyOnline) {
          museAutoPairedRef.current = pairKey;
          return;
        }
        museAutoPairedRef.current = pairKey;
        const pair = await createMuse2ApiBridgePairing();
        if (cancelled) return;
        await invokeTauri("connect_muse_worker", {
          gatewayUrl: pair.gateway_url || targetUrl,
          workerToken: pair.worker_token,
        });
        window.setTimeout(() => {
          void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-module-muse2api"] });
        }, 1_000);
      })
      .catch(() => {
        // Ignore silent auto-bridge failure; user can reconnect manually in Settings -> Module.
      });

    return () => {
      cancelled = true;
    };
  }, [
    backendInfo?.baseUrl,
    bootstrapQuery.data,
    isDesktop,
    isGateError,
    queryClient,
    serverKey,
    studioQueriesEnabled,
  ]);

  const desktopNotifySeqRef = useRef<number | null>(null);
  const desktopNotifyServerRef = useRef<string>("");

  useEffect(() => {
    if (desktopNotifyServerRef.current !== serverKey) {
      desktopNotifyServerRef.current = serverKey;
      desktopNotifySeqRef.current = null;
    }
    if (!isDesktop || !studioQueriesEnabled || isGateError) return;
    let cancelled = false;

    const pollEvents = async () => {
      try {
        if (desktopNotifySeqRef.current === null) {
          const initRes = await fetchNotificationEvents(999_999_999);
          if (!cancelled) {
            desktopNotifySeqRef.current = initRes.latest_seq;
          }
          return;
        }
        let res = await fetchNotificationEvents(desktopNotifySeqRef.current);
        if (cancelled) return;
        if (res.latest_seq < desktopNotifySeqRef.current) {
          desktopNotifySeqRef.current = 0;
          res = await fetchNotificationEvents(0);
          if (cancelled) return;
        }
        desktopNotifySeqRef.current = Math.max(desktopNotifySeqRef.current, res.latest_seq);
        for (const ev of res.events) {
          await invokeTauri("dispatch_desktop_notification", {
            title: ev.title,
            body: ev.body,
            tag: ev.event_id || `seq_${ev.seq}`,
            force: false,
          }).catch(() => undefined);
        }
      } catch {
        // Ignore transient notification polling errors.
      }
    };

    void pollEvents();
    const timer = window.setInterval(() => void pollEvents(), 12_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isDesktop, isGateError, serverKey, studioQueriesEnabled]);

  useEffect(() => {
    if (!bootstrapQuery.error) return;
    if (
      bootstrapQuery.error instanceof ApiError &&
      (bootstrapQuery.error.status === 401 || bootstrapQuery.error.status === 403)
    ) {
      return;
    }
    if (promptedRevisionRef.current !== connectionRevision) {
      promptedRevisionRef.current = connectionRevision;
      setConnectOpen(true);
    }
  }, [bootstrapQuery.error, connectionRevision]);

  async function handleLogout() {
    try {
      await logoutSession();
    } catch {
      // Ignore network issues on logout.
    }
    queryClient.clear();
    void authStatusQuery.refetch();
  }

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
      void queryClient.invalidateQueries({ queryKey: ["studio-catalogs"] });
    }
    if (types.has("settings")) {
      void queryClient.invalidateQueries({ queryKey: ["studio-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      void queryClient.invalidateQueries({ queryKey: ["flow-generators"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-module-muse2api"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-module-wavespeed"] });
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

  const isProjectsWorkspace = activeTab === "projects" || activeTab === "canvas";

  const authUser = authStatusQuery.data?.user;
  const mandatoryReason: "CHANGE_PASSWORD_REQUIRED" | "SETUP_2FA_REQUIRED" | null =
    bootstrapApiErr?.code === "PASSWORD_CHANGE_REQUIRED" ||
    bootstrapApiErr?.code === "CHANGE_PASSWORD_REQUIRED" ||
    authUser?.must_change_password
      ? "CHANGE_PASSWORD_REQUIRED"
      : bootstrapApiErr?.code === "TWO_FACTOR_SETUP_REQUIRED" ||
          bootstrapApiErr?.code === "SETUP_2FA_REQUIRED" ||
          (authStatusQuery.data?.auth_enabled &&
            authStatusQuery.data?.authenticated &&
            (authStatusQuery.data?.enforce_2fa || authUser?.two_factor_required) &&
            !authUser?.totp_enabled &&
            (authUser?.passkey_count ?? 0) === 0)
        ? "SETUP_2FA_REQUIRED"
        : null;

  if (!backendInfo || (canQueryBackend && !authStatusQuery.data && !authStatusQuery.isError)) {
    return (
      <div className="min-h-screen w-full bg-background text-foreground flex items-center justify-center p-4">
        <span className="text-xs text-muted-foreground">Đang kiểm tra phiên đăng nhập...</span>
      </div>
    );
  }

  if (
    canQueryBackend &&
    authStatusQuery.data?.auth_enabled &&
    !authStatusQuery.data.authenticated
  ) {
    return (
      <>
        <AuthScreen
          authStatus={authStatusQuery.data}
          onAuthenticated={() => {
            void authStatusQuery.refetch();
            void queryClient.invalidateQueries();
          }}
        />
        <Toaster />
      </>
    );
  }

  if (canQueryBackend && authStatusQuery.data?.authenticated && mandatoryReason) {
    return (
      <div className="min-h-dvh w-full bg-background p-4">
        <div className="mx-auto max-w-2xl space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AppLogo size="sm" appName="MPPMP" showText={false} />
              <h1 className="m-0 text-page font-semibold tracking-[-0.015em] text-foreground">
                Bảo mật bắt buộc
              </h1>
            </div>
            <AppButton
              size="sm"
              variant="ghost"
              aria-label="Đăng xuất"
              title="Đăng xuất"
              iconLeft={<LogOut className="size-3.5" />}
              onClick={() => void handleLogout()}
            />
          </div>
          <SecurityMfaForm
            mandatoryReason={mandatoryReason}
            onSecurityUpdated={() => {
              void authStatusQuery.refetch();
              void queryClient.invalidateQueries();
            }}
          />
        </div>
        <Toaster />
      </div>
    );
  }

  return (
    <StudioShell
      activeTab={activeTab}
      onTabChange={handleTabChange}
      edgeToEdge={isProjectsWorkspace || activeTab === "agent"}
      bootstrap={bootstrapQuery.data}
      serverName={backendInfo?.serverName}
      backendStarting={backendStarting}
      backendError={hasBackendError}
      isRemote={isRemote}
      onOpenConnection={handleOpenConnection}
      onOpenModuleAlert={() => {
        setSettingsSection("modules");
        setActiveTab("settings");
      }}
      onLogout={
        authStatusQuery.data?.auth_enabled && authStatusQuery.data?.authenticated
          ? () => void handleLogout()
          : undefined
      }
      headerRightSlot={
        <McpLiveBar
          key={serverKey}
          serverKey={serverKey}
          enabled={studioQueriesEnabled && !isGateError}
          followAgent={followAgent}
          onToggleFollow={handleToggleFollowAgent}
          onEvents={(events) => handleMcpEvents(events)}
        />
      }
    >
      {activeTab === "agent" && (
        <AgentHubPage
          serverKey={serverKey}
          enabled={studioQueriesEnabled && !isGateError}
          bootstrap={bootstrapQuery.data}
          onOpenTimelineDeck={(tl) => {
            void handleOpenProjectTimeline(tl.project_id, tl.id);
          }}
          onOpenPublishTask={(task, link) => {
            setPublishDialogTarget({ task, link });
          }}
          onOpenSettingsSection={(sec) => {
            setSettingsSection(sec);
            setActiveTab("settings");
          }}
        />
      )}
      {isProjectsWorkspace &&
        (openedProjectId === null || !activeProject ? (
          <ProjectHubPage
            projects={projects}
            activeProjectId={activeProject?.id ?? "default"}
            taskCounts={projectTaskCounts}
            timelines={allTimelines}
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
            backendInfo={backendInfo}
            generators={generators}
            ingredients={ingredients}
            museEnabled={bootstrapQuery.data?.modules?.muse2api?.enabled !== false}
            onBackToProjects={() => {
              setOpenedTimelineId(null);
              setOpenedProjectId(null);
            }}
            onOpenTimeline={(tid) => void handleOpenProjectTimeline(activeProject.id, tid)}
            onEditProject={() => {
              setEditingProjectId(activeProject.id);
              setProjectDialogMode("edit");
            }}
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
          onCreateNew={() => {
            setOpenedTimelineId(null);
            setOpenedProjectId(activeProject?.id ?? projects[0]?.id ?? null);
            setActiveTab("projects");
          }}
          onOpenSocialSettings={() => {
            setSettingsSection("social");
            setActiveTab("settings");
          }}
          onOpenProjectSettings={(pid) => {
            setEditingProjectId(pid);
            setProjectDialogMode("edit");
          }}
        />
      )}
      {activeTab === "analytics" && (
        <SocialAnalyticsPanel
          key={serverKey}
          serverId={serverId}
          projects={projects}
          activeProject={activeProject}
          onOpenTimeline={(projectId, timelineId) => {
            void handleOpenProjectTimeline(projectId, timelineId);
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
          securityMandatoryReason={mandatoryReason}
          onSecurityUpdated={() => {
            void authStatusQuery.refetch();
            void queryClient.invalidateQueries();
          }}
          onOpenAnalytics={() => setActiveTab("analytics")}
        />
      )}
      <PublishVideoDialog
        open={Boolean(publishDialogTarget)}
        serverId={serverId}
        taskId={publishDialogTarget?.task.task_id ?? null}
        task={publishDialogTarget?.task ?? null}
        paramsSnapshot={publishDialogTarget?.link?.params_snapshot ?? null}
        publishDraft={publishDialogTarget?.link?.publish_draft ?? null}
        projectSocialDefaults={
          projects.find((p) => p.id === publishDialogTarget?.link?.project_id)?.social_defaults ??
          activeProject?.social_defaults ??
          null
        }
        onClose={() => setPublishDialogTarget(null)}
        onOpenProjectSettings={() => {
          const pid = publishDialogTarget?.link?.project_id ?? activeProject?.id ?? null;
          setPublishDialogTarget(null);
          if (pid) {
            setEditingProjectId(pid);
            setProjectDialogMode("edit");
          }
        }}
        onOpenSocialSettings={() => {
          setPublishDialogTarget(null);
          setSettingsSection("social");
          setActiveTab("settings");
        }}
        onPublished={() => {
          void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-tasks-recent-hub"] });
        }}
      />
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
          void queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-timelines-all"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-timeline"] });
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
        defaultAspect={
          (activeProject?.default_params?.video_aspect as TimelineAspect | undefined) ?? "9:16"
        }
        catalogs={catalogsQuery.data}
        onClose={() => {
          setQuickIngredientOpen(false);
          quickIngredientCallbackRef.current = null;
        }}
        onSaved={(saved) => {
          void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
          void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
          const cb = quickIngredientCallbackRef.current;
          quickIngredientCallbackRef.current = null;
          cb?.(saved);
        }}
      />
      <Toaster />
    </StudioShell>
  );
}

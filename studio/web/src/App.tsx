import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { BackendConnectDialog } from "./components/layout/BackendConnectDialog";
import { StudioShell, type StudioTab } from "./components/layout/StudioShell";
import { Toaster } from "./components/ui/Toaster";
import { SettingsPage, type SettingsSection } from "./features/settings/SettingsPage";
import { StudioPage } from "./features/studio/StudioPage";
import { TasksPage } from "./features/tasks/TasksPage";
import { ApiError, fetchBootstrap, fetchCatalogs } from "./shared/api";
import {
  type BackendInfo,
  clearRemoteBackend,
  getBackendInfo,
  isTauriRuntime,
  LOCAL_SERVER_ID,
  resetBackendInfoCache,
} from "./shared/tauri";

function readInitialTheme(): "dark" | "light" {
  try {
    return localStorage.getItem("mppm-theme") === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function App() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<StudioTab>("studio");
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("llm");
  const [theme, setTheme] = useState<"dark" | "light">(() => readInitialTheme());
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [connectOpen, setConnectOpen] = useState(false);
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

  return (
    <StudioShell
      activeTab={activeTab}
      onTabChange={setActiveTab}
      bootstrap={bootstrapQuery.data}
      serverName={backendInfo?.serverName}
      backendStarting={backendStarting}
      backendError={hasBackendError}
      isRemote={isRemote}
      onOpenConnection={handleOpenConnection}
    >
      {activeTab === "studio" && (
        <StudioPage
          key={serverKey}
          serverId={serverId}
          catalogs={catalogsQuery.data}
          bootstrap={bootstrapQuery.data}
          isRemote={isRemote}
          onOpenSocialSettings={() => {
            setSettingsSection("social");
            setActiveTab("settings");
          }}
        />
      )}
      {activeTab === "tasks" && (
        <TasksPage
          key={serverKey}
          serverId={serverId}
          onCreateNew={() => setActiveTab("studio")}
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
      <Toaster />
    </StudioShell>
  );
}

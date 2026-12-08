import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { StudioShell, type StudioTab } from "./components/layout/StudioShell";
import { Toaster } from "./components/ui/Toaster";
import { SettingsPage } from "./features/settings/SettingsPage";
import { StudioPage } from "./features/studio/StudioPage";
import { TasksPage } from "./features/tasks/TasksPage";
import { fetchBootstrap, fetchCatalogs } from "./shared/api";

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
  const [theme, setTheme] = useState<"dark" | "light">(() => readInitialTheme());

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

  const bootstrapQuery = useQuery({
    queryKey: ["studio-bootstrap"],
    queryFn: fetchBootstrap,
    refetchInterval: 10_000,
  });

  const catalogsQuery = useQuery({
    queryKey: ["studio-catalogs"],
    queryFn: () => fetchCatalogs(false),
    staleTime: 60_000,
  });

  function handleSettingsChanged() {
    void queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
    void queryClient.invalidateQueries({ queryKey: ["studio-catalogs"] });
  }

  return (
    <StudioShell
      activeTab={activeTab}
      onTabChange={setActiveTab}
      bootstrap={bootstrapQuery.data}
      backendError={bootstrapQuery.isError}
    >
      {activeTab === "studio" && <StudioPage catalogs={catalogsQuery.data} />}
      {activeTab === "tasks" && <TasksPage onCreateNew={() => setActiveTab("studio")} />}
      {activeTab === "settings" && (
        <SettingsPage
          catalogs={catalogsQuery.data}
          theme={theme}
          onThemeChange={setTheme}
          onSettingsChanged={handleSettingsChanged}
        />
      )}
      <Toaster />
    </StudioShell>
  );
}

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { AppTabs } from "../../components/ui/AppTabs";
import { type CatalogsResponse, fetchSettings } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { LlmProviderForm } from "./LlmProviderForm";
import { StorageSystemForm } from "./StorageSystemForm";
import { TtsProviderForm } from "./TtsProviderForm";

interface SettingsPageProps {
  catalogs?: CatalogsResponse;
  onSettingsChanged: () => void;
}

export function SettingsPage({ catalogs, onSettingsChanged }: SettingsPageProps) {
  const [section, setSection] = useState<"llm" | "tts" | "system">("llm");

  const settingsQuery = useQuery({
    queryKey: ["studio-settings"],
    queryFn: fetchSettings,
  });

  function handleSaved() {
    void settingsQuery.refetch();
    onSettingsChanged();
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
      <div className="flex flex-col gap-3">
        <h1 className="m-0 text-xl font-semibold tracking-[-0.02em] text-foreground">
          {VI.tabSettings}
        </h1>
        <AppTabs
          variant="underline"
          value={section}
          onChange={setSection}
          items={[
            { key: "llm", label: VI.llmTab },
            { key: "tts", label: VI.ttsTab },
            { key: "system", label: VI.systemTab },
          ]}
        />
      </div>

      {section === "llm" && (
        <LlmProviderForm
          providers={catalogs?.llm_providers ?? []}
          settings={settingsQuery.data}
          onSaved={handleSaved}
        />
      )}
      {section === "tts" && <TtsProviderForm settings={settingsQuery.data} onSaved={handleSaved} />}
      {section === "system" && (
        <StorageSystemForm settings={settingsQuery.data} onSaved={handleSaved} />
      )}
    </div>
  );
}

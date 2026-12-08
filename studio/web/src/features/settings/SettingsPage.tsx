import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { AppTabs } from "../../components/ui/AppTabs";
import { type CatalogsResponse, fetchSettings } from "../../shared/api";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { LlmProviderForm } from "./LlmProviderForm";
import { StorageSystemForm } from "./StorageSystemForm";
import { TtsProviderForm } from "./TtsProviderForm";

interface SettingsPageProps {
  locale: Locale;
  catalogs?: CatalogsResponse;
  onSettingsChanged: () => void;
}

export function SettingsPage({ locale, catalogs, onSettingsChanged }: SettingsPageProps) {
  const t = MESSAGES[locale];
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
    <div className="flex flex-col gap-3">
      <div>
        <AppTabs
          value={section}
          onChange={setSection}
          items={[
            { key: "llm", label: t.llmTab },
            { key: "tts", label: t.ttsTab },
            { key: "system", label: t.systemTab },
          ]}
        />
      </div>

      {section === "llm" && (
        <LlmProviderForm
          locale={locale}
          providers={catalogs?.llm_providers ?? []}
          settings={settingsQuery.data}
          onSaved={handleSaved}
        />
      )}
      {section === "tts" && (
        <TtsProviderForm locale={locale} settings={settingsQuery.data} onSaved={handleSaved} />
      )}
      {section === "system" && (
        <StorageSystemForm locale={locale} settings={settingsQuery.data} onSaved={handleSaved} />
      )}
    </div>
  );
}

import { useQuery } from "@tanstack/react-query";
import { Moon, Sun } from "lucide-react";
import { useState } from "react";
import { AppTabs } from "../../components/ui/AppTabs";
import { type CatalogsResponse, fetchSettings } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { LlmProviderForm } from "./LlmProviderForm";
import { StorageSystemForm } from "./StorageSystemForm";
import { TtsProviderForm } from "./TtsProviderForm";

interface SettingsPageProps {
  catalogs?: CatalogsResponse;
  theme: "dark" | "light";
  onThemeChange: (next: "dark" | "light") => void;
  onSettingsChanged: () => void;
}

export function SettingsPage({
  catalogs,
  theme,
  onThemeChange,
  onSettingsChanged,
}: SettingsPageProps) {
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
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="m-0 text-xl font-semibold tracking-[-0.02em] text-foreground">
            {VI.tabSettings}
          </h1>
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">{VI.themeLabel}</span>
            <fieldset
              aria-label={VI.themeLabel}
              className="m-0 inline-flex items-center rounded-[8px] border border-border bg-card p-0.5"
            >
              {(
                [
                  { key: "dark", label: VI.themeDark, icon: <Moon className="size-3.5" /> },
                  { key: "light", label: VI.themeLight, icon: <Sun className="size-3.5" /> },
                ] as const
              ).map((opt) => {
                const active = theme === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onThemeChange(opt.key)}
                    className={[
                      "ui-transition inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 text-xs",
                      active
                        ? "bg-accent-soft font-semibold text-accent-fg"
                        : "font-medium text-muted-foreground hover:text-foreground",
                    ].join(" ")}
                  >
                    {opt.icon}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </fieldset>
          </div>
        </div>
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

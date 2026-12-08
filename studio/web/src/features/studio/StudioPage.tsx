import { useState } from "react";
import type { CatalogsResponse, TaskVideoPayload } from "../../shared/api";
import type { Locale } from "../../shared/i18n";
import { MaterialUploadDialog } from "./dialog/MaterialUploadDialog";
import { MediaVoiceStylePanel } from "./MediaVoiceStylePanel";
import { RenderMonitorPanel } from "./RenderMonitorPanel";
import { ScriptComposerPanel } from "./ScriptComposerPanel";
import { loadDraftParams, saveDraftParams } from "./utils/videoParamsDraft";

interface StudioPageProps {
  locale: Locale;
  catalogs?: CatalogsResponse;
}

export function StudioPage({ locale, catalogs }: StudioPageProps) {
  const [params, setParams] = useState<TaskVideoPayload>(() => loadDraftParams());
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);

  function updateParams(patch: Partial<TaskVideoPayload>) {
    setParams((prev) => {
      const next = { ...prev, ...patch };
      saveDraftParams(next);
      return next;
    });
  }

  return (
    <>
      <div className="grid grid-cols-1 items-start gap-2.5 lg:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,1fr)]">
        <ScriptComposerPanel locale={locale} params={params} onChange={updateParams} />
        <MediaVoiceStylePanel
          locale={locale}
          catalogs={catalogs}
          params={params}
          onChange={updateParams}
          onOpenUpload={() => setUploadOpen(true)}
        />
        <div className="lg:col-span-2 xl:col-span-1">
          <RenderMonitorPanel
            locale={locale}
            params={params}
            activeTaskId={activeTaskId}
            onTaskSubmitted={setActiveTaskId}
          />
        </div>
      </div>

      <MaterialUploadDialog
        open={uploadOpen}
        locale={locale}
        onClose={() => setUploadOpen(false)}
        onUploaded={(kind, file) => {
          if (kind === "material") {
            const current = params.video_materials ?? [];
            updateParams({
              video_source: "local",
              video_materials: [...current, { provider: "local", url: file, duration: 0 }],
            });
          } else {
            updateParams({ bgm_type: "custom", bgm_file: file });
          }
        }}
      />
    </>
  );
}

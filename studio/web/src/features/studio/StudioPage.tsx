import { useCallback, useEffect, useRef, useState } from "react";
import type { BootstrapInfo, CatalogsResponse, TaskVideoPayload } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { MaterialUploadDialog } from "./dialog/MaterialUploadDialog";
import { MediaVoiceStylePanel } from "./MediaVoiceStylePanel";
import { RenderMonitorPanel } from "./RenderMonitorPanel";
import { ScriptComposerPanel } from "./ScriptComposerPanel";
import { loadDraftParams, saveDraftParams } from "./utils/videoParamsDraft";

interface StudioPageProps {
  catalogs?: CatalogsResponse;
  bootstrap?: BootstrapInfo;
  isRemote?: boolean;
}

export function StudioPage({ catalogs, bootstrap, isRemote = false }: StudioPageProps) {
  const [params, setParams] = useState<TaskVideoPayload>(() => loadDraftParams());
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const latestParamsRef = useRef(params);
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);

  const updateParams = useCallback((patch: Partial<TaskVideoPayload>) => {
    setParams((prev) => {
      const next = { ...prev, ...patch };
      latestParamsRef.current = next;
      dirtyRef.current = true;
      return next;
    });
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      saveDraftParams(latestParamsRef.current);
      dirtyRef.current = false;
    }, 300);
  }, []);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      if (dirtyRef.current) {
        saveDraftParams(latestParamsRef.current);
        dirtyRef.current = false;
      }
    };
  }, []);

  return (
    <>
      <h1 className="m-0 mb-5 text-xl font-semibold tracking-[-0.02em] text-foreground">
        {VI.appTitle}
      </h1>

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px] xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-5">
          <ScriptComposerPanel params={params} onChange={updateParams} />
          <MediaVoiceStylePanel
            catalogs={catalogs}
            params={params}
            onChange={updateParams}
            onOpenUpload={() => setUploadOpen(true)}
          />
        </div>

        <div className="lg:sticky lg:top-0">
          <RenderMonitorPanel
            params={params}
            activeTaskId={activeTaskId}
            bootstrap={bootstrap}
            isRemote={isRemote}
            onChange={updateParams}
            onTaskSubmitted={setActiveTaskId}
          />
        </div>
      </div>

      <MaterialUploadDialog
        open={uploadOpen}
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

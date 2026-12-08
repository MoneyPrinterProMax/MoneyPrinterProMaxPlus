import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type BootstrapInfo,
  type CatalogsResponse,
  fetchLocalMaterials,
  type TaskVideoPayload,
} from "../../shared/api";
import { VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { MaterialUploadDialog } from "./dialog/MaterialUploadDialog";
import { MediaVoiceStylePanel } from "./MediaVoiceStylePanel";
import { RenderMonitorPanel } from "./RenderMonitorPanel";
import { ScriptComposerPanel } from "./ScriptComposerPanel";
import {
  loadDraftParams,
  loadServerMachinePrefs,
  reconcileParamsForServer,
  saveDraftParams,
  saveServerMachinePrefs,
} from "./utils/videoParamsDraft";

interface StudioPageProps {
  serverId: string;
  catalogs?: CatalogsResponse;
  bootstrap?: BootstrapInfo;
  isRemote?: boolean;
  onOpenSocialSettings?: () => void;
}

export function StudioPage({
  serverId,
  catalogs,
  bootstrap,
  isRemote = false,
  onOpenSocialSettings,
}: StudioPageProps) {
  const [params, setParams] = useState<TaskVideoPayload>(() => loadDraftParams());
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const latestParamsRef = useRef(params);
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const appliedPrefsForServerRef = useRef<string | null>(null);

  const hasLocalMaterials =
    params.video_source === "local" || (params.video_materials?.length ?? 0) > 0;
  const localMaterialsQuery = useQuery({
    queryKey: ["local-materials", serverId],
    queryFn: fetchLocalMaterials,
    enabled: Boolean(bootstrap) && hasLocalMaterials,
    staleTime: 30_000,
  });

  const updateParams = useCallback(
    (patch: Partial<TaskVideoPayload>) => {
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
        saveServerMachinePrefs(serverId, latestParamsRef.current);
        dirtyRef.current = false;
      }, 300);
    },
    [serverId],
  );

  useEffect(() => {
    if (!bootstrap) return;
    const applyServerPrefs = appliedPrefsForServerRef.current !== serverId;
    if (applyServerPrefs) {
      appliedPrefsForServerRef.current = serverId;
    }
    const localMaterialFiles = localMaterialsQuery.data
      ? new Set(localMaterialsQuery.data.files.map((item) => item.file))
      : null;

    const { next, changed, adjustments } = reconcileParamsForServer(latestParamsRef.current, {
      serverPrefs: loadServerMachinePrefs(serverId),
      applyServerPrefs,
      bootstrap,
      catalogs,
      localMaterialFiles,
    });
    if (changed) {
      latestParamsRef.current = next;
      setParams(next);
      saveDraftParams(next);
      saveServerMachinePrefs(serverId, next);
      if (adjustments.length > 0) {
        toast.info(`Đã tự chỉnh theo máy chủ: ${adjustments.join(", ")}`);
      }
    }
  }, [serverId, bootstrap, catalogs, localMaterialsQuery.data]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      if (dirtyRef.current) {
        saveDraftParams(latestParamsRef.current);
        saveServerMachinePrefs(serverId, latestParamsRef.current);
        dirtyRef.current = false;
      }
    };
  }, [serverId]);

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
            maxThreads={bootstrap?.machine?.cpu_threads ?? 16}
            onChange={updateParams}
            onOpenUpload={() => setUploadOpen(true)}
          />
        </div>

        <div className="lg:sticky lg:top-0">
          <RenderMonitorPanel
            serverId={serverId}
            params={params}
            activeTaskId={activeTaskId}
            bootstrap={bootstrap}
            isRemote={isRemote}
            onChange={updateParams}
            onTaskSubmitted={setActiveTaskId}
            onOpenSocialSettings={onOpenSocialSettings}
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

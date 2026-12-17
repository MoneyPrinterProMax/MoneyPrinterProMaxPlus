import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import {
  type BootstrapInfo,
  type CatalogsResponse,
  fetchLocalMaterials,
  type ProjectsListResponse,
  patchProject,
  type StudioIngredient,
  type StudioProject,
  type TaskVideoPayload,
} from "../../shared/api";
import { VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { MaterialUploadDialog } from "./dialog/MaterialUploadDialog";
import { MediaVoiceStylePanel } from "./MediaVoiceStylePanel";
import { RenderMonitorPanel } from "./RenderMonitorPanel";
import { ScriptComposerPanel } from "./ScriptComposerPanel";
import {
  DEFAULT_VIDEO_PARAMS,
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
  activeProject?: StudioProject | null;
  ingredients?: StudioIngredient[];
  remixSeed?: { seq: number; params: TaskVideoPayload; ingredientIds: string[] } | null;
  onBackToVideos?: () => void;
  onOpenSocialSettings?: () => void;
}

export function StudioPage({
  serverId,
  catalogs,
  bootstrap,
  isRemote = false,
  activeProject = null,
  ingredients = [],
  remixSeed = null,
  onBackToVideos,
  onOpenSocialSettings,
}: StudioPageProps) {
  const queryClient = useQueryClient();
  const [params, setParams] = useState<TaskVideoPayload>(() => loadDraftParams());
  const [selectedIngredientIds, setSelectedIngredientIds] = useState<string[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const latestParamsRef = useRef(params);
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const appliedPrefsForServerRef = useRef<string | null>(null);
  const syncedProjectIdRef = useRef<string | null>(null);
  const appliedRemixSeqRef = useRef<number>(0);

  const hasLocalMaterials =
    params.video_source === "local" || (params.video_materials?.length ?? 0) > 0;
  const localMaterialsQuery = useQuery({
    queryKey: ["local-materials", serverId],
    queryFn: fetchLocalMaterials,
    enabled: Boolean(bootstrap) && hasLocalMaterials,
    staleTime: 30_000,
  });

  const persistProjectParams = useCallback(
    (projectId: string | undefined, nextParams: TaskVideoPayload) => {
      if (!projectId) return;
      queryClient.setQueriesData<ProjectsListResponse>({ queryKey: ["studio-projects"] }, (old) => {
        if (!old) return old;
        return {
          ...old,
          projects: old.projects.map((p) =>
            p.id === projectId ? { ...p, default_params: nextParams } : p,
          ),
        };
      });
      void patchProject(projectId, { default_params: nextParams }).catch(() => {});
    },
    [queryClient],
  );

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
      const targetProjectId = activeProject?.id;
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        saveDraftParams(latestParamsRef.current);
        saveServerMachinePrefs(serverId, latestParamsRef.current);
        persistProjectParams(targetProjectId, latestParamsRef.current);
        dirtyRef.current = false;
      }, 350);
    },
    [serverId, activeProject?.id, persistProjectParams],
  );

  useEffect(() => {
    if (!activeProject) return;
    if (syncedProjectIdRef.current === activeProject.id) return;
    syncedProjectIdRef.current = activeProject.id;

    // Pending remix payload takes precedence when switching from Tasks history.
    if (remixSeed && appliedRemixSeqRef.current !== remixSeed.seq) {
      return;
    }

    const projectDefaults = activeProject.default_params ?? {};
    const legacyDraft = loadDraftParams();
    const shouldMigrateLegacy =
      activeProject.id === "default" &&
      !projectDefaults.video_subject &&
      !projectDefaults.video_script &&
      (Boolean(legacyDraft.video_subject) || Boolean(legacyDraft.video_script));

    const base: TaskVideoPayload = shouldMigrateLegacy
      ? { ...DEFAULT_VIDEO_PARAMS, ...legacyDraft }
      : { ...DEFAULT_VIDEO_PARAMS, ...projectDefaults };

    const { next } = reconcileParamsForServer(base, {
      serverPrefs: loadServerMachinePrefs(serverId),
      applyServerPrefs: false,
      bootstrap,
      catalogs,
    });
    latestParamsRef.current = next;
    setParams(next);
    setSelectedIngredientIds(activeProject.pinned_ingredient_ids ?? []);
    saveDraftParams(next);
  }, [activeProject, serverId, bootstrap, catalogs, remixSeed]);

  useEffect(() => {
    if (!remixSeed || appliedRemixSeqRef.current === remixSeed.seq) return;
    appliedRemixSeqRef.current = remixSeed.seq;
    const { next } = reconcileParamsForServer(remixSeed.params, {
      serverPrefs: loadServerMachinePrefs(serverId),
      applyServerPrefs: false,
      bootstrap,
      catalogs,
    });
    latestParamsRef.current = next;
    setParams(next);
    setSelectedIngredientIds(remixSeed.ingredientIds);
    saveDraftParams(next);
  }, [remixSeed, serverId, bootstrap, catalogs]);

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
    const activeId = activeProject?.id;
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      if (dirtyRef.current) {
        saveDraftParams(latestParamsRef.current);
        saveServerMachinePrefs(serverId, latestParamsRef.current);
        persistProjectParams(activeId, latestParamsRef.current);
        dirtyRef.current = false;
      }
    };
  }, [serverId, activeProject?.id, persistProjectParams]);

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {onBackToVideos && (
            <AppButton
              size="sm"
              variant="ghost"
              iconLeft={<ArrowLeft className="size-3.5" />}
              onClick={onBackToVideos}
            >
              Video dự án
            </AppButton>
          )}
          <h1 className="m-0 text-page font-semibold tracking-[-0.015em] text-foreground">
            Dựng nhanh Stock · TTS · Phụ đề
          </h1>
        </div>
        {activeProject && (
          <div className="flex flex-wrap items-center gap-1.5">
            <AppBadge
              size="sm"
              variant="outline"
              label={`${VI.projectLabel}: ${activeProject.name}`}
            />
            <AppBadge
              size="sm"
              variant="neutral"
              label={String(
                params.video_aspect || activeProject.default_params?.video_aspect || "9:16",
              )}
            />
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_400px] 2xl:grid-cols-[minmax(0,1fr)_440px]">
        <div className="flex min-w-0 flex-col gap-5">
          <ScriptComposerPanel
            params={params}
            activeProject={activeProject}
            ingredients={ingredients}
            selectedIngredientIds={selectedIngredientIds}
            onSelectIngredients={setSelectedIngredientIds}
            onChange={updateParams}
          />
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
            activeProject={activeProject}
            ingredients={ingredients}
            selectedIngredientIds={selectedIngredientIds}
            onChange={updateParams}
            onTaskSubmitted={setActiveTaskId}
            onOpenSocialSettings={onOpenSocialSettings}
          />
        </div>
      </div>

      <MaterialUploadDialog
        open={uploadOpen}
        activeProjectId={activeProject?.id}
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

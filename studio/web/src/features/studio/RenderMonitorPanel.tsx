import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Download, Film, FolderOpen, Mic, Play, Share2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import {
  type BootstrapInfo,
  fetchTaskLive,
  linkTaskToProject,
  type StudioIngredient,
  type StudioProject,
  submitAudioTask,
  submitVideoTask,
  type TaskVideoPayload,
} from "../../shared/api";
import { VI } from "../../shared/i18n";
import {
  downloadMediaFile,
  getBackendInfo,
  isTauriRuntime,
  openPathInExplorer,
  resolveDownloadUrl,
  resolveMediaSrc,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import {
  replaceTagMentions,
  resolveMentionedIngredientIds,
} from "../projects/utils/ingredientMentions";
import { PublishVideoDialog } from "../tasks/dialog/PublishVideoDialog";

interface RenderMonitorPanelProps {
  serverId: string;
  params: TaskVideoPayload;
  activeTaskId: string | null;
  bootstrap?: BootstrapInfo;
  isRemote?: boolean;
  activeProject?: StudioProject | null;
  ingredients?: StudioIngredient[];
  selectedIngredientIds?: string[];
  onChange: (patch: Partial<TaskVideoPayload>) => void;
  onTaskSubmitted: (taskId: string) => void;
  onOpenSocialSettings?: () => void;
}

interface LogLine {
  seq: number;
  level: string;
  text: string;
}

const ASPECT_OPTIONS: Array<{ value: TaskVideoPayload["video_aspect"]; label: string }> = [
  { value: "9:16", label: "9:16 Dọc" },
  { value: "16:9", label: "16:9 Ngang" },
  { value: "1:1", label: "1:1 Vuông" },
];

export function RenderMonitorPanel({
  serverId,
  params,
  activeTaskId,
  bootstrap,
  isRemote = false,
  activeProject = null,
  ingredients = [],
  selectedIngredientIds = [],
  onChange,
  onTaskSubmitted,
  onOpenSocialSettings,
}: RenderMonitorPanelProps) {
  const queryClient = useQueryClient();
  const [submitting, setSubmitting] = useState(false);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [logsOpen, setLogsOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [videoSrc, setVideoSrc] = useState("");
  const [downloadUrl, setDownloadUrl] = useState("");
  const cursorRef = useRef({ taskId: "_global", seq: 0 });

  const pollId = activeTaskId ?? "_global";

  useEffect(() => {
    cursorRef.current = { taskId: pollId, seq: 0 };
    setLogs([]);
    setVideoSrc("");
    setDownloadUrl("");
  }, [pollId]);

  const liveQuery = useQuery({
    queryKey: ["task-live", pollId],
    queryFn: () => {
      const after = cursorRef.current.taskId === pollId ? cursorRef.current.seq : 0;
      return fetchTaskLive(pollId, after);
    },
    enabled: Boolean(activeTaskId || logsOpen),
    refetchInterval: (query) => {
      const state = query.state.data?.task?.state;
      if (activeTaskId && (state === undefined || state === 4)) return 1000;
      return logsOpen ? 5000 : false;
    },
  });

  useEffect(() => {
    const data = liveQuery.data;
    if (!data || data.task_id !== pollId) return;
    if (data.lines.length > 0) {
      setLogs((prev) => [...prev.slice(-300), ...data.lines]);
      cursorRef.current = { taskId: pollId, seq: data.next_seq };
    }
    const candidate = data.video_urls?.[0] ?? data.local_files[0] ?? data.task?.videos?.[0];
    if (candidate) {
      void getBackendInfo().then((info) => {
        setVideoSrc(resolveMediaSrc(candidate, info));
        setDownloadUrl(resolveDownloadUrl(candidate, info));
      });
    }
  }, [liveQuery.data, pollId]);

  const task = liveQuery.data?.task;
  const progress = Math.max(0, Math.min(100, task?.progress ?? 0));
  const activity = liveQuery.data?.generation_activity;

  const frameBoxClass =
    params.video_aspect === "16:9"
      ? "w-full aspect-video"
      : params.video_aspect === "1:1"
        ? "w-[216px] max-w-full aspect-square"
        : "w-[135px] max-w-full aspect-[9/16]";

  const subtitleAlignClass =
    params.subtitle_position === "top"
      ? "items-start pt-3"
      : params.subtitle_position === "center"
        ? "items-center"
        : "items-end pb-3";

  async function recordTaskLink(taskId: string, snapshot: Partial<TaskVideoPayload>) {
    if (!activeProject) return;
    const mentioned = resolveMentionedIngredientIds(
      `${params.video_subject}\n${params.video_script}`,
      ingredients,
    );
    const resolvedIds = Array.from(new Set([...selectedIngredientIds, ...mentioned]));
    try {
      await linkTaskToProject(taskId, {
        project_id: activeProject.id,
        ingredient_ids: resolvedIds,
        params_snapshot: snapshot,
      });
      void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
      void queryClient.invalidateQueries({ queryKey: ["studio-projects"] });
    } catch {
      // Linking failure must not block a queued task.
    }
  }

  async function handleSubmitVideo() {
    if (!params.video_subject.trim() && !params.video_script.trim()) {
      toast.error("Vui lòng nhập chủ đề hoặc kịch bản");
      return;
    }
    const cleanPayload: TaskVideoPayload = {
      ...params,
      video_subject: replaceTagMentions(params.video_subject, ingredients),
      video_script: replaceTagMentions(params.video_script, ingredients),
    };
    setSubmitting(true);
    try {
      const res = await submitVideoTask(cleanPayload);
      await recordTaskLink(res.task_id, cleanPayload);
      onTaskSubmitted(res.task_id);
      setLogsOpen(true);
      toast.success("Đã đưa tác vụ vào hàng đợi");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo tác vụ");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitAudio() {
    if (!params.video_script.trim()) {
      toast.error("Vui lòng nhập kịch bản lời đọc");
      return;
    }
    const cleanScript = replaceTagMentions(params.video_script, ingredients);
    const audioPayload = {
      video_script: cleanScript,
      video_language: params.video_language,
      voice_name: params.voice_name,
      voice_volume: params.voice_volume,
      voice_rate: params.voice_rate,
      bgm_type: params.bgm_type,
      bgm_file: params.bgm_file,
      bgm_volume: params.bgm_volume,
      video_source: params.video_source,
    };
    setSubmitting(true);
    try {
      const res = await submitAudioTask(audioPayload);
      await recordTaskLink(res.task_id, {
        ...params,
        video_subject: replaceTagMentions(params.video_subject, ingredients),
        video_script: cleanScript,
      });
      onTaskSubmitted(res.task_id);
      setLogsOpen(true);
      toast.success("Đã tạo tác vụ âm thanh");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo tác vụ");
    } finally {
      setSubmitting(false);
    }
  }

  const stateBadge =
    task?.state === 1 ? (
      <AppBadge variant="success" label={VI.statusDone} />
    ) : task?.state === -1 ? (
      <AppBadge variant="danger" label={VI.statusFailed} />
    ) : task ? (
      <AppBadge variant="warning" label={VI.statusProcessing} />
    ) : (
      <AppBadge variant="neutral" label={VI.statusIdle} />
    );

  return (
    <AppCard title={VI.previewTitle}>
      <div className="flex flex-col gap-4">
        <fieldset
          aria-label="Tỉ lệ khung hình"
          className="m-0 grid grid-cols-3 gap-1 rounded-[8px] border border-border bg-muted p-1"
        >
          {ASPECT_OPTIONS.map((opt) => {
            const active = params.video_aspect === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ video_aspect: opt.value })}
                className={[
                  "ui-transition h-8 rounded-[6px] text-xs tabular-nums",
                  active
                    ? "border border-border bg-card font-semibold text-foreground"
                    : "border border-transparent font-medium text-muted-foreground hover:text-foreground",
                ].join(" ")}
              >
                {opt.label}
              </button>
            );
          })}
        </fieldset>

        <div className="flex min-h-[264px] items-center justify-center rounded-[10px] border border-border bg-stage p-4">
          {videoSrc ? (
            <video
              controls
              src={videoSrc}
              className={`${frameBoxClass} rounded-[8px] border border-border-strong bg-black object-cover`}
            >
              <track kind="captions" />
            </video>
          ) : (
            <div
              className={`${frameBoxClass} relative flex flex-col items-center justify-center rounded-[8px] border border-border-strong bg-[#14171f] p-2.5 text-center`}
            >
              <Film className="size-5 text-[#9ca3af]" />
              <span className="mt-1.5 text-xs text-[#9ca3af]">{VI.emptyPreview}</span>
              {params.subtitle_enabled && (
                <div
                  className={`pointer-events-none absolute inset-0 flex justify-center px-2 ${subtitleAlignClass}`}
                >
                  <span
                    className="truncate text-[11px] font-semibold"
                    style={{
                      color: params.text_fore_color,
                      textShadow: `0 1px 4px ${params.stroke_color}`,
                    }}
                  >
                    {VI.subtitleSample}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <AppButton
            variant="primary"
            size="lg"
            fullWidth
            iconLeft={<Play className="size-4" />}
            loading={submitting}
            onClick={handleSubmitVideo}
          >
            {VI.createVideoBtn}
          </AppButton>
          <AppButton
            variant="secondary"
            size="sm"
            fullWidth
            iconLeft={<Mic className="size-3.5" />}
            disabled={submitting}
            onClick={handleSubmitAudio}
          >
            {VI.createAudioBtn}
          </AppButton>
        </div>

        <div className="flex flex-col gap-2.5 rounded-[10px] border border-border bg-muted p-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">{VI.statusLabel}</span>
            <div className="flex items-center gap-2">
              {stateBadge}
              <span className="tabular-nums font-semibold text-foreground">{progress}%</span>
            </div>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
            <div
              className="ui-transition h-full rounded-full bg-primary"
              style={{ width: `${progress}%` }}
            />
          </div>
          {activity?.phase && (
            <p className="m-0 tabular-nums text-xs text-muted-foreground">
              {activity.provider ? `${activity.provider} · ` : ""}
              {activity.phase}
              {activity.total_bytes
                ? ` (${Math.round(((activity.downloaded_bytes ?? 0) / activity.total_bytes) * 100)}%)`
                : ""}
            </p>
          )}
          {task?.error && (
            <p role="alert" className="m-0 text-xs font-medium text-destructive">
              {task.failed_stage ? `[${task.failed_stage}] ` : ""}
              {task.error}
            </p>
          )}
          {downloadUrl && (
            <AppButton
              variant="outline"
              size="sm"
              fullWidth
              iconLeft={<Download className="size-3.5" />}
              onClick={() => {
                void downloadMediaFile(downloadUrl, `${activeTaskId || "video"}.mp4`).catch(
                  (err) => {
                    toast.error(err instanceof Error ? err.message : "Tải video thất bại");
                  },
                );
              }}
            >
              {VI.downloadVideoBtn}
            </AppButton>
          )}
          {activeTaskId && task?.state === 1 && (
            <AppButton
              variant="primary"
              size="sm"
              fullWidth
              iconLeft={<Share2 className="size-3.5" />}
              onClick={() => setPublishOpen(true)}
            >
              {VI.publishVideoBtn}
            </AppButton>
          )}
          {liveQuery.data?.task_dir &&
            !isRemote &&
            (isTauriRuntime() || bootstrap?.capabilities?.can_open_folder !== false) && (
              <AppButton
                variant="outline"
                size="sm"
                fullWidth
                iconLeft={<FolderOpen className="size-3.5" />}
                onClick={() => {
                  void openPathInExplorer(liveQuery.data?.task_dir ?? "").catch((err) => {
                    toast.error(err instanceof Error ? err.message : "Không thể mở thư mục");
                  });
                }}
              >
                {VI.openFolderBtn}
              </AppButton>
            )}
        </div>

        <div className="border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={logsOpen}
            onClick={() => setLogsOpen((prev) => !prev)}
            className="flex w-full items-center justify-between text-left text-[13px] font-medium text-foreground hover:text-accent-fg"
          >
            <span className="tabular-nums">
              {VI.liveLogsTitle} ({logs.length})
            </span>
            <ChevronDown
              className={`size-4 text-muted-foreground transition-transform ${logsOpen ? "rotate-180" : ""}`}
            />
          </button>
          {logsOpen && (
            <div className="mt-2.5 h-44 overflow-y-auto rounded-[8px] border border-border bg-stage p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground tabular-nums">
              {logs.length === 0 ? (
                <span>Chưa có nhật ký</span>
              ) : (
                logs.map((line) => (
                  <div key={line.seq} className="whitespace-pre-wrap break-all">
                    {line.text}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
      <PublishVideoDialog
        open={publishOpen}
        serverId={serverId}
        taskId={activeTaskId}
        task={task}
        paramsSnapshot={params}
        projectSocialDefaults={activeProject?.social_defaults}
        onClose={() => setPublishOpen(false)}
        onOpenSocialSettings={onOpenSocialSettings}
        onPublished={() => void liveQuery.refetch()}
      />
    </AppCard>
  );
}

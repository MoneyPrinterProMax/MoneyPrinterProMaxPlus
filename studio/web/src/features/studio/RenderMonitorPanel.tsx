import { useQuery } from "@tanstack/react-query";
import { FolderOpen, Mic, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import {
  fetchTaskLive,
  submitAudioTask,
  submitVideoTask,
  type TaskVideoPayload,
} from "../../shared/api";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { getBackendInfo, openPathInExplorer, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";

interface RenderMonitorPanelProps {
  locale: Locale;
  params: TaskVideoPayload;
  activeTaskId: string | null;
  onTaskSubmitted: (taskId: string) => void;
}

interface LogLine {
  seq: number;
  level: string;
  text: string;
}

export function RenderMonitorPanel({
  locale,
  params,
  activeTaskId,
  onTaskSubmitted,
}: RenderMonitorPanelProps) {
  const t = MESSAGES[locale];
  const [submitting, setSubmitting] = useState(false);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [logsOpen, setLogsOpen] = useState(true);
  const [videoSrc, setVideoSrc] = useState("");
  const cursorRef = useRef({ taskId: "_global", seq: 0 });

  const pollId = activeTaskId ?? "_global";

  useEffect(() => {
    cursorRef.current = { taskId: pollId, seq: 0 };
    setLogs([]);
    setVideoSrc("");
  }, [pollId]);

  const liveQuery = useQuery({
    queryKey: ["task-live", pollId],
    queryFn: () => {
      const after = cursorRef.current.taskId === pollId ? cursorRef.current.seq : 0;
      return fetchTaskLive(pollId, after);
    },
    refetchInterval: (query) => {
      const state = query.state.data?.task?.state;
      return activeTaskId && (state === undefined || state === 4) ? 1000 : 4000;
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
      });
    }
  }, [liveQuery.data, pollId]);

  const task = liveQuery.data?.task;
  const progress = Math.max(0, Math.min(100, task?.progress ?? 0));
  const activity = liveQuery.data?.generation_activity;
  const aspectBoxClass =
    params.video_aspect === "16:9"
      ? "aspect-video w-full"
      : params.video_aspect === "1:1"
        ? "aspect-square h-56 w-auto max-w-full"
        : "aspect-[9/16] h-64 w-auto max-w-full";

  async function handleSubmitVideo() {
    if (!params.video_subject.trim() && !params.video_script.trim()) {
      toast.error(locale === "vi" ? "Nhập chủ đề hoặc kịch bản" : "Enter topic or script");
      return;
    }
    setSubmitting(true);
    try {
      const res = await submitVideoTask(params);
      onTaskSubmitted(res.task_id);
      toast.success(locale === "vi" ? "Đã đưa tác vụ vào hàng đợi" : "Video task queued");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Submit failed");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitAudio() {
    if (!params.video_script.trim()) {
      toast.error(locale === "vi" ? "Cần nhập kịch bản lời đọc" : "Script cannot be empty");
      return;
    }
    setSubmitting(true);
    try {
      const res = await submitAudioTask({
        video_script: params.video_script,
        video_language: params.video_language,
        voice_name: params.voice_name,
        voice_volume: params.voice_volume,
        voice_rate: params.voice_rate,
        bgm_type: params.bgm_type,
        bgm_file: params.bgm_file,
        bgm_volume: params.bgm_volume,
        video_source: params.video_source,
      });
      onTaskSubmitted(res.task_id);
      toast.success(locale === "vi" ? "Đã tạo tác vụ âm thanh" : "Audio task queued");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Submit failed");
    } finally {
      setSubmitting(false);
    }
  }

  const stateBadge =
    task?.state === 1 ? (
      <AppBadge variant="success" label="DONE" />
    ) : task?.state === -1 ? (
      <AppBadge variant="danger" label="FAILED" />
    ) : task ? (
      <AppBadge variant="warning" label="PROCESSING" />
    ) : (
      <AppBadge variant="neutral" label="IDLE" />
    );

  return (
    <AppCard title={`3. ${t.colRenderTitle}`}>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2">
          <AppButton
            variant="primary"
            size="lg"
            fullWidth
            iconLeft={<Play className="size-4" />}
            loading={submitting}
            onClick={handleSubmitVideo}
          >
            {t.createVideoBtn}
          </AppButton>
          <AppButton
            variant="secondary"
            size="sm"
            fullWidth
            iconLeft={<Mic className="size-3.5" />}
            disabled={submitting}
            onClick={handleSubmitAudio}
          >
            {t.createAudioBtn}
          </AppButton>
        </div>

        <div className="rounded-[3px] border border-border bg-muted p-2.5 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-bold text-foreground">{t.statusLabel}</span>
            <div className="flex items-center gap-2">
              {stateBadge}
              <span className="tabular-nums font-extrabold text-foreground">{progress}%</span>
            </div>
          </div>
          <div className="h-2.5 w-full overflow-hidden rounded-[2px] border border-border-strong bg-background">
            <div
              className="h-full bg-sign-yellow transition-all duration-200"
              style={{ width: `${progress}%` }}
            />
          </div>
          {activity?.phase && (
            <p className="m-0 tabular-nums text-[11px] text-muted-foreground">
              {activity.provider ? `${activity.provider} · ` : ""}
              {activity.phase}
              {activity.total_bytes
                ? ` (${Math.round(((activity.downloaded_bytes ?? 0) / activity.total_bytes) * 100)}%)`
                : ""}
            </p>
          )}
          {task?.error && (
            <p role="alert" className="m-0 text-xs font-semibold text-destructive">
              {task.failed_stage ? `[${task.failed_stage}] ` : ""}
              {task.error}
            </p>
          )}
        </div>

        <div className="flex flex-col items-center gap-2">
          {videoSrc ? (
            <video
              controls
              src={videoSrc}
              className={`${aspectBoxClass} rounded-[3px] border border-border-strong bg-sign-ink`}
            >
              <track kind="captions" />
            </video>
          ) : (
            <div
              className={`${aspectBoxClass} flex flex-col items-center justify-center rounded-[3px] border-[1.5px] border-dashed border-border-strong bg-subband-bg p-3 text-center`}
            >
              <span className="text-[11px] font-bold uppercase text-subband-muted">
                {params.video_aspect}
              </span>
              <span className="mt-1 text-xs text-subband-fg">{t.emptyPreview}</span>
              {params.subtitle_enabled && (
                <span
                  className="mt-4 rounded-[2px] px-2 py-0.5 text-xs font-bold"
                  style={{
                    color: params.text_fore_color,
                    textShadow: `0 0 4px ${params.stroke_color}`,
                  }}
                >
                  MoneyPrinterProMaxPlus
                </span>
              )}
            </div>
          )}

          {liveQuery.data?.task_dir && (
            <AppButton
              variant="outline"
              size="sm"
              fullWidth
              iconLeft={<FolderOpen className="size-3.5" />}
              onClick={() => {
                void openPathInExplorer(liveQuery.data?.task_dir ?? "").catch((err) => {
                  toast.error(err instanceof Error ? err.message : "Open failed");
                });
              }}
            >
              {t.openFolderBtn}
            </AppButton>
          )}
        </div>

        <div className="border-t border-border pt-2">
          <button
            type="button"
            aria-expanded={logsOpen}
            onClick={() => setLogsOpen((prev) => !prev)}
            className="flex w-full items-center justify-between text-left text-xs font-bold text-foreground hover:text-sign-yellow"
          >
            <span>
              {t.liveLogsTitle} ({logs.length})
            </span>
            <span>{logsOpen ? "-" : "+"}</span>
          </button>
          {logsOpen && (
            <div className="mt-2 h-44 overflow-y-auto rounded-[3px] border border-border-strong bg-subband-bg p-2 font-mono text-[11px] leading-relaxed text-subband-fg tabular-nums">
              {logs.length === 0 ? (
                <span className="text-subband-muted">-</span>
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
    </AppCard>
  );
}

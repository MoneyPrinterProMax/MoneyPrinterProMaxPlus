import { Film, Pause, Play, RefreshCw, SkipForward } from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import type { TimelineFlowSlot, TimelineMotion, TimelineSequence } from "../../shared/api";
import { type BackendInfo, resolveMediaSrc } from "../../shared/tauri";

const VALID_PREVIEW_MOTIONS = new Set<string>([
  "none",
  "zoom_in",
  "zoom_out",
  "pan_up",
  "pan_down",
  "pan_left",
  "pan_right",
  "shake",
]);

function resolvePreviewImageMotion(
  slot: TimelineFlowSlot | undefined,
  timeline: TimelineSequence,
): TimelineMotion {
  if (!slot) return "none";
  const matchedV1 = timeline.v1_clips.find(
    (c) => slot.selected_file && c.filename === slot.selected_file,
  );
  if (matchedV1 && VALID_PREVIEW_MOTIONS.has(matchedV1.motion)) {
    return matchedV1.motion;
  }
  const pm = (slot.panel_motion ?? "").trim().toLowerCase();
  if (VALID_PREVIEW_MOTIONS.has(pm)) {
    return pm as TimelineMotion;
  }
  const hint = `${slot.camera_motion ?? ""} ${slot.veo_prompt_en ?? ""}`.toLowerCase();
  if (
    /camera_shake|shake|tremor|impact|slam|slap|punch|shockwave|rung|giật|đập bàn|tát/.test(hint)
  ) {
    return "shake";
  }
  if (/zoom_out|zoom out|pull back|pull-back/.test(hint)) return "zoom_out";
  if (/pan_up|pan up|tilt up/.test(hint)) return "pan_up";
  if (/pan_down|pan down|tilt down/.test(hint)) return "pan_down";
  if (/pan_left|pan left/.test(hint)) return "pan_left";
  if (/pan_right|pan right/.test(hint)) return "pan_right";
  if (/static|locked-off|locked off|tĩnh/.test(hint)) return "none";
  return "zoom_in";
}

interface FlowFullPreviewDialogProps {
  open: boolean;
  timeline: TimelineSequence;
  backendInfo: BackendInfo | null;
  canAutoRegenerate: boolean;
  onClose: () => void;
  onRegenerateSlot: (slotIndex: number) => void;
  onExportFinal: () => void;
}

export function FlowFullPreviewDialog({
  open,
  timeline,
  backendInfo,
  canAutoRegenerate,
  onClose,
  onRegenerateSlot,
  onExportFinal,
}: FlowFullPreviewDialogProps) {
  const slots: TimelineFlowSlot[] = timeline.flow_slots ?? [];
  const [activeIndex, setActiveIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const loadedSlotKeyRef = useRef("");

  const activeSlot = slots[activeIndex] ?? slots[0];
  const videoSrc =
    activeSlot?.video_url && backendInfo ? resolveMediaSrc(activeSlot.video_url, backendInfo) : "";
  const audioSrc =
    activeSlot?.audio_url && backendInfo ? resolveMediaSrc(activeSlot.audio_url, backendInfo) : "";
  const isImageClip = Boolean(
    activeSlot?.selected_file && /\.(jpg|jpeg|png|webp)$/i.test(activeSlot.selected_file),
  );
  const imageMotion = isImageClip ? resolvePreviewImageMotion(activeSlot, timeline) : "none";
  const imageMotionSec = Math.max(1.8, activeSlot?.tts_duration_sec || 3.5);

  useEffect(() => {
    if (!open) {
      loadedSlotKeyRef.current = "";
      setPlaying(false);
      videoRef.current?.pause();
      audioRef.current?.pause();
      return;
    }
    setActiveIndex(0);
    setPlaying(true);
    return () => {
      videoRef.current?.pause();
      audioRef.current?.pause();
    };
  }, [open]);

  const activeSpeed = Math.max(0.25, Math.min(4, Number(activeSlot?.target_speed ?? 1) || 1));

  useEffect(() => {
    if (!open || !activeSlot) return;
    const vid = videoRef.current;
    const aud = audioRef.current;
    const slotKey = `${open}:${activeIndex}:${videoSrc}:${audioSrc}`;
    const isNewSlot = loadedSlotKeyRef.current !== slotKey;

    if (vid && !isImageClip) {
      vid.muted = Boolean(audioSrc);
      vid.playbackRate = activeSpeed;
    }

    if (isNewSlot) {
      loadedSlotKeyRef.current = slotKey;
      if (vid && !isImageClip) vid.currentTime = 0;
      if (aud && audioSrc) aud.currentTime = 0;
    }

    if (playing) {
      if (vid && !isImageClip) {
        vid.playbackRate = activeSpeed;
        void vid.play().catch(() => {});
      }
      if (aud && audioSrc) {
        void aud.play().catch(() => {});
      }
    } else {
      vid?.pause();
      aud?.pause();
    }
  }, [open, playing, activeIndex, videoSrc, audioSrc, activeSlot, isImageClip, activeSpeed]);

  // Fallback timer when slot has image or missing video (no <video onEnded>).
  useEffect(() => {
    if (!open || !playing || !activeSlot) return;
    if (videoSrc && !isImageClip) return;
    const ms = Math.max(1800, (activeSlot.tts_duration_sec || 3.5) * 1000);
    const timer = window.setTimeout(() => {
      if (activeIndex + 1 < slots.length) {
        setActiveIndex((i) => i + 1);
      } else {
        setPlaying(false);
      }
    }, ms);
    return () => window.clearTimeout(timer);
  }, [open, playing, activeIndex, slots.length, activeSlot, videoSrc, isImageClip]);

  function advanceNext() {
    if (activeIndex + 1 < slots.length) {
      setActiveIndex((i) => i + 1);
    } else {
      setPlaying(false);
    }
  }

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="lg"
      title={`Xem thử toàn bộ (${slots.length} cảnh · ${timeline.aspect})`}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {activeSlot && canAutoRegenerate && (
              <AppButton
                size="sm"
                variant="outline"
                iconLeft={<RefreshCw className="size-3.5" />}
                onClick={() => {
                  onClose();
                  onRegenerateSlot(activeSlot.slot_index);
                }}
              >
                Gen lại S{String(activeSlot.slot_index).padStart(2, "0")}
              </AppButton>
            )}
          </div>
          <div className="flex items-center gap-2">
            <AppButton size="sm" variant="secondary" onClick={onClose}>
              Đóng
            </AppButton>
            <AppButton
              size="sm"
              variant="primary"
              disabled={timeline.v1_clips.length === 0}
              iconLeft={<Film className="size-3.5" />}
              onClick={() => {
                onClose();
                onExportFinal();
              }}
            >
              Xuất MP4
            </AppButton>
          </div>
        </div>
      }
    >
      {!activeSlot ? (
        <p className="m-0 py-8 text-center text-sm text-muted-foreground">
          Chưa có cảnh nào để phát
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex w-full items-center justify-center rounded-[10px] border border-border bg-stage p-2">
            <div
              className={[
                "relative flex items-center justify-center overflow-hidden rounded-[8px] bg-black",
                timeline.aspect === "16:9"
                  ? "aspect-video max-h-[50dvh] w-full sm:max-h-[400px]"
                  : timeline.aspect === "1:1"
                    ? "aspect-square max-h-[48dvh] w-full max-w-[380px]"
                    : "aspect-[9/16] h-[50dvh] max-h-[420px] max-w-full",
              ].join(" ")}
            >
              {videoSrc ? (
                isImageClip ? (
                  <img
                    key={`${activeSlot.id}:${activeIndex}`}
                    src={videoSrc}
                    alt={activeSlot.title_vi}
                    style={{ "--flow-motion-dur": `${imageMotionSec}s` } as CSSProperties}
                    className={[
                      "h-full w-full object-contain",
                      playing && imageMotion !== "none" ? `flow-preview-${imageMotion}` : "",
                    ].join(" ")}
                  />
                ) : (
                  <video
                    ref={videoRef}
                    src={videoSrc}
                    muted={Boolean(audioSrc)}
                    playsInline
                    onLoadedMetadata={(e) => {
                      e.currentTarget.muted = Boolean(audioSrc);
                      e.currentTarget.playbackRate = activeSpeed;
                    }}
                    onEnded={advanceNext}
                    className="h-full w-full object-contain"
                  >
                    <track kind="captions" />
                  </video>
                )
              ) : (
                <div className="flex flex-col items-center gap-2 px-4 text-center">
                  <AppBadge
                    variant="warning"
                    label={`S${String(activeSlot.slot_index).padStart(2, "0")} chưa có clip`}
                  />
                  <p className="m-0 line-clamp-5 max-w-md text-xs text-white/80">
                    {activeSlot.veo_prompt_en}
                  </p>
                </div>
              )}

              {activeSlot.voiceover_vi && (
                <div className="pointer-events-none absolute right-3 bottom-3 left-3 flex justify-center">
                  <span className="rounded-[8px] bg-black/75 px-2.5 py-1 text-center text-xs font-medium text-white sm:text-sm">
                    {activeSlot.voiceover_vi}
                  </span>
                </div>
              )}

              {audioSrc && (
                <audio ref={audioRef} src={audioSrc}>
                  <track kind="captions" />
                </audio>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AppButton
                size="sm"
                variant="secondary"
                iconLeft={playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                onClick={() => setPlaying((p) => !p)}
              >
                {playing ? "Tạm dừng" : "Phát tiếp"}
              </AppButton>
              <AppButton
                size="sm"
                variant="ghost"
                iconLeft={<SkipForward className="size-3.5" />}
                onClick={advanceNext}
              >
                Cảnh kế
              </AppButton>
            </div>
            <span className="text-xs font-medium text-muted-foreground tabular-nums">
              Đang phát S{String(activeSlot.slot_index).padStart(2, "0")} · {activeSlot.title_vi}
              {activeSpeed !== 1 ? ` · ${activeSpeed.toFixed(1)}x` : ""}
            </span>
          </div>

          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {slots.map((slot, idx) => {
              const isCur = idx === activeIndex;
              const ready = slot.status === "matched" || slot.status === "duration_short";
              return (
                <button
                  key={slot.id}
                  type="button"
                  onClick={() => {
                    setActiveIndex(idx);
                    setPlaying(true);
                  }}
                  className={[
                    "ui-transition flex min-w-[96px] shrink-0 flex-col gap-0.5 rounded-[8px] border px-2.5 py-1.5 text-left text-xs",
                    isCur
                      ? "border-primary bg-accent-soft text-accent-fg"
                      : "border-border bg-muted text-foreground hover:bg-secondary",
                  ].join(" ")}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-semibold">
                      S{String(slot.slot_index).padStart(2, "0")}
                    </span>
                    <span
                      className={[
                        "size-1.5 rounded-full",
                        ready ? "bg-success" : "bg-warning",
                      ].join(" ")}
                    />
                  </div>
                  <span className="truncate text-[11px] text-muted-foreground">
                    {slot.title_vi}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </AppDialog>
  );
}

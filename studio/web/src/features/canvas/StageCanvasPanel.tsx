import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Eye,
  Film,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import type {
  ContinuitySeam,
  MediaLibraryResponse,
  StudioIngredient,
  TimelineAspect,
  TimelineSequence,
  TimelineSubtitleStyle,
  TimelineV1Clip,
  TimelineV2Clip,
} from "../../shared/api";
import { type BackendInfo, resolveMediaSrc } from "../../shared/tauri";
import { resolveClipSourceUrl } from "./timelineOps";

interface StageCanvasPanelProps {
  timeline: TimelineSequence;
  ingredients: StudioIngredient[];
  mediaLibrary?: MediaLibraryResponse;
  backendInfo: BackendInfo | null;
  currentTimeSec: number;
  isPlaying: boolean;
  seamViewMode: boolean;
  activeSeam: ContinuitySeam | null;
  rendering: boolean;
  harmonizing: boolean;
  onSeek: (sec: number) => void;
  onTogglePlay: () => void;
  onToggleSeamView: () => void;
  onSelectSeam: (seamId: string) => void;
  onChangeAspect: (aspect: TimelineAspect) => void;
  onUpdateV2Position: (clipId: string, patch: Partial<TimelineV2Clip>) => void;
  onUpdateSubtitleStyle: (patch: Partial<TimelineSubtitleStyle>) => void;
  onHarmonizeAll: () => void;
  onRender: (quality: "preview" | "final") => void;
  onOpenLastTask?: () => void;
}

function formatClock(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, "0")}:${rem < 10 ? "0" : ""}${rem.toFixed(1)}`;
}

function computeMotionStyle(clip: TimelineV1Clip, progress: number): React.CSSProperties {
  const p = Math.max(0, Math.min(1, progress));
  const m = clip.motion || "none";
  let transform = "scale(1)";
  if (m === "zoom_in") transform = `scale(${(1 + 0.14 * p).toFixed(3)})`;
  else if (m === "zoom_out") transform = `scale(${(1.14 - 0.14 * p).toFixed(3)})`;
  else if (m === "pan_up") transform = `scale(1.12) translateY(${((0.5 - p) * 6).toFixed(2)}%)`;
  else if (m === "pan_down") transform = `scale(1.12) translateY(${((p - 0.5) * 6).toFixed(2)}%)`;

  let filter: string | undefined;
  if (clip.auto_color_match && clip.color_adjust) {
    const b = 1 + (clip.color_adjust.brightness || 0);
    const c = clip.color_adjust.contrast || 1;
    filter = `brightness(${b.toFixed(2)}) contrast(${c.toFixed(2)})`;
  }

  return {
    transform,
    filter,
    objectFit: clip.fit_mode === "contain" ? "contain" : "cover",
  };
}

export function StageCanvasPanel({
  timeline,
  ingredients,
  mediaLibrary,
  backendInfo,
  currentTimeSec,
  isPlaying,
  seamViewMode,
  activeSeam,
  rendering,
  harmonizing,
  onSeek,
  onTogglePlay,
  onToggleSeamView,
  onSelectSeam,
  onChangeAspect,
  onUpdateV2Position,
  onUpdateSubtitleStyle,
  onHarmonizeAll,
  onRender,
  onOpenLastTask,
}: StageCanvasPanelProps) {
  const stageBoxRef = useRef<HTMLDivElement | null>(null);
  const v1VideoRef = useRef<HTMLVideoElement | null>(null);
  const a1AudioRef = useRef<HTMLAudioElement | null>(null);
  const a2AudioRef = useRef<HTMLAudioElement | null>(null);
  const [dragState, setDragState] = useState<
    | {
        kind: "subtitle";
        mode: "move" | "resize";
        startX: number;
        startY: number;
        origX: number;
        origY: number;
        origW: number;
      }
    | {
        kind: "v2";
        clipId: string;
        mode: "move" | "resize";
        startX: number;
        startY: number;
        origX: number;
        origY: number;
        origW: number;
      }
    | null
  >(null);

  const v1SlotAndClip = useMemo(() => {
    const layout = timeline.v1_layout ?? [];
    for (let i = layout.length - 1; i >= 0; i -= 1) {
      const slot = layout[i];
      if (!slot) continue;
      if (currentTimeSec >= slot.start_sec && currentTimeSec <= slot.end_sec + 0.02) {
        const clip = timeline.v1_clips[i];
        if (clip) return { clip, slot, index: i };
      }
    }
    const fallbackClip = timeline.v1_clips[0];
    const fallbackSlot = layout[0];
    return fallbackClip && fallbackSlot
      ? { clip: fallbackClip, slot: fallbackSlot, index: 0 }
      : null;
  }, [timeline.v1_clips, timeline.v1_layout, currentTimeSec]);

  const activeV1Media = useMemo(() => {
    if (!v1SlotAndClip) return { url: "", mediaKind: "image" as const };
    return resolveClipSourceUrl(
      v1SlotAndClip.clip,
      ingredients,
      mediaLibrary,
      timeline.id,
      backendInfo,
    );
  }, [v1SlotAndClip, ingredients, mediaLibrary, timeline.id, backendInfo]);

  const activeV2Overlays = useMemo(() => {
    if (timeline.track_muted?.v2) return [];
    return timeline.v2_clips
      .filter((c) => currentTimeSec >= c.start_sec && currentTimeSec <= c.start_sec + c.duration)
      .map((clip) => ({
        clip,
        media: resolveClipSourceUrl(clip, ingredients, mediaLibrary, timeline.id, backendInfo),
      }));
  }, [
    timeline.v2_clips,
    timeline.track_muted,
    currentTimeSec,
    ingredients,
    mediaLibrary,
    timeline.id,
    backendInfo,
  ]);

  const activeCue = useMemo(() => {
    if (!timeline.subtitle_style.enabled || timeline.track_muted?.t1) return null;
    return (
      timeline.t1_items.find((t) => currentTimeSec >= t.start_sec && currentTimeSec <= t.end_sec) ??
      null
    );
  }, [timeline.t1_items, timeline.subtitle_style.enabled, timeline.track_muted, currentTimeSec]);

  const activeA1Beat = useMemo(() => {
    if (timeline.track_muted?.a1) return null;
    return (
      timeline.a1_clips.find(
        (c) =>
          c.filename && currentTimeSec >= c.start_sec && currentTimeSec <= c.start_sec + c.duration,
      ) ?? null
    );
  }, [timeline.a1_clips, timeline.track_muted, currentTimeSec]);

  const activeA2Bgm = useMemo(() => {
    if (timeline.track_muted?.a2) return null;
    return (
      timeline.a2_clips.find(
        (c) =>
          c.filename &&
          currentTimeSec >= c.start_sec &&
          (c.loop || currentTimeSec <= c.start_sec + c.duration),
      ) ?? null
    );
  }, [timeline.a2_clips, timeline.track_muted, currentTimeSec]);

  const activeA1Media = useMemo(
    () =>
      activeA1Beat
        ? resolveClipSourceUrl(activeA1Beat, ingredients, mediaLibrary, timeline.id, backendInfo)
        : null,
    [activeA1Beat, ingredients, mediaLibrary, timeline.id, backendInfo],
  );

  const activeA2Media = useMemo(
    () =>
      activeA2Bgm
        ? resolveClipSourceUrl(activeA2Bgm, ingredients, mediaLibrary, timeline.id, backendInfo)
        : null,
    [activeA2Bgm, ingredients, mediaLibrary, timeline.id, backendInfo],
  );

  // Sync V1 HTML5 <video> element time with playhead
  useEffect(() => {
    const el = v1VideoRef.current;
    if (!el || !v1SlotAndClip || activeV1Media.mediaKind !== "video") return;
    const speed = Math.max(0.5, v1SlotAndClip.clip.speed || 1);
    const desired = Math.max(
      0,
      v1SlotAndClip.clip.trim_start + (currentTimeSec - v1SlotAndClip.slot.start_sec) * speed,
    );
    el.playbackRate = speed;
    el.muted = Boolean(timeline.track_muted?.v1) || (v1SlotAndClip.clip.volume ?? 1) <= 0.01;
    el.volume = Math.max(0, Math.min(1, v1SlotAndClip.clip.volume ?? 1));
    if (Math.abs(el.currentTime - desired) > (isPlaying ? 0.35 : 0.08)) {
      try {
        el.currentTime = desired;
      } catch {
        // Ignore seek before metadata loaded.
      }
    }
    if (isPlaying && el.paused) {
      void el.play().catch(() => {});
    } else if (!isPlaying && !el.paused) {
      el.pause();
    }
  }, [currentTimeSec, isPlaying, v1SlotAndClip, activeV1Media.mediaKind, timeline.track_muted]);

  // Sync A1 Beat Voiceover <audio>
  useEffect(() => {
    const el = a1AudioRef.current;
    if (!el) return;
    if (!isPlaying || !activeA1Beat || !activeA1Media?.url) {
      if (!el.paused) el.pause();
      return;
    }
    const desired = Math.max(
      0,
      activeA1Beat.trim_start + (currentTimeSec - activeA1Beat.start_sec),
    );
    el.volume = Math.max(0, Math.min(1, activeA1Beat.volume ?? 1));
    if (Math.abs(el.currentTime - desired) > 0.35) {
      try {
        el.currentTime = desired;
      } catch {
        // Ignore seek race.
      }
    }
    if (el.paused) void el.play().catch(() => {});
  }, [isPlaying, activeA1Beat, activeA1Media, currentTimeSec]);

  // Sync A2 BGM <audio> with live auto-ducking under A1
  useEffect(() => {
    const el = a2AudioRef.current;
    if (!el) return;
    if (!isPlaying || !activeA2Bgm || !activeA2Media?.url) {
      if (!el.paused) el.pause();
      return;
    }
    const duckFactor = timeline.auto_duck_bgm && activeA1Beat ? 0.35 : 1.0;
    el.volume = Math.max(0, Math.min(1, (activeA2Bgm.volume ?? 0.18) * duckFactor));
    if (el.paused) void el.play().catch(() => {});
  }, [isPlaying, activeA2Bgm, activeA2Media, timeline.auto_duck_bgm, activeA1Beat]);

  const aspectClass =
    timeline.aspect === "16:9"
      ? "aspect-video w-full max-w-[560px]"
      : timeline.aspect === "1:1"
        ? "aspect-square h-full max-h-[360px]"
        : "aspect-[9/16] h-full max-h-[390px]";

  const audit = timeline.continuity;
  const strictBlocked = Boolean(timeline.strict_continuity && audit && !audit.strict_gate_passed);

  function handleOverlayPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragState || !stageBoxRef.current) return;
    const rect = stageBoxRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dxPct = ((e.clientX - dragState.startX) / rect.width) * 100;
    const dyPct = ((e.clientY - dragState.startY) / rect.height) * 100;

    if (dragState.kind === "subtitle") {
      if (dragState.mode === "move") {
        onUpdateSubtitleStyle({
          x_pct: Number(Math.max(10, Math.min(90, dragState.origX + dxPct)).toFixed(1)),
          y_pct: Number(Math.max(10, Math.min(92, dragState.origY + dyPct)).toFixed(1)),
        });
      } else {
        onUpdateSubtitleStyle({
          max_width_pct: Number(
            Math.max(30, Math.min(96, dragState.origW + dxPct * 1.4)).toFixed(1),
          ),
        });
      }
    } else if (dragState.kind === "v2") {
      if (dragState.mode === "move") {
        onUpdateV2Position(dragState.clipId, {
          x_pct: Number(Math.max(5, Math.min(95, dragState.origX + dxPct)).toFixed(1)),
          y_pct: Number(Math.max(5, Math.min(95, dragState.origY + dyPct)).toFixed(1)),
        });
      } else {
        onUpdateV2Position(dragState.clipId, {
          width_pct: Number(Math.max(12, Math.min(90, dragState.origW + dxPct * 1.3)).toFixed(1)),
        });
      }
    }
  }

  const clipProgress = v1SlotAndClip
    ? (currentTimeSec - v1SlotAndClip.slot.start_sec) /
      Math.max(0.1, v1SlotAndClip.slot.effective_duration)
    : 0;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 rounded-[12px] border border-border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 rounded-[8px] border border-border bg-muted p-0.5">
          {(["9:16", "16:9", "1:1"] as TimelineAspect[]).map((asp) => (
            <button
              key={asp}
              type="button"
              onClick={() => onChangeAspect(asp)}
              className={[
                "ui-transition rounded-[6px] px-2 py-1 text-[11px] font-semibold",
                timeline.aspect === asp
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              ].join(" ")}
            >
              {asp}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <AppButton
            size="sm"
            variant={seamViewMode ? "primary" : "outline"}
            iconLeft={<Columns2 className="size-3.5" />}
            onClick={onToggleSeamView}
          >
            So khớp điểm nối
          </AppButton>
          {timeline.last_task_id && onOpenLastTask && (
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<Eye className="size-3.5" />}
              onClick={onOpenLastTask}
            >
              Mở video
            </AppButton>
          )}
          <AppButton
            size="sm"
            variant="secondary"
            loading={rendering}
            disabled={timeline.v1_clips.length === 0}
            onClick={() => onRender("preview")}
          >
            Xem thử
          </AppButton>
          <AppButton
            size="sm"
            variant="primary"
            loading={rendering}
            disabled={timeline.v1_clips.length === 0}
            title={strictBlocked ? "Còn điểm nối bị đứt mạch - hãy sửa trước khi xuất" : ""}
            iconLeft={<Film className="size-3.5" />}
            onClick={() => onRender("final")}
          >
            Xuất video
          </AppButton>
        </div>
      </div>

      <div className="relative flex min-h-[260px] flex-1 items-center justify-center overflow-hidden rounded-[10px] border border-border bg-stage p-3">
        {seamViewMode ? (
          activeSeam ? (
            <div className="flex h-full w-full flex-col justify-between gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {activeSeam.from_label} → {activeSeam.to_label}
                  </span>
                  <AppBadge
                    size="sm"
                    variant={
                      activeSeam.status === "seamless"
                        ? "success"
                        : activeSeam.status === "warning"
                          ? "warning"
                          : activeSeam.status === "scene_break"
                            ? "soft"
                            : "danger"
                    }
                    label={`${activeSeam.score}/100`}
                  />
                </div>
                <AppButton
                  size="sm"
                  variant="primary"
                  loading={harmonizing}
                  iconLeft={<Sparkles className="size-3.5" />}
                  onClick={onHarmonizeAll}
                >
                  Làm mượt điểm nối
                </AppButton>
              </div>

              <div className="grid min-h-0 flex-1 grid-cols-2 gap-3">
                <div className="flex flex-col gap-1 overflow-hidden rounded-[8px] border border-border bg-black/50 p-1.5">
                  <span className="text-[11px] font-medium text-white/80">
                    Khung cuối clip trước
                  </span>
                  <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded bg-black">
                    {activeSeam.from_last_frame_url && backendInfo ? (
                      <img
                        src={resolveMediaSrc(activeSeam.from_last_frame_url, backendInfo)}
                        alt={activeSeam.from_label}
                        className="max-h-full max-w-full object-contain"
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground">Không có frame</span>
                    )}
                  </div>
                </div>
                <div className="flex flex-col gap-1 overflow-hidden rounded-[8px] border border-border bg-black/50 p-1.5">
                  <span className="text-[11px] font-medium text-white/80">Khung đầu clip sau</span>
                  <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded bg-black">
                    {activeSeam.to_first_frame_url && backendInfo ? (
                      <img
                        src={resolveMediaSrc(activeSeam.to_first_frame_url, backendInfo)}
                        alt={activeSeam.to_label}
                        className="max-h-full max-w-full object-contain"
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground">Không có frame</span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>{activeSeam.recommended_fix}</span>
                {audit && audit.seams.length > 1 && (
                  <div className="flex items-center gap-1">
                    {audit.seams.map((s) => (
                      <button
                        key={s.seam_id}
                        type="button"
                        onClick={() => onSelectSeam(s.seam_id)}
                        className={[
                          "rounded px-1.5 py-0.5 text-[10px] font-semibold",
                          s.seam_id === activeSeam.seam_id
                            ? "bg-primary text-primary-foreground"
                            : "bg-secondary text-foreground",
                        ].join(" ")}
                      >
                        #{s.index + 1} ({s.score})
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">
              Cần ít nhất 2 clip ở Track V1 để so khớp điểm nối
            </p>
          )
        ) : (
          <div
            ref={stageBoxRef}
            onPointerMove={handleOverlayPointerMove}
            onPointerUp={() => setDragState(null)}
            onPointerCancel={() => setDragState(null)}
            className={[
              "relative overflow-hidden rounded-[8px] border border-border-strong bg-black shadow-lg select-none",
              aspectClass,
            ].join(" ")}
          >
            {v1SlotAndClip && activeV1Media.url ? (
              activeV1Media.mediaKind === "video" ? (
                <video
                  ref={v1VideoRef}
                  src={activeV1Media.url}
                  playsInline
                  preload="auto"
                  style={{
                    objectFit: v1SlotAndClip.clip.fit_mode === "contain" ? "contain" : "cover",
                  }}
                  className="h-full w-full"
                >
                  <track kind="captions" />
                </video>
              ) : (
                <img
                  src={activeV1Media.url}
                  alt={v1SlotAndClip.clip.label}
                  style={computeMotionStyle(v1SlotAndClip.clip, clipProgress)}
                  className="h-full w-full transition-transform duration-75"
                />
              )
            ) : (
              <div className="flex h-full w-full items-center justify-center text-xs text-white/60">
                Thêm nguyên liệu hoặc clip vào Track V1
              </div>
            )}

            {activeV2Overlays.map(({ clip, media }) => (
              <div
                key={clip.id}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDragState({
                    kind: "v2",
                    clipId: clip.id,
                    mode: "move",
                    startX: e.clientX,
                    startY: e.clientY,
                    origX: clip.x_pct,
                    origY: clip.y_pct,
                    origW: clip.width_pct,
                  });
                }}
                style={{
                  left: `${clip.x_pct}%`,
                  top: `${clip.y_pct}%`,
                  width: `${clip.width_pct}%`,
                  opacity: clip.opacity,
                  transform: "translate(-50%, -50%)",
                }}
                className="group absolute cursor-move rounded border border-white/50 shadow-md"
              >
                {media.url &&
                  (media.mediaKind === "video" ? (
                    <video
                      src={media.url}
                      muted
                      autoPlay
                      loop
                      playsInline
                      className="w-full rounded"
                    >
                      <track kind="captions" />
                    </video>
                  ) : (
                    <img src={media.url} alt={clip.label} className="w-full rounded object-cover" />
                  ))}
                <span
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDragState({
                      kind: "v2",
                      clipId: clip.id,
                      mode: "resize",
                      startX: e.clientX,
                      startY: e.clientY,
                      origX: clip.x_pct,
                      origY: clip.y_pct,
                      origW: clip.width_pct,
                    });
                  }}
                  className="absolute -bottom-1.5 -right-1.5 size-3 cursor-nwse-resize rounded-full border border-white bg-accent opacity-0 group-hover:opacity-100"
                />
              </div>
            ))}

            {timeline.subtitle_style.enabled && !timeline.track_muted?.t1 && (
              <div
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDragState({
                    kind: "subtitle",
                    mode: "move",
                    startX: e.clientX,
                    startY: e.clientY,
                    origX: timeline.subtitle_style.x_pct,
                    origY: timeline.subtitle_style.y_pct,
                    origW: timeline.subtitle_style.max_width_pct,
                  });
                }}
                style={{
                  left: `${timeline.subtitle_style.x_pct}%`,
                  top: `${timeline.subtitle_style.y_pct}%`,
                  width: `${timeline.subtitle_style.max_width_pct}%`,
                  transform: "translate(-50%, -50%)",
                  color: timeline.subtitle_style.text_color,
                  fontSize: `${Math.max(12, Math.round(timeline.subtitle_style.font_size * 0.28))}px`,
                  textShadow: `0 1px 4px ${timeline.subtitle_style.stroke_color}`,
                }}
                className="group absolute cursor-move rounded border border-dashed border-white/40 px-2 py-1 text-center font-bold leading-snug hover:border-accent"
              >
                <span>{activeCue?.text || "Vị trí phụ đề (kéo thả)"}</span>
                <span
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDragState({
                      kind: "subtitle",
                      mode: "resize",
                      startX: e.clientX,
                      startY: e.clientY,
                      origX: timeline.subtitle_style.x_pct,
                      origY: timeline.subtitle_style.y_pct,
                      origW: timeline.subtitle_style.max_width_pct,
                    });
                  }}
                  className="absolute -right-1 top-1/2 size-2.5 -translate-y-1/2 cursor-ew-resize rounded-full bg-white opacity-0 group-hover:opacity-100"
                />
              </div>
            )}
          </div>
        )}

        <audio ref={a1AudioRef} src={activeA1Media?.url || undefined} preload="auto">
          <track kind="captions" />
        </audio>
        <audio
          ref={a2AudioRef}
          src={activeA2Media?.url || undefined}
          loop={Boolean(activeA2Bgm?.loop)}
          preload="auto"
        >
          <track kind="captions" />
        </audio>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Về đầu"
            onClick={() => onSeek(0)}
            className="rounded p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <SkipBack className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="Lùi 1 khung"
            onClick={() => onSeek(Math.max(0, currentTimeSec - 0.1))}
            className="rounded p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <ChevronLeft className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={isPlaying ? "Tạm dừng" : "Phát"}
            onClick={onTogglePlay}
            className="inline-flex size-8 items-center justify-center rounded-full bg-primary text-primary-foreground hover:opacity-90"
          >
            {isPlaying ? <Pause className="size-4" /> : <Play className="size-4" />}
          </button>
          <button
            type="button"
            aria-label="Tiến 1 khung"
            onClick={() => onSeek(Math.min(timeline.total_duration, currentTimeSec + 0.1))}
            className="rounded p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <ChevronRight className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="Về cuối"
            onClick={() => onSeek(timeline.total_duration)}
            className="rounded p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <SkipForward className="size-3.5" />
          </button>
        </div>

        <input
          type="range"
          min={0}
          max={Math.max(0.5, timeline.total_duration)}
          step={0.05}
          value={Math.min(timeline.total_duration, currentTimeSec)}
          aria-label="Kim thời gian"
          onChange={(e) => onSeek(Number(e.target.value))}
          className="h-1.5 min-w-[120px] flex-1 accent-[var(--accent)]"
        />

        <span className="tabular-nums shrink-0 font-mono text-xs text-muted-foreground">
          {formatClock(currentTimeSec)} / {formatClock(timeline.total_duration)}
        </span>
      </div>
    </div>
  );
}

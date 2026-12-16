import { Magnet, Mic, MousePointer2, Redo2, Scissors, Undo2, Volume2, VolumeX } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import type { TimelineSequence } from "../../shared/api";
import { type BackendInfo, resolveMediaSrc } from "../../shared/tauri";
import { type CanvasSelection, type NleTrackName, snapTimelineTime } from "./timelineOps";

export type NleTool = "select" | "razor";

interface MultiTrackTimelineProps {
  timeline: TimelineSequence;
  backendInfo: BackendInfo | null;
  currentTimeSec: number;
  activeTool: NleTool;
  snapEnabled: boolean;
  zoomPxPerSec: number;
  selection: CanvasSelection;
  canUndo: boolean;
  canRedo: boolean;
  synthesizing: boolean;
  onSeek: (sec: number) => void;
  onToolChange: (tool: NleTool) => void;
  onToggleSnap: () => void;
  onZoomChange: (pxPerSec: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onSelect: (sel: CanvasSelection) => void;
  onSelectSeam: (seamId: string) => void;
  onToggleTrackMute: (track: NleTrackName) => void;
  onTrimV1Clip: (clipId: string, trimStart: number, trimEnd: number) => void;
  onReorderV1Clip: (clipId: string, toIndex: number) => void;
  onMoveOrTrimClip: (
    track: "v2" | "t1" | "a1" | "a2",
    clipId: string,
    nextStartSec: number,
    nextDurationSec: number,
  ) => void;
  onRazorSplit: (track: NleTrackName, clipId: string, atSec: number) => void;
  onSplitAtPlayhead: () => void;
  onSynthesizeAllBeats: () => void;
}

type ActiveDrag =
  | { kind: "playhead" }
  | {
      kind: "v1-trim";
      clipId: string;
      edge: "left" | "right";
      startX: number;
      origTrimStart: number;
      origTrimEnd: number;
      naturalDur: number;
      isImage: boolean;
      speed: number;
    }
  | {
      kind: "v1-reorder";
      clipId: string;
      origIndex: number;
      startX: number;
    }
  | {
      kind: "free-clip";
      track: "v2" | "t1" | "a1" | "a2";
      clipId: string;
      mode: "move" | "trim-left" | "trim-right";
      startX: number;
      origStart: number;
      origDuration: number;
    };

export function MultiTrackTimeline({
  timeline,
  backendInfo,
  currentTimeSec,
  activeTool,
  snapEnabled,
  zoomPxPerSec,
  selection,
  canUndo,
  canRedo,
  synthesizing,
  onSeek,
  onToolChange,
  onToggleSnap,
  onZoomChange,
  onUndo,
  onRedo,
  onSelect,
  onSelectSeam,
  onToggleTrackMute,
  onTrimV1Clip,
  onReorderV1Clip,
  onMoveOrTrimClip,
  onRazorSplit,
  onSplitAtPlayhead,
  onSynthesizeAllBeats,
}: MultiTrackTimelineProps) {
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const labelColRef = useRef<HTMLDivElement | null>(null);
  const [labelColPx, setLabelColPx] = useState(112);
  const [drag, setDrag] = useState<ActiveDrag | null>(null);

  useEffect(() => {
    const el = labelColRef.current;
    if (!el) return;
    const measure = () => {
      if (el.offsetWidth > 0) setLabelColPx(el.offsetWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const displaySeconds = Math.max(15, Math.ceil(timeline.total_duration + 6));
  const laneWidthPx = Math.round(displaySeconds * zoomPxPerSec);

  const snapPoints = useMemo(() => {
    const pts = new Set<number>([0, currentTimeSec]);
    for (const s of timeline.v1_layout) {
      pts.add(s.start_sec);
      pts.add(s.end_sec);
    }
    for (const c of timeline.v2_clips) {
      pts.add(c.start_sec);
      pts.add(c.start_sec + c.duration);
    }
    for (const c of timeline.t1_items) {
      pts.add(c.start_sec);
      pts.add(c.end_sec);
    }
    for (const c of timeline.a1_clips) {
      pts.add(c.start_sec);
      pts.add(c.start_sec + c.duration);
    }
    return Array.from(pts);
  }, [timeline, currentTimeSec]);

  const seamMap = useMemo(() => {
    const map = new Map<string, NonNullable<TimelineSequence["continuity"]>["seams"][number]>();
    for (const s of timeline.continuity?.seams ?? []) {
      map.set(s.to_clip_id, s);
    }
    return map;
  }, [timeline.continuity]);

  function clientXToSec(clientX: number): number {
    if (!lanesRef.current) return 0;
    const rect = lanesRef.current.getBoundingClientRect();
    const offset = labelColRef.current?.offsetWidth || labelColPx;
    const relX = Math.max(0, clientX - rect.left + lanesRef.current.scrollLeft - offset);
    return Number((relX / zoomPxPerSec).toFixed(3));
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!drag) return;
    if (drag.kind === "playhead") {
      const sec = clientXToSec(e.clientX);
      onSeek(Math.min(Math.max(0, sec), displaySeconds));
      return;
    }

    const dxSec = (e.clientX - drag.startX) / zoomPxPerSec;

    if (drag.kind === "v1-trim") {
      const deltaSrc = dxSec * drag.speed;
      const maxDur = drag.isImage ? 300 : drag.naturalDur;
      if (drag.edge === "left") {
        const nextStart = Math.max(
          0,
          Math.min(drag.origTrimEnd - 0.4, drag.origTrimStart + deltaSrc),
        );
        onTrimV1Clip(drag.clipId, Number(nextStart.toFixed(2)), drag.origTrimEnd);
      } else {
        const nextEnd = Math.max(
          drag.origTrimStart + 0.4,
          Math.min(maxDur, drag.origTrimEnd + deltaSrc),
        );
        onTrimV1Clip(drag.clipId, drag.origTrimStart, Number(nextEnd.toFixed(2)));
      }
      return;
    }

    if (drag.kind === "free-clip") {
      if (drag.mode === "move") {
        const rawStart = Math.max(0, drag.origStart + dxSec);
        const finalStart = snapEnabled
          ? snapTimelineTime(rawStart, snapPoints, zoomPxPerSec)
          : Number(rawStart.toFixed(2));
        onMoveOrTrimClip(drag.track, drag.clipId, finalStart, drag.origDuration);
      } else if (drag.mode === "trim-left") {
        const origEnd = drag.origStart + drag.origDuration;
        const clampedStart = Math.max(0, Math.min(origEnd - 0.3, drag.origStart + dxSec));
        onMoveOrTrimClip(
          drag.track,
          drag.clipId,
          Number(clampedStart.toFixed(2)),
          Number((origEnd - clampedStart).toFixed(2)),
        );
      } else {
        const nextDur = Math.max(0.3, drag.origDuration + dxSec);
        onMoveOrTrimClip(drag.track, drag.clipId, drag.origStart, Number(nextDur.toFixed(2)));
      }
    }
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (drag?.kind === "v1-reorder") {
      const dx = e.clientX - drag.startX;
      if (Math.abs(dx) > 16) {
        const dropSec = clientXToSec(e.clientX);
        let targetIdx = timeline.v1_layout.findIndex(
          (slot) => dropSec >= slot.start_sec && dropSec <= slot.end_sec,
        );
        if (targetIdx < 0) {
          targetIdx = dx > 0 ? timeline.v1_clips.length - 1 : 0;
        }
        if (targetIdx !== drag.origIndex) {
          onReorderV1Clip(drag.clipId, targetIdx);
        }
      }
    }
    setDrag(null);
  }

  const rulerStepSec = zoomPxPerSec >= 55 ? 1 : zoomPxPerSec >= 30 ? 2 : 5;
  const ticks: number[] = [];
  for (let t = 0; t <= displaySeconds; t += rulerStepSec) ticks.push(t);

  const trackMeta: Array<{
    key: NleTrackName;
    label: string;
    shortLabel: string;
    heightClass: string;
  }> = [
    { key: "v2", label: "V2 Phủ", shortLabel: "V2", heightClass: "h-10 md:h-9" },
    { key: "v1", label: "V1 Chính", shortLabel: "V1", heightClass: "h-14" },
    { key: "t1", label: "T1 Phụ đề", shortLabel: "T1", heightClass: "h-9 md:h-8" },
    { key: "a1", label: "A1 Thoại", shortLabel: "A1", heightClass: "h-10 md:h-9" },
    { key: "a2", label: "A2 Nhạc", shortLabel: "A2", heightClass: "h-9 md:h-8" },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col bg-card select-none">
      <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-sidebar px-2.5 py-1 sm:px-3">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => onToolChange("select")}
            className={[
              "ui-transition inline-flex h-8 items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium md:h-7 md:px-2",
              activeTool === "select"
                ? "bg-primary text-primary-foreground"
                : "border border-border bg-secondary text-foreground hover:bg-secondary-hover",
            ].join(" ")}
          >
            <MousePointer2 className="size-3.5" />
            <span>Chọn (V)</span>
          </button>
          <button
            type="button"
            onClick={() => onToolChange("razor")}
            className={[
              "ui-transition inline-flex h-8 items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium md:h-7 md:px-2",
              activeTool === "razor"
                ? "bg-primary text-primary-foreground"
                : "border border-border bg-secondary text-foreground hover:bg-secondary-hover",
            ].join(" ")}
          >
            <Scissors className="size-3.5" />
            <span>Dao cắt (S)</span>
          </button>
          <button
            type="button"
            onClick={onSplitAtPlayhead}
            disabled={!selection || selection.kind === "seam"}
            className="ui-transition inline-flex h-8 items-center gap-1 rounded-[7px] border border-border bg-secondary px-2.5 text-xs font-medium text-foreground hover:bg-secondary-hover disabled:opacity-40 md:h-7 md:px-2"
          >
            <span>Tách tại kim</span>
          </button>
          <button
            type="button"
            aria-pressed={snapEnabled}
            onClick={onToggleSnap}
            className={[
              "ui-transition inline-flex h-8 items-center gap-1 rounded-[7px] border px-2.5 text-xs font-medium md:h-7 md:px-2",
              snapEnabled
                ? "border-accent bg-accent-soft text-accent-fg"
                : "border-border bg-secondary text-muted-foreground",
            ].join(" ")}
          >
            <Magnet className="size-3.5" />
            <span>Snap</span>
          </button>
          <button
            type="button"
            disabled={!canUndo}
            aria-label="Hoàn tác"
            title="Hoàn tác (Ctrl+Z)"
            onClick={onUndo}
            className="inline-flex size-8 items-center justify-center rounded-[7px] border border-border bg-secondary text-foreground hover:bg-secondary-hover disabled:opacity-35 md:size-7"
          >
            <Undo2 className="size-3.5" />
          </button>
          <button
            type="button"
            disabled={!canRedo}
            aria-label="Làm lại"
            title="Làm lại (Ctrl+Y)"
            onClick={onRedo}
            className="inline-flex size-8 items-center justify-center rounded-[7px] border border-border bg-secondary text-foreground hover:bg-secondary-hover disabled:opacity-35 md:size-7"
          >
            <Redo2 className="size-3.5" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {timeline.a1_clips.length > 0 && (
            <AppButton
              size="sm"
              variant="outline"
              loading={synthesizing}
              iconLeft={<Mic className="size-3.5" />}
              onClick={onSynthesizeAllBeats}
            >
              Tạo giọng toàn bộ
            </AppButton>
          )}
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span>Zoom</span>
            <input
              type="range"
              min={18}
              max={90}
              step={2}
              value={zoomPxPerSec}
              aria-label="Thu phóng Timeline"
              onChange={(e) => onZoomChange(Number(e.target.value))}
              className="w-20 accent-primary"
            />
          </div>
        </div>
      </div>

      <div
        ref={lanesRef}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => setDrag(null)}
        className="relative min-h-0 flex-1 overflow-auto overscroll-contain bg-stage/40"
      >
        <div className="relative min-h-full" style={{ width: `${laneWidthPx + labelColPx}px` }}>
          {/* Ruler Row */}
          <div className="sticky top-0 z-25 flex h-7 border-b border-border bg-sidebar md:h-6">
            <div
              ref={labelColRef}
              className="sticky left-0 z-30 flex w-[76px] shrink-0 items-center border-r border-border bg-sidebar px-2 text-[10px] font-semibold text-muted-foreground sm:w-28"
            >
              Track
            </div>
            <div
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                onSeek(Math.min(displaySeconds, clientXToSec(e.clientX)));
                setDrag({ kind: "playhead" });
              }}
              className="relative flex-1 touch-none cursor-ew-resize"
            >
              {ticks.map((sec) => (
                <div
                  key={sec}
                  style={{ left: `${sec * zoomPxPerSec}px` }}
                  className={[
                    "absolute top-0 bottom-0 border-l border-border-strong/70 text-[10px] tabular-nums text-muted-foreground",
                    sec === 0 ? "pl-2.5" : "pl-1.5",
                  ].join(" ")}
                >
                  {sec}s
                </div>
              ))}
            </div>
          </div>

          {/* 5 Track Lanes */}
          {trackMeta.map((meta) => {
            const muted = Boolean(timeline.track_muted?.[meta.key]);
            return (
              <div
                key={meta.key}
                className={[
                  "flex border-b border-border/70 last:border-b-0",
                  meta.heightClass,
                ].join(" ")}
              >
                <div className="sticky left-0 z-20 flex w-[76px] shrink-0 items-center justify-between gap-1 border-r border-border bg-sidebar px-1.5 sm:w-28 sm:px-2">
                  <span className="truncate text-[11px] font-semibold text-foreground">
                    <span className="sm:hidden">{meta.shortLabel}</span>
                    <span className="hidden sm:inline">{meta.label}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Tắt tiếng ${meta.label}`}
                    onClick={() => onToggleTrackMute(meta.key)}
                    className={[
                      "inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] hover:bg-secondary md:size-6",
                      muted ? "text-destructive" : "text-muted-foreground",
                    ].join(" ")}
                  >
                    {muted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                  </button>
                </div>

                <div className={["relative flex-1", muted ? "opacity-45" : ""].join(" ")}>
                  {meta.key === "v1" &&
                    timeline.v1_clips.map((clip, idx) => {
                      const slot = timeline.v1_layout[idx];
                      if (!slot) return null;
                      const leftPx = slot.start_sec * zoomPxPerSec;
                      const widthPx = Math.max(36, slot.effective_duration * zoomPxPerSec);
                      const isSelected = selection?.kind === "v1" && selection.id === clip.id;
                      const seam = idx > 0 ? seamMap.get(clip.id) : undefined;
                      const thumbUrl =
                        clip.first_frame_url && backendInfo
                          ? resolveMediaSrc(clip.first_frame_url, backendInfo)
                          : "";
                      return (
                        <div key={clip.id}>
                          <div
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              if (activeTool === "razor") {
                                onRazorSplit("v1", clip.id, clientXToSec(e.clientX));
                                return;
                              }
                              onSelect({ kind: "v1", id: clip.id });
                              e.currentTarget.setPointerCapture(e.pointerId);
                              setDrag({
                                kind: "v1-reorder",
                                clipId: clip.id,
                                origIndex: idx,
                                startX: e.clientX,
                              });
                            }}
                            style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                            className={[
                              "group absolute top-1 bottom-1 flex touch-none items-center overflow-hidden rounded-[6px] border bg-card px-1.5 text-[11px] shadow-xs",
                              activeTool === "razor" ? "cursor-crosshair" : "cursor-grab",
                              isSelected
                                ? "border-accent ring-2 ring-accent/40"
                                : "border-border-strong hover:border-accent/60",
                            ].join(" ")}
                          >
                            {thumbUrl && (
                              <img
                                src={thumbUrl}
                                alt=""
                                width={32}
                                height={40}
                                loading="lazy"
                                decoding="async"
                                className="mr-1.5 h-10 w-8 shrink-0 rounded-[4px] object-cover"
                              />
                            )}
                            <div className="min-w-0 flex-1 leading-tight">
                              <div className="truncate font-semibold text-foreground">
                                {clip.label}
                              </div>
                              <div className="tabular-nums text-[10px] text-muted-foreground">
                                {slot.effective_duration.toFixed(1)}s
                                {clip.transition_in === "xfade" ? " · xfade" : ""}
                              </div>
                            </div>

                            <span
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                e.currentTarget.setPointerCapture(e.pointerId);
                                setDrag({
                                  kind: "v1-trim",
                                  clipId: clip.id,
                                  edge: "left",
                                  startX: e.clientX,
                                  origTrimStart: clip.trim_start,
                                  origTrimEnd: clip.trim_end,
                                  naturalDur: clip.natural_duration,
                                  isImage: clip.is_image,
                                  speed: clip.speed,
                                });
                              }}
                              className={[
                                "absolute top-0 bottom-0 left-0 w-3 touch-none cursor-ew-resize md:w-1.5",
                                isSelected
                                  ? "bg-primary/65"
                                  : "bg-accent/0 group-hover:bg-accent/70",
                              ].join(" ")}
                            />
                            <span
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                e.currentTarget.setPointerCapture(e.pointerId);
                                setDrag({
                                  kind: "v1-trim",
                                  clipId: clip.id,
                                  edge: "right",
                                  startX: e.clientX,
                                  origTrimStart: clip.trim_start,
                                  origTrimEnd: clip.trim_end,
                                  naturalDur: clip.natural_duration,
                                  isImage: clip.is_image,
                                  speed: clip.speed,
                                });
                              }}
                              className={[
                                "absolute top-0 right-0 bottom-0 w-3 touch-none cursor-ew-resize md:w-1.5",
                                isSelected
                                  ? "bg-primary/65"
                                  : "bg-accent/0 group-hover:bg-accent/70",
                              ].join(" ")}
                            />
                          </div>

                          {seam && (
                            <button
                              type="button"
                              aria-label={`Điểm nối ${seam.score} trên 100`}
                              title={`Điểm nối: ${seam.score}/100 - ${seam.recommended_fix}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectSeam(seam.seam_id);
                              }}
                              style={{ left: `${Math.max(4, leftPx - 12)}px` }}
                              className={[
                                "absolute top-1/2 z-20 flex h-7 min-w-7 -translate-y-1/2 items-center justify-center rounded-full border border-white px-1 text-[10px] font-bold text-white shadow md:h-6 md:min-w-6 md:text-[9px]",
                                seam.status === "seamless"
                                  ? "bg-success"
                                  : seam.status === "warning"
                                    ? "bg-warning"
                                    : seam.status === "scene_break"
                                      ? "bg-muted-foreground"
                                      : "bg-destructive animate-pulse",
                              ].join(" ")}
                            >
                              {seam.score}
                            </button>
                          )}
                        </div>
                      );
                    })}

                  {meta.key === "v2" &&
                    timeline.v2_clips.map((clip) => {
                      const isSel = selection?.kind === "v2" && selection.id === clip.id;
                      return (
                        <div
                          key={clip.id}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            if (activeTool === "razor") {
                              onRazorSplit("v2", clip.id, clientXToSec(e.clientX));
                              return;
                            }
                            onSelect({ kind: "v2", id: clip.id });
                            e.currentTarget.setPointerCapture(e.pointerId);
                            setDrag({
                              kind: "free-clip",
                              track: "v2",
                              clipId: clip.id,
                              mode: "move",
                              startX: e.clientX,
                              origStart: clip.start_sec,
                              origDuration: clip.duration,
                            });
                          }}
                          style={{
                            left: `${clip.start_sec * zoomPxPerSec}px`,
                            width: `${Math.max(28, clip.duration * zoomPxPerSec)}px`,
                          }}
                          className={[
                            "group absolute top-1 bottom-1 flex touch-none items-center truncate rounded bg-sky-600/20 px-2 text-[10px] font-semibold text-foreground border",
                            isSel ? "border-sky-500 ring-1 ring-sky-500" : "border-sky-500/50",
                          ].join(" ")}
                        >
                          <span className="truncate">{clip.label}</span>
                          <span
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              e.currentTarget.setPointerCapture(e.pointerId);
                              setDrag({
                                kind: "free-clip",
                                track: "v2",
                                clipId: clip.id,
                                mode: "trim-right",
                                startX: e.clientX,
                                origStart: clip.start_sec,
                                origDuration: clip.duration,
                              });
                            }}
                            className={[
                              "absolute top-0 right-0 bottom-0 w-3 touch-none cursor-ew-resize md:w-1.5",
                              isSel ? "bg-sky-500/65" : "bg-sky-500/0 group-hover:bg-sky-500/60",
                            ].join(" ")}
                          />
                        </div>
                      );
                    })}

                  {meta.key === "t1" &&
                    timeline.t1_items.map((cue) => {
                      const isSel = selection?.kind === "t1" && selection.id === cue.id;
                      const dur = Math.max(0.2, cue.end_sec - cue.start_sec);
                      return (
                        <div
                          key={cue.id}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            if (activeTool === "razor") {
                              onRazorSplit("t1", cue.id, clientXToSec(e.clientX));
                              return;
                            }
                            onSelect({ kind: "t1", id: cue.id });
                            e.currentTarget.setPointerCapture(e.pointerId);
                            setDrag({
                              kind: "free-clip",
                              track: "t1",
                              clipId: cue.id,
                              mode: "move",
                              startX: e.clientX,
                              origStart: cue.start_sec,
                              origDuration: dur,
                            });
                          }}
                          style={{
                            left: `${cue.start_sec * zoomPxPerSec}px`,
                            width: `${Math.max(24, dur * zoomPxPerSec)}px`,
                          }}
                          className={[
                            "group absolute top-1 bottom-1 flex touch-none items-center truncate rounded bg-amber-500/20 px-2 text-[10px] font-medium text-foreground border",
                            isSel
                              ? "border-amber-500 ring-1 ring-amber-500"
                              : "border-amber-500/50",
                          ].join(" ")}
                        >
                          <span className="truncate">{cue.text}</span>
                          <span
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              e.currentTarget.setPointerCapture(e.pointerId);
                              setDrag({
                                kind: "free-clip",
                                track: "t1",
                                clipId: cue.id,
                                mode: "trim-right",
                                startX: e.clientX,
                                origStart: cue.start_sec,
                                origDuration: dur,
                              });
                            }}
                            className={[
                              "absolute top-0 right-0 bottom-0 w-3 touch-none cursor-ew-resize md:w-1.5",
                              isSel
                                ? "bg-amber-500/65"
                                : "bg-amber-500/0 group-hover:bg-amber-500/60",
                            ].join(" ")}
                          />
                        </div>
                      );
                    })}

                  {meta.key === "a1" &&
                    timeline.a1_clips.map((beat) => {
                      const isSel = selection?.kind === "a1" && selection.id === beat.id;
                      return (
                        <div
                          key={beat.id}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            if (activeTool === "razor") {
                              onRazorSplit("a1", beat.id, clientXToSec(e.clientX));
                              return;
                            }
                            onSelect({ kind: "a1", id: beat.id });
                            e.currentTarget.setPointerCapture(e.pointerId);
                            setDrag({
                              kind: "free-clip",
                              track: "a1",
                              clipId: beat.id,
                              mode: "move",
                              startX: e.clientX,
                              origStart: beat.start_sec,
                              origDuration: beat.duration,
                            });
                          }}
                          style={{
                            left: `${beat.start_sec * zoomPxPerSec}px`,
                            width: `${Math.max(28, beat.duration * zoomPxPerSec)}px`,
                          }}
                          className={[
                            "group absolute top-1 bottom-1 flex touch-none items-center truncate rounded bg-emerald-500/20 px-2 text-[10px] font-medium text-foreground border",
                            isSel
                              ? "border-emerald-500 ring-1 ring-emerald-500"
                              : "border-emerald-500/50",
                          ].join(" ")}
                        >
                          <span className="truncate">
                            {beat.filename
                              ? `♪ ${beat.text || beat.label}`
                              : `○ ${beat.text || beat.label}`}
                          </span>
                        </div>
                      );
                    })}

                  {meta.key === "a2" &&
                    timeline.a2_clips.map((bgm) => {
                      const isSel = selection?.kind === "a2" && selection.id === bgm.id;
                      const spanDur = bgm.loop
                        ? Math.max(bgm.duration, timeline.total_duration - bgm.start_sec)
                        : bgm.duration;
                      return (
                        <div
                          key={bgm.id}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            onSelect({ kind: "a2", id: bgm.id });
                            e.currentTarget.setPointerCapture(e.pointerId);
                            setDrag({
                              kind: "free-clip",
                              track: "a2",
                              clipId: bgm.id,
                              mode: "move",
                              startX: e.clientX,
                              origStart: bgm.start_sec,
                              origDuration: bgm.duration,
                            });
                          }}
                          style={{
                            left: `${bgm.start_sec * zoomPxPerSec}px`,
                            width: `${Math.max(32, spanDur * zoomPxPerSec)}px`,
                          }}
                          className={[
                            "absolute top-1 bottom-1 flex touch-none items-center truncate rounded bg-violet-500/20 px-2 text-[10px] font-medium text-foreground border",
                            isSel
                              ? "border-violet-500 ring-1 ring-violet-500"
                              : "border-violet-500/50",
                          ].join(" ")}
                        >
                          <span className="truncate">{bgm.label}</span>
                        </div>
                      );
                    })}
                </div>
              </div>
            );
          })}

          {/* Continuous Playhead Line */}
          <div
            style={{ left: `${labelColPx + currentTimeSec * zoomPxPerSec}px` }}
            className="pointer-events-none absolute top-0 bottom-0 z-30 w-px bg-destructive"
          >
            <div className="-ml-1 h-2 w-2 rounded-b-sm bg-destructive" />
          </div>
        </div>
      </div>
    </div>
  );
}

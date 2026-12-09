import {
  Magnet,
  Mic,
  MousePointer2,
  Redo2,
  Scissors,
  ShieldCheck,
  Undo2,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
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
  const [drag, setDrag] = useState<ActiveDrag | null>(null);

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
    const relX = Math.max(0, clientX - rect.left + lanesRef.current.scrollLeft - 112);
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

  const audit = timeline.continuity;

  const trackMeta: Array<{
    key: NleTrackName;
    label: string;
    heightClass: string;
  }> = [
    { key: "v2", label: "V2 Phủ", heightClass: "h-9" },
    { key: "v1", label: "V1 Chính", heightClass: "h-14" },
    { key: "t1", label: "T1 Phụ đề", heightClass: "h-8" },
    { key: "a1", label: "A1 Thoại", heightClass: "h-9" },
    { key: "a2", label: "A2 Nhạc", heightClass: "h-8" },
  ];

  return (
    <div className="flex flex-col gap-2 rounded-[12px] border border-border bg-card p-2.5 select-none">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => onToolChange("select")}
            className={[
              "ui-transition inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs font-medium",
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
              "ui-transition inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs font-medium",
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
            className="ui-transition inline-flex h-7 items-center gap-1 rounded-[7px] border border-border bg-secondary px-2 text-xs font-medium text-foreground hover:bg-secondary-hover disabled:opacity-40"
          >
            <span>Tách tại kim</span>
          </button>
          <button
            type="button"
            aria-pressed={snapEnabled}
            onClick={onToggleSnap}
            className={[
              "ui-transition inline-flex h-7 items-center gap-1 rounded-[7px] border px-2 text-xs font-medium",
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
            className="inline-flex size-7 items-center justify-center rounded-[7px] border border-border bg-secondary text-foreground hover:bg-secondary-hover disabled:opacity-35"
          >
            <Undo2 className="size-3.5" />
          </button>
          <button
            type="button"
            disabled={!canRedo}
            aria-label="Làm lại"
            title="Làm lại (Ctrl+Y)"
            onClick={onRedo}
            className="inline-flex size-7 items-center justify-center rounded-[7px] border border-border bg-secondary text-foreground hover:bg-secondary-hover disabled:opacity-35"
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
          {audit && (
            <button type="button" onClick={() => onSelect(null)}>
              <AppBadge
                size="sm"
                variant={
                  audit.strict_gate_passed
                    ? audit.warning_seams_count > 0
                      ? "warning"
                      : "success"
                    : "danger"
                }
                iconLeft={<ShieldCheck className="size-3" />}
                label={`Liền mạch ${audit.overall_score}/100`}
              />
            </button>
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
              className="w-20 accent-[var(--accent)]"
            />
          </div>
        </div>
      </div>

      <div
        ref={lanesRef}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => setDrag(null)}
        className="relative overflow-x-auto rounded-[8px] border border-border bg-muted/40"
      >
        <div className="relative" style={{ width: `${laneWidthPx + 112}px` }}>
          {/* Ruler Row */}
          <div className="flex h-6 border-b border-border bg-sidebar">
            <div className="sticky left-0 z-20 flex w-28 shrink-0 items-center border-r border-border bg-sidebar px-2 text-[10px] font-semibold text-muted-foreground">
              Track
            </div>
            <div
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                onSeek(Math.min(displaySeconds, clientXToSec(e.clientX)));
                setDrag({ kind: "playhead" });
              }}
              className="relative flex-1 cursor-ew-resize"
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
                <div className="sticky left-0 z-20 flex w-28 shrink-0 items-center justify-between border-r border-border bg-sidebar px-2">
                  <span className="truncate text-[11px] font-semibold text-foreground">
                    {meta.label}
                  </span>
                  <button
                    type="button"
                    aria-label={`Tắt tiếng ${meta.label}`}
                    onClick={() => onToggleTrackMute(meta.key)}
                    className={[
                      "rounded p-0.5 hover:bg-secondary",
                      muted ? "text-destructive" : "text-muted-foreground",
                    ].join(" ")}
                  >
                    {muted ? <VolumeX className="size-3" /> : <Volume2 className="size-3" />}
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
                              "group absolute top-1 bottom-1 flex items-center overflow-hidden rounded-[6px] border bg-card px-1.5 text-[11px] shadow-xs",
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
                              className="absolute left-0 top-0 bottom-0 w-1.5 cursor-ew-resize bg-accent/0 group-hover:bg-accent/70"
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
                              className="absolute right-0 top-0 bottom-0 w-1.5 cursor-ew-resize bg-accent/0 group-hover:bg-accent/70"
                            />
                          </div>

                          {seam && (
                            <button
                              type="button"
                              title={`Điểm nối: ${seam.score}/100 - ${seam.recommended_fix}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectSeam(seam.seam_id);
                              }}
                              style={{ left: `${Math.max(4, leftPx - 10)}px` }}
                              className={[
                                "absolute top-1/2 z-20 flex h-5 min-w-5 -translate-y-1/2 items-center justify-center rounded-full border border-white px-1 text-[9px] font-bold text-white shadow",
                                seam.status === "seamless"
                                  ? "bg-emerald-600"
                                  : seam.status === "warning"
                                    ? "bg-amber-500"
                                    : seam.status === "scene_break"
                                      ? "bg-slate-500"
                                      : "bg-rose-600 animate-pulse",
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
                            "group absolute top-1 bottom-1 flex items-center truncate rounded bg-sky-600/20 px-2 text-[10px] font-semibold text-foreground border",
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
                            className="absolute right-0 top-0 bottom-0 w-1.5 cursor-ew-resize bg-sky-500/0 group-hover:bg-sky-500/60"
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
                            "group absolute top-1 bottom-1 flex items-center truncate rounded bg-amber-500/20 px-2 text-[10px] font-medium text-foreground border",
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
                            className="absolute right-0 top-0 bottom-0 w-1.5 cursor-ew-resize bg-amber-500/0 group-hover:bg-amber-500/60"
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
                            "group absolute top-1 bottom-1 flex items-center truncate rounded bg-emerald-500/20 px-2 text-[10px] font-medium text-foreground border",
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
                            "absolute top-1 bottom-1 flex items-center truncate rounded bg-violet-500/20 px-2 text-[10px] font-medium text-foreground border",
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
            style={{ left: `${112 + currentTimeSec * zoomPxPerSec}px` }}
            className="pointer-events-none absolute top-0 bottom-0 z-30 w-px bg-rose-500"
          >
            <div className="-ml-1 h-2 w-2 rounded-b-sm bg-rose-500" />
          </div>
        </div>
      </div>
    </div>
  );
}

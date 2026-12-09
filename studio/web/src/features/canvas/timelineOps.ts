import type {
  MediaLibraryResponse,
  StudioIngredient,
  TimelineA1Clip,
  TimelineA2Clip,
  TimelineSequence,
  TimelineSubtitleItem,
  TimelineV1Clip,
  TimelineV1LayoutSlot,
  TimelineV2Clip,
} from "../../shared/api";
import { type BackendInfo, resolveMediaSrc } from "../../shared/tauri";

export type NleTrackName = "v1" | "v2" | "t1" | "a1" | "a2";

export type CanvasSelection =
  | { kind: "v1"; id: string }
  | { kind: "v2"; id: string }
  | { kind: "t1"; id: string }
  | { kind: "a1"; id: string }
  | { kind: "a2"; id: string }
  | { kind: "seam"; seamId: string }
  | null;

export function makeClipId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function computeLocalV1Layout(v1Clips: TimelineV1Clip[]): {
  layout: TimelineV1LayoutSlot[];
  totalDuration: number;
} {
  const layout: TimelineV1LayoutSlot[] = [];
  let cursor = 0;
  for (let i = 0; i < v1Clips.length; i += 1) {
    const clip = v1Clips[i];
    if (!clip) continue;
    const speed = Math.max(0.5, clip.speed || 1);
    const effDur = Math.max(0.25, (clip.trim_end - clip.trim_start) / speed);
    let overlap = 0;
    const prev = layout[layout.length - 1];
    if (i > 0 && clip.transition_in === "xfade" && prev) {
      overlap = Number(
        Math.min(
          clip.transition_duration || 0.35,
          prev.effective_duration * 0.45,
          effDur * 0.45,
        ).toFixed(3),
      );
    }
    const startSec = Number(Math.max(0, cursor - overlap).toFixed(3));
    const endSec = Number((startSec + effDur).toFixed(3));
    cursor = endSec;
    layout.push({
      clip_id: clip.id,
      index: i,
      start_sec: startSec,
      end_sec: endSec,
      effective_duration: Number(effDur.toFixed(3)),
      overlap_in_sec: overlap,
    });
  }
  return { layout, totalDuration: Number(cursor.toFixed(3)) };
}

export function recalcTimelineDurations(tl: TimelineSequence): TimelineSequence {
  const { layout, totalDuration: v1Total } = computeLocalV1Layout(tl.v1_clips);
  const v2Max = tl.v2_clips.reduce((acc, c) => Math.max(acc, c.start_sec + c.duration), 0);
  const t1Max = tl.t1_items.reduce((acc, c) => Math.max(acc, c.end_sec), 0);
  const a1Max = tl.a1_clips.reduce((acc, c) => Math.max(acc, c.start_sec + c.duration), 0);
  return {
    ...tl,
    v1_layout: layout,
    total_duration: Number(Math.max(v1Total, v2Max, t1Max, a1Max).toFixed(3)),
  };
}

export function snapTimelineTime(
  targetSec: number,
  candidates: number[],
  zoomPxPerSec: number,
  thresholdPx = 9,
): number {
  const thresholdSec = thresholdPx / Math.max(12, zoomPxPerSec);
  let best = targetSec;
  let bestDist = thresholdSec;
  for (const point of candidates) {
    const dist = Math.abs(targetSec - point);
    if (dist <= bestDist) {
      bestDist = dist;
      best = point;
    }
  }
  return Number(Math.max(0, best).toFixed(3));
}

export function splitV1ClipAtTimelineSec(
  v1Clips: TimelineV1Clip[],
  clipId: string,
  atSec: number,
): TimelineV1Clip[] {
  const { layout } = computeLocalV1Layout(v1Clips);
  const idx = v1Clips.findIndex((c) => c.id === clipId);
  if (idx < 0) return v1Clips;
  const orig = v1Clips[idx];
  const slot = layout[idx];
  if (!orig || !slot) return v1Clips;
  const speed = Math.max(0.5, orig.speed || 1);
  const splitPt = orig.trim_start + (atSec - slot.start_sec) * speed;
  if (splitPt < orig.trim_start + 0.4 || splitPt > orig.trim_end - 0.4) {
    return v1Clips;
  }
  const rounded = Number(splitPt.toFixed(3));
  const left: TimelineV1Clip = { ...orig, trim_end: rounded };
  const right: TimelineV1Clip = {
    ...orig,
    id: makeClipId("v1"),
    label: `${orig.label} (2)`.slice(0, 80),
    trim_start: rounded,
    transition_in: "none",
    linked_prev_end_frame: true,
  };
  const next = [...v1Clips];
  next.splice(idx, 1, left, right);
  return next;
}

export function splitOverlayOrAudioClip<
  T extends { id: string; start_sec: number; duration: number; trim_start?: number },
>(items: T[], clipId: string, atSec: number, prefix: string): T[] {
  const idx = items.findIndex((c) => c.id === clipId);
  if (idx < 0) return items;
  const orig = items[idx];
  if (!orig) return items;
  const endSec = orig.start_sec + orig.duration;
  if (atSec < orig.start_sec + 0.3 || atSec > endSec - 0.3) return items;
  const leftDur = Number((atSec - orig.start_sec).toFixed(3));
  const rightDur = Number((endSec - atSec).toFixed(3));
  const left: T = { ...orig, duration: leftDur };
  const right: T = {
    ...orig,
    id: makeClipId(prefix),
    start_sec: Number(atSec.toFixed(3)),
    duration: rightDur,
    trim_start: Number(((orig.trim_start ?? 0) + leftDur).toFixed(3)),
  };
  const next = [...items];
  next.splice(idx, 1, left, right);
  return next;
}

export function splitSubtitleAtSec(
  items: TimelineSubtitleItem[],
  cueId: string,
  atSec: number,
): TimelineSubtitleItem[] {
  const idx = items.findIndex((c) => c.id === cueId);
  if (idx < 0) return items;
  const orig = items[idx];
  if (!orig) return items;
  if (atSec < orig.start_sec + 0.25 || atSec > orig.end_sec - 0.25) return items;
  const rounded = Number(atSec.toFixed(3));
  const left: TimelineSubtitleItem = { ...orig, end_sec: rounded };
  const right: TimelineSubtitleItem = {
    ...orig,
    id: makeClipId("t1"),
    start_sec: rounded,
  };
  const next = [...items];
  next.splice(idx, 1, left, right);
  return next;
}

export function pushUndoHistory<T>(
  stack: T[],
  snapshot: T,
  maxItems = 30,
): { stack: T[]; index: number } {
  const sliced = stack.slice(-maxItems + 1);
  return {
    stack: [...sliced, snapshot],
    index: sliced.length,
  };
}

export function resolveClipSourceUrl(
  clip: Pick<
    TimelineV1Clip | TimelineV2Clip | TimelineA1Clip | TimelineA2Clip,
    "source_type" | "filename"
  > & {
    ingredient_id?: string;
    asset_id?: string;
    task_id?: string;
  },
  ingredients: StudioIngredient[],
  mediaLib: MediaLibraryResponse | undefined,
  timelineId: string,
  backendInfo: BackendInfo | null,
): { url: string; mediaKind: "image" | "video" | "audio" } {
  if (!backendInfo) return { url: "", mediaKind: "video" };

  if (clip.source_type === "local_material" && clip.filename) {
    const item = mediaLib?.local_materials.find((m) => m.file === clip.filename);
    const kind =
      item?.media_kind ?? (/\.(jpg|jpeg|png|webp)$/i.test(clip.filename) ? "image" : "video");
    const raw =
      item?.stream_url ??
      `/api/studio/media/stream/local_material/${encodeURIComponent(clip.filename)}`;
    return { url: resolveMediaSrc(raw, backendInfo), mediaKind: kind };
  }

  if (clip.source_type === "ingredient" && clip.ingredient_id) {
    const ing = ingredients.find((i) => i.id === clip.ingredient_id);
    if (!ing) return { url: "", mediaKind: "image" };
    if (ing.kind === "footage" && !clip.asset_id && ing.local_material_files[0]) {
      return {
        url: resolveMediaSrc(
          `/api/studio/media/stream/local_material/${encodeURIComponent(ing.local_material_files[0])}`,
          backendInfo,
        ),
        mediaKind: "video",
      };
    }
    const asset =
      (clip.asset_id ? ing.reference_assets.find((a) => a.id === clip.asset_id) : undefined) ??
      ing.reference_assets.find((a) => a.is_primary) ??
      ing.reference_assets[0];
    if (asset) {
      return { url: resolveMediaSrc(asset.media_url, backendInfo), mediaKind: "image" };
    }
    if (ing.local_material_files[0]) {
      return {
        url: resolveMediaSrc(
          `/api/studio/media/stream/local_material/${encodeURIComponent(ing.local_material_files[0])}`,
          backendInfo,
        ),
        mediaKind: "video",
      };
    }
  }

  if (clip.source_type === "task_video" && clip.task_id && clip.filename) {
    return {
      url: resolveMediaSrc(
        `/tasks/${encodeURIComponent(clip.task_id)}/${encodeURIComponent(clip.filename)}`,
        backendInfo,
      ),
      mediaKind: "video",
    };
  }

  if (clip.source_type === "flow_inbox" && clip.filename) {
    const extLower = clip.filename.toLowerCase();
    const kind = /\.(jpg|jpeg|png|webp)$/i.test(extLower)
      ? "image"
      : /\.(mp3|wav|m4a|ogg|aac|flac)$/i.test(extLower)
        ? "audio"
        : "video";
    return {
      url: resolveMediaSrc(
        `/api/studio/timelines/media/${encodeURIComponent(timelineId)}/inbox/${encodeURIComponent(clip.filename)}`,
        backendInfo,
      ),
      mediaKind: kind,
    };
  }

  if (clip.source_type === "timeline_media" && clip.filename) {
    return {
      url: resolveMediaSrc(
        `/api/studio/timelines/media/${encodeURIComponent(timelineId)}/media/${encodeURIComponent(clip.filename)}`,
        backendInfo,
      ),
      mediaKind: "audio",
    };
  }

  if (clip.source_type === "bgm" && clip.filename) {
    return {
      url: resolveMediaSrc(
        `/api/studio/media/stream/bgm/${encodeURIComponent(clip.filename)}`,
        backendInfo,
      ),
      mediaKind: "audio",
    };
  }

  return { url: "", mediaKind: "video" };
}

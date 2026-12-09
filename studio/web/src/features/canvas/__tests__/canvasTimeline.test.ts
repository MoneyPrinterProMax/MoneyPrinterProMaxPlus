import { describe, expect, it } from "vitest";
import type { TimelineSubtitleItem, TimelineV1Clip } from "../../../shared/api";
import {
  computeLocalV1Layout,
  pushUndoHistory,
  resolveClipSourceUrl,
  snapTimelineTime,
  splitSubtitleAtSec,
  splitV1ClipAtTimelineSec,
} from "../timelineOps";

function makeV1Clip(id: string, overrides: Partial<TimelineV1Clip> = {}): TimelineV1Clip {
  return {
    id,
    label: id,
    source_type: "local_material",
    filename: `${id}.mp4`,
    ingredient_id: "",
    asset_id: "",
    task_id: "",
    media_kind: "video",
    is_image: false,
    natural_duration: 10,
    trim_start: 0,
    trim_end: 4,
    speed: 1,
    volume: 1,
    fit_mode: "cover",
    motion: "none",
    transition_in: "none",
    transition_duration: 0.5,
    anchor_ingredient_id: "",
    linked_prev_end_frame: false,
    intentional_scene_break: false,
    auto_color_match: false,
    color_adjust: { brightness: 0, contrast: 1, red_shift: 0, blue_shift: 0 },
    prompt: "",
    beat_text: "",
    first_frame_url: "",
    last_frame_url: "",
    ...overrides,
  };
}

describe("Canvas Timeline pure NLE operations", () => {
  it("computes layout timing accurately with speed and xfade overlaps", () => {
    const clips = [
      makeV1Clip("c1", { trim_start: 0, trim_end: 4, speed: 1 }),
      makeV1Clip("c2", {
        trim_start: 0,
        trim_end: 4,
        speed: 2,
        transition_in: "xfade",
        transition_duration: 0.5,
      }),
    ];
    const { layout, totalDuration } = computeLocalV1Layout(clips);
    expect(layout).toHaveLength(2);
    expect(layout[0]?.start_sec).toBe(0);
    expect(layout[0]?.end_sec).toBe(4);
    expect(layout[1]?.effective_duration).toBe(2);
    expect(layout[1]?.overlap_in_sec).toBe(0.5);
    expect(layout[1]?.start_sec).toBe(3.5);
    expect(totalDuration).toBe(5.5);
  });

  it("splits V1 clips and T1 subtitles at playhead while preserving minimum guards", () => {
    const clips = [makeV1Clip("c1", { trim_start: 0, trim_end: 6, speed: 1 })];
    const afterSplit = splitV1ClipAtTimelineSec(clips, "c1", 2.5);
    expect(afterSplit).toHaveLength(2);
    expect(afterSplit[0]?.trim_end).toBe(2.5);
    expect(afterSplit[1]?.trim_start).toBe(2.5);
    expect(afterSplit[1]?.linked_prev_end_frame).toBe(true);

    // Too close to edge (< 0.4s) should not split.
    const untouched = splitV1ClipAtTimelineSec(clips, "c1", 0.2);
    expect(untouched).toHaveLength(1);

    const subs: TimelineSubtitleItem[] = [
      {
        id: "t1",
        text: "Hello world",
        start_sec: 1,
        end_sec: 5,
        linked_a1_id: "",
        linked_v1_id: "",
      },
    ];
    const splitSub = splitSubtitleAtSec(subs, "t1", 3);
    expect(splitSub).toHaveLength(2);
    expect(splitSub[0]?.end_sec).toBe(3);
    expect(splitSub[1]?.start_sec).toBe(3);
  });

  it("snaps magnetically to nearby timeline edges and bounds undo history", () => {
    expect(snapTimelineTime(4.12, [0, 4.0, 8.0], 40)).toBe(4.0);
    expect(snapTimelineTime(4.8, [0, 4.0, 8.0], 40)).toBe(4.8);

    let stack: number[] = [];
    let idx = -1;
    for (let i = 1; i <= 35; i += 1) {
      const res = pushUndoHistory(stack, i, 30);
      stack = res.stack;
      idx = res.index;
    }
    expect(stack).toHaveLength(30);
    expect(stack[0]).toBe(6);
    expect(idx).toBe(29);
  });

  it("resolves flow_inbox clips to timeline media inbox stream URLs", () => {
    const res = resolveClipSourceUrl(
      makeV1Clip("f1", { source_type: "flow_inbox", filename: "S01_mo_dau.mp4" }),
      [],
      undefined,
      "tl_flow123",
      { baseUrl: "http://127.0.0.1:23262", token: "abc", mode: "local", isRemote: false },
    );
    expect(res.mediaKind).toBe("video");
    expect(res.url).toContain("/api/studio/timelines/media/tl_flow123/inbox/S01_mo_dau.mp4");
    expect(res.url).toContain("token=abc");
  });
});

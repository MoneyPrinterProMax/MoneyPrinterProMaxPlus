import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../../../shared/api";
import { CostLedgerDialog, formatCostUsageLabel } from "../CostLedgerDialog";
import { FlowNodeCanvas } from "../FlowNodeCanvas";

function makeBaseTimeline(): api.TimelineSequence {
  const runs: api.CostRunEntry[] = [
    {
      id: "cost_2",
      project_id: "proj_1",
      timeline_id: "tl_1",
      timeline_name: "Tập 1",
      slot_index: 1,
      slot_title: "Cú tát",
      filename: "S01_take02_gemini_veo.mp4",
      media_kind: "video",
      generator_id: "gemini_veo",
      model_id: "gemini-omni-1.2-flash",
      input_tokens: 2000,
      output_tokens: 29000,
      video_tokens: 28960,
      thought_tokens: 100,
      duration_sec: 5,
      cost_usd: 0.354,
      pricing_source: "usage_tokens",
      created_at: 1_760_000_100,
      is_active_take: true,
      slot_deleted: false,
    },
    {
      id: "cost_1",
      project_id: "proj_1",
      timeline_id: "tl_1",
      timeline_name: "Tập 1",
      slot_index: 1,
      slot_title: "Cú tát",
      filename: "S01_take01_gemini_image.png",
      media_kind: "image",
      generator_id: "gemini_image",
      model_id: "gemini-2.5-flash-image",
      input_tokens: 1000,
      output_tokens: 1290,
      video_tokens: 0,
      thought_tokens: 0,
      duration_sec: 0,
      cost_usd: 0.039,
      pricing_source: "usage_tokens",
      created_at: 1_760_000_000,
      is_active_take: false,
      slot_deleted: false,
    },
  ];

  const slot1: api.TimelineFlowSlot = {
    id: "flow_s01",
    slot_index: 1,
    title_vi: "Cú tát",
    slug_filename: "S01_cu_tat.mp4",
    voiceover_vi: "Cút ngay!",
    veo_prompt_en: "@nu_chinh slaps CEO",
    flow_mode: "ingredients",
    camera_motion: "dramatic whip",
    panel_motion: "shake",
    anchor_ingredient_id: "",
    ingredient_tags: [],
    tts_duration_sec: 2.5,
    recommended_flow_seconds: 5,
    extend_needed: false,
    status: "matched",
    status_note: "",
    matched_files: ["S01_take01_gemini_image.png"],
    selected_file: "S01_take01_gemini_image.png",
    alternate_takes: ["S01_take02_gemini_veo.mp4"],
    matched_duration_sec: 5.0,
    end_frame_url: "",
    prev_end_frame_url: "",
    video_url: "/api/studio/timelines/media/tl_1/inbox/S01_take01_gemini_image.png",
    cost_usd: 0.393,
    active_take_cost_usd: 0.039,
    regen_cost_usd: 0.354,
    generation_runs: runs,
  };

  return {
    id: "tl_1",
    project_id: "proj_1",
    name: "Tập 1",
    aspect: "9:16",
    resolution: "1080p",
    fps: 30,
    strict_continuity: false,
    auto_duck_bgm: true,
    subtitle_style: {
      enabled: true,
      font_name: "BeVietnamPro-Bold.ttf",
      font_size: 58,
      text_color: "#FFFFFF",
      stroke_color: "#000000",
      stroke_width: 4,
      x_pct: 50,
      y_pct: 80,
      max_width_pct: 86,
    },
    track_muted: { v1: false, v2: false, t1: false, a1: false, a2: false },
    v1_clips: [
      {
        id: "v1_s01_1_abc",
        label: "S01 · Cú tát",
        source_type: "flow_inbox",
        filename: "S01_take01_gemini_image.png",
        ingredient_id: "",
        asset_id: "",
        task_id: "",
        is_image: true,
        natural_duration: 5,
        trim_start: 0,
        trim_end: 2.5,
        speed: 1,
        volume: 0,
        fit_mode: "cover",
        motion: "shake",
        transition_in: "none",
        transition_duration: 0.35,
        anchor_ingredient_id: "",
        linked_prev_end_frame: false,
        intentional_scene_break: true,
        auto_color_match: false,
        color_adjust: { brightness: 0, contrast: 1, red_shift: 0, blue_shift: 0 },
        prompt: "",
        beat_text: "",
        first_frame_url: "",
        last_frame_url: "",
      },
    ],
    v2_clips: [],
    t1_items: [],
    a1_clips: [],
    a2_clips: [],
    flow_slots: [slot1],
    v1_layout: [],
    total_duration: 2.5,
    last_task_id: "",
    preview_filename: "",
    cost_summary: {
      total_cost_usd: 0.393,
      active_cost_usd: 0.039,
      regen_cost_usd: 0.354,
      image_cost_usd: 0.039,
      video_cost_usd: 0.354,
      run_count: 2,
      regen_count: 1,
      image_count: 1,
      video_count: 1,
      entries: runs,
    },
    created_at: 1,
    updated_at: 1,
  };
}

describe("FlowNodeCanvas panel_motion and CostLedgerDialog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("displays node cost, image motion badge, panel_motion selector, and slot cost history", async () => {
    const timeline = makeBaseTimeline();
    const onPatchSlots = vi.fn().mockResolvedValue(undefined);
    const noop = vi.fn().mockResolvedValue(undefined);

    render(
      <FlowNodeCanvas
        timeline={timeline}
        project={null}
        ingredients={[]}
        selectedIngredientIds={[]}
        backendInfo={{
          baseUrl: "http://127.0.0.1:23262",
          token: "",
          mode: "local",
          isRemote: false,
        }}
        generatorId="gemini_image"
        generatorHasKey
        executionMode="parallel"
        onPatchSlots={onPatchSlots}
        onUploadSlotFile={noop}
        onGenerateSlot={noop}
        onCancelGeneration={noop}
        onSwapTake={noop}
      />,
    );

    expect(screen.getAllByText("$0.393 · 2 lần").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Rung chấn").length).toBeGreaterThan(0);

    const [editBtn] = screen.getAllByRole("button", { name: "Chỉnh sửa S01" });
    if (!editBtn) throw new Error("Missing edit button");
    fireEvent.click(editBtn);

    const motionSelect = screen.getByLabelText("Hiệu ứng ảnh") as HTMLSelectElement;
    expect(motionSelect.value).toBe("shake");
    expect(screen.getByText("Lịch sử chi phí")).toBeInTheDocument();
    expect(screen.getByText(/Đang dùng \$0\.039/)).toBeInTheDocument();

    fireEvent.change(motionSelect, { target: { value: "pan_left" } });
    fireEvent.click(screen.getByRole("button", { name: "Lưu cảnh" }));

    await waitFor(() => expect(onPatchSlots).toHaveBeenCalledTimes(1));
    const savedSlots = onPatchSlots.mock.calls[0]?.[0] as api.TimelineFlowSlot[];
    expect(savedSlots[0]?.panel_motion).toBe("pan_left");
  });

  it("renders CostLedgerDialog in project mode including deleted timeline rows", async () => {
    const origShowModal = HTMLDialogElement.prototype.showModal;
    const origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };

    const tl = makeBaseTimeline();
    const tlSummary = tl.cost_summary;
    if (!tlSummary) throw new Error("Missing cost summary fixture");
    const mockLedger: api.ProjectCostLedgerResponse = {
      project_id: "proj_1",
      cost_summary: tlSummary,
      by_timeline: [
        {
          timeline_id: "tl_deleted",
          timeline_name: "Bản nháp cũ",
          is_deleted: true,
          total_cost_usd: 0.393,
          active_cost_usd: 0,
          regen_cost_usd: 0.393,
          image_cost_usd: 0.039,
          video_cost_usd: 0.354,
          run_count: 2,
          regen_count: 2,
          last_run_at: 1_760_000_100,
        },
      ],
      entries: (tlSummary.entries ?? []).map((e) => ({
        ...e,
        is_active_take: false,
        slot_deleted: true,
      })),
    };

    vi.spyOn(api, "fetchProjectCostLedger").mockResolvedValue(mockLedger);

    const project: api.StudioProject = {
      id: "proj_1",
      name: "Manhwa Dự Án",
      template_id: "blank",
      description: "",
      visual_style_prompt: "",
      default_params: {},
      pinned_ingredient_ids: [],
      social_defaults: {
        youtube_privacy: "private",
        facebook_page_id: "",
        facebook_mode: "auto",
        default_hashtags: [],
      },
      cost_summary: tlSummary,
      created_at: 1,
      updated_at: 1,
    };

    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <CostLedgerDialog
            open
            mode="project"
            project={project}
            serverId="srv"
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );

      await waitFor(() => expect(screen.getByText("Bản nháp cũ")).toBeInTheDocument());
      expect(screen.getAllByText("Đã xóa").length).toBeGreaterThan(0);
      expect(screen.getAllByText("$0.393").length).toBeGreaterThan(0);
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal;
      HTMLDialogElement.prototype.close = origClose;
    }
  });

  it("formats rate_estimate entries with Ước tính suffix and omits it for usage_tokens", () => {
    const baseEntry: api.CostRunEntry = {
      id: "cost_est",
      project_id: "proj_1",
      timeline_id: "tl_1",
      timeline_name: "Tập 1",
      slot_index: 1,
      slot_title: "Hồi 1",
      filename: "S01_take01_gemini_veo.mp4",
      media_kind: "video",
      generator_id: "gemini_veo",
      model_id: "gemini-omni-1.2-flash",
      input_tokens: 0,
      output_tokens: 0,
      video_tokens: 0,
      thought_tokens: 0,
      duration_sec: 8,
      cost_usd: 0.56,
      pricing_source: "rate_estimate",
      created_at: 1_760_000_100,
      is_active_take: true,
      slot_deleted: false,
    };

    expect(formatCostUsageLabel(baseEntry)).toBe("gemini-omni-1.2-flash · 8s · Ước tính");
    expect(
      formatCostUsageLabel({
        ...baseEntry,
        video_tokens: 28960,
        pricing_source: "usage_tokens",
      }),
    ).toBe("gemini-omni-1.2-flash · 28,960 vid tok");
  });
});

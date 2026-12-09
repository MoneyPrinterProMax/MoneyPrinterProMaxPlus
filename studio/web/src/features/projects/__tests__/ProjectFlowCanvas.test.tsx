import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StudioProject, TimelineSequence } from "../../../shared/api";
import { FlowNodeCanvas } from "../../canvas/FlowNodeCanvas";
import { ProjectHubPage } from "../ProjectHubPage";

const SAMPLE_PROJECT: StudioProject = {
  id: "proj_house",
  name: "Cải tạo Nhà Hoang",
  template_id: "timelapse_makeover",
  description: "Dọn dẹp và cải tạo nhà bỏ hoang um tùm",
  visual_style_prompt: "Photorealistic locked camera timelapse",
  default_params: { video_aspect: "9:16" },
  target_duration_sec: 60,
  resolution: "1080p",
  default_video_generator: "manual",
  default_execution_mode: "chained",
  pinned_ingredient_ids: [],
  social_defaults: {
    youtube_privacy: "private",
    facebook_page_id: "",
    facebook_mode: "auto",
    default_hashtags: [],
  },
  created_at: 1,
  updated_at: 2,
};

const SAMPLE_TIMELINE: TimelineSequence = {
  id: "tl_flow_1",
  project_id: "proj_house",
  name: "Tập 1",
  aspect: "9:16",
  resolution: "1080p",
  target_duration_sec: 60,
  fps: 30,
  strict_continuity: true,
  auto_duck_bgm: true,
  subtitle_style: {
    enabled: true,
    font_name: "BeVietnamPro-Bold.ttf",
    font_size: 58,
    text_color: "#FFFFFF",
    stroke_color: "#000000",
    stroke_width: 4,
    x_pct: 50,
    y_pct: 82,
    max_width_pct: 86,
  },
  track_muted: { v1: false, v2: false, t1: false, a1: false, a2: false },
  v1_clips: [],
  v2_clips: [],
  t1_items: [],
  a1_clips: [],
  a2_clips: [],
  flow_idea: "Dọn dẹp ngôi nhà bỏ hoang rêu phong",
  flow_generator: "manual",
  flow_execution_mode: "chained",
  flow_slots: [
    {
      id: "flow_s01",
      slot_index: 1,
      title_vi: "Cổng nhà rêu phong",
      slug_filename: "S01_cong_nha.mp4",
      voiceover_vi: "Mở đầu là cánh cổng rêu phong um tùm cỏ dại.",
      veo_prompt_en: "Wide shot of overgrown abandoned villa gate, 9:16, no text",
      flow_mode: "ingredients",
      camera_motion: "slow dolly in",
      anchor_ingredient_id: "",
      ingredient_tags: [],
      tts_duration_sec: 4.5,
      recommended_flow_seconds: 5,
      extend_needed: false,
      status: "missing",
      status_note: "",
      matched_files: [],
      selected_file: "",
      alternate_takes: [],
      matched_duration_sec: 0,
      end_frame_url: "",
      prev_end_frame_url: "",
    },
  ],
  v1_layout: [],
  total_duration: 4.5,
  last_task_id: "",
  preview_filename: "",
  created_at: 1,
  updated_at: 2,
};

describe("ProjectHubPage & FlowNodeCanvas workflow", () => {
  it("lists projects with DNA metadata badges and opens Canvas on click", () => {
    const onOpenProject = vi.fn();
    render(
      <ProjectHubPage
        projects={[SAMPLE_PROJECT]}
        activeProjectId="proj_house"
        taskCounts={{ proj_house: 3 }}
        timelines={[]}
        ingredients={[]}
        generators={[]}
        backendInfo={null}
        onOpenProject={onOpenProject}
        onCreateProject={vi.fn()}
        onEditProject={vi.fn()}
      />,
    );

    expect(screen.getByText("Cải tạo Nhà Hoang")).toBeInTheDocument();
    expect(screen.getByText("1080P")).toBeInTheDocument();
    expect(screen.getByText("~60s")).toBeInTheDocument();
    expect(screen.getByText("Nối End-Frame")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Mở Canvas/ }));
    expect(onOpenProject).toHaveBeenCalledWith("proj_house");
  });

  it("shows Copy Prompt + Upload file in manual/no-key mode, and Gen cảnh when API key is configured", () => {
    const commonProps = {
      timeline: SAMPLE_TIMELINE,
      project: SAMPLE_PROJECT,
      ingredients: [],
      backendInfo: null,
      executionMode: "chained" as const,
      rendering: false,
      onPatchSlots: vi.fn(async () => {}),
      onUploadSlotFile: vi.fn(async () => {}),
      onGenerateSlot: vi.fn(async () => {}),
      onCancelGeneration: vi.fn(async () => {}),
      onSwapTake: vi.fn(async () => {}),
      onOpenFullPreview: vi.fn(),
      onExportFinal: vi.fn(),
      onOpenNle: vi.fn(),
    };

    const { rerender } = render(
      <FlowNodeCanvas {...commonProps} generatorId="manual" generatorHasKey={false} />,
    );
    expect(screen.getAllByRole("button", { name: /Copy Prompt/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Upload file/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Gen cảnh/ })).not.toBeInTheDocument();

    rerender(<FlowNodeCanvas {...commonProps} generatorId="gemini_veo" generatorHasKey={true} />);
    expect(screen.getAllByRole("button", { name: /Gen cảnh/ }).length).toBeGreaterThan(0);
  });
});

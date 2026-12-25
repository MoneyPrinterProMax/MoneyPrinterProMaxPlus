import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type * as api from "../../../shared/api";
import { FlowSettingsSidebar } from "../FlowSettingsSidebar";
import { MusePromptDialog } from "../MusePromptDialog";

const BASE_PROJECT: api.StudioProject = {
  id: "proj_1",
  name: "Dr Cleaner",
  template_id: "silent_timelapse",
  description: "",
  visual_style_prompt: "",
  flow_instructions: "",
  pinned_ingredient_ids: ["ing_1"],
  default_video_generator: "muse2api_video",
  default_execution_mode: "parallel",
  default_params: { video_aspect: "9:16" },
  social_defaults: {
    youtube_privacy: "private",
    facebook_page_id: "",
    facebook_mode: "auto",
    default_hashtags: [],
  },
  created_at: 1,
  updated_at: 1,
};

const BASE_INGREDIENT: api.StudioIngredient = {
  id: "ing_1",
  project_id: "proj_1",
  scope: "project",
  name: "Hồ cá",
  tag: "ho_ca",
  kind: "location",
  anchor_prompt: "Stone pond",
  facts: [],
  voice_name: "",
  voice_rate: null,
  bgm_file: "",
  bgm_volume: null,
  local_material_files: [],
  reference_assets: [],
  quality_warnings: [],
  created_at: 1,
  updated_at: 1,
};

const BASE_GENERATORS: api.FlowGeneratorInfo[] = [
  {
    id: "manual",
    label: "Thủ công",
    requires_key: false,
    configured: true,
    supports_start_frame: true,
    settings_section: "",
    hint_vi: "",
  },
  {
    id: "muse2api_video",
    label: "muse.ai Video (Module)",
    requires_key: true,
    configured: true,
    supports_start_frame: true,
    settings_section: "modules",
    hint_vi: "",
  },
  {
    id: "muse2api_image",
    label: "muse.ai Image (Module)",
    requires_key: true,
    configured: true,
    supports_start_frame: true,
    settings_section: "modules",
    hint_vi: "",
  },
];

function makeTimeline(withMuseSession: boolean): api.TimelineSequence {
  return {
    id: "tl_1",
    project_id: "proj_1",
    name: withMuseSession ? "Dọn hồ cá rêu cổ" : "Video 1",
    aspect: "9:16",
    resolution: "1080p",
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
    flow_generator: "muse2api_video",
    flow_execution_mode: "parallel",
    flow_slots: withMuseSession
      ? [
          {
            id: "flow_s01",
            slot_index: 1,
            title_vi: "Cảnh 1",
            slug_filename: "S01_canh_1.mp4",
            voiceover_vi: "",
            veo_prompt_en: "Macro moss scrape on pond edge",
            flow_mode: "ingredients",
            camera_motion: "macro",
            anchor_ingredient_id: "ing_1",
            ingredient_tags: ["ho_ca"],
            tts_duration_sec: 0,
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
        ]
      : [],
    muse_script_session: withMuseSession
      ? {
          account_id: "acc_2",
          account_label: "acc-2",
          thread_url: "https://muse.ai/thread/thr_2",
          messages: [],
          turns: [
            {
              id: "mta_1",
              role: "assistant",
              text: "Đã chỉnh sửa kịch bản",
              video_title: "Dọn hồ cá rêu cổ",
              scene_count: 1,
              account_id: "acc_2",
              account_label: "acc-2",
              migrated_from_label: "acc-1",
              created_at: 100,
            },
          ],
          awaiting_review: true,
          auto_export_video: false,
        }
      : undefined,
    v1_layout: [],
    total_duration: 0,
    last_task_id: "",
    preview_filename: "",
    created_at: 1,
    updated_at: 1,
  };
}

describe("MusePromptDialog and Muse sidebar controls", () => {
  it("submits initial prompt with reviewFirst and autoExportVideo toggles", async () => {
    window.localStorage.clear();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <MusePromptDialog
        open
        timeline={null}
        ingredients={[BASE_INGREDIENT]}
        selectedIngredientIds={["ing_1"]}
        generators={BASE_GENERATORS}
        onClose={vi.fn()}
        onSubmitPrompt={onSubmit}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "+@ho_ca" }));
    const textarea = screen.getByRole("textbox", { name: "Yêu cầu kịch bản" });
    fireEvent.change(textarea, { target: { value: "Dọn hồ cá @ho_ca 8 cảnh" } });
    fireEvent.click(screen.getByRole("switch", { name: "Tự động xuất MP4" }));
    fireEvent.click(screen.getByRole("button", { name: "Viết kịch bản" }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        prompt: "Dọn hồ cá @ho_ca 8 cảnh",
        generator: "muse2api_video",
        executionMode: "parallel",
        sceneCount: 0,
        reviewFirst: true,
        autoExportVideo: true,
        ingredientIds: ["ing_1"],
      }),
    );
  });

  it("renders review mode with account migration badge, Gen lại, and Duyệt & Dựng cảnh", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onApprove = vi.fn().mockResolvedValue(undefined);
    render(
      <MusePromptDialog
        open
        timeline={makeTimeline(true)}
        ingredients={[BASE_INGREDIENT]}
        selectedIngredientIds={["ing_1"]}
        generators={BASE_GENERATORS}
        onClose={vi.fn()}
        onSubmitPrompt={onSubmit}
        onApproveAndGenerate={onApprove}
      />,
    );

    expect(screen.getByText("TK: acc-2")).toBeTruthy();
    expect(screen.getByText("Đã bê ngữ cảnh từ acc-1")).toBeTruthy();
    expect(screen.getByText("Macro moss scrape on pond edge")).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: "Tự động xuất MP4" }));
    fireEvent.click(screen.getByRole("button", { name: "Gen lại kịch bản" }));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: "",
          reviewFirst: true,
          autoExportVideo: true,
        }),
      ),
    );
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Duyệt & Dựng cảnh" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );

    fireEvent.click(screen.getByRole("button", { name: "Duyệt & Dựng cảnh" }));
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith({
        generator: "muse2api_video",
        executionMode: "parallel",
        autoExportVideo: true,
      }),
    );
  });

  it("shows Prompt Muse button and Tự động xuất MP4 switch in FlowSettingsSidebar only when Muse is active", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onOpenMuse = vi.fn();
    const onToggleAutoExport = vi.fn();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <FlowSettingsSidebar
          project={BASE_PROJECT}
          timeline={makeTimeline(false)}
          ingredients={[BASE_INGREDIENT]}
          selectedIngredientIds={["ing_1"]}
          backendInfo={null}
          generators={BASE_GENERATORS}
          generatorId="muse2api_video"
          generatorHasKey
          executionMode="parallel"
          autoExportVideo={false}
          onChangeAspect={vi.fn()}
          onChangeResolution={vi.fn()}
          onChangeGenerator={vi.fn()}
          onChangeExecutionMode={vi.fn()}
          onChangeAutoExportVideo={onToggleAutoExport}
          onOpenMusePrompt={onOpenMuse}
          onChangeIngredientIds={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Prompt Muse" }));
    expect(onOpenMuse).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("switch", { name: "Tự động xuất MP4" }));
    expect(onToggleAutoExport).toHaveBeenCalledWith(true);

    rerender(
      <QueryClientProvider client={qc}>
        <FlowSettingsSidebar
          project={BASE_PROJECT}
          timeline={makeTimeline(false)}
          ingredients={[BASE_INGREDIENT]}
          selectedIngredientIds={["ing_1"]}
          backendInfo={null}
          generators={BASE_GENERATORS}
          generatorId="gemini_veo"
          generatorHasKey
          executionMode="parallel"
          autoExportVideo={false}
          onChangeAspect={vi.fn()}
          onChangeResolution={vi.fn()}
          onChangeGenerator={vi.fn()}
          onChangeExecutionMode={vi.fn()}
          onChangeAutoExportVideo={onToggleAutoExport}
          onOpenMusePrompt={onOpenMuse}
          onChangeIngredientIds={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: "Prompt Muse" })).toBeNull();
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  StudioIngredient,
  StudioProject,
  TaskStatusRecord,
  TimelineSequence,
  TimelineSummary,
} from "../../../shared/api";
import * as api from "../../../shared/api";
import * as tauri from "../../../shared/tauri";
import { CanvasEditorPage } from "../../canvas/CanvasEditorPage";
import { FlowFullPreviewDialog } from "../../canvas/FlowFullPreviewDialog";
import { FlowNodeCanvas } from "../../canvas/FlowNodeCanvas";
import { FlowSettingsSidebar } from "../../canvas/FlowSettingsSidebar";
import {
  buildGoogleFlowInstructions,
  formatScenePromptWithIngredientRefs,
  slugifyIngredientRefName,
} from "../../canvas/flowInstructions";
import { ProjectDialog } from "../ProjectDialog";
import { ProjectHubPage } from "../ProjectHubPage";
import { ProjectVideosPage } from "../ProjectVideosPage";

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

const SAMPLE_INGREDIENT: StudioIngredient = {
  id: "ing_villa",
  tag: "nhahoang",
  name: "Biệt thự rêu phong",
  kind: "location",
  scope: "project",
  project_id: "proj_house",
  anchor_prompt: "Overgrown stone gate",
  facts: [],
  voice_name: "",
  voice_rate: null,
  bgm_file: "",
  bgm_volume: null,
  local_material_files: [],
  reference_assets: [],
  quality_warnings: [],
  created_at: 1,
  updated_at: 2,
};

const SAMPLE_TIMELINE: TimelineSequence = {
  id: "tl_flow_1",
  project_id: "proj_house",
  name: "Video 1",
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
  flow_ingredient_ids: ["ing_villa"],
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
      anchor_ingredient_id: "ing_villa",
      ingredient_tags: ["nhahoang"],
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

describe("3-Level Project -> Video List -> Flow Canvas workflow", () => {
  it("lists projects as compact 1-tap cards without internal config clutter", () => {
    const onOpenProject = vi.fn();
    render(
      <ProjectHubPage
        projects={[SAMPLE_PROJECT]}
        activeProjectId="proj_house"
        taskCounts={{ proj_house: 3 }}
        timelines={[]}
        onOpenProject={onOpenProject}
        onCreateProject={vi.fn()}
        onEditProject={vi.fn()}
      />,
    );

    expect(screen.getByText("Cải tạo Nhà Hoang")).toBeInTheDocument();
    expect(screen.getByText("9:16 · 1080P · ~60s · 0 video · 3 đã xuất")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Tìm dự án...")).not.toBeInTheDocument();
    expect(screen.queryByText(SAMPLE_PROJECT.description)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Mở dự án Cải tạo Nhà Hoang/ }));
    expect(onOpenProject).toHaveBeenCalledWith("proj_house");
  });

  it("renders ProjectVideosPage with status, progress, publish state, and Tạo video mới", async () => {
    const tlSummaries: TimelineSummary[] = [
      {
        id: "tl_done_1",
        project_id: "proj_house",
        name: "Video đã xuất",
        aspect: "9:16",
        resolution: "1080p",
        target_duration_sec: 60,
        v1_count: 4,
        a1_count: 4,
        flow_slots_count: 4,
        flow_matched_count: 4,
        total_duration: 32,
        strict_continuity: true,
        last_task_id: "task_done_1",
        exported_video_filename: "final-1.mp4",
        exported_thumbnail_filename: "thumbnail-1.jpg",
        exported_video_url: "/tasks/task_done_1/final-1.mp4",
        exported_thumbnail_url: "/tasks/task_done_1/thumbnail-1.jpg",
        created_at: 10,
        updated_at: 20,
      },
      {
        id: "tl_draft_2",
        project_id: "proj_house",
        name: "Video đang dựng",
        aspect: "9:16",
        resolution: "1080p",
        target_duration_sec: 60,
        v1_count: 0,
        a1_count: 0,
        flow_slots_count: 4,
        flow_matched_count: 2,
        total_duration: 18,
        strict_continuity: true,
        last_task_id: "",
        created_at: 11,
        updated_at: 15,
      },
    ];
    const tasks: TaskStatusRecord[] = [
      {
        task_id: "task_done_1",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_done_1/final-1.mp4"],
        cross_post_state: "complete",
        cross_post_results: [
          { platform: "youtube", success: true, url: "https://youtube.com/watch?v=abc" },
        ],
      },
      {
        task_id: "task_old_superseded",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_old_superseded/final-1.mp4"],
      },
    ];

    vi.spyOn(api, "fetchTimelines").mockResolvedValue({ timelines: tlSummaries });
    vi.spyOn(api, "fetchTasks").mockResolvedValue({
      tasks,
      total: 2,
      page: 1,
      page_size: 100,
    });
    vi.spyOn(api, "fetchTaskLinks").mockResolvedValue({
      links: {
        task_old_superseded: {
          task_id: "task_old_superseded",
          project_id: "proj_house",
          ingredient_ids: [],
          params_snapshot: {
            video_subject: "Bản xuất cũ bị thay thế",
            timeline_id: "tl_done_1",
          },
          created_at: 12,
        },
      },
    });
    const createSpy = vi
      .spyOn(api, "createTimeline")
      .mockResolvedValue({ timeline: { ...SAMPLE_TIMELINE, id: "tl_new_3", name: "Video 3" } });

    const onOpenTimeline = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const zipSpy = vi.spyOn(tauri, "downloadTaskExportZip").mockResolvedValue(undefined);
    const localBackend = {
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local" as const,
      isRemote: false,
    };

    render(
      <QueryClientProvider client={client}>
        <ProjectVideosPage
          serverId="local"
          project={SAMPLE_PROJECT}
          backendInfo={localBackend}
          onBackToProjects={vi.fn()}
          onOpenTimeline={onOpenTimeline}
          onEditProject={vi.fn()}
          onOpenSocialSettings={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const thumbImg = await screen.findByAltText("Video đã xuất");
    expect(thumbImg).toHaveAttribute(
      "src",
      "http://127.0.0.1:23262/tasks/task_done_1/thumbnail-1.jpg",
    );
    fireEvent.click(screen.getByRole("button", { name: "Tải xuống" }));
    await waitFor(() => {
      expect(zipSpy).toHaveBeenCalledWith("task_done_1", "Video đã xuất", localBackend);
    });

    await waitFor(() => {
      expect(screen.getByText("Video đã xuất")).toBeInTheDocument();
    });
    expect(screen.queryByText("Bản xuất cũ bị thay thế")).not.toBeInTheDocument();
    expect(screen.getByText("Video đang dựng")).toBeInTheDocument();
    expect(screen.queryByText("100%")).not.toBeInTheDocument();
    expect(screen.getAllByText("Đã đăng").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Đang dựng")).toBeInTheDocument();

    const createButtons = screen.getAllByRole("button", { name: /Tạo video mới/ });
    const firstCreateBtn = createButtons[0];
    expect(firstCreateBtn).toBeDefined();
    if (firstCreateBtn) fireEvent.click(firstCreateBtn);
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith({
        project_id: "proj_house",
        name: "Video 3",
      });
    });
    expect(onOpenTimeline).toHaveBeenCalledWith("tl_new_3");

    vi.restoreAllMocks();
  });

  it("renders unified FlowSettingsSidebar without Đạo diễn AI and aligns FlowNodeCanvas scene wires", () => {
    const onChangeIngredients = vi.fn();
    const secondSlot = {
      ...(SAMPLE_TIMELINE.flow_slots?.[0] as NonNullable<TimelineSequence["flow_slots"]>[0]),
      id: "flow_s02",
      slot_index: 2,
      title_vi: "Cảnh 2",
      flow_mode: "frame_relay" as const,
    };
    const twoSlotTimeline: TimelineSequence = {
      ...SAMPLE_TIMELINE,
      flow_slots: [
        SAMPLE_TIMELINE.flow_slots?.[0] as NonNullable<TimelineSequence["flow_slots"]>[0],
        secondSlot,
      ],
    };

    const { container } = render(
      <div>
        <FlowSettingsSidebar
          project={SAMPLE_PROJECT}
          timeline={twoSlotTimeline}
          ingredients={[SAMPLE_INGREDIENT]}
          selectedIngredientIds={[]}
          backendInfo={null}
          generatorId="manual"
          generatorHasKey={false}
          executionMode="chained"
          publishStatusLabel="Đã hẹn 17/12 23:30"
          publishStatusVariant="success"
          onChangeAspect={vi.fn()}
          onChangeResolution={vi.fn()}
          onChangeGenerator={vi.fn()}
          onChangeExecutionMode={vi.fn()}
          onChangeIngredientIds={onChangeIngredients}
          onOpenIngredients={vi.fn()}
        />
        <FlowNodeCanvas
          timeline={twoSlotTimeline}
          project={SAMPLE_PROJECT}
          ingredients={[SAMPLE_INGREDIENT]}
          selectedIngredientIds={["ing_villa"]}
          backendInfo={null}
          generatorId="manual"
          generatorHasKey={false}
          executionMode="chained"
          onPatchSlots={vi.fn(async () => {})}
          onUploadSlotFile={vi.fn(async () => {})}
          onGenerateSlot={vi.fn(async () => {})}
          onCancelGeneration={vi.fn(async () => {})}
          onSwapTake={vi.fn(async () => {})}
        />
      </div>,
    );

    expect(screen.queryByText(/Đạo diễn AI/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sinh sơ đồ cảnh/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Đầu vào")).not.toBeInTheDocument();
    expect(screen.queryByText("Xuất bản")).not.toBeInTheDocument();
    expect(screen.getByText("Cài đặt video")).toBeInTheDocument();
    expect(screen.getByText("Đã hẹn 17/12 23:30")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Tỷ lệ khung hình")).toHaveLength(1);
    expect(screen.getAllByLabelText("Độ phân giải video")).toHaveLength(1);
    expect(screen.getAllByLabelText("Nguồn sinh video")).toHaveLength(1);
    expect(screen.getAllByLabelText("Chế độ chạy")).toHaveLength(1);

    // Open "+ Nguyên liệu" picker in FlowSettingsSidebar and toggle @nhahoang
    const pickerBtns = screen.getAllByRole("button", { name: /Nguyên liệu/ });
    const firstPicker = pickerBtns[0];
    expect(firstPicker).toBeDefined();
    if (firstPicker) fireEvent.click(firstPicker);
    fireEvent.click(screen.getByRole("option", { name: /@nhahoang/ }));
    expect(onChangeIngredients).toHaveBeenCalledWith(["ing_villa"]);

    // Verify S01 starts at x=32, y=36 and wire connects S01 (32+284=316, y=60) -> S02 (388, y=60)
    const s01Node = container.querySelector('article[data-slot-index="1"]') as HTMLElement;
    expect(s01Node?.style.left).toBe("32px");
    expect(s01Node?.style.top).toBe("36px");
    const wirePaths = Array.from(container.querySelectorAll('[data-testid="flow-wires-svg"] path'));
    expect(wirePaths.length).toBe(1);
    expect(wirePaths[0]?.getAttribute("d")).toMatch(/^M 316 60 C .* 388 60$/);

    expect(screen.getAllByRole("button", { name: /Copy Prompt/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Upload file/).length).toBeGreaterThan(0);

    // Keyboard-focusable sr-only file input (not display:none hidden)
    const uploadInput = container.querySelector('input[type="file"][aria-label="Tải tệp cho S01"]');
    expect(uploadInput?.className).toContain("sr-only");
    expect(uploadInput?.className).not.toContain("hidden");

    // 2-step delete confirmation in Scene Inspector
    const editButtons = screen.getAllByRole("button", { name: /Chỉnh sửa S01/ });
    const editBtn = editButtons[0];
    if (editBtn) fireEvent.click(editBtn);
    const firstDeleteBtn = screen.getByRole("button", { name: "Xóa" });
    fireEvent.click(firstDeleteBtn);
    expect(screen.getByRole("button", { name: "Xác nhận xóa" })).toBeInTheDocument();
  });

  it("opens ingredient creation directly when empty and from picker footer when populated", () => {
    const onCreateEmpty = vi.fn();
    const { unmount } = render(
      <FlowSettingsSidebar
        project={SAMPLE_PROJECT}
        timeline={SAMPLE_TIMELINE}
        ingredients={[]}
        selectedIngredientIds={[]}
        backendInfo={null}
        generatorId="manual"
        generatorHasKey={false}
        executionMode="chained"
        onChangeAspect={vi.fn()}
        onChangeResolution={vi.fn()}
        onChangeGenerator={vi.fn()}
        onChangeExecutionMode={vi.fn()}
        onChangeIngredientIds={vi.fn()}
        onCreateIngredient={onCreateEmpty}
        onOpenIngredients={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Nguyên liệu/ }));
    expect(onCreateEmpty).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Chọn nguyên liệu" })).not.toBeInTheDocument();
    unmount();

    const onCreatePopulated = vi.fn();
    render(
      <FlowSettingsSidebar
        project={SAMPLE_PROJECT}
        timeline={SAMPLE_TIMELINE}
        ingredients={[SAMPLE_INGREDIENT]}
        selectedIngredientIds={[]}
        backendInfo={null}
        generatorId="manual"
        generatorHasKey={false}
        executionMode="chained"
        onChangeAspect={vi.fn()}
        onChangeResolution={vi.fn()}
        onChangeGenerator={vi.fn()}
        onChangeExecutionMode={vi.fn()}
        onChangeIngredientIds={vi.fn()}
        onCreateIngredient={onCreatePopulated}
        onOpenIngredients={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Nguyên liệu/ }));
    expect(screen.getByRole("option", { name: /@nhahoang/ })).toBeInTheDocument();
    const addBtn = screen.getByRole("button", { name: /Thêm nguyên liệu mới/ });
    expect(addBtn).toBeInTheDocument();
    fireEvent.click(addBtn);
    expect(onCreatePopulated).toHaveBeenCalledTimes(1);
  });

  it("renames a video inline from ProjectVideosPage and cancels cleanly on Escape", async () => {
    const tlSummaries: TimelineSummary[] = [
      {
        id: "tl_draft_2",
        project_id: "proj_house",
        name: "Video đang dựng",
        aspect: "9:16",
        resolution: "1080p",
        target_duration_sec: 40,
        v1_count: 0,
        a1_count: 0,
        flow_slots_count: 8,
        flow_matched_count: 0,
        total_duration: 0,
        strict_continuity: true,
        last_task_id: "",
        created_at: 11,
        updated_at: 15,
      },
    ];

    vi.spyOn(api, "fetchTimelines").mockResolvedValue({ timelines: tlSummaries });
    vi.spyOn(api, "fetchTasks").mockResolvedValue({
      tasks: [],
      total: 0,
      page: 1,
      page_size: 100,
    });
    vi.spyOn(api, "fetchTaskLinks").mockResolvedValue({ links: {} });
    const patchSpy = vi.spyOn(api, "patchTimeline").mockResolvedValue({
      timeline: { ...SAMPLE_TIMELINE, id: "tl_draft_2", name: "Tập 2 - Dọn Sân Sau" },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ProjectVideosPage
          serverId="local"
          project={SAMPLE_PROJECT}
          backendInfo={null}
          onBackToProjects={vi.fn()}
          onOpenTimeline={vi.fn()}
          onEditProject={vi.fn()}
          onOpenSocialSettings={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Video đang dựng")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Đổi tên Video đang dựng" }));
    const firstInput = screen.getByRole("textbox", { name: "Tên video" });
    fireEvent.keyDown(firstInput, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Tên video" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Đổi tên Video đang dựng" }));
    const input = screen.getByRole("textbox", { name: "Tên video" });
    fireEvent.change(input, { target: { value: "  Tập 2 - Dọn Sân Sau  " } });
    fireEvent.click(screen.getByRole("button", { name: "Lưu tên video" }));

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith("tl_draft_2", { name: "Tập 2 - Dọn Sân Sau" });
    });

    vi.restoreAllMocks();
  });

  it("compiles Google Flow instructions and copies exact @tag names cleanly", async () => {
    expect(slugifyIngredientRefName("Nhà Hoang Đa Góc!")).toBe("nha_hoang_da_goc");

    const projectWithInst: StudioProject = {
      ...SAMPLE_PROJECT,
      flow_instructions: "Keep locked eye-level camera, zero subtitles.",
    };
    const instructionsText = buildGoogleFlowInstructions({
      project: projectWithInst,
      ingredients: [SAMPLE_INGREDIENT],
      selectedIds: ["ing_villa"],
      aspect: "9:16",
      resolution: "1080p",
    });
    expect(instructionsText).toContain("[PROJECT FORMAT]");
    expect(instructionsText).toContain("Keep locked eye-level camera, zero subtitles.");
    expect(instructionsText).toContain("@nhahoang (Flow Ingredient name: nhahoang");

    expect(
      formatScenePromptWithIngredientRefs({
        veo_prompt_en: "Wide shot of @nhahoang under overcast light",
        voiceover_vi: "Lời thoại",
        ingredient_tags: ["nhahoang", "tho_don"],
      }),
    ).toBe("Using @tho_don: Wide shot of @nhahoang under overcast light");

    expect(
      formatScenePromptWithIngredientRefs({
        veo_prompt_en: "Wide shot of @nhahoang under overcast light",
        voiceover_vi: "Lời thoại",
        ingredient_tags: ["nhahoang"],
      }),
    ).toBe("Wide shot of @nhahoang under overcast light");

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(
      <FlowSettingsSidebar
        project={projectWithInst}
        timeline={SAMPLE_TIMELINE}
        ingredients={[SAMPLE_INGREDIENT]}
        selectedIngredientIds={["ing_villa"]}
        backendInfo={null}
        generatorId="manual"
        generatorHasKey={false}
        executionMode="chained"
        onChangeAspect={vi.fn()}
        onChangeResolution={vi.fn()}
        onChangeGenerator={vi.fn()}
        onChangeExecutionMode={vi.fn()}
        onChangeIngredientIds={vi.fn()}
        onOpenIngredients={vi.fn()}
      />,
    );

    const copyInstBtn = screen.getByRole("button", { name: /Copy Instructions/ });
    expect(copyInstBtn).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Xem Instructions" })).toBeInTheDocument();

    fireEvent.click(copyInstBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("[PROJECT FORMAT]"));
    });

    const chipBtns = screen.getAllByRole("button", { name: "Chép tên nhahoang" });
    const firstChipBtn = chipBtns[0];
    expect(firstChipBtn).toBeDefined();
    if (firstChipBtn) fireEvent.click(firstChipBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("nhahoang");
    });

    vi.restoreAllMocks();
  });

  it("renders per-slot upload byte progress and post-upload sync label", () => {
    const baseProps = {
      timeline: SAMPLE_TIMELINE,
      project: SAMPLE_PROJECT,
      ingredients: [SAMPLE_INGREDIENT],
      selectedIngredientIds: ["ing_villa"],
      backendInfo: null,
      generatorId: "manual" as const,
      generatorHasKey: false,
      executionMode: "chained" as const,
      onPatchSlots: vi.fn(async () => {}),
      onUploadSlotFile: vi.fn(async () => {}),
      onGenerateSlot: vi.fn(async () => {}),
      onCancelGeneration: vi.fn(async () => {}),
      onSwapTake: vi.fn(async () => {}),
    };

    const { rerender } = render(<FlowNodeCanvas {...baseProps} slotUploadProgress={{ 1: 45 }} />);
    expect(screen.getAllByText("Tải 45%").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Đang tải video 45%").length).toBeGreaterThanOrEqual(1);
    expect(document.querySelectorAll("#flow-upload-s1")).toHaveLength(0);

    rerender(<FlowNodeCanvas {...baseProps} slotUploadProgress={{ 1: 100 }} />);
    expect(screen.getAllByText("Đang khớp…").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Đang trích khung & đồng bộ…").length).toBeGreaterThanOrEqual(1);
  });

  it("displays target_speed badge, keyframe pair downloads, and saves speed/keyframe fields", async () => {
    const firstSlot = SAMPLE_TIMELINE.flow_slots?.[0];
    if (!firstSlot) throw new Error("Missing sample slot");
    const pondIng: StudioIngredient = {
      ...SAMPLE_INGREDIENT,
      reference_assets: [
        {
          id: "asset_k1",
          filename: "K1_ban.png",
          thumb_filename: "K1_ban.png",
          stage_label: "K1 Hiện trạng",
          media_url: "/api/studio/ingredients/ing_villa/assets/asset_k1",
          thumb_url: "/api/studio/ingredients/ing_villa/assets/asset_k1",
          width: 756,
          height: 1344,
          is_primary: true,
          warnings: [],
        },
        {
          id: "asset_k2",
          filename: "K2_sach.png",
          thumb_filename: "K2_sach.png",
          stage_label: "K2 Sạch bóng",
          media_url: "/api/studio/ingredients/ing_villa/assets/asset_k2",
          thumb_url: "/api/studio/ingredients/ing_villa/assets/asset_k2",
          width: 756,
          height: 1344,
          is_primary: false,
          warnings: [],
        },
      ],
    };
    const speedTimeline: TimelineSequence = {
      ...SAMPLE_TIMELINE,
      flow_slots: [
        {
          ...firstSlot,
          voiceover_vi: "",
          target_speed: 1.6,
          start_asset_id: "asset_k1",
          end_asset_id: "asset_k2",
        },
      ],
    };
    const onPatchSlots = vi.fn(async () => {});

    render(
      <FlowNodeCanvas
        timeline={speedTimeline}
        project={SAMPLE_PROJECT}
        ingredients={[pondIng]}
        selectedIngredientIds={["ing_villa"]}
        backendInfo={null}
        generatorId="manual"
        generatorHasKey={false}
        executionMode="parallel"
        onPatchSlots={onPatchSlots}
        onUploadSlotFile={vi.fn(async () => {})}
        onGenerateSlot={vi.fn(async () => {})}
        onCancelGeneration={vi.fn(async () => {})}
        onSwapTake={vi.fn(async () => {})}
      />,
    );

    expect(screen.getAllByText("1.6x").length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getAllByRole("button", { name: "Tải khung đầu 0% S01" }).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      screen.getAllByRole("button", { name: "Tải khung cuối 100% S01" }).length,
    ).toBeGreaterThanOrEqual(1);

    const editBtns = screen.getAllByRole("button", { name: "Chỉnh sửa S01" });
    const firstEditBtn = editBtns[0];
    expect(firstEditBtn).toBeDefined();
    if (firstEditBtn) fireEvent.click(firstEditBtn);

    const speedInput = screen.getByLabelText("Tốc độ phát") as HTMLInputElement;
    expect(speedInput.value).toBe("1.6");
    fireEvent.change(speedInput, { target: { value: "1.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Lưu cảnh" }));

    await waitFor(() => {
      expect(onPatchSlots).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            slot_index: 1,
            target_speed: 1.5,
            start_asset_id: "asset_k1",
            end_asset_id: "asset_k2",
          }),
        ]),
      );
    });
  });

  it("switches timeline resolution from CanvasEditorPage dropdown and persists via patchTimeline", async () => {
    const tlSummary: TimelineSummary = {
      id: SAMPLE_TIMELINE.id,
      project_id: SAMPLE_PROJECT.id,
      name: SAMPLE_TIMELINE.name,
      aspect: "9:16",
      resolution: "1080p",
      target_duration_sec: 60,
      v1_count: 0,
      a1_count: 0,
      flow_slots_count: 1,
      flow_matched_count: 0,
      total_duration: 4.5,
      strict_continuity: true,
      last_task_id: "",
      created_at: 1,
      updated_at: 2,
    };

    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchTimelines").mockResolvedValue({ timelines: [tlSummary] });
    vi.spyOn(api, "fetchTimeline").mockResolvedValue({ timeline: SAMPLE_TIMELINE });
    const patchSpy = vi.spyOn(api, "patchTimeline").mockResolvedValue({
      timeline: { ...SAMPLE_TIMELINE, resolution: "720p", updated_at: 10 },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasEditorPage
          serverId="local"
          activeProject={SAMPLE_PROJECT}
          ingredients={[SAMPLE_INGREDIENT]}
          requestedTimelineId={SAMPLE_TIMELINE.id}
        />
      </QueryClientProvider>,
    );

    const resSelect = (await screen.findByLabelText("Độ phân giải video")) as HTMLSelectElement;
    expect(resSelect.value).toBe("1080p");

    fireEvent.change(resSelect, { target: { value: "720p" } });

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(SAMPLE_TIMELINE.id, { resolution: "720p" });
    });
    expect(screen.getAllByText(/720P/).length).toBeGreaterThanOrEqual(1);
    vi.restoreAllMocks();
  });

  it("polls and renders failed slot status automatically after starting Flow generation", async () => {
    const firstSlot = SAMPLE_TIMELINE.flow_slots?.[0];
    if (!firstSlot) throw new Error("Missing sample slot");
    const geminiTimeline: TimelineSequence = {
      ...SAMPLE_TIMELINE,
      flow_generator: "gemini_veo",
    };
    const tlSummary: TimelineSummary = {
      id: geminiTimeline.id,
      project_id: SAMPLE_PROJECT.id,
      name: geminiTimeline.name,
      aspect: "9:16",
      resolution: "1080p",
      target_duration_sec: 60,
      v1_count: 0,
      a1_count: 0,
      flow_slots_count: 1,
      flow_matched_count: 0,
      total_duration: 4.5,
      strict_continuity: true,
      last_task_id: "",
      created_at: 1,
      updated_at: 2,
    };

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
        serverId: "local",
        baseUrl: "http://127.0.0.1:23262",
        token: "",
        mode: "local",
        isRemote: false,
      });
      vi.spyOn(api, "fetchTimelines").mockResolvedValue({ timelines: [tlSummary] });
      const fetchTlSpy = vi
        .spyOn(api, "fetchTimeline")
        .mockResolvedValueOnce({ timeline: geminiTimeline })
        .mockResolvedValue({
          timeline: {
            ...geminiTimeline,
            updated_at: 25,
            flow_slots: [
              {
                ...firstSlot,
                status: "failed",
                status_note: "Omni model quota reached",
              },
            ],
          },
        });
      vi.spyOn(api, "startFlowGeneration").mockResolvedValue({
        timeline: {
          ...geminiTimeline,
          updated_at: 20,
          flow_slots: [{ ...firstSlot, status: "generating", status_note: "Đang chạy..." }],
        },
        started_slots: [1],
        generator: "gemini_veo",
        execution_mode: "parallel",
      });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <CanvasEditorPage
            serverId="local"
            activeProject={{ ...SAMPLE_PROJECT, default_video_generator: "gemini_veo" }}
            ingredients={[SAMPLE_INGREDIENT]}
            generators={[
              {
                id: "gemini_veo",
                label: "Gemini Video (Omni / Veo)",
                requires_key: true,
                configured: true,
                supports_start_frame: true,
                settings_section: "llm",
                hint_vi: "Omni 1.2 Flash",
              },
            ]}
            requestedTimelineId={geminiTimeline.id}
          />
        </QueryClientProvider>,
      );

      const runBtn = await screen.findByRole("button", { name: "Chạy Flow" });
      fireEvent.click(runBtn);

      await waitFor(() => {
        expect(screen.getAllByText("Đang chạy...").length).toBeGreaterThanOrEqual(1);
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });

      await waitFor(() => {
        expect(fetchTlSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(screen.getAllByText("Omni model quota reached").length).toBeGreaterThanOrEqual(1);
      });
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("populates 16s chained Reels defaults when selecting KOL AI Shopee 9:16 in ProjectDialog", async () => {
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: false,
        client_id: "",
        has_client_secret: false,
        channel_id: "",
        channel_title: "",
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: false,
        app_id: "",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [],
      },
    });
    const createSpy = vi.spyOn(api, "createProject").mockResolvedValue({
      project: { ...SAMPLE_PROJECT, id: "proj_shopee", template_id: "shopee_ai_kol" },
      active_project_id: "proj_shopee",
      projects: [],
      templates: [],
      task_counts: {},
    });

    const templates: api.ProjectTemplate[] = [
      {
        template_id: "koc_review",
        name: "KOC Review 9:16",
        description: "Review chung",
        visual_style_prompt: "KOC style",
        default_params: { video_aspect: "9:16" },
      },
      {
        template_id: "shopee_ai_kol",
        name: "KOL AI Shopee 9:16",
        description: "Hybrid 4 cảnh thay đồ KOL AI",
        target_duration_sec: 16,
        social_defaults: { youtube_privacy: "private", facebook_mode: "reels" },
        visual_style_prompt: "Fashion KOL daylight mirror",
        flow_instructions: "HYBRID 4-SCENE STRUCTURE (~16s)",
        default_params: { video_aspect: "9:16", subtitle_y_pct: 72 },
      },
    ];

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          open={true}
          mode="create"
          project={null}
          templates={templates}
          canDelete={false}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /KOL AI Shopee 9:16/ }));
    fireEvent.change(screen.getByLabelText(/Tên dự án/), {
      target: { value: "Thời trang Chubby Shopee" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Dự án mới" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Thời trang Chubby Shopee",
          template_id: "shopee_ai_kol",
          target_duration_sec: 16,
          default_execution_mode: "chained",
          flow_instructions: "HYBRID 4-SCENE STRUCTURE (~16s)",
          social_defaults: expect.objectContaining({ facebook_mode: "reels" }),
        }),
      );
    });

    vi.restoreAllMocks();
  });

  it("assigns project-level YouTube channel and Facebook Fanpage in ProjectDialog", async () => {
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Kênh YT 1",
        channels: [
          { id: "ch1", title: "Kênh YT 1" },
          { id: "ch2", title: "Kênh YT 2" },
        ],
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app1",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [
          { id: "pg1", name: "Fanpage 1" },
          { id: "pg2", name: "Fanpage 2" },
        ],
      },
    });
    const patchSpy = vi.spyOn(api, "patchProject").mockResolvedValue({
      project: SAMPLE_PROJECT,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ProjectDialog
          open={true}
          mode="edit"
          project={SAMPLE_PROJECT}
          templates={[]}
          canDelete={false}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const ytCombo = await screen.findByRole("combobox", { name: "Kênh YouTube" });
    fireEvent.click(ytCombo);
    fireEvent.click(await screen.findByRole("option", { name: "Kênh YT 2" }));

    const fbCombo = screen.getByRole("combobox", { name: "Fanpage nhận bài" });
    fireEvent.click(fbCombo);
    fireEvent.click(await screen.findByRole("option", { name: "Fanpage 2" }));

    fireEvent.click(screen.getByRole("button", { name: "Lưu dự án" }));
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        SAMPLE_PROJECT.id,
        expect.objectContaining({
          social_defaults: expect.objectContaining({
            youtube_channel_id: "ch2",
            facebook_page_id: "pg2",
          }),
        }),
      );
    });

    vi.restoreAllMocks();
  });

  it("opens CanvasEditorPage in Node mode by default even for manual flow_generator", async () => {
    const manualSummary: TimelineSummary = {
      id: SAMPLE_TIMELINE.id,
      project_id: SAMPLE_PROJECT.id,
      name: SAMPLE_TIMELINE.name,
      aspect: "9:16",
      resolution: "1080p",
      target_duration_sec: 60,
      v1_count: 0,
      a1_count: 0,
      flow_slots_count: 1,
      flow_matched_count: 0,
      total_duration: 4.5,
      strict_continuity: true,
      last_task_id: "",
      created_at: 1,
      updated_at: 2,
    };

    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchTimelines").mockResolvedValue({ timelines: [manualSummary] });
    vi.spyOn(api, "fetchTimeline").mockResolvedValue({
      timeline: { ...SAMPLE_TIMELINE, flow_generator: "manual" },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasEditorPage
          serverId="local"
          activeProject={SAMPLE_PROJECT}
          ingredients={[SAMPLE_INGREDIENT]}
          requestedTimelineId={SAMPLE_TIMELINE.id}
        />
      </QueryClientProvider>,
    );

    const canvasRegion = await screen.findByLabelText("Sơ đồ phân cảnh");
    expect(canvasRegion).toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "Chế độ dựng phim" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it("matches Scene Node media aspect ratio without cropping and scales row spacing", () => {
    const baseSlot = SAMPLE_TIMELINE.flow_slots?.[0];
    if (!baseSlot) throw new Error("Missing sample slot");
    const fourSlots = [1, 2, 3, 4].map((idx) => ({
      ...baseSlot,
      id: `flow_s0${idx}`,
      slot_index: idx,
      title_vi: `Cảnh ${idx}`,
      status: "matched" as const,
      selected_file: `S0${idx}.mp4`,
      video_url: `/api/studio/timelines/media/tl_flow_1/inbox/S0${idx}.mp4`,
      matched_duration_sec: 5,
    }));
    const localBackend = {
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local" as const,
      isRemote: false,
    };

    const commonProps = {
      project: SAMPLE_PROJECT,
      ingredients: [SAMPLE_INGREDIENT],
      selectedIngredientIds: ["ing_villa"],
      backendInfo: localBackend,
      generatorId: "manual" as const,
      generatorHasKey: false,
      executionMode: "chained" as const,
      onPatchSlots: vi.fn(async () => {}),
      onUploadSlotFile: vi.fn(async () => {}),
      onGenerateSlot: vi.fn(async () => {}),
      onCancelGeneration: vi.fn(async () => {}),
      onSwapTake: vi.fn(async () => {}),
    };

    const { container, rerender } = render(
      <FlowNodeCanvas
        {...commonProps}
        timeline={{ ...SAMPLE_TIMELINE, aspect: "9:16", flow_slots: fourSlots }}
      />,
    );

    const portraitFrames = container.querySelectorAll('[data-media-aspect="9:16"]');
    expect(portraitFrames.length).toBeGreaterThanOrEqual(1);
    expect(portraitFrames[0]?.className).toContain("aspect-[9/16]");
    const portraitVideo = portraitFrames[0]?.querySelector("video");
    expect(portraitVideo?.className).toContain("object-contain");
    expect(portraitVideo).toHaveAttribute("preload", "metadata");
    const s04Portrait = container.querySelector('article[data-slot-index="4"]') as HTMLElement;
    expect(s04Portrait?.style.top).toBe("556px");

    // Matched-video nodes always show attached @tag chips with detach & attach controls.
    expect(screen.getAllByText("@nhahoang").length).toBeGreaterThanOrEqual(2);
    const removeTagBtns = screen.getAllByRole("button", { name: "Bỏ @nhahoang khỏi S01" });
    expect(removeTagBtns[0]).toBeDefined();
    if (removeTagBtns[0]) fireEvent.click(removeTagBtns[0]);
    expect(commonProps.onPatchSlots).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          slot_index: 1,
          ingredient_tags: [],
          anchor_ingredient_id: "",
        }),
      ]),
    );
    const attachBtns = screen.getAllByRole("button", { name: "Gắn nguyên liệu S01" });
    expect(attachBtns[0]).toBeDefined();
    if (attachBtns[0]) fireEvent.click(attachBtns[0]);
    expect(screen.getByLabelText("Chi tiết cảnh S01")).toBeInTheDocument();

    rerender(
      <FlowNodeCanvas
        {...commonProps}
        timeline={{ ...SAMPLE_TIMELINE, aspect: "16:9", flow_slots: fourSlots }}
      />,
    );

    const landscapeFrames = container.querySelectorAll('[data-media-aspect="16:9"]');
    expect(landscapeFrames.length).toBeGreaterThanOrEqual(1);
    expect(landscapeFrames[0]?.className).toContain("aspect-video");
    const landscapeVideo = landscapeFrames[0]?.querySelector("video");
    expect(landscapeVideo?.className).toContain("object-contain");
    const s04Landscape = container.querySelector('article[data-slot-index="4"]') as HTMLElement;
    expect(s04Landscape?.style.top).toBe("406px");

    // Legacy root-offset coordinates (348 + col * 376) auto-shift left to x=32.
    const legacySlots = fourSlots.map((slot, idx) => ({
      ...slot,
      node_x: 348 + (idx % 3) * 376,
      node_y: 44 + Math.floor(idx / 3) * 520,
    }));
    rerender(
      <FlowNodeCanvas
        {...commonProps}
        timeline={{ ...SAMPLE_TIMELINE, aspect: "9:16", flow_slots: legacySlots }}
      />,
    );
    const shiftedS01 = container.querySelector('article[data-slot-index="1"]') as HTMLElement;
    expect(shiftedS01?.style.left).toBe("32px");
    expect(shiftedS01?.style.top).toBe("36px");

    const onPreviewThumbnail = vi.fn();
    const onUploadThumbnail = vi.fn();
    rerender(
      <FlowSettingsSidebar
        project={SAMPLE_PROJECT}
        timeline={{ ...SAMPLE_TIMELINE, aspect: "9:16", flow_slots: fourSlots }}
        ingredients={[SAMPLE_INGREDIENT]}
        selectedIngredientIds={["ing_villa"]}
        backendInfo={localBackend}
        generatorId="manual"
        generatorHasKey={false}
        executionMode="chained"
        thumbnailSrc="https://example.test/thumb.jpg"
        onChangeAspect={vi.fn()}
        onChangeResolution={vi.fn()}
        onChangeGenerator={vi.fn()}
        onChangeExecutionMode={vi.fn()}
        onChangeIngredientIds={vi.fn()}
        onPreviewThumbnail={onPreviewThumbnail}
        onUploadThumbnail={onUploadThumbnail}
      />,
    );
    expect(screen.getByRole("button", { name: "Đổi ảnh" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Xem ảnh bìa" }));
    expect(onPreviewThumbnail).toHaveBeenCalledWith("https://example.test/thumb.jpg");
  });

  it("exposes single settings controls in CanvasEditorPage sidebar, collapses cleanly, and opens Publish dialog", async () => {
    const exportedTimeline: TimelineSequence = {
      ...SAMPLE_TIMELINE,
      last_task_id: "task_pub_ready",
      exported_video_url: "/tasks/task_pub_ready/final-1.mp4",
    };
    const tlSummary: TimelineSummary = {
      id: exportedTimeline.id,
      project_id: SAMPLE_PROJECT.id,
      name: exportedTimeline.name,
      aspect: "9:16",
      resolution: "1080p",
      target_duration_sec: 60,
      v1_count: 1,
      a1_count: 0,
      flow_slots_count: 1,
      flow_matched_count: 1,
      total_duration: 4.5,
      strict_continuity: true,
      last_task_id: "task_pub_ready",
      exported_video_url: "/tasks/task_pub_ready/final-1.mp4",
      created_at: 1,
      updated_at: 2,
    };

    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchTimelines").mockResolvedValue({ timelines: [tlSummary] });
    vi.spyOn(api, "fetchTimeline").mockResolvedValue({ timeline: exportedTimeline });
    vi.spyOn(api, "fetchTaskLinks").mockResolvedValue({
      links: {
        task_pub_ready: {
          task_id: "task_pub_ready",
          project_id: SAMPLE_PROJECT.id,
          ingredient_ids: [],
          params_snapshot: { video_aspect: "9:16", video_subject: "Video 1" },
          publish_draft: {
            platforms: ["youtube"],
            title: "Draft Ep 1",
            description: "Desc",
            tags: ["shorts"],
            youtube_privacy: "private",
            youtube_made_for_kids: false,
            facebook_page_id: "",
            facebook_mode: "reels",
            video_file: "/tasks/task_pub_ready/final-1.mp4",
            staged_by: "mcp",
            staged_at: 1,
            scheduled_at: "2027-03-01T16:30:00Z",
          },
          created_at: 1,
        },
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_pub_ready",
      task: {
        task_id: "task_pub_ready",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_pub_ready/final-1.mp4"],
      },
      task_dir: "/tasks/task_pub_ready",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: false,
        client_id: "",
        has_client_secret: false,
        channel_id: "",
        channel_title: "",
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: false,
        app_id: "",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [],
      },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasEditorPage
          serverId="local"
          activeProject={SAMPLE_PROJECT}
          ingredients={[SAMPLE_INGREDIENT]}
          requestedTimelineId={exportedTimeline.id}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Cài đặt video")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Tỷ lệ khung hình")).toHaveLength(1);
    expect(screen.getAllByLabelText("Độ phân giải video")).toHaveLength(1);
    expect(screen.getAllByLabelText("Nguồn sinh video")).toHaveLength(1);
    expect(screen.getAllByLabelText("Chế độ chạy")).toHaveLength(1);
    expect(screen.getAllByText("Nạp loạt clip")).toHaveLength(1);

    const reviewBtn = await screen.findByRole("button", { name: "Duyệt đăng" });
    const toggleBtn = screen.getByRole("button", { name: "Ẩn/hiện cài đặt video" });
    const sidebar = screen.getByRole("complementary", { name: "Cài đặt video" });
    expect(toggleBtn).toHaveAttribute("aria-pressed", "true");
    expect(sidebar).toHaveClass("md:flex");

    fireEvent.click(screen.getByRole("button", { name: "Thu gọn cài đặt video" }));
    expect(toggleBtn).toHaveAttribute("aria-pressed", "false");
    expect(sidebar).toHaveClass("hidden", "md:hidden");

    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-pressed", "true");
    expect(sidebar).toHaveClass("md:flex");

    fireEvent.click(reviewBtn);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it("resumes FlowFullPreviewDialog without resetting video currentTime on pause/play", () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const tl: TimelineSequence = {
      ...SAMPLE_TIMELINE,
      flow_slots: [
        {
          id: "slot_1",
          slot_index: 1,
          slug_filename: "S01_scene_1.mp4",
          title_vi: "Cảnh 1",
          voiceover_vi: "",
          veo_prompt_en: "Wide shot",
          recommended_flow_seconds: 5,
          extend_needed: false,
          matched_duration_sec: 5,
          tts_duration_sec: 0,
          flow_mode: "ingredients",
          camera_motion: "static",
          anchor_ingredient_id: "",
          ingredient_tags: [],
          status: "matched",
          status_note: "",
          matched_files: ["S01.mp4"],
          selected_file: "S01.mp4",
          alternate_takes: [],
          video_url: "/api/studio/timelines/media/tl_1/inbox/S01.mp4",
          audio_url: "",
          end_frame_url: "",
          prev_end_frame_url: "",
        },
      ],
    };

    const { container } = render(
      <FlowFullPreviewDialog
        open={true}
        timeline={tl}
        backendInfo={{
          mode: "local",
          baseUrl: "http://127.0.0.1:23262",
          token: "",
          isRemote: false,
        }}
        canAutoRegenerate={false}
        onClose={vi.fn()}
        onRegenerateSlot={vi.fn()}
        onExportFinal={vi.fn()}
      />,
    );

    const video = container.querySelector("video");
    expect(video).not.toBeNull();
    if (!video) return;

    video.currentTime = 3.2;
    fireEvent.click(screen.getByRole("button", { name: "Tạm dừng" }));
    expect(pauseSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Phát tiếp" }));
    expect(video.currentTime).toBeCloseTo(3.2, 2);
    expect(playSpy).toHaveBeenCalledTimes(2);

    vi.restoreAllMocks();
  });
});

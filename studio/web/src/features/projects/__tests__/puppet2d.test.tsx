import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  StudioIngredient,
  StudioProject,
  TimelineSequence,
  TimelineSummary,
} from "../../../shared/api";
import * as api from "../../../shared/api";
import * as tauri from "../../../shared/tauri";
import { CanvasEditorPage } from "../../canvas/CanvasEditorPage";
import { FlowNodeCanvas } from "../../canvas/FlowNodeCanvas";
import { IngredientDialog } from "../../ingredients/IngredientDialog";

const PUPPET_PROJECT: StudioProject = {
  id: "proj_2d",
  name: "Phim Liễu Như Yên",
  template_id: "puppet_2d",
  description: "Hoạt hình 2D drama",
  visual_style_prompt: "Clean 2D cel-shaded comic animation",
  default_params: { video_aspect: "9:16" },
  target_duration_sec: 180,
  resolution: "1080p",
  default_video_generator: "puppet_2d",
  default_execution_mode: "parallel",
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

const PUPPET_CHAR: StudioIngredient = {
  id: "ing_lny",
  tag: "lieu_nhu_yen",
  name: "Liễu Như Yên",
  kind: "character",
  scope: "project",
  project_id: "proj_2d",
  anchor_prompt: "Drama villainess head",
  facts: [],
  voice_name: "vi-VN-HoaiMyNeural-Female",
  voice_rate: 1.05,
  bgm_file: "",
  bgm_volume: null,
  local_material_files: [],
  puppet_rig: { body_preset: "dress_female", facing: "right" },
  reference_assets: [
    {
      id: "asset_head_1",
      filename: "head.png",
      thumb_filename: "thumb_head.jpg",
      stage_label: "neutral",
      media_url: "/api/studio/ingredients/media/ing_lny/head.png",
      thumb_url: "/api/studio/ingredients/media/ing_lny/thumb_head.jpg",
      width: 512,
      height: 512,
      is_primary: true,
      warnings: [],
    },
  ],
  quality_warnings: [],
  created_at: 1,
  updated_at: 2,
};

const PUPPET_TIMELINE: TimelineSequence = {
  id: "tl_2d_1",
  project_id: "proj_2d",
  name: "Tập 1 · Cái tát",
  aspect: "9:16",
  resolution: "1080p",
  target_duration_sec: 180,
  fps: 30,
  strict_continuity: true,
  auto_duck_bgm: true,
  subtitle_style: {
    enabled: true,
    font_name: "BeVietnamPro-Bold.ttf",
    font_size: 62,
    text_color: "#FFFFFF",
    stroke_color: "#000000",
    stroke_width: 4,
    x_pct: 50,
    y_pct: 80,
    max_width_pct: 86,
  },
  track_muted: { v1: false, v2: false, t1: false, a1: false, a2: false },
  v1_clips: [],
  v2_clips: [],
  t1_items: [],
  a1_clips: [],
  a2_clips: [],
  flow_idea: "@lieu_nhu_yen (angry): Cô dám?",
  flow_generator: "puppet_2d",
  flow_execution_mode: "parallel",
  flow_ingredient_ids: ["ing_lny"],
  flow_slots: [
    {
      id: "flow_s01",
      slot_index: 1,
      title_vi: "Mở màn",
      slug_filename: "S01_mo_man.mp4",
      voiceover_vi: "Cô dám?",
      veo_prompt_en: "2D staged scene",
      flow_mode: "ingredients",
      camera_motion: "2D staged camera",
      anchor_ingredient_id: "ing_lny",
      ingredient_tags: ["lieu_nhu_yen"],
      tts_duration_sec: 3.0,
      recommended_flow_seconds: 5,
      extend_needed: false,
      stage_lines: [
        {
          speaker: "lieu_nhu_yen",
          emotion: "angry",
          action: "slap_strike",
          vfx: "slap_mark",
          sfx: "slap",
          camera: "impact_shake",
          text: "Cô dám?",
        },
      ],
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
  total_duration: 3.0,
  last_task_id: "",
  preview_filename: "",
  created_at: 1,
  updated_at: 2,
};

describe("Hoạt hình 2D workflow", () => {
  it("shows 2D rig options and triggers PNG background cutout in IngredientDialog", async () => {
    const origShowModal = HTMLDialogElement.prototype.showModal;
    const origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };

    const transformSpy = vi.spyOn(api, "transformIngredientAsset").mockResolvedValue({
      ingredient: PUPPET_CHAR,
      asset: PUPPET_CHAR.reference_assets[0] as api.IngredientAsset,
    });
    const patchAssetSpy = vi.spyOn(api, "patchIngredientAsset").mockResolvedValue({
      ingredient: {
        ...PUPPET_CHAR,
        reference_assets: [
          {
            ...(PUPPET_CHAR.reference_assets[0] as api.IngredientAsset),
            stage_label: "part:torso",
          },
        ],
      },
    });

    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <IngredientDialog
            open
            ingredient={PUPPET_CHAR}
            activeProjectId="proj_2d"
            onClose={vi.fn()}
            onSaved={vi.fn()}
          />
        </QueryClientProvider>,
      );

      expect(screen.getByText("Kiểu thân 2D")).toBeInTheDocument();
      expect(screen.getByText("Hướng mặt ảnh")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "part:upper_arm" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "part:torso" }));
      await waitFor(() => {
        expect(patchAssetSpy).toHaveBeenCalledWith("ing_lny", "asset_head_1", {
          stage_label: "part:torso",
        });
      });

      fireEvent.click(screen.getByRole("button", { name: "Tách nền head.png" }));
      await waitFor(() => {
        expect(transformSpy).toHaveBeenCalledWith(
          "ing_lny",
          "asset_head_1",
          expect.objectContaining({ remove_bg: "auto" }),
        );
      });
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal;
      HTMLDialogElement.prototype.close = origClose;
      vi.restoreAllMocks();
    }
  });

  it("enables Chạy Flow and imports multi-scene 2D script in CanvasEditorPage", async () => {
    const origShowModal = HTMLDialogElement.prototype.showModal;
    const origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };

    const summary: TimelineSummary = {
      id: PUPPET_TIMELINE.id,
      project_id: PUPPET_PROJECT.id,
      name: PUPPET_TIMELINE.name,
      aspect: "9:16",
      resolution: "1080p",
      target_duration_sec: 180,
      flow_generator: "puppet_2d",
      v1_count: 0,
      a1_count: 0,
      flow_slots_count: 1,
      flow_matched_count: 0,
      total_duration: 3.0,
      strict_continuity: true,
      last_task_id: "",
      created_at: 1,
      updated_at: 2,
    };

    try {
      vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
        serverId: "local",
        baseUrl: "http://127.0.0.1:23262",
        token: "",
        mode: "local",
        isRemote: false,
      });
      vi.spyOn(api, "fetchTimelines").mockResolvedValue({ timelines: [summary] });
      vi.spyOn(api, "fetchTimeline").mockResolvedValue({ timeline: PUPPET_TIMELINE });
      const sbSpy = vi
        .spyOn(api, "upsertFlowStoryboard")
        .mockResolvedValue({ timeline: PUPPET_TIMELINE });

      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <CanvasEditorPage
            serverId="local"
            activeProject={PUPPET_PROJECT}
            ingredients={[PUPPET_CHAR]}
            requestedTimelineId={PUPPET_TIMELINE.id}
          />
        </QueryClientProvider>,
      );

      const runBtn = await screen.findByRole("button", { name: "Chạy Flow" });
      expect(runBtn).not.toBeDisabled();

      expect(screen.getAllByText("1 thoại").length).toBeGreaterThanOrEqual(1);

      const importBtns = screen.getAllByRole("button", { name: "Nhập kịch bản" });
      expect(importBtns.length).toBeGreaterThanOrEqual(1);
      if (importBtns[0]) fireEvent.click(importBtns[0]);

      const textarea = await screen.findByLabelText("Truyện hoặc kịch bản");
      fireEvent.change(textarea, {
        target: { value: "@lieu_nhu_yen (angry): Kịch bản 2D mới" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Tách phân cảnh" }));

      await waitFor(() => {
        expect(sbSpy).toHaveBeenCalledWith(
          PUPPET_TIMELINE.id,
          expect.objectContaining({
            idea: "@lieu_nhu_yen (angry): Kịch bản 2D mới",
            use_llm: true,
          }),
        );
      });
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal;
      HTMLDialogElement.prototype.close = origClose;
      vi.restoreAllMocks();
    }
  });

  it("edits per-line outfit and product prop in FlowNodeCanvas inspector", async () => {
    const productProp: StudioIngredient = {
      ...PUPPET_CHAR,
      id: "ing_prop",
      tag: "ngoc_boi",
      name: "Ngọc bội",
      kind: "product",
      puppet_rig: undefined,
      reference_assets: [],
    };
    const onPatchSlots = vi.fn().mockResolvedValue(undefined);

    render(
      <FlowNodeCanvas
        timeline={PUPPET_TIMELINE}
        project={PUPPET_PROJECT}
        ingredients={[PUPPET_CHAR, productProp]}
        selectedIngredientIds={["ing_lny", "ing_prop"]}
        backendInfo={null}
        generatorId="puppet_2d"
        generatorHasKey={true}
        executionMode="parallel"
        onPatchSlots={onPatchSlots}
        onUploadSlotFile={vi.fn().mockResolvedValue(undefined)}
        onGenerateSlot={vi.fn().mockResolvedValue(undefined)}
        onCancelGeneration={vi.fn().mockResolvedValue(undefined)}
        onSwapTake={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const editBtns = screen.getAllByRole("button", { name: "Chỉnh sửa S01" });
    expect(editBtns[0]).toBeDefined();
    if (editBtns[0]) fireEvent.click(editBtns[0]);

    const outfitSel = await screen.findByLabelText("Trang phục dòng 1");
    const propSel = screen.getByLabelText("Đạo cụ dòng 1");
    expect(screen.getByRole("option", { name: "@ngoc_boi" })).toBeInTheDocument();

    fireEvent.change(outfitSel, { target: { value: "gown_luxury" } });
    fireEvent.change(propSel, { target: { value: "ngoc_boi" } });
    fireEvent.click(screen.getByRole("button", { name: "Lưu cảnh" }));

    await waitFor(() => {
      expect(onPatchSlots).toHaveBeenCalledWith([
        expect.objectContaining({
          slot_index: 1,
          stage_lines: [
            expect.objectContaining({
              speaker: "lieu_nhu_yen",
              outfit: "gown_luxury",
              prop: "ngoc_boi",
            }),
          ],
        }),
      ]);
    });
  });
});

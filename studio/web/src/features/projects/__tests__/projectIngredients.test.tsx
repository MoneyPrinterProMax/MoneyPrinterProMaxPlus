import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StudioIngredient, StudioProject, TaskStatusRecord } from "../../../shared/api";
import { ProjectSwitcher } from "../ProjectSwitcher";
import {
  buildRemixPayload,
  replaceTagMentions,
  resolveMentionedIngredientIds,
} from "../utils/ingredientMentions";

const SAMPLE_INGREDIENTS: StudioIngredient[] = [
  {
    id: "ing_1",
    tag: "koc_linh",
    name: "Linh KOC",
    kind: "character",
    scope: "global",
    project_id: "",
    anchor_prompt: "25yo Vietnamese creator",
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
  },
  {
    id: "ing_2",
    tag: "serum_b5",
    name: "Serum B5",
    kind: "product",
    scope: "project",
    project_id: "proj_a",
    anchor_prompt: "Blue glass dropper bottle",
    facts: ["Phục hồi nhanh"],
    voice_name: "",
    voice_rate: null,
    bgm_file: "",
    bgm_volume: null,
    local_material_files: [],
    reference_assets: [],
    quality_warnings: [],
    created_at: 1,
    updated_at: 1,
  },
];

describe("Projects and Ingredients helpers", () => {
  it("replaces @tag mentions cleanly for TTS and resolves mentioned IDs", () => {
    const raw = "@koc_linh review @serum_b5 ngay tại nhà cùng @unknown_tag";
    expect(replaceTagMentions(raw, SAMPLE_INGREDIENTS)).toBe(
      "Linh KOC review Serum B5 ngay tại nhà cùng @unknown_tag",
    );
    expect(resolveMentionedIngredientIds(raw, SAMPLE_INGREDIENTS)).toEqual(["ing_1", "ing_2"]);
  });

  it("restores remix payload from task link snapshot and fallback script", () => {
    const task: TaskStatusRecord = {
      task_id: "t-1",
      state: 1,
      progress: 100,
      script: "Kịch bản dự phòng",
      terms: ["scene 1"],
    };
    const remixed = buildRemixPayload({ video_aspect: "16:9" }, task, {
      task_id: "t-1",
      project_id: "proj_a",
      ingredient_ids: ["ing_1"],
      params_snapshot: {
        video_subject: "Chủ đề đã lưu",
        video_concat_mode: "sequential",
      },
      created_at: 1,
    });
    expect(remixed.video_aspect).toBe("16:9");
    expect(remixed.video_subject).toBe("Chủ đề đã lưu");
    expect(remixed.video_script).toBe("Kịch bản dự phòng");
    expect(remixed.video_concat_mode).toBe("sequential");
  });

  it("switches projects and triggers create/edit actions in ProjectSwitcher", () => {
    const projects: StudioProject[] = [
      {
        id: "default",
        name: "Mặc định",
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
        created_at: 1,
        updated_at: 1,
      },
      {
        id: "proj_koc",
        name: "KOC Review",
        template_id: "koc_review",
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
        created_at: 2,
        updated_at: 2,
      },
    ];
    const onSelect = vi.fn();
    const onCreate = vi.fn();
    const onEdit = vi.fn();

    render(
      <ProjectSwitcher
        projects={projects}
        activeProject={projects[0] ?? null}
        taskCounts={{ proj_koc: 3 }}
        onSelectProject={onSelect}
        onCreateProject={onCreate}
        onEditActiveProject={onEdit}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Dự án" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /KOC Review/i }));
    expect(onSelect).toHaveBeenCalledWith("proj_koc");

    fireEvent.click(screen.getByRole("button", { name: "Dự án" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Dự án mới/i }));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });
});

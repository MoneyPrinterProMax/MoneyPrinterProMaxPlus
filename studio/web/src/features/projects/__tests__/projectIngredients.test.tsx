import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IngredientAsset, StudioIngredient, TaskStatusRecord } from "../../../shared/api";
import * as api from "../../../shared/api";
import { IngredientDialog } from "../../ingredients/IngredientDialog";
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

  it("copies reference image prompt and generates AI asset in IngredientDialog", async () => {
    const origShowModal = HTMLDialogElement.prototype.showModal;
    const origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const newAsset: IngredientAsset = {
      id: "asset_ai_1",
      filename: "ai_ref.png",
      thumb_filename: "thumb_ai_1.jpg",
      width: 720,
      height: 1280,
      warnings: [],
      media_url: "/api/studio/ingredients/media/ing_2/ai_ref.png",
      thumb_url: "/api/studio/ingredients/media/ing_2/thumb_ai_1.jpg",
      stage_label: "Hiện trạng cỏ ngập",
      is_primary: true,
    };

    const targetIng = SAMPLE_INGREDIENTS[1];
    if (!targetIng) throw new Error("Missing ingredient fixture");

    const genSpy = vi.spyOn(api, "generateIngredientAsset").mockResolvedValue({
      ingredient: {
        ...targetIng,
        reference_assets: [newAsset],
      },
      asset: newAsset,
    });

    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <IngredientDialog
            open
            ingredient={targetIng}
            activeProjectId="proj_a"
            defaultAspect="9:16"
            onClose={vi.fn()}
            onSaved={vi.fn()}
          />
        </QueryClientProvider>,
      );

      const stageInput = screen.getByRole("textbox", { name: "Mô tả trạng thái" });
      fireEvent.change(stageInput, { target: { value: "Hiện trạng cỏ ngập" } });

      fireEvent.click(screen.getByRole("button", { name: /Copy Prompt/ }));
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0]).toContain("Blue glass dropper bottle");
      expect(writeText.mock.calls[0]?.[0]).toContain("9:16");

      fireEvent.click(screen.getByRole("button", { name: /Tạo ảnh AI/ }));
      await waitFor(() => {
        expect(genSpy).toHaveBeenCalledWith("ing_2", {
          prompt: "Blue glass dropper bottle. Hiện trạng cỏ ngập",
          aspect_ratio: "9:16",
          stage_label: "Hiện trạng cỏ ngập",
          reference_asset_id: "",
        });
      });

      await waitFor(() => {
        expect(screen.getByDisplayValue("Hiện trạng cỏ ngập")).toBeInTheDocument();
      });
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal;
      HTMLDialogElement.prototype.close = origClose;
      vi.restoreAllMocks();
    }
  });
});

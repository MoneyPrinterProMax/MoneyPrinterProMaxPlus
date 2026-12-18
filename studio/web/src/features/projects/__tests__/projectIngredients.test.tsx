import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type * as api from "../../../shared/api";
import { IngredientDialog } from "../../ingredients/IngredientDialog";
import { IngredientsPage } from "../../ingredients/IngredientsPage";

const SAMPLE_INGREDIENTS: api.StudioIngredient[] = [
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

describe("Ingredients MCP-only workflow", () => {
  it("copies reference image prompt and hides AI generation button in IngredientDialog", async () => {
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

    const targetIng = SAMPLE_INGREDIENTS[1];
    if (!targetIng) throw new Error("Missing ingredient fixture");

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

      expect(screen.queryByRole("button", { name: /Tạo ảnh AI/ })).not.toBeInTheDocument();
      expect(screen.getByText("Chọn ảnh")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /Copy Prompt/ }));
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0]).toContain("Blue glass dropper bottle");
      expect(writeText.mock.calls[0]?.[0]).toContain("9:16");
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal;
      HTMLDialogElement.prototype.close = origClose;
      vi.restoreAllMocks();
    }
  });

  it("renders Tải tư liệu button and multi-step preview dialog in IngredientsPage", async () => {
    const origShowModal = HTMLDialogElement.prototype.showModal;
    const origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };

    const tauri = await import("../../../shared/tauri");
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });

    const baseIng = SAMPLE_INGREDIENTS[0];
    if (!baseIng) throw new Error("Missing ingredient fixture");

    const multiStepIng: api.StudioIngredient = {
      ...baseIng,
      id: "ing_tho",
      tag: "tho_don_dep",
      name: "Thợ dọn dẹp",
      reference_assets: [
        {
          id: "asset_1",
          filename: "step1.png",
          thumb_filename: "thumb_1.jpg",
          stage_label: "Mặt trước",
          media_url: "/api/studio/ingredients/media/ing_tho/step1.png",
          thumb_url: "/api/studio/ingredients/media/ing_tho/thumb_1.jpg",
          width: 720,
          height: 1280,
          is_primary: true,
          warnings: [],
        },
        {
          id: "asset_2",
          filename: "step2.png",
          thumb_filename: "thumb_2.jpg",
          stage_label: "Góc nghiêng",
          media_url: "/api/studio/ingredients/media/ing_tho/step2.png",
          thumb_url: "/api/studio/ingredients/media/ing_tho/thumb_2.jpg",
          width: 720,
          height: 1280,
          is_primary: false,
          warnings: [],
        },
      ],
    };

    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <IngredientsPage activeProject={null} ingredients={[multiStepIng]} />
        </QueryClientProvider>,
      );

      expect(screen.getByRole("button", { name: /Tải tư liệu/ })).toBeInTheDocument();

      const previewTrigger = await screen.findByRole("button", { name: "Xem ảnh Thợ dọn dẹp" });
      const cardImg = previewTrigger.querySelector("img");
      expect(cardImg?.className).toContain("object-contain");
      expect(cardImg?.className).not.toContain("object-cover");

      fireEvent.click(previewTrigger);
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveAttribute("open");
      const mainPreviewImg = dialog.querySelector('img[alt="Mặt trước"]');
      expect(mainPreviewImg).toHaveAttribute(
        "src",
        "http://127.0.0.1:23262/api/studio/ingredients/media/ing_tho/step1.png",
      );

      fireEvent.click(screen.getByRole("button", { name: "Bước 2: Góc nghiêng" }));
      const switchedImg = dialog.querySelector('img[alt="Góc nghiêng"]');
      await waitFor(() => {
        expect(switchedImg).toHaveAttribute(
          "src",
          "http://127.0.0.1:23262/api/studio/ingredients/media/ing_tho/step2.png",
        );
      });
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal;
      HTMLDialogElement.prototype.close = origClose;
      vi.restoreAllMocks();
    }
  });
});

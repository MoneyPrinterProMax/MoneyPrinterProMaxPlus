import { describe, expect, it } from "vitest";
import type { IngredientAsset, StudioIngredient } from "../../../shared/api";
import { ingredientDownloadFilename, ingredientDownloadUrl } from "../flowInstructions";

function makeAsset(overrides: Partial<IngredientAsset> = {}): IngredientAsset {
  return {
    id: "asset_1",
    filename: "nha_hoang.jpg",
    thumb_filename: "thumb_1.jpg",
    width: 756,
    height: 1344,
    warnings: [],
    media_url: "/api/studio/ingredients/media/ing_1/nha_hoang.jpg",
    thumb_url: "/api/studio/ingredients/media/ing_1/thumb_1.jpg",
    is_primary: true,
    ...overrides,
  };
}

function makeIngredient(overrides: Partial<StudioIngredient> = {}): StudioIngredient {
  return {
    id: "ing_1",
    tag: "nha_hoang",
    name: "nha_hoang",
    kind: "location",
    scope: "project",
    project_id: "default",
    anchor_prompt: "Old brick house",
    facts: [],
    voice_name: "",
    voice_rate: null,
    bgm_file: "",
    bgm_volume: null,
    local_material_files: [],
    reference_assets: [makeAsset()],
    quality_warnings: [],
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

describe("flowInstructions download helpers", () => {
  it("builds authenticated attachment download URLs with download=1", () => {
    expect(
      ingredientDownloadUrl("", { baseUrl: "", token: "", mode: "local", isRemote: false }),
    ).toBe("");
    expect(ingredientDownloadUrl("/api/studio/ingredients/media/ing_1/nha_hoang.jpg", null)).toBe(
      "",
    );
    expect(
      ingredientDownloadUrl("/api/studio/ingredients/media/ing_1/nha_hoang.jpg", {
        baseUrl: "http://127.0.0.1:23262",
        token: "",
        mode: "local",
        isRemote: false,
      }),
    ).toBe("http://127.0.0.1:23262/api/studio/ingredients/media/ing_1/nha_hoang.jpg?download=1");
    expect(
      ingredientDownloadUrl("/api/studio/ingredients/media/ing_1/nha_hoang.jpg", {
        baseUrl: "https://studio.tailnet.ts.net",
        token: "tok-99",
        mode: "remote",
        isRemote: true,
      }),
    ).toBe(
      "https://studio.tailnet.ts.net/api/studio/ingredients/media/ing_1/nha_hoang.jpg?download=1&studio_token=tok-99",
    );
  });

  it("prefers canonical stage/tag filenames and falls back cleanly for legacy ref_ files", () => {
    const ing = makeIngredient({
      reference_assets: [
        makeAsset({ id: "a1", filename: "nha_hoang.jpg", is_primary: true }),
        makeAsset({
          id: "a2",
          filename: "nha_hoang_s04_sach_co.jpg",
          stage_label: "S04 - Sạch cỏ",
          is_primary: false,
        }),
      ],
    });
    expect(ingredientDownloadFilename(ing)).toBe("nha_hoang.jpg");
    expect(ingredientDownloadFilename(ing, ing.reference_assets[1])).toBe(
      "nha_hoang_s04_sach_co.jpg",
    );

    const legacy = makeIngredient({
      tag: "tho_don_dep",
      name: "tho_don_dep",
      reference_assets: [makeAsset({ filename: "ref_3fdaa23b.jpg", is_primary: true })],
    });
    expect(ingredientDownloadFilename(legacy)).toBe("tho_don_dep.jpg");
  });
});

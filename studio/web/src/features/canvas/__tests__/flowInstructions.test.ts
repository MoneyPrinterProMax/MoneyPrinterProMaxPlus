import { describe, expect, it } from "vitest";
import type { IngredientAsset, StudioIngredient } from "../../../shared/api";
import {
  appendFilesToBatchPlan,
  assignExtraToBatchSlot,
  batchPlanToPairs,
  buildBatchSlotPlan,
  ingredientDownloadFilename,
  ingredientDownloadUrl,
  moveBatchSlotFile,
  planBatchSlotUploads,
  swapBatchSlotFiles,
} from "../flowInstructions";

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

  it("plans batch uploads with explicit slot prefixes first and unnumbered files oldest-to-newest", () => {
    const f1Oldest = new File(["a"], "Worker_trimming_weeds_64bb5941_1080p.mp4", {
      lastModified: 1000,
    });
    const f2Mid = new File(["b"], "Worker_washing_porch_82b21e5f_1080p.mp4", {
      lastModified: 2000,
    });
    const f4Newest = new File(["c"], "Cream_brick_house_2ace7697_1080p.mp4", {
      lastModified: 4000,
    });
    const f3Explicit = new File(["d"], "S03_removing_vines.mp4", { lastModified: 500 });

    const slots = [
      { slot_index: 1, status: "missing" as const },
      { slot_index: 2, status: "missing" as const },
      { slot_index: 3, status: "missing" as const },
      { slot_index: 4, status: "missing" as const },
    ];

    const planned = planBatchSlotUploads([f4Newest, f3Explicit, f2Mid, f1Oldest], slots);
    expect(planned.map((p) => [p.slotIndex, p.file.name])).toEqual([
      [1, f1Oldest.name],
      [2, f2Mid.name],
      [3, f3Explicit.name],
      [4, f4Newest.name],
    ]);

    // When all slots are already matched, batch still replaces oldest-to-newest from S01.
    const matchedSlots = slots.map((s) => ({ ...s, status: "matched" as const }));
    const replaced = planBatchSlotUploads([f4Newest, f1Oldest], matchedSlots);
    expect(replaced.map((p) => [p.slotIndex, p.file.name])).toEqual([
      [1, f1Oldest.name],
      [2, f4Newest.name],
    ]);
  });

  it("supports sort modes, overflow extras, swap, move, assign-extra, and append", () => {
    const fA = new File(["a"], "take_10.mp4", { lastModified: 1000 });
    const fB = new File(["b"], "take_2.mp4", { lastModified: 3000 });
    const fC = new File(["c"], "alpha.mp4", { lastModified: 2000 });
    const fDup = new File(["d"], "S01_dup.mp4", { lastModified: 500 });
    const fS1 = new File(["e"], "S01_first.mp4", { lastModified: 4000 });

    const slots = [
      { slot_index: 1, status: "missing" as const },
      { slot_index: 2, status: "missing" as const },
    ];

    const oldestPlan = buildBatchSlotPlan([fA, fB, fC, fS1, fDup], slots, "oldest", true);
    expect(oldestPlan.assignments[1]?.name).toBe("S01_first.mp4");
    expect(oldestPlan.assignments[2]?.name).toBe("take_10.mp4");
    expect(oldestPlan.extras.map((f) => f.name)).toEqual([
      "S01_dup.mp4",
      "alpha.mp4",
      "take_2.mp4",
    ]);

    const newestPlan = buildBatchSlotPlan([fA, fB, fC], slots, "newest", false);
    expect(batchPlanToPairs(newestPlan, [1, 2]).map((p) => [p.slotIndex, p.file.name])).toEqual([
      [1, "take_2.mp4"],
      [2, "alpha.mp4"],
    ]);
    expect(newestPlan.extras.map((f) => f.name)).toEqual(["take_10.mp4"]);

    const namePlan = buildBatchSlotPlan([fA, fB, fC], slots, "name", false);
    expect(batchPlanToPairs(namePlan, [1, 2]).map((p) => [p.slotIndex, p.file.name])).toEqual([
      [1, "alpha.mp4"],
      [2, "take_2.mp4"],
    ]);

    const swapped = swapBatchSlotFiles(namePlan.assignments, 1, 2);
    expect(swapped[1]?.name).toBe("take_2.mp4");
    expect(swapped[2]?.name).toBe("alpha.mp4");

    const moved = moveBatchSlotFile(swapped, [1, 2], 1, 1);
    expect(moved[1]?.name).toBe("alpha.mp4");
    expect(moved[2]?.name).toBe("take_2.mp4");
    expect(moveBatchSlotFile(moved, [1, 2], 1, -1)).toBe(moved);

    const assignedExtra = assignExtraToBatchSlot(namePlan, 0, 1);
    expect(assignedExtra.assignments[1]?.name).toBe("take_10.mp4");
    expect(assignedExtra.extras.map((f) => f.name)).toEqual(["alpha.mp4"]);

    const appended = appendFilesToBatchPlan(
      { assignments: { 1: fA, 2: null }, extras: [] },
      [fB, fC],
      slots,
    );
    expect(appended.assignments[1]?.name).toBe("take_10.mp4");
    expect(appended.assignments[2]?.name).toBe("alpha.mp4");
    expect(appended.extras.map((f) => f.name)).toEqual(["take_2.mp4"]);
  });
});

import type {
  IngredientAsset,
  StudioIngredient,
  StudioProject,
  TimelineFlowSlot,
} from "../../shared/api";
import { type BackendInfo, resolveMediaSrc } from "../../shared/tauri";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Mirror backend `_normalize_tag_slug` so UI live hints match the exact `@tag` slug saved on server.
 */
export function slugifyIngredientRefName(raw: string): string {
  const decomposed = raw.trim().normalize("NFD");
  const stripped = decomposed.replace(/[\u0300-\u036f]/g, "");
  const ascii = stripped.replace(/[đĐ]/g, "d").toLowerCase();
  const slug = ascii.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!slug) return "";
  return slug.slice(0, 28).replace(/_+$/g, "") || "asset";
}

/**
 * Compile ready-to-paste Google Flow Project Instructions (format, global style, custom rules, exact `@tag` lock).
 */
export function buildGoogleFlowInstructions(opts: {
  project: StudioProject | null;
  ingredients: StudioIngredient[];
  selectedIds: string[];
  aspect?: string;
  resolution?: string;
  customInstructionsOverride?: string;
}): string {
  const { project, ingredients, selectedIds, aspect, resolution, customInstructionsOverride } =
    opts;
  const resolvedAspect = aspect || String(project?.default_params?.video_aspect || "9:16");
  const aspectDesc =
    resolvedAspect === "16:9"
      ? "Horizontal 16:9"
      : resolvedAspect === "1:1"
        ? "Square 1:1"
        : "Vertical 9:16";
  const resLabel = String(resolution || project?.resolution || "1080p").toUpperCase();
  const projName = String(project?.name || "Studio Project").trim();
  const desc = String(project?.description || "").trim();
  const style =
    String(project?.visual_style_prompt || "").trim() ||
    "Photorealistic cinematic video, natural lighting, consistent geometry across shots";
  const extraRules = (
    customInstructionsOverride !== undefined
      ? customInstructionsOverride
      : String(project?.flow_instructions || "")
  ).trim();

  const lines: string[] = [
    "[PROJECT FORMAT]",
    `- Project: ${projName}`,
    `- Output Format: ${aspectDesc}, ${resLabel}`,
  ];
  if (desc) {
    lines.push(`- Premise: ${desc}`);
  }

  lines.push(
    "",
    "[VISUAL STYLE & GLOBAL RULES]",
    `- Visual Style: ${style}`,
    "- Continuity: Maintain coherent physics, consistent camera geometry on matched angles, and smooth lighting progression across sequential shots.",
    "- Clean Frame: No on-screen text, no subtitles, no watermarks, no logos.",
  );
  if (extraRules) {
    lines.push(`- Custom Instructions: ${extraRules}`);
  }

  const idSet = new Set(selectedIds);
  const visualIngredients = ingredients.filter(
    (ing) => ing.kind !== "audio" && Boolean(ing.tag) && (idSet.size === 0 || idSet.has(ing.id)),
  );
  if (visualIngredients.length > 0) {
    lines.push("", "[LOCKED INGREDIENTS - MATCH EXACT NAME IN GOOGLE FLOW]");
    for (const ing of visualIngredients) {
      const detail = ing.anchor_prompt.trim();
      const facts = ing.facts
        .map((f) => f.trim())
        .filter(Boolean)
        .join("; ");
      const merged = detail && facts ? `${detail} (${facts})` : detail || facts || ing.name;
      lines.push(
        `- @${ing.tag} (Flow Ingredient name: ${ing.tag} | ${ing.kind} - ${ing.name}): ${merged}`,
      );
    }
    lines.push(
      "- Always match every @tag token in scene prompts to the Google Flow Ingredient with that exact same name and keep its appearance locked across shots.",
    );
  }

  return lines.join("\n");
}

/**
 * Ensure copied scene prompt preserves inline `@tag` tokens and prepends any missing slot tags.
 */
export function formatScenePromptWithIngredientRefs(
  slot: Pick<TimelineFlowSlot, "veo_prompt_en" | "voiceover_vi" | "ingredient_tags">,
): string {
  const base = (slot.veo_prompt_en || slot.voiceover_vi || "").trim();
  const tags = (slot.ingredient_tags ?? []).filter(Boolean);
  if (tags.length === 0) return base;
  const missing = tags.filter((tag) => {
    const re = new RegExp(`@${escapeRegExp(tag)}(?![a-z0-9_])`, "i");
    return !re.test(base);
  });
  if (missing.length === 0) return base;
  const prefix = `Using ${missing.map((tag) => `@${tag}`).join(", ")}`;
  return base ? `${prefix}: ${base}` : prefix;
}

/**
 * Build an attachment-disposition download URL for a stored ingredient reference asset.
 */
export function ingredientDownloadUrl(mediaUrl: string, backendInfo: BackendInfo | null): string {
  const clean = mediaUrl.trim();
  if (!clean || !backendInfo) return "";
  const sep = clean.includes("?") ? "&" : "?";
  return resolveMediaSrc(`${clean}${sep}download=1`, backendInfo);
}

/**
 * Return the canonical `<tag><ext>` filename (or explicit stage filename) for downloading an asset.
 */
export function ingredientDownloadFilename(ing: StudioIngredient, asset?: IngredientAsset): string {
  const target = asset ?? ing.reference_assets.find((a) => a.is_primary) ?? ing.reference_assets[0];
  const rawName = target?.filename || "";
  if (rawName && !/^(ref|thumb)_[a-f0-9]+\./i.test(rawName)) {
    return rawName;
  }
  const match = /\.(png|jpe?g|webp)$/i.exec(rawName);
  const ext = match ? match[0].toLowerCase() : ".png";
  const safeTag = ing.tag || slugifyIngredientRefName(ing.name) || "ingredient";
  return `${safeTag}${ext}`;
}

const EXPLICIT_SLOT_PREFIX_RE =
  /^(?:(?:s|sc|scene|canh|clip|shot)[-_. ]*0*([1-9]\d?)|0*([1-9]\d?))(?:$|[-_. (]|[a-h](?:$|[-_. ]))/i;

export type BatchSortMode = "oldest" | "newest" | "name";

export interface BatchSlotPlan {
  assignments: Record<number, File | null>;
  extras: File[];
}

function compareBatchFiles(a: File, b: File, sortMode: BatchSortMode): number {
  if (sortMode === "newest") {
    return b.lastModified - a.lastModified || a.name.localeCompare(b.name);
  }
  if (sortMode === "name") {
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  }
  return a.lastModified - b.lastModified || a.name.localeCompare(b.name);
}

/**
 * Plan batch slot assignments: optional explicit S01..SN filename prefix matching first,
 * then remaining files ordered by `sortMode` into missing slots (or all unclaimed slots).
 */
export function buildBatchSlotPlan(
  files: File[],
  slots: Array<Pick<TimelineFlowSlot, "slot_index" | "status">>,
  sortMode: BatchSortMode = "oldest",
  respectExplicitPrefix = sortMode === "oldest",
): BatchSlotPlan {
  const orderedSlots = [...slots].sort((a, b) => a.slot_index - b.slot_index);
  const assignments: Record<number, File | null> = {};
  for (const slot of orderedSlots) {
    assignments[slot.slot_index] = null;
  }
  if (files.length === 0 || orderedSlots.length === 0) {
    return { assignments, extras: [...files] };
  }

  const slotSet = new Set(orderedSlots.map((s) => s.slot_index));
  const claimedSlots = new Set<number>();
  const remaining: File[] = [];
  const extras: File[] = [];

  for (const file of files) {
    if (respectExplicitPrefix) {
      const stem = file.name.replace(/\.[^.]+$/, "");
      const m = EXPLICIT_SLOT_PREFIX_RE.exec(stem);
      const num = m ? Number(m[1] || m[2]) : Number.NaN;
      if (Number.isInteger(num) && slotSet.has(num)) {
        if (!claimedSlots.has(num)) {
          assignments[num] = file;
          claimedSlots.add(num);
        } else {
          extras.push(file);
        }
        continue;
      }
    }
    remaining.push(file);
  }

  remaining.sort((a, b) => compareBatchFiles(a, b, sortMode));

  const unclaimed = orderedSlots.filter((s) => !claimedSlots.has(s.slot_index));
  const missingTargets = unclaimed.filter((s) => s.status === "missing");
  const targets =
    missingTargets.length > 0 && remaining.length <= missingTargets.length
      ? missingTargets
      : unclaimed;

  remaining.forEach((file, idx) => {
    const target = targets[idx];
    if (target) {
      assignments[target.slot_index] = file;
    } else {
      extras.push(file);
    }
  });

  return { assignments, extras };
}

export function batchPlanToPairs(
  plan: BatchSlotPlan,
  orderedSlotIndices: number[],
): Array<{ slotIndex: number; file: File }> {
  const pairs: Array<{ slotIndex: number; file: File }> = [];
  for (const slotIndex of orderedSlotIndices) {
    const file = plan.assignments[slotIndex];
    if (file) {
      pairs.push({ slotIndex, file });
    }
  }
  return pairs;
}

export function swapBatchSlotFiles(
  assignments: Record<number, File | null>,
  fromSlot: number,
  toSlot: number,
): Record<number, File | null> {
  if (fromSlot === toSlot) return assignments;
  return {
    ...assignments,
    [fromSlot]: assignments[toSlot] ?? null,
    [toSlot]: assignments[fromSlot] ?? null,
  };
}

export function moveBatchSlotFile(
  assignments: Record<number, File | null>,
  orderedSlotIndices: number[],
  slotIndex: number,
  delta: -1 | 1,
): Record<number, File | null> {
  const pos = orderedSlotIndices.indexOf(slotIndex);
  if (pos < 0) return assignments;
  const targetSlot = orderedSlotIndices[pos + delta];
  if (targetSlot === undefined) return assignments;
  return swapBatchSlotFiles(assignments, slotIndex, targetSlot);
}

export function assignExtraToBatchSlot(
  plan: BatchSlotPlan,
  extraIndex: number,
  targetSlot: number,
): BatchSlotPlan {
  const incoming = plan.extras[extraIndex];
  if (!incoming) return plan;
  const displaced = plan.assignments[targetSlot] ?? null;
  const nextExtras = [...plan.extras];
  if (displaced) {
    nextExtras[extraIndex] = displaced;
  } else {
    nextExtras.splice(extraIndex, 1);
  }
  return {
    assignments: {
      ...plan.assignments,
      [targetSlot]: incoming,
    },
    extras: nextExtras,
  };
}

export function appendFilesToBatchPlan(
  plan: BatchSlotPlan,
  newFiles: File[],
  orderedSlots: Array<Pick<TimelineFlowSlot, "slot_index" | "status">>,
): BatchSlotPlan {
  if (newFiles.length === 0) return plan;
  const assignments: Record<number, File | null> = { ...plan.assignments };
  const extras = [...plan.extras];
  const emptySet = new Set(
    orderedSlots.filter((s) => !assignments[s.slot_index]).map((s) => s.slot_index),
  );
  const unnumbered: File[] = [];

  for (const file of newFiles) {
    const stem = file.name.replace(/\.[^.]+$/, "");
    const m = EXPLICIT_SLOT_PREFIX_RE.exec(stem);
    const num = m ? Number(m[1] || m[2]) : Number.NaN;
    if (Number.isInteger(num) && emptySet.has(num)) {
      assignments[num] = file;
      emptySet.delete(num);
    } else {
      unnumbered.push(file);
    }
  }

  unnumbered.sort((a, b) => compareBatchFiles(a, b, "oldest"));
  const remainingEmpty = orderedSlots.filter((s) => emptySet.has(s.slot_index));

  unnumbered.forEach((file, idx) => {
    const target = remainingEmpty[idx];
    if (target) {
      assignments[target.slot_index] = file;
    } else {
      extras.push(file);
    }
  });

  return { assignments, extras };
}

/**
 * Map a batch of local files onto Flow scenes: numbered filenames match directly, while
 * unnumbered Google Flow downloads are sorted oldest-to-newest (`lastModified`) into S01..SN.
 */
export function planBatchSlotUploads(
  files: File[],
  slots: Array<Pick<TimelineFlowSlot, "slot_index" | "status">>,
): Array<{ slotIndex: number; file: File }> {
  const orderedIndices = [...slots]
    .sort((a, b) => a.slot_index - b.slot_index)
    .map((s) => s.slot_index);
  return batchPlanToPairs(buildBatchSlotPlan(files, slots, "oldest", true), orderedIndices);
}

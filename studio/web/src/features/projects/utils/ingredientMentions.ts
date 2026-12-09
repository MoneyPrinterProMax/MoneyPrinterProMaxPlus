import type {
  StudioIngredient,
  TaskProjectLink,
  TaskStatusRecord,
  TaskVideoPayload,
} from "../../../shared/api";
import { DEFAULT_VIDEO_PARAMS } from "../../studio/utils/videoParamsDraft";

const TAG_REGEX = /@([a-z0-9_]{2,32})/gi;

export function replaceTagMentions(text: string, ingredients: StudioIngredient[]): string {
  if (!text) return "";
  const map = new Map<string, string>();
  for (const ing of ingredients) {
    map.set(ing.tag.toLowerCase(), ing.name);
  }
  return text.replace(TAG_REGEX, (full, rawTag: string) => map.get(rawTag.toLowerCase()) ?? full);
}

export function resolveMentionedIngredientIds(
  text: string,
  ingredients: StudioIngredient[],
): string[] {
  const byTag = new Map<string, string>();
  for (const ing of ingredients) {
    byTag.set(ing.tag.toLowerCase(), ing.id);
  }
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(TAG_REGEX)) {
    const id = byTag.get((match[1] ?? "").toLowerCase());
    if (id && !seen.has(id)) {
      seen.add(id);
      matched.push(id);
    }
  }
  return matched;
}

export function buildRemixPayload(
  baseDefaults: Partial<TaskVideoPayload>,
  task: TaskStatusRecord,
  link?: TaskProjectLink | null,
): TaskVideoPayload {
  const snapshot = link?.params_snapshot ?? task.params ?? {};
  const fallbackScript = typeof task.script === "string" ? task.script : "";
  const fallbackTerms = Array.isArray(task.terms) ? task.terms.map(String) : [];
  return {
    ...DEFAULT_VIDEO_PARAMS,
    ...baseDefaults,
    ...snapshot,
    video_script:
      typeof snapshot.video_script === "string" ? snapshot.video_script : fallbackScript,
    video_terms: snapshot.video_terms !== undefined ? snapshot.video_terms : fallbackTerms,
  };
}

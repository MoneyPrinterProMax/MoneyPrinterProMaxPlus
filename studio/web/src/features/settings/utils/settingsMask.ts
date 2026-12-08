export const MASK_SENTINEL = "__MASKED__";

export function parseKeyList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function buildDirtySectionPatch(
  draft: Record<string, unknown>,
  initial: Record<string, unknown>,
  listSecretKeys: readonly string[] = [],
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft)) {
    if (value === MASK_SENTINEL) continue;
    if (Array.isArray(value) && value.length === 1 && value[0] === MASK_SENTINEL) continue;

    if (listSecretKeys.includes(key) && typeof value === "string") {
      if (value.trim() === MASK_SENTINEL) continue;
      patch[key] = parseKeyList(value);
      continue;
    }

    if (JSON.stringify(value) !== JSON.stringify(initial[key])) {
      patch[key] = value;
    }
  }
  return patch;
}

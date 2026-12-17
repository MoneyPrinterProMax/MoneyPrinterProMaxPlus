export type DirectPublishPlatform = "youtube" | "facebook";
export type QuickSharePlatform = "tiktok" | "instagram_reels";
export type AiCopyPlatform = "youtube_shorts" | "facebook_reels" | "tiktok" | "instagram_reels";

export interface PlatformMeta {
  key: string;
  shortLabel: string;
  label: string;
  aiPlatform: AiCopyPlatform;
}

export const SOCIAL_PLATFORM_REGISTRY: Record<string, PlatformMeta> = {
  youtube: {
    key: "youtube",
    shortLabel: "YT",
    label: "YouTube",
    aiPlatform: "youtube_shorts",
  },
  youtube_shorts: {
    key: "youtube_shorts",
    shortLabel: "YT",
    label: "YouTube Shorts",
    aiPlatform: "youtube_shorts",
  },
  facebook: {
    key: "facebook",
    shortLabel: "FB",
    label: "Facebook Fanpage",
    aiPlatform: "facebook_reels",
  },
  facebook_reels: {
    key: "facebook_reels",
    shortLabel: "FB",
    label: "Facebook Reels",
    aiPlatform: "facebook_reels",
  },
  tiktok: {
    key: "tiktok",
    shortLabel: "TT",
    label: "TikTok",
    aiPlatform: "tiktok",
  },
  instagram: {
    key: "instagram",
    shortLabel: "IG",
    label: "Instagram Reels",
    aiPlatform: "instagram_reels",
  },
  instagram_reels: {
    key: "instagram_reels",
    shortLabel: "IG",
    label: "Instagram Reels",
    aiPlatform: "instagram_reels",
  },
  threads: {
    key: "threads",
    shortLabel: "TH",
    label: "Threads",
    aiPlatform: "instagram_reels",
  },
};

export function formatPlatformShortLabel(platform: string): string {
  const key = platform.trim().toLowerCase();
  return (
    SOCIAL_PLATFORM_REGISTRY[key]?.shortLabel ??
    (platform.trim().slice(0, 4).toUpperCase() || "WEB")
  );
}

export function formatPlatformFullLabel(platform: string): string {
  const key = platform.trim().toLowerCase();
  return SOCIAL_PLATFORM_REGISTRY[key]?.label ?? platform;
}

export function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of raw.split(/[,\n]+/)) {
    const cleaned = token.trim().replace(/^#+/, "").trim();
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
    if (out.length >= 30) break;
  }
  return out;
}

export function formatTagsInput(tags: readonly string[]): string {
  return tags
    .map((t) => t.trim().replace(/^#+/, ""))
    .filter(Boolean)
    .join(", ");
}

export interface PublishPreflightInput {
  aspect: string;
  durationSec: number;
  useYoutube: boolean;
  useFacebook: boolean;
  facebookMode: string;
  title: string;
  description: string;
}

export interface PublishPreflightReport {
  effectiveFacebookMode: "reels" | "video";
  warnings: string[];
}

export function evaluatePublishPreflight(input: PublishPreflightInput): PublishPreflightReport {
  const aspect = (input.aspect || "9:16").trim();
  const isVertical = aspect === "9:16";
  const dur = Number(input.durationSec) || 0;
  const requestedFb = (input.facebookMode || "auto").trim().toLowerCase();

  let effectiveFacebookMode: "reels" | "video" = "video";
  if (requestedFb === "reels" || requestedFb === "video") {
    effectiveFacebookMode = requestedFb;
  } else if (isVertical && (dur <= 0 || (dur >= 3 && dur <= 90))) {
    effectiveFacebookMode = "reels";
  }

  const warnings: string[] = [];
  if (input.useFacebook && requestedFb === "reels" && !isVertical) {
    warnings.push(`Facebook Reels yêu cầu khung dọc 9:16 (video hiện là ${aspect})`);
  }
  if (input.useFacebook && requestedFb === "reels" && dur > 90) {
    warnings.push(`Facebook Reels giới hạn tối đa 90s (video hiện ~${Math.round(dur)}s)`);
  }
  if (input.useYoutube && !isVertical && /#shorts\b/i.test(`${input.title} ${input.description}`)) {
    warnings.push(`Video ${aspect} đang gắn #shorts - nên bỏ #shorts cho video ngang`);
  }
  if (input.useYoutube && input.title.trim().length > 100) {
    warnings.push("Tiêu đề YouTube vượt quá 100 ký tự");
  }

  return { effectiveFacebookMode, warnings };
}

export function isoToDatetimeLocalValue(iso?: string | null): string {
  const raw = (iso ?? "").trim();
  if (!raw) return "";
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function formatShortScheduleVi(iso?: string | null): string {
  const raw = (iso ?? "").trim();
  if (!raw) return "";
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(dt.getDate())}/${pad(dt.getMonth() + 1)} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

const YT_ONLY_TAG_TOKENS = new Set(["shorts", "youtubeshorts", "ytshorts"]);
const FB_ONLY_TAG_TOKENS = new Set(["reels", "fbreels", "facebookreels"]);
const SHORT_HASHTAG_RE = /(?<!\w)#(?:shorts|youtubeshorts|ytshorts)\b/gi;
const SHORT_TITLE_TOKEN_RE = /(?:^|\s)#(?:shorts|youtubeshorts|ytshorts)\b/gi;
const DUP_REELS_RE = /#reels(?:\s+#reels)+\b/gi;

function normalizeTagToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "").toLowerCase();
}

export function sanitizeFacebookTitle(raw: string): string {
  const cleaned = raw
    .replace(SHORT_TITLE_TOKEN_RE, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || raw.trim();
}

export function sanitizeFacebookDescription(raw: string): string {
  return raw.replace(SHORT_HASHTAG_RE, "#reels").replace(DUP_REELS_RE, "#reels").trim();
}

export function sanitizeYoutubeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const cleaned = raw.trim().replace(/^#+/, "").trim();
    if (!cleaned) continue;
    const norm = normalizeTagToken(cleaned);
    if (!norm || FB_ONLY_TAG_TOKENS.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(cleaned);
  }
  return out;
}

export function sanitizeFacebookHashtags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const cleaned = raw.trim().replace(/^#+/, "").trim();
    if (!cleaned) continue;
    const norm = normalizeTagToken(cleaned);
    if (!norm) continue;
    const next = YT_ONLY_TAG_TOKENS.has(norm) ? "reels" : cleaned;
    const nextNorm = normalizeTagToken(next);
    if (!nextNorm || seen.has(nextNorm)) continue;
    seen.add(nextNorm);
    out.push(next);
  }
  return out;
}

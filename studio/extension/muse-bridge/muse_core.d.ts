export const ESSENTIAL_MUSE_COOKIES: string[];
export const LOGIN_HINTS: string[];
export const QUOTA_HINTS: string[];
export const STALL_HINTS: string[];
export const REGION_BLOCK_HINTS: string[];

export interface ParsedPairingResult {
  gatewayUrl: string;
  token: string;
  isBundle: boolean;
  error?: string;
}

export interface MuseCookiesSummary {
  cookies: Record<string, string>;
  expires: Record<string, number>;
  count: number;
  hasRequired: boolean;
  missing: string[];
  earliestExpiry: number | null;
}

export interface MuseUsageSummary {
  plan: string | null;
  weekly_used_pct: number | null;
  resets_at: string | null;
  extra_used_pct: number | null;
  extra_left: string | null;
  found: boolean;
}

export function normalizeGatewayUrl(raw: string): string;
export function buildTunnelWsUrl(gatewayUrl: string): string;
export function parsePairingInput(rawInput: string, fallbackGatewayUrl?: string): ParsedPairingResult;
export function extractEssentialMuseCookies(
  cookieList: Array<{
    name?: string;
    value?: string;
    domain?: string;
    expirationDate?: number;
  }>,
): MuseCookiesSummary;
export interface TextPromptAttachment {
  filename: string;
  mime: string;
  b64: string;
  dataUrl: string;
}

export function sanitizeMuseThreadUrl(url: string): string;
export function isValidMuseThreadUrl(url: string): boolean;
export function flattenChatMessages(messages: Array<Record<string, unknown>>): {
  text: string;
  images: string[];
  attachments: TextPromptAttachment[];
};
export function extractLatestUserTurn(messages: Array<Record<string, unknown>>): {
  text: string;
  images: string[];
  attachments: TextPromptAttachment[];
};
export function buildMediaPrompt(
  prompt: string,
  kind: "image" | "video",
  size?: string,
  duration?: number | null,
): string;
export function detectMediaRefusal(text: string, kind?: "image" | "video"): string | null;
export function isTransientMediaFailure(text: string): boolean;
export function randomJitterMs(minMs: number, maxMs: number): number;
export function htmlBubbleToText(html: string, fallbackText?: string): string;
export function parseUsageText(text: string): MuseUsageSummary;
export function pickMediaUrl(links: string[], kind: "image" | "video"): string | null;
export function extensionFromMime(kind: "image" | "video", mime?: string): string;
export function makeMediaFilename(kind: "image" | "video", mime?: string): string;
export function uint8ArrayToBase64(bytes: Uint8Array): string;
export function textToBase64(text: string): string;

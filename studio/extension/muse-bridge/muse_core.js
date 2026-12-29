/**
 * Pure core helpers shared by the MPPMP Muse Bridge MV3 extension and unit tests.
 */

export const ESSENTIAL_MUSE_COOKIES = ["hatch_sess", "hatch_native_auth_device"];
export const LOGIN_HINTS = [
  "log in",
  "sign in",
  "create an account",
  "use another account",
  "authentication required",
  "unauthorized",
];
export const QUOTA_HINTS = ["out of credits", "usage limit", "limit reached", "token limit"];
export const STALL_HINTS = ["Still sending", "Connecting..."];
export const REGION_BLOCK_HINTS = [
  "not available in your country",
  "not available in your region",
  "isn't available in your country",
  "isn't available in your region",
  "unsupported region",
  "unavailable in your region",
];

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v)(?:$|[?#])/i;
const IMAGE_EXT_RE = /\.(png|jpg|jpeg|webp|gif|avif)(?:$|[?#])/i;
const MEDIA_HOST_TOKENS = [
  "videodelivery.net",
  "cloudflarestream.com",
  "cloudflarestorage.com",
  "amazonaws.com",
  "storage.googleapis.com",
  "blob.core.windows.net",
  "metaaiusercontent.com",
  "ecto1usercontent.com",
  "fbcdn.net",
  "fbsbx.com",
  "cdninstagram.com",
  "musecdn",
  "cdn.muse",
  "muse-cdn",
];
const MEDIA_PATH_TOKENS = [
  "/media/",
  "/download",
  "/dl/",
  "/video",
  "/attachment",
  "/files/",
  "/api/files",
  "/api/media",
];

export function normalizeGatewayUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
  if (!/^https?:\/\//i.test(s)) {
    const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(s);
    s = (isLocal ? "http://" : "https://") + s;
  }
  try {
    const parsed = new URL(s);
    return parsed.origin.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function buildTunnelWsUrl(gatewayUrl) {
  const base = normalizeGatewayUrl(gatewayUrl);
  if (!base) return "";
  const wsBase = base.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  return `${wsBase}/api/studio/worker/muse2api-tunnel`;
}

function decodeBase64UrlUtf8(raw) {
  let b64 = String(raw || "")
    .trim()
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export function parsePairingInput(rawInput, fallbackGatewayUrl = "") {
  const clean = String(rawInput || "").trim();
  const fallback = normalizeGatewayUrl(fallbackGatewayUrl);
  if (!clean) {
    return { gatewayUrl: fallback, token: "", isBundle: false };
  }
  if (clean.startsWith("mppm_pair_")) {
    try {
      const jsonText = decodeBase64UrlUtf8(clean.slice("mppm_pair_".length));
      const obj = JSON.parse(jsonText);
      const u = normalizeGatewayUrl(obj.u || obj.gateway_url || obj.gatewayUrl || fallback);
      const t = String(obj.t || obj.worker_token || obj.token || "").trim();
      if (!t) throw new Error("Missing token in pairing bundle");
      return { gatewayUrl: u || fallback, token: t, isBundle: true };
    } catch {
      return { gatewayUrl: "", token: "", isBundle: true, error: "Mã kết nối không hợp lệ" };
    }
  }
  if (clean.startsWith("{")) {
    try {
      const obj = JSON.parse(clean);
      const u = normalizeGatewayUrl(obj.u || obj.gateway_url || obj.gatewayUrl || fallback);
      const t = String(obj.t || obj.worker_token || obj.token || "").trim();
      return { gatewayUrl: u || fallback, token: t, isBundle: true };
    } catch {
      return { gatewayUrl: "", token: "", isBundle: true, error: "JSON mã kết nối không hợp lệ" };
    }
  }
  return { gatewayUrl: fallback, token: clean, isBundle: false };
}

export function extractEssentialMuseCookies(cookieList) {
  const cookies = {};
  const expires = {};
  for (const item of Array.isArray(cookieList) ? cookieList : []) {
    if (!item || !item.name || !item.value) continue;
    const dom = String(item.domain || "").replace(/^\./, "").toLowerCase();
    if (dom && dom !== "muse.ai" && !dom.endsWith(".muse.ai")) continue;
    cookies[String(item.name)] = String(item.value);
    const exp = Number(item.expirationDate || 0);
    if (Number.isFinite(exp) && exp > 0) {
      expires[String(item.name)] = Math.floor(exp);
    }
  }
  const missing = ESSENTIAL_MUSE_COOKIES.filter((name) => !cookies[name]);
  const loginExps = ESSENTIAL_MUSE_COOKIES.map((k) => expires[k]).filter((v) => v > 0);
  const earliestExpiry = loginExps.length
    ? Math.min(...loginExps)
    : expires.hatch_vml || null;
  return {
    cookies,
    expires,
    count: Object.keys(cookies).length,
    hasRequired: missing.length === 0,
    missing,
    earliestExpiry,
  };
}

const INLINE_PROMPT_LIMIT = 350_000;
const RECENT_KEEP_CHARS = 120_000;

const MUSE_THREAD_URL_RE = /^https:\/\/muse\.ai\/thread\/(?!new$)[A-Za-z0-9_-]+$/i;

export function sanitizeMuseThreadUrl(url) {
  const clean = String(url || "").trim().split(/[?#]/)[0].replace(/\/+$/, "");
  return MUSE_THREAD_URL_RE.test(clean) ? clean : "";
}

export function isValidMuseThreadUrl(url) {
  return Boolean(sanitizeMuseThreadUrl(url));
}

function makeTextAttachment(filename, text) {
  const b64 = textToBase64(text);
  return {
    filename,
    mime: "text/plain",
    b64,
    dataUrl: `data:text/plain;name=${filename};base64,${b64}`,
  };
}

function parseChatContentParts(content) {
  const images = [];
  if (typeof content === "string") {
    return { text: content.trim(), images };
  }
  if (!Array.isArray(content)) {
    return { text: "", images };
  }
  const textParts = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") {
      textParts.push(part);
      continue;
    }
    if (typeof part !== "object") continue;
    const ptype = String(part.type || "");
    if (ptype === "image_url" || ptype === "input_image") {
      const ref = typeof part.image_url === "object" ? part.image_url?.url : part.image_url;
      if (ref) images.push(String(ref));
    } else if (ptype === "text" || ptype === "input_text" || ptype === "output_text") {
      if (part.text) textParts.push(String(part.text));
    }
  }
  return { text: textParts.filter(Boolean).join("\n").trim(), images };
}

export function flattenChatMessages(messages) {
  const images = [];
  const turns = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || "user");
    const parsed = parseChatContentParts(msg.content);
    for (const img of parsed.images) images.push(img);
    if (parsed.text) turns.push([role, parsed.text]);
  }
  if (!turns.length) return { text: "", images, attachments: [] };

  const system = turns.filter(([r]) => r === "system" || r === "developer").map(([, t]) => t);
  const rest = turns.filter(([r]) => r !== "system" && r !== "developer");
  const instructions = system.length
    ? `<system_instructions>\n${system.join("\n\n")}\n</system_instructions>`
    : "";
  if (!rest.length) {
    if (instructions.length <= INLINE_PROMPT_LIMIT) {
      return { text: instructions, images, attachments: [] };
    }
    const att = makeTextAttachment("prompt_context.txt", instructions);
    return {
      text: `The full instructions are attached in prompt_context.txt; below is the tail:\n\n${instructions.slice(-RECENT_KEEP_CHARS)}`,
      images,
      attachments: [att],
    };
  }

  let body = "";
  let blocks = null;
  if (rest.length === 1 && rest[0][0] === "user") {
    body = rest[0][1];
  } else {
    const roleNames = {
      system: "System",
      developer: "System",
      user: "User",
      assistant: "Assistant",
      tool: "Tool Result",
    };
    blocks = rest.map(
      ([r, t]) => `[${roleNames[r] || r.charAt(0).toUpperCase() + r.slice(1)}]\n${t}`,
    );
    blocks.push(
      "[Instruction]\nContinue the conversation above and reply as the Assistant to the last User message. Output only the reply.",
    );
    body = blocks.join("\n\n");
  }

  const fullText = instructions ? `${instructions}\n\n${body}` : body;
  if (fullText.length <= INLINE_PROMPT_LIMIT) {
    return { text: fullText, images, attachments: [] };
  }

  const attachments = [];
  const prefix = instructions ? `${instructions}\n\n` : "";
  if (blocks) {
    const instructionBlock = blocks[blocks.length - 1];
    const msgBlocks = blocks.slice(0, -1);
    let splitIdx = msgBlocks.length - 1;
    let keptChars = msgBlocks[msgBlocks.length - 1].length;
    while (splitIdx > 0) {
      const candidateLen = msgBlocks[splitIdx - 1].length + 2;
      if (keptChars + candidateLen > RECENT_KEEP_CHARS) break;
      splitIdx -= 1;
      keptChars += candidateLen;
    }
    if (splitIdx > 0) {
      attachments.push(
        makeTextAttachment("conversation_history.txt", msgBlocks.slice(0, splitIdx).join("\n\n")),
      );
    }
    const keptBlocks = msgBlocks.slice(splitIdx);
    const lastIdx = keptBlocks.length - 1;
    if (keptBlocks[lastIdx].length > RECENT_KEEP_CHARS) {
      attachments.push(makeTextAttachment("latest_turn.txt", keptBlocks[lastIdx]));
      keptBlocks[lastIdx] =
        `[Notice] The full latest turn is attached in latest_turn.txt; below is its ending:\n${keptBlocks[lastIdx].slice(-RECENT_KEEP_CHARS)}`;
    }
    const historyNote =
      splitIdx > 0
        ? "The earlier conversation history is attached in conversation_history.txt. Below are the most recent messages:\n\n"
        : "";
    return {
      text: `${prefix}${historyNote}${[...keptBlocks, instructionBlock].join("\n\n")}`,
      images,
      attachments,
    };
  }

  attachments.push(makeTextAttachment("prompt_context.txt", body));
  return {
    text: `${prefix}The full prompt is attached in prompt_context.txt; below is the tail:\n\n${body.slice(-RECENT_KEEP_CHARS)}`,
    images,
    attachments,
  };
}

export function extractLatestUserTurn(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg || typeof msg !== "object") continue;
    if (String(msg.role || "").toLowerCase() !== "user") continue;
    const parsed = parseChatContentParts(msg.content);
    if (!parsed.text && !parsed.images.length) continue;
    if (parsed.text.length <= INLINE_PROMPT_LIMIT) {
      return { text: parsed.text, images: parsed.images, attachments: [] };
    }
    const att = makeTextAttachment("latest_turn.txt", parsed.text);
    return {
      text: `The full request is attached in latest_turn.txt; below is its tail:\n\n${parsed.text.slice(-RECENT_KEEP_CHARS)}`,
      images: parsed.images,
      attachments: [att],
    };
  }
  return flattenChatMessages(list);
}

export function buildMediaPrompt(prompt, kind, size = "", duration = null) {
  const hints = [];
  if (size) hints.push(`aspect ratio ${size}`);
  if (duration && Number(duration) > 0) hints.push(`${Number(duration)} seconds long`);
  const verb = kind === "image" ? "Generate an image" : "Generate a video";
  const suffix = hints.length ? ` (${hints.join(", ")})` : "";
  return `${verb}${suffix}: ${String(prompt || "").trim()}`;
}

export function detectMediaRefusal(text, kind = "video") {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const patterns = [
    /(?:video|image|media)\s+generation\s+(?:isn['\u2019]t|is\s+not)\s+available(?:\s+for\s+your\s+account)?/i,
    /generation\s+was\s+blocked\s+because/i,
    /cannot\s+generate\s+(?:a\s+)?(?:video|image)s?\s+(?:for\s+your\s+account|on\s+your\s+(?:current\s+)?plan)/i,
    /(?:don['\u2019]t|do\s+not)\s+have\s+access\s+to\s+(?:video|image)\s+generation/i,
  ];
  for (const re of patterns) {
    const match = re.exec(cleaned);
    if (match) {
      if (cleaned.length <= 260) return cleaned;
      const start = Math.max(0, Math.min(cleaned.length - 260, match.index - 80));
      return cleaned.slice(start, start + 260).trim();
    }
  }
  void kind;
  return null;
}

export function isTransientMediaFailure(text) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return false;
  return /\b(?:didn['\u2019]t generate(?:\s+this\s+time)?|couldn['\u2019]t generate(?:\s+this\s+time)?|failed to generate|(?:model|server|system|service)\s+(?:was|is)\s+overloaded|temporarily overloaded|high demand|ready to retry|try again in a moment)\b/i.test(
    cleaned,
  );
}

export function htmlBubbleToText(html, fallbackText = "") {
  const raw = String(html || "").trim();
  if (!raw) return String(fallbackText || "").trim();
  let s = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, code) => {
      return `\n\`\`\`\n${decodeEntities(code.replace(/<[^>]+>/g, ""))}\n\`\`\`\n`;
    })
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, code) => `\`${decodeEntities(code.replace(/<[^>]+>/g, ""))}\``)
    .replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, "**$1**")
    .replace(/<b[^>]*>([\s\S]*?)<\/b>/gi, "**$1**")
    .replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, "*$1*")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, "\n");
  s = decodeEntities(s.replace(/<[^>]+>/g, ""));
  s = s.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return s || String(fallbackText || "").trim();
}

function decodeEntities(text) {
  return String(text || "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractUsedPct(line) {
  const m =
    /(\d+(?:\.\d+)?)\s*%\s*(?:used|已用|已使用)/i.exec(line) ||
    /已(?:使)?用\s*(\d+(?:\.\d+)?)\s*%/.exec(line);
  if (!m) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) && val >= 0 && val <= 100 ? val : null;
}

export function parseUsageText(text) {
  const normalized = String(text || "").normalize("NFKC");
  const allLines = normalized
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter(Boolean);
  const startIdx = allLines.findIndex((ln) => ["usage", "用量", "使用量"].includes(ln.toLowerCase()));
  const sliced = startIdx >= 0 ? allLines.slice(startIdx + 1) : allLines;
  const endIdx = sliced.findIndex((ln) => ["language", "语言", "語言"].includes(ln.toLowerCase()));
  const lines = endIdx >= 0 ? sliced.slice(0, endIdx) : sliced;
  const joined = lines.join("\n");

  const plan = lines.find((ln) => /(?:\bplan\b|計劃|计划|方案)/i.test(ln)) || null;
  const resetMatch =
    /Weekly limit resets? on ([^\n]+)/i.exec(joined) ||
    /(?:每(?:週|周|星期)|週|周)(?:上限|限額|限额|額度|额度)(?:會|会|將|将)?(?:於|于|在)\s*([^\n]*?)\s*(?:重設|重置)\b/.exec(
      joined,
    );
  const resets_at = resetMatch ? resetMatch[1].trim() : null;
  const extraIdx = lines.findIndex((ln) =>
    /^(?:(?:Additional|Extra)\s+tokens|(?:額外|额外)(?:的)?(?:符元|符記|代幣|代币|令牌|憑證|凭证|tokens))/i.test(
      ln,
    ),
  );
  const mainLines = extraIdx >= 0 ? lines.slice(0, extraIdx) : lines;
  let weekly_used_pct = null;
  for (const ln of mainLines) {
    const pct = extractUsedPct(ln);
    if (pct !== null) {
      weekly_used_pct = pct;
      break;
    }
  }
  let extra_used_pct = null;
  let extra_left = null;
  if (extraIdx >= 0) {
    for (const ln of lines.slice(extraIdx)) {
      if (extra_used_pct === null) {
        const pct = extractUsedPct(ln);
        if (pct !== null) {
          extra_used_pct = pct;
        }
      }
      if (extra_left === null) {
        const paren = /\(([^)]+)\)/.exec(ln);
        if (paren) {
          extra_left = paren[1].trim();
        } else if (
          /\b\d+(?:\.\d+)?[KMBT]?\s+(?:tokens?|credits?|令牌|憑證|代幣)(?:\s+(?:left|remaining))?\b/i.test(
            ln,
          )
        ) {
          extra_left = ln.trim();
        }
      }
      if (extra_used_pct !== null && extra_left !== null) break;
    }
  }
  return {
    plan,
    weekly_used_pct,
    resets_at,
    extra_used_pct,
    extra_left,
    found: weekly_used_pct !== null || extra_used_pct !== null || extra_left !== null,
  };
}

export function pickMediaUrl(links, kind) {
  const extRe = kind === "video" ? VIDEO_EXT_RE : IMAGE_EXT_RE;
  const otherExtRe = kind === "video" ? IMAGE_EXT_RE : VIDEO_EXT_RE;
  const score = (u) => {
    const low = u.toLowerCase();
    const path = low.split("?")[0].split("#")[0];
    if (
      (kind === "video" && low.startsWith("data:image/")) ||
      (kind === "image" && low.startsWith("data:video/"))
    ) {
      return 0;
    }
    if (otherExtRe.test(path)) return 0;
    if (/\.metaaivm\.com\b/i.test(low) || low.startsWith("sandbox://")) return 0;
    if (
      /\/(?:avatars?|animations?|mascots?|icons?|landing|favicon)\//i.test(path) ||
      /^https?:\/\/(?:[^/]+\.)?muse\.ai\/(?:_next\/|api\/(?:hatch|falco|consent|marketing|session)|images\/|manifest\.json|thread|login|settings)(?:\/|$|\?)/i.test(
        u,
      )
    ) {
      return 0;
    }
    if (u.startsWith("blob:") || extRe.test(path)) return 3;
    if (MEDIA_HOST_TOKENS.some((h) => low.includes(h))) return 2;
    if (MEDIA_PATH_TOKENS.some((p) => low.includes(p))) return 1;
    return 0;
  };
  const cands = (Array.isArray(links) ? links : [])
    .map((u) => String(u || "").trim())
    .filter((u) => u && !/^(mailto:|javascript:)/i.test(u));
  cands.sort((a, b) => score(b) - score(a));
  return cands.length && score(cands[0]) > 0 ? cands[0] : null;
}

export function extensionFromMime(kind, mime = "") {
  const low = String(mime || "").toLowerCase();
  if (kind === "video") {
    if (low.includes("webm")) return "webm";
    if (low.includes("quicktime")) return "mov";
    return "mp4";
  }
  if (low.includes("jpeg") || low.includes("jpg")) return "jpg";
  if (low.includes("webp")) return "webp";
  return "png";
}

export function makeMediaFilename(kind, mime = "") {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const prefix = kind === "video" ? "vid" : "img";
  return `${prefix}_${hex}.${extensionFromMime(kind, mime)}`;
}

export function uint8ArrayToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function textToBase64(text) {
  return uint8ArrayToBase64(new TextEncoder().encode(String(text || "")));
}

export function randomJitterMs(minMs, maxMs) {
  const lo = Math.max(0, Math.floor(Number(minMs) || 0));
  const hi = Math.max(lo, Math.floor(Number(maxMs) || lo));
  if (hi <= lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

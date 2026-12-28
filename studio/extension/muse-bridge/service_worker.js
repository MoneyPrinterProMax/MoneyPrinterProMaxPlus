import { saveMediaItem } from "./media_idb.js";
import {
  buildMediaPrompt,
  buildTunnelWsUrl,
  detectMediaRefusal,
  extractEssentialMuseCookies,
  extractLatestUserTurn,
  flattenChatMessages,
  htmlBubbleToText,
  isTransientMediaFailure,
  isValidMuseThreadUrl,
  LOGIN_HINTS,
  makeMediaFilename,
  normalizeGatewayUrl,
  parsePairingInput,
  parseUsageText,
  pickMediaUrl,
  QUOTA_HINTS,
  randomJitterMs,
  REGION_BLOCK_HINTS,
  sanitizeMuseThreadUrl,
  STALL_HINTS,
  textToBase64,
  uint8ArrayToBase64,
} from "./muse_core.js";
import {
  domAttachFiles,
  domChatState,
  domClickQuotaEntry,
  domClickQuotaMenuItem,
  domClickRetryGeneration,
  domClickSend,
  domClickStop,
  domCloseFullresViewer,
  domCloseQuotaDialog,
  domComposerAttachmentState,
  domDenyApprovals,
  domFetchAsBase64,
  domFillText,
  domHydratePendingVideo,
  domIsInputEmpty,
  domLastBubbleMedia,
  domOpenFullresPreview,
  domOpenVideoViewer,
  domPageState,
  domReadQuotaDialog,
  domRenewSessionInPage,
  domResetCapturedMedia,
  domSubmitEnter,
  domViewerFullresImg,
  domViewerVideo,
} from "./muse_dom.js";

const STORAGE_KEYS = {
  CONFIG: "mppmp_bridge_config",
  TUNNEL: "mppmp_bridge_tunnel_status",
  WORKER: "mppmp_bridge_worker_state",
  LOGS: "mppmp_bridge_logs",
  TAB_ID: "mppmp_bridge_muse_tab_id",
};

const MUSE_HOME_URL = "https://muse.ai/thread/new";
const DEFAULT_PINNED_COMMIT = "6450d10c433306e88cbd8954a8bb461096b338e6";
const MEDIA_GRACE_MS = { image: 8_000, video: 90_000 };
const STALL_GIVE_UP_MS = 45_000;
const QUOTA_CACHE_MS = 30 * 60 * 1000;
const STABLE_POLLS_DONE = 4;
const STABLE_POLLS_FORCE = 200;

let offscreenCreating = null;
let workerState = {
  enabled: true,
  pinned_commit: "6450d10c433306e88cbd8954a8bb461096b338e6",
  accounts: [],
};
let tunnelStatus = {
  connected: false,
  connecting: false,
  wsUrl: "",
  gatewayUrl: "",
  sessionId: "",
  lastConnectedAt: 0,
  lastError: "",
  manualDisconnect: false,
};
let recentLogs = [];
let runtimeError = "";
let didInitialAutoSync = false;

const tasksMap = new Map();
const quotaCache = new Map();
let opTail = Promise.resolve();
let activeCancelCtx = null;

function appendLog(msg) {
  const stamp = new Date().toLocaleTimeString("vi-VN", { hour12: false });
  const line = `[${stamp}] ${msg}`;
  recentLogs = [...recentLogs.slice(-39), line];
  chrome.storage.local.set({ [STORAGE_KEYS.LOGS]: recentLogs }).catch(() => {});
}

function pushWorkerInfoNow() {
  getMuseCookieSummary()
    .catch(() => ({ hasRequired: false }))
    .then((cs) =>
      chrome.runtime.sendMessage({
        target: "offscreen",
        action: "update_info",
        info: buildWorkerInfo(cs.hasRequired),
      }),
    )
    .catch(() => {});
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepJitter(minMs, maxMs) {
  return sleep(randomJitterMs(minMs, maxMs));
}

async function loadBundledDefaultUrl() {
  try {
    const res = await fetch(chrome.runtime.getURL("default_config.json"));
    if (!res.ok) return "";
    const obj = await res.json();
    return normalizeGatewayUrl(obj?.gateway_url || "");
  } catch {
    return "";
  }
}

async function ensureConfig() {
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.CONFIG,
    STORAGE_KEYS.WORKER,
    STORAGE_KEYS.LOGS,
    STORAGE_KEYS.TUNNEL,
  ]);
  if (stored[STORAGE_KEYS.WORKER]) {
    workerState = {
      ...workerState,
      ...stored[STORAGE_KEYS.WORKER],
      pinned_commit: DEFAULT_PINNED_COMMIT,
    };
  }
  if (Array.isArray(stored[STORAGE_KEYS.LOGS])) {
    recentLogs = stored[STORAGE_KEYS.LOGS];
  }
  if (stored[STORAGE_KEYS.TUNNEL]) {
    tunnelStatus = { ...tunnelStatus, ...stored[STORAGE_KEYS.TUNNEL] };
  }
  let cfg = stored[STORAGE_KEYS.CONFIG] || {};
  let changed = false;
  if (!cfg.workerId) {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    cfg.workerId = `ext_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    changed = true;
  }
  if (!cfg.hostname) {
    cfg.hostname = "Chrome/Edge Extension";
    changed = true;
  }
  if (!cfg.gatewayUrl) {
    const bundledUrl = await loadBundledDefaultUrl();
    if (bundledUrl) {
      cfg.gatewayUrl = bundledUrl;
      changed = true;
    }
  }
  if (changed) {
    await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: cfg });
  }
  return cfg;
}

async function getMuseCookieSummary() {
  const all = await chrome.cookies.getAll({ domain: "muse.ai" });
  return extractEssentialMuseCookies(all);
}

function buildWorkerInfo(hasBrowserLogin = null) {
  const accounts = Array.isArray(workerState.accounts) ? workerState.accounts : [];
  const hasEnabled = accounts.some((a) => a && a.enabled && a.status !== "invalid");
  const isReady = Boolean(workerState.enabled) && (hasEnabled || Boolean(hasBrowserLogin));
  return {
    source_installed: true,
    has_previous_version: false,
    installed_commit: DEFAULT_PINNED_COMMIT,
    installed_version: "1.0.14-ext",
    previous_commit: "",
    chromium_available: true,
    running: isReady,
    runtime_error: runtimeError,
    logs: recentLogs.slice(-30),
  };
}

async function buildBootConfig() {
  const cfg = await ensureConfig();
  const cookies = await getMuseCookieSummary().catch(() => ({ hasRequired: false }));
  const wsUrl = buildTunnelWsUrl(cfg.gatewayUrl || "");
  return {
    gatewayUrl: cfg.gatewayUrl || "",
    wsUrl,
    token: String(cfg.token || "").trim(),
    workerId: cfg.workerId,
    hostname: cfg.hostname,
    manualDisconnect: Boolean(cfg.manualDisconnect),
    info: buildWorkerInfo(cookies.hasRequired),
  };
}

async function ensureOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL("offscreen.html")],
    });
    if (contexts.length > 0) return;
  }
  if (offscreenCreating) {
    await offscreenCreating;
    return;
  }
  offscreenCreating = chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Giữ kết nối WebSocket tới máy chủ MPPMP và truyền media",
  });
  try {
    await offscreenCreating;
  } finally {
    offscreenCreating = null;
  }
}

async function connectTunnel() {
  const boot = await buildBootConfig();
  if (!boot.wsUrl || !boot.token || boot.manualDisconnect) {
    return { ok: false, status: tunnelStatus };
  }
  await ensureOffscreenDocument();
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await chrome.runtime.sendMessage({
        target: "offscreen",
        action: "connect",
        config: boot,
      });
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await sleep(80);
      }
    }
  }
  throw lastErr;
}

async function syncBrowserCookiesToGateway(explicitLabel = "") {
  const cookieSummary = await getMuseCookieSummary();
  if (!cookieSummary.hasRequired) {
    return {
      ok: false,
      code: "NO_MUSE_SESSION",
      error: "Chưa đăng nhập https://muse.ai trên trình duyệt này",
      cookieSummary,
    };
  }
  const cfg = await ensureConfig();
  await ensureOffscreenDocument();
  const reqId = crypto.randomUUID();
  const res = await chrome.runtime.sendMessage({
    target: "offscreen",
    action: "send_ws_frame",
    frame: {
      type: "sync_browser_account",
      req_id: reqId,
      label: explicitLabel || cfg.accountLabel || "Trình duyệt cá nhân",
      cookies: cookieSummary.cookies,
      cookie_expires: cookieSummary.expires,
      activate: true,
    },
  });
  if (res?.ok) {
    appendLog(`Đã đồng bộ phiên muse.ai (${res.account?.label || "Extension"}) lên máy chủ`);
  }
  return { ...res, cookieSummary };
}

async function execMain(tabId, func, args = [], timeoutMs = 15_000) {
  const runOnce = async (ms) => {
    let timer = null;
    const execPromise = chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func,
      args,
    });
    void execPromise.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Trang muse.ai không phản hồi lệnh DOM (kiểm tra cửa sổ popup muse.ai)"));
      }, ms);
    });
    try {
      const results = await Promise.race([execPromise, timeoutPromise]);
      return results?.[0]?.result;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };
  try {
    return await runOnce(timeoutMs);
  } catch (err) {
    if (String(err?.message || "").includes("không phản hồi lệnh DOM")) {
      await chrome.tabs.update(tabId, { active: true, autoDiscardable: false }).catch(() => {});
      await sleep(400);
      return await runOnce(Math.max(timeoutMs, 20_000));
    }
    throw err;
  }
}

async function findExistingMuseTab() {
  const stored = await chrome.storage.session.get(STORAGE_KEYS.TAB_ID).catch(() => ({}));
  const savedId = stored?.[STORAGE_KEYS.TAB_ID];
  if (typeof savedId === "number") {
    try {
      const tab = await chrome.tabs.get(savedId);
      if (tab && tab.id) return tab;
    } catch {
      // Closed tab.
    }
  }
  const existing = await chrome.tabs.query({ url: "https://muse.ai/*" });
  const reusable = existing.find((t) => t.id && !t.discarded);
  if (reusable?.id) {
    await chrome.storage.session.set({ [STORAGE_KEYS.TAB_ID]: reusable.id }).catch(() => {});
    return reusable;
  }
  return null;
}

async function getOrCreateMuseTab({ requireChat = true } = {}) {
  let tab = await findExistingMuseTab();
  if (!tab) {
    const win = await chrome.windows.create({
      url: MUSE_HOME_URL,
      type: "popup",
      width: 980,
      height: 720,
      focused: false,
    });
    tab = win?.tabs?.[0] || null;
    if (!tab?.id) {
      throw new Error("Không mở được cửa sổ muse.ai trên trình duyệt");
    }
    await chrome.storage.session.set({ [STORAGE_KEYS.TAB_ID]: tab.id }).catch(() => {});
  } else if (requireChat && !/^https:\/\/muse\.ai\/thread(\/|$)/i.test(String(tab.url || ""))) {
    await chrome.tabs.update(tab.id, { url: MUSE_HOME_URL });
  }
  await chrome.tabs.update(tab.id, { active: true, autoDiscardable: false }).catch(() => {});
  await waitUntilPageReady(tab.id, 75_000, { requireChat });
  return tab.id;
}

async function waitUntilPageReady(tabId, timeoutMs = 75_000, { requireChat = true } = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastState = {};
  let triedWake = false;
  let wakeAt = 0;
  let didForceThreadNav = false;
  while (Date.now() < deadline) {
    try {
      lastState = (await execMain(tabId, domPageState)) || {};
      const path = String(lastState.path || "");
      const onThread = path === "/thread/new" || path.startsWith("/thread/");
      const lowHead = String(lastState.head || "").toLowerCase();
      if (!lastState.hasInput && REGION_BLOCK_HINTS.some((h) => lowHead.includes(h))) {
        const err = new Error(
          "muse.ai chặn vùng mạng hiện tại; hãy bật HMA VPN sang Mỹ (US) rồi tải lại tab muse.ai",
        );
        err.statusCode = 403;
        err.code = "upstream_region_blocked";
        throw err;
      }
      if (!lastState.hasInput && LOGIN_HINTS.some((h) => lowHead.includes(h))) {
        const err = new Error(
          "Phiên muse.ai hết hạn hoặc lỗi cookie; hãy mở https://muse.ai đăng nhập lại rồi bấm Đồng bộ ngay",
        );
        err.statusCode = 401;
        err.code = "upstream_auth_error";
        throw err;
      }
      if (requireChat) {
        if (lastState.ready && onThread) {
          return lastState;
        }
        if (
          lastState.idleVm &&
          !lastState.warmingUp &&
          triedWake &&
          Date.now() - wakeAt > 18_000 &&
          lastState.hasInput &&
          onThread
        ) {
          return lastState;
        }
        if (!triedWake && Date.now() - startedAt > 2_500 && lastState.connecting) {
          triedWake = true;
          wakeAt = Date.now();
          const wake = await execMain(tabId, domRenewSessionInPage).catch(() => null);
          if (wake?.status === 401 || wake?.status === 403) {
            const err = new Error(
              "Phiên muse.ai hết hạn hoặc lỗi cookie; hãy mở https://muse.ai đăng nhập lại rồi bấm Đồng bộ ngay",
            );
            err.statusCode = 401;
            err.code = "upstream_auth_error";
            throw err;
          }
        }
        if (!didForceThreadNav && Date.now() - startedAt > 10_000 && path && !onThread) {
          didForceThreadNav = true;
          await chrome.tabs.update(tabId, { url: MUSE_HOME_URL }).catch(() => {});
        }
      } else if (
        lastState.readyState === "complete" &&
        String(lastState.href || "").startsWith("https://muse.ai/")
      ) {
        return lastState;
      }
    } catch (err) {
      if (err?.statusCode === 401 || err?.statusCode === 403) throw err;
    }
    await sleep(300);
  }
  const err = new Error(
    `Trang muse.ai không phản hồi (path=${lastState.path || "?"}, input=${Boolean(lastState.hasInput)}, connecting=${Boolean(lastState.connecting)} - kiểm tra HMA VPN và đăng nhập muse.ai)`,
  );
  err.statusCode = 504;
  err.code = "upstream_timeout";
  throw err;
}

async function awaitThreadSurfaceReady(
  tabId,
  targetUrl,
  { requireExisting = false, timeoutMs = 75_000 } = {},
) {
  const curState = (await execMain(tabId, domPageState).catch(() => ({}))) || {};
  const needNav = !requireExisting || sanitizeMuseThreadUrl(curState.href || "") !== targetUrl;
  if (needNav) {
    await chrome.tabs.update(tabId, { url: targetUrl, active: true, autoDiscardable: false }).catch(() => {});
  } else {
    await chrome.tabs.update(tabId, { active: true, autoDiscardable: false }).catch(() => {});
  }
  const navStart = Date.now();
  const navDeadline = navStart + timeoutMs;
  let state = {};
  let woke = false;
  let wakeAt = 0;
  let readyOnTarget = false;
  while (Date.now() < navDeadline) {
    await sleep(300);
    try {
      state = (await execMain(tabId, domPageState)) || {};
      const lowHead = String(state.head || "").toLowerCase();
      if (!state.hasInput && REGION_BLOCK_HINTS.some((h) => lowHead.includes(h))) {
        const err = new Error(
          "muse.ai chặn vùng mạng hiện tại; hãy bật HMA VPN sang Mỹ (US) rồi tải lại tab muse.ai",
        );
        err.statusCode = 403;
        err.code = "upstream_region_blocked";
        throw err;
      }
      if (LOGIN_HINTS.some((h) => lowHead.includes(h)) && !state.hasInput) {
        const err = new Error("muse.ai chuyển về màn hình đăng nhập; hãy đăng nhập lại");
        err.statusCode = 401;
        err.code = "upstream_auth_error";
        throw err;
      }
      const pathOk = requireExisting
        ? state.path?.startsWith("/thread/") && state.path !== "/thread/new"
        : state.path === "/thread/new";
      if (requireExisting && state.ready && state.path === "/thread/new" && Date.now() - navStart > 1_500) {
        return false;
      }
      if (state.ready && pathOk) {
        readyOnTarget = true;
        break;
      }
      if (
        woke &&
        state.idleVm &&
        !state.warmingUp &&
        Date.now() - wakeAt > 18_000 &&
        state.hasInput &&
        pathOk
      ) {
        readyOnTarget = true;
        break;
      }
      if (!woke && state.connecting && Date.now() - navStart > 2_500) {
        woke = true;
        wakeAt = Date.now();
        await execMain(tabId, domRenewSessionInPage).catch(() => null);
      }
    } catch (err) {
      if (err?.statusCode === 401 || err?.statusCode === 403) throw err;
    }
  }
  if (!readyOnTarget) {
    if (requireExisting) return false;
    const err = new Error("Không mở được phiên chat mới trên muse.ai");
    err.statusCode = 504;
    err.code = "upstream_timeout";
    throw err;
  }
  const vmWaitStart = Date.now();
  const vmDeadline = vmWaitStart + 20_000;
  let vmWoke = woke;
  while (Date.now() < vmDeadline) {
    if (state.vmConnected) break;
    if (!vmWoke && Date.now() - vmWaitStart > 3_000) {
      vmWoke = true;
      await execMain(tabId, domRenewSessionInPage).catch(() => null);
    }
    await sleep(350);
    state = (await execMain(tabId, domPageState).catch(() => ({}))) || {};
  }
  await execMain(tabId, domCloseQuotaDialog).catch(() => {});
  await execMain(tabId, domResetCapturedMedia).catch(() => {});
  await sleepJitter(900, 1850);
  return true;
}

async function openFreshThread(tabId) {
  await awaitThreadSurfaceReady(tabId, MUSE_HOME_URL, { requireExisting: false, timeoutMs: 75_000 });
}

async function openExistingThread(tabId, threadUrl) {
  const cleanUrl = sanitizeMuseThreadUrl(threadUrl);
  if (!cleanUrl) return false;
  return awaitThreadSurfaceReady(tabId, cleanUrl, { requireExisting: true, timeoutMs: 45_000 });
}

async function resolveImageRef(ref) {
  const s = String(ref || "").trim();
  if (!s) return null;
  const dataMatch = /^data:([^;,]+)(?:;name=([^;,]+))?;base64,(.+)$/i.exec(s);
  if (dataMatch) {
    return { mime: dataMatch[1], filename: dataMatch[2] || "", b64: dataMatch[3] };
  }
  const resp = await fetch(s);
  if (!resp.ok) {
    throw new Error(`Không tải được ảnh tham chiếu (HTTP ${resp.status})`);
  }
  const mime = resp.headers.get("content-type") || "image/png";
  const bytes = new Uint8Array(await resp.arrayBuffer());
  return { mime, filename: "", b64: uint8ArrayToBase64(bytes) };
}

async function attachImages(tabId, imageRefs) {
  const loaded = [];
  for (let i = 0; i < imageRefs.length; i += 1) {
    const resolved = await resolveImageRef(imageRefs[i]);
    if (!resolved) continue;
    const lowMime = String(resolved.mime || "").toLowerCase();
    const ext = lowMime.includes("text/plain")
      ? "txt"
      : resolved.mime.split("/").pop().replace("jpeg", "jpg") || "png";
    const safeName = resolved.filename
      ? resolved.filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64)
      : `input_${i}.${ext}`;
    loaded.push({
      b64: resolved.b64,
      mime: resolved.mime,
      filename: safeName || `input_${i}.${ext}`,
    });
  }
  if (!loaded.length) return;
  await sleepJitter(350, 750);
  const res = await execMain(tabId, domAttachFiles, [loaded]);
  if (!res?.ok) {
    throw new Error(`Đính kèm ảnh tham chiếu thất bại: ${res?.err || "unknown"}`);
  }
  const waitStart = Date.now();
  const waitDeadline = waitStart + 20_000;
  let reattached = false;
  while (Date.now() < waitDeadline) {
    await sleepJitter(320, 520);
    const st = (await execMain(tabId, domComposerAttachmentState).catch(() => ({}))) || {};
    if ((st.previewCount || 0) >= loaded.length && !st.uploading) {
      await sleepJitter(1800, 3100);
      return;
    }
    if (!reattached && (st.previewCount || 0) === 0 && Date.now() - waitStart >= 5_000) {
      reattached = true;
      await execMain(tabId, domAttachFiles, [loaded]).catch(() => null);
    }
  }
  await sleepJitter(1800, 3100);
}

async function sendPrompt(tabId, prompt) {
  await sleepJitter(300, 650);
  const filled = await execMain(tabId, domFillText, [prompt]);
  if (!filled?.ok) {
    throw new Error(`Không nhập được prompt vào muse.ai: ${filled?.err || "unknown"}`);
  }
  await sleepJitter(850, 1750);
  const clickDeadline = Date.now() + 15_000;
  while (Date.now() < clickDeadline) {
    const status = await execMain(tabId, domClickSend);
    if (status === "clicked") return;
    await sleepJitter(280, 480);
  }
  await execMain(tabId, domSubmitEnter);
  await sleep(450);
  const empty = await execMain(tabId, domIsInputEmpty);
  if (!empty) {
    throw new Error("Không tìm thấy nút Gửi hoặc trang chưa nhận lệnh");
  }
}

async function readCheckedChatState(tabId) {
  const state = (await execMain(tabId, domChatState)) || {};
  const text = htmlBubbleToText(state.lastHtml || "", state.lastText || "");
  state.cleanText = text;
  const lowText = text.toLowerCase();
  const tailLow = String(state.tail || "").toLowerCase();
  const hit = QUOTA_HINTS.find((h) => tailLow.includes(h) && lowText.includes(h));
  if (hit && !state.generating) {
    const err = new Error(`Tài khoản muse.ai đã hết quota (${hit})`);
    err.statusCode = 429;
    err.code = "upstream_quota_exhausted";
    throw err;
  }
  return state;
}

function enqueueMuseOperation(taskId, fn) {
  const run = async () => {
    const ctx = {
      taskId,
      cancelled: false,
      tabId: null,
    };
    activeCancelCtx = ctx;
    try {
      return await fn(ctx);
    } finally {
      if (activeCancelCtx === ctx) {
        activeCancelCtx = null;
      }
    }
  };
  const next = opTail.then(run, run);
  opTail = next.catch(() => {});
  return next;
}

async function runChatCompletion(body) {
  const rawMessages = Array.isArray(body?.messages) ? body.messages : [];
  const requestedThread = sanitizeMuseThreadUrl(body?.muse_session?.thread_url || "");
  const fullFlat = flattenChatMessages(rawMessages);
  const fullAttachRefs = [
    ...fullFlat.images,
    ...(fullFlat.attachments || []).map((a) => a.dataUrl),
  ];
  if (!fullFlat.text && !fullAttachRefs.length) {
    const err = new Error("messages contain no text or images");
    err.statusCode = 400;
    throw err;
  }
  const outcome = await enqueueMuseOperation(null, async (ctx) => {
    const tabId = await getOrCreateMuseTab();
    ctx.tabId = tabId;
    const resumed =
      Boolean(requestedThread) && (await openExistingThread(tabId, requestedThread));
    let payloadTurn = fullFlat;
    if (resumed) {
      payloadTurn = extractLatestUserTurn(rawMessages);
    } else {
      await openFreshThread(tabId);
    }
    const attachRefs = [
      ...payloadTurn.images,
      ...(payloadTurn.attachments || []).map((a) => a.dataUrl),
    ];
    const base = await readCheckedChatState(tabId);
    await attachImages(tabId, attachRefs);
    await sendPrompt(tabId, payloadTurn.text || "Describe this image.");

    const startedAt = Date.now();
    let last = null;
    let stable = 0;
    let gotFirst = false;

    while (true) {
      if (ctx.cancelled) throw new Error("Đã hủy tác vụ");
      const elapsed = Date.now() - startedAt;
      if (elapsed > 180_000) throw new Error("muse.ai phản hồi quá thời gian chờ");
      if (!gotFirst && elapsed > 90_000) throw new Error("muse.ai không bắt đầu trả lời");
      await sleepJitter(350, 620);
      const st = await readCheckedChatState(tabId);
      if (st.approval) {
        await execMain(tabId, domDenyApprovals);
        continue;
      }
      const isNew = (st.agentCount || 0) > (base.agentCount || 0);
      const text = st.cleanText || "";
      if (!isNew || !text) {
        if (elapsed > STALL_GIVE_UP_MS && STALL_HINTS.some((h) => (st.tail || "").includes(h))) {
          throw new Error("Không gian làm việc muse.ai bị treo Connecting...");
        }
        continue;
      }
      gotFirst = true;
      if (text !== last) {
        last = text;
        stable = 0;
        continue;
      }
      stable += 1;
      if ((!st.generating && stable >= STABLE_POLLS_DONE) || stable >= STABLE_POLLS_FORCE) {
        let threadUrl = sanitizeMuseThreadUrl(st.href || "");
        if (!threadUrl) {
          const endPage = (await execMain(tabId, domPageState).catch(() => ({}))) || {};
          threadUrl = sanitizeMuseThreadUrl(endPage.href || "");
        }
        return { replyText: text, threadUrl };
      }
    }
  });

  const modelName = String(body?.model || "muse-spark-1.3");
  return {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    muse_thread_url: outcome.threadUrl || "",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: outcome.replyText },
        finish_reason: "stop",
      },
    ],
  };
}

async function runMediaGeneration(kind, promptText, imageRefs, timeoutMs, ctx, onProgress) {
  const tabId = await getOrCreateMuseTab();
  ctx.tabId = tabId;
  await openFreshThread(tabId);
  const base = await readCheckedChatState(tabId);
  await attachImages(tabId, imageRefs);
  await sendPrompt(tabId, promptText);

  let baseAtts = (base.attachments || []).length;
  let basePerfCount = base.perfCount || 0;
  let baseCount = base.agentCount || 0;
  let denied = false;
  let asked = false;
  let probedTextReply = false;
  let retriedDelivery = false;
  let retriedMissing = false;
  let overloadRetries = 0;
  let stillSendingSince = null;
  let textDoneAt = null;
  let pendingSince = null;
  let hydrateAttempts = 0;
  let emptyBubbleSince = null;
  let busy = false;
  let lastSt = base;
  let lastPending = false;
  let effectiveStart = Date.now();
  const graceMs = MEDIA_GRACE_MS[kind] || 8_000;
  const hardCapMs = kind === "video" ? 500_000 : 240_000;

  async function probeAndHydrateMedia(allowClick = false) {
    if (kind === "video") {
      const fromViewer = await upgradeVideoFromViewer(tabId);
      if (fromViewer?.src) {
        return { tabId, att: fromViewer };
      }
    }
    const pre = (await execMain(tabId, domLastBubbleMedia, [kind, basePerfCount])) || {};
    const preUrl = pickMediaUrl(pre.links || [], kind);
    if (preUrl) {
      return { tabId, att: { src: preUrl, kind, w: 0, h: 0 } };
    }
    await execMain(tabId, domHydratePendingVideo, [baseAtts, allowClick]).catch(() => {});
    await sleep(2_500);
    const afterSt = await readCheckedChatState(tabId);
    lastSt = afterSt;
    const afterFresh = (afterSt.attachments || [])
      .slice(baseAtts)
      .find((a) => a && a.src && a.kind === kind);
    if (afterFresh) {
      return { tabId, att: afterFresh };
    }
    const post = (await execMain(tabId, domLastBubbleMedia, [kind, basePerfCount])) || {};
    const postUrl = pickMediaUrl(post.links || [], kind);
    if (postUrl) {
      return { tabId, att: { src: postUrl, kind, w: 0, h: 0 } };
    }
    return null;
  }

  async function resubmitOnFreshThread() {
    stillSendingSince = null;
    await openFreshThread(tabId);
    const freshBase = await readCheckedChatState(tabId);
    baseCount = freshBase.agentCount || 0;
    baseAtts = (freshBase.attachments || []).length;
    basePerfCount = freshBase.perfCount || 0;
    lastSt = freshBase;
    await attachImages(tabId, imageRefs);
    await sendPrompt(tabId, promptText);
    effectiveStart = Date.now();
  }

  while (true) {
    if (ctx.cancelled) {
      await execMain(tabId, domClickStop).catch(() => {});
      const err = new Error("Đã hủy tác vụ");
      err.cancelled = true;
      throw err;
    }
    const elapsed = Date.now() - effectiveStart;
    if (elapsed >= hardCapMs || (elapsed >= timeoutMs && !busy)) {
      const note = (lastSt?.cleanText || "").slice(0, 90);
      throw new Error(
        `Sinh ${kind === "video" ? "video" : "ảnh"} trên muse.ai quá thời gian chờ (gen=${Boolean(lastSt?.generating)}, bubbles=${lastSt?.agentCount || 0}, pending=${lastPending}, note=${note})`,
      );
    }
    await sleepJitter(1100, 1750);
    const st = await readCheckedChatState(tabId);
    lastSt = st;
    const noProgressYet =
      (st.agentCount || 0) <= baseCount &&
      !(st.attachments || [])
        .slice(baseAtts)
        .some((a) => a && (a.kind === kind || String(a.tid || "").includes(kind)));
    if (st.stillSending && noProgressYet) {
      if (stillSendingSince === null) {
        stillSendingSince = Date.now();
      }
    } else {
      stillSendingSince = null;
    }
    const stalledSend =
      (st.deliveryFailed && noProgressYet && !st.generating) ||
      (stillSendingSince !== null && Date.now() - stillSendingSince >= 28_000);
    if (stalledSend) {
      await execMain(tabId, domClickStop).catch(() => {});
      if (retriedDelivery) {
        throw new Error("muse.ai bị kẹt gửi tin nhắn (Still sending / Delivery not confirmed)");
      }
      retriedDelivery = true;
      await resubmitOnFreshThread();
      continue;
    }
    if (
      (st.agentCount || 0) > baseCount &&
      st.missingImagesReply &&
      !st.generating &&
      imageRefs.length > 0
    ) {
      await execMain(tabId, domClickStop).catch(() => {});
      if (retriedMissing) {
        throw new Error("muse.ai không nhận được ảnh tham chiếu (@Image1/@Image2)");
      }
      retriedMissing = true;
      await resubmitOnFreshThread();
      continue;
    }
    if (st.approval) {
      await execMain(tabId, domDenyApprovals);
      denied = true;
      textDoneAt = null;
      continue;
    }
    if (onProgress) {
      onProgress(Math.min(95, Math.floor((elapsed / timeoutMs) * 100)));
    }
    const newAtts = (st.attachments || []).slice(baseAtts);
    const fresh = newAtts.find((a) => a && a.src && a.kind === kind);
    if (fresh) {
      return { tabId, att: fresh };
    }
    const hasPending = newAtts.some((a) => a && (a.kind === kind || String(a.tid || "").includes(kind)));
    lastPending = hasPending;
    busy = Boolean(st.generating) || hasPending;

    const hasNewAgent = (st.agentCount || 0) > baseCount;
    const text = st.cleanText || "";

    if (!hasNewAgent && !st.generating && !hasPending) {
      if (elapsed > STALL_GIVE_UP_MS && STALL_HINTS.some((h) => (st.tail || "").includes(h))) {
        throw new Error("Không gian làm việc muse.ai bị treo Connecting...");
      }
      if (elapsed > 60_000) {
        throw new Error("muse.ai không bắt đầu tạo cảnh sau 60s (kiểm tra cửa sổ muse.ai / VPN)");
      }
    }

    if (hasNewAgent && text && !st.generating) {
      const refusal = detectMediaRefusal(text, kind);
      if (refusal) {
        const err = new Error(refusal);
        err.statusCode = 403;
        err.code = "upstream_feature_unavailable";
        throw err;
      }
    }

    if (
      hasNewAgent &&
      !st.generating &&
      !hasPending &&
      (st.retryableFailure || isTransientMediaFailure(text))
    ) {
      if (overloadRetries >= 2) {
        const err = new Error(
          `Mô hình muse.ai đang quá tải sau ${overloadRetries} lần tự thử lại: ${text.slice(0, 180)}`,
        );
        err.statusCode = 503;
        err.code = "upstream_overloaded";
        throw err;
      }
      const waitMs =
        overloadRetries === 0 ? randomJitterMs(8_000, 13_500) : randomJitterMs(18_000, 26_000);
      for (let waited = 0; waited < waitMs; waited += 500) {
        if (ctx.cancelled) {
          await execMain(tabId, domClickStop).catch(() => {});
          const err = new Error("Đã hủy tác vụ");
          err.cancelled = true;
          throw err;
        }
        await sleep(500);
      }
      overloadRetries += 1;
      baseCount = st.agentCount || 0;
      baseAtts = (st.attachments || []).length;
      basePerfCount = st.perfCount || 0;
      stillSendingSince = null;
      emptyBubbleSince = null;
      textDoneAt = null;
      pendingSince = null;
      hydrateAttempts = 0;
      probedTextReply = false;
      effectiveStart = Date.now();
      await sleepJitter(500, 1100);
      const r = await execMain(tabId, domClickRetryGeneration).catch(() => null);
      if (!r?.clicked) {
        await sendPrompt(tabId, `Retry generating the ${kind}.`);
      }
      continue;
    }

    let pendingElapsed = 0;
    if (hasPending) {
      textDoneAt = null;
      if (st.generating) {
        pendingSince = null;
        continue;
      }
      if (pendingSince === null) {
        pendingSince = Date.now();
      }
      pendingElapsed = Date.now() - pendingSince;
      const hydrateDelays = [1_200, 6_000, 14_000, 25_000, 40_000];
      if (hydrateAttempts < hydrateDelays.length && pendingElapsed >= hydrateDelays[hydrateAttempts]) {
        const allowClick = hydrateAttempts >= 1;
        hydrateAttempts += 1;
        const foundPending = await probeAndHydrateMedia(allowClick);
        if (foundPending) {
          return foundPending;
        }
      }
      if (kind === "video" && (st.fsDownloadFailed || pendingElapsed > 65_000)) {
        const err = new Error(
          "Phiên VM muse.ai không tải được tệp video (Stream reset / hết hạn mức VM) - cần đổi tài khoản",
        );
        err.statusCode = 429;
        err.code = "upstream_quota_exhausted";
        throw err;
      }
      if (pendingElapsed < graceMs) {
        continue;
      }
    } else {
      pendingSince = null;
    }

    if (hasNewAgent && !text && !st.generating && !hasPending) {
      if (emptyBubbleSince === null) {
        emptyBubbleSince = Date.now();
      }
      if (Date.now() - emptyBubbleSince >= 5_000) {
        const probeEmpty =
          (await execMain(tabId, domLastBubbleMedia, [kind, basePerfCount])) || {};
        const emptyUrl = pickMediaUrl(probeEmpty.links || [], kind);
        if (emptyUrl) {
          return { tabId, att: { src: emptyUrl, kind, w: 0, h: 0 } };
        }
        if (!asked) {
          asked = true;
          emptyBubbleSince = null;
          pendingSince = null;
          hydrateAttempts = 0;
          probedTextReply = false;
          baseCount = st.agentCount || 0;
          await sendPrompt(
            tabId,
            `Please attach the final ${kind} file here in the chat${denied ? " instead of uploading it." : ", as a single attachment."}`,
          );
        } else {
          throw new Error(`muse.ai trả về phản hồi rỗng không có tệp ${kind}`);
        }
      }
      continue;
    } else {
      emptyBubbleSince = null;
    }

    if ((hasNewAgent || hasPending) && (text || hasPending) && !st.generating) {
      if (textDoneAt === null) {
        textDoneAt = Date.now();
      }
      if (kind === "video" && !hasPending && !probedTextReply && Date.now() - textDoneAt >= 4_000) {
        probedTextReply = true;
        const foundEarly = await probeAndHydrateMedia();
        if (foundEarly) {
          return foundEarly;
        }
      }
      const settleWaitMs = hasPending ? graceMs : Math.min(graceMs, 20_000);
      const settled = hasPending
        ? pendingElapsed >= graceMs
        : Date.now() - textDoneAt >= settleWaitMs;
      if (settled) {
        const probe = (await execMain(tabId, domLastBubbleMedia, [kind, basePerfCount])) || {};
        const url = pickMediaUrl(probe.links || [], kind);
        if (url) {
          return { tabId, att: { src: url, kind, w: 0, h: 0 } };
        }
        if (!asked) {
          asked = true;
          textDoneAt = null;
          pendingSince = null;
          hydrateAttempts = 0;
          probedTextReply = false;
          baseCount = st.agentCount || 0;
          await sendPrompt(
            tabId,
            `Please attach the final ${kind} file here in the chat${denied ? " instead of uploading it." : ", as a single attachment."}`,
          );
          continue;
        }
        throw new Error(
          text
            ? `muse.ai chỉ trả lời chữ mà không xuất ${kind}: ${text.slice(0, 260)}`
            : `muse.ai tạo thẻ ${kind} nhưng không tải được liên kết media`,
        );
      }
    } else if (!hasPending) {
      textDoneAt = null;
    }
  }
}

async function upgradeImageToFullres(tabId, previewAtt) {
  const openedRes = await execMain(tabId, domOpenFullresPreview).catch(() => "missing");
  if (openedRes !== "clicked") {
    return { opened: false, fullAtt: null };
  }
  const previewArea = (Number(previewAtt?.w) || 0) * (Number(previewAtt?.h) || 0);
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    await sleep(400);
    const found = await execMain(tabId, domViewerFullresImg).catch(() => null);
    if (found?.src && (Number(found.w) || 0) * (Number(found.h) || 0) > previewArea) {
      return { opened: true, fullAtt: found };
    }
  }
  return { opened: true, fullAtt: null };
}

async function upgradeVideoFromViewer(tabId) {
  const openedRes = await execMain(tabId, domOpenVideoViewer).catch(() => "missing");
  if (openedRes !== "clicked") {
    return null;
  }
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await sleep(400);
      const found = await execMain(tabId, domViewerVideo).catch(() => null);
      if (found?.src) {
        return { src: found.src, kind: "video", w: found.w || 0, h: found.h || 0 };
      }
    }
    return null;
  } finally {
    await execMain(tabId, domCloseFullresViewer).catch(() => {});
  }
}

function launchMediaTask(kind, body) {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [oldId, oldTask] of tasksMap.entries()) {
    if ((oldTask?.created_at || 0) < nowSec - 3600) {
      tasksMap.delete(oldId);
    }
  }
  const id = `${kind === "video" ? "vid" : "img"}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const modelName = String(body?.model || (kind === "video" ? "muse-video" : "muse-image"));
  const task = {
    id,
    object: kind === "video" ? "video" : "image.task",
    status: "queued",
    progress: 0,
    created_at: Math.floor(Date.now() / 1000),
    model: modelName,
    result: null,
    error: null,
    _cancelled: false,
  };
  tasksMap.set(id, task);

  const refs = [];
  if (kind === "image") {
    if (Array.isArray(body?.image)) {
      refs.push(...body.image.slice(0, 4));
    } else if (body?.image) {
      refs.push(body.image);
    }
  } else {
    const first = body?.image || body?.input_reference;
    if (first) refs.push(first);
    if (body?.end_image) refs.push(body.end_image);
  }

  const promptText = buildMediaPrompt(
    body?.prompt || "",
    kind,
    body?.size || "",
    kind === "video" ? body?.duration || body?.seconds || null : null,
  );
  const timeoutMs = kind === "video" ? 420_000 : 210_000;

  enqueueMuseOperation(id, async (ctx) => {
    if (task._cancelled) {
      task.status = "cancelled";
      return;
    }
    task.status = "running";
    appendLog(`Bắt đầu ${kind === "video" ? "tạo video" : "tạo ảnh"} (${id})`);
    pushWorkerInfoNow();
    try {
      const { tabId, att } = await runMediaGeneration(
        kind,
        promptText,
        refs,
        timeoutMs,
        ctx,
        (pct) => {
          task.progress = pct;
        },
      );
      if (task._cancelled) {
        task.status = "cancelled";
        return;
      }
      let downloaded;
      let openedFullres = false;
      try {
        if (kind === "image") {
          const up = await upgradeImageToFullres(tabId, att);
          openedFullres = up.opened;
          if (up.fullAtt?.src) {
            const fullDl = await execMain(
              tabId,
              domFetchAsBase64,
              [up.fullAtt.src, kind],
              105_000,
            ).catch(() => null);
            if (fullDl?.ok && fullDl.b64) {
              downloaded = fullDl;
            }
          }
        }
        if (!downloaded && att?.src) {
          downloaded = await execMain(tabId, domFetchAsBase64, [att.src, kind], 105_000);
        }
        if ((!downloaded?.ok || !downloaded.b64) && kind === "video") {
          const fromViewer = await upgradeVideoFromViewer(tabId);
          if (fromViewer?.src) {
            downloaded = await execMain(tabId, domFetchAsBase64, [fromViewer.src, kind], 105_000);
          }
          if (!downloaded?.ok || !downloaded.b64) {
            await execMain(tabId, domHydratePendingVideo, [0, true]).catch(() => {});
            await sleep(5_000);
            const retryProbe = (await execMain(tabId, domLastBubbleMedia, [kind, 0])) || {};
            const retryUrl = pickMediaUrl(retryProbe.links || [], kind);
            if (retryUrl) {
              downloaded = await execMain(tabId, domFetchAsBase64, [retryUrl, kind], 105_000);
            }
          }
        }
      } finally {
        if (openedFullres) {
          await execMain(tabId, domCloseFullresViewer).catch(() => {});
        }
        if (kind === "video") {
          await execMain(tabId, domCloseQuotaDialog).catch(() => {});
        }
      }
      if (!downloaded?.ok || !downloaded.b64) {
        throw new Error(`Tải ${kind} từ muse.ai thất bại: ${downloaded?.err || "empty"}`);
      }
      const mime = downloaded.mime || (kind === "video" ? "video/mp4" : "image/png");
      const filename = makeMediaFilename(kind, mime);
      await saveMediaItem({ name: filename, mime, b64: downloaded.b64 });
      const localUrl = `http://127.0.0.1:23264/v1/media/${filename}`;
      task.progress = 100;
      task.status = "succeeded";
      if (kind === "image") {
        task.result = {
          created: Math.floor(Date.now() / 1000),
          data: [{ url: localUrl, revised_prompt: String(body?.prompt || "") }],
        };
      } else {
        task.result = {
          url: localUrl,
          mime,
          width: att.w || null,
          height: att.h || null,
        };
      }
      appendLog(`Hoàn thành ${kind === "video" ? "video" : "ảnh"} (${filename})`);
      pushWorkerInfoNow();
    } catch (err) {
      if (err?.cancelled || task._cancelled) {
        task.status = "cancelled";
        return;
      }
      task.status = "failed";
      task.error = {
        code: err?.code || "upstream_error",
        message: err instanceof Error ? err.message : String(err),
      };
      appendLog(`Lỗi ${kind} (${id}): ${task.error.message}`);
      pushWorkerInfoNow();
    }
  });

  return task;
}

function publicTaskView(task) {
  return {
    id: task.id,
    object: task.object,
    status: task.status,
    progress: task.progress,
    created_at: task.created_at,
    model: task.model,
    result: task.result,
    error: task.error,
  };
}

async function readQuotaOverBrowser(accountId, refresh = false) {
  const cached = quotaCache.get(accountId);
  if (!refresh && cached && Date.now() - cached.checked_at * 1000 < QUOTA_CACHE_MS) {
    return { account_id: accountId, quota: cached };
  }
  const parsed = await enqueueMuseOperation(null, async (ctx) => {
    const tabId = await getOrCreateMuseTab();
    ctx.tabId = tabId;
    await waitUntilPageReady(tabId, 20_000);
    await execMain(tabId, domCloseQuotaDialog).catch(() => {});
    await sleep(100);
    try {
      const openedEntry = await execMain(tabId, domClickQuotaEntry);
      if (!openedEntry) {
        return { ...parseUsageText(""), error: "settings entry not found" };
      }
      let openedItem = false;
      for (let i = 0; i < 20; i += 1) {
        await sleep(150);
        if (await execMain(tabId, domClickQuotaMenuItem)) {
          openedItem = true;
          break;
        }
      }
      if (!openedItem) {
        return { ...parseUsageText(""), error: "settings menu item not found" };
      }
      const deadline = Date.now() + 10_000;
      let latest = parseUsageText("");
      while (Date.now() < deadline) {
        await sleep(220);
        const text = await execMain(tabId, domReadQuotaDialog);
        latest = parseUsageText(text);
        if (latest.found) return latest;
      }
      return latest;
    } finally {
      await execMain(tabId, domCloseQuotaDialog).catch(() => {});
    }
  });

  const snapshot = {
    ...parsed,
    source: "browser",
    checked_at: Date.now() / 1000,
    fetched_at: Date.now() / 1000,
  };
  quotaCache.set(accountId, snapshot);
  return { account_id: accountId, quota: snapshot };
}

function jsonRpcReply(status, payload) {
  return {
    ok: true,
    status,
    headers: { "content-type": "application/json" },
    body_b64: textToBase64(JSON.stringify(payload)),
  };
}

async function applyActiveAccountCookies(activeAcc) {
  if (!activeAcc?.cookies?.hatch_sess) return false;
  const current = await getMuseCookieSummary().catch(() => ({ cookies: {} }));
  if (current.cookies?.hatch_sess === activeAcc.cookies.hatch_sess) {
    return false;
  }
  const existingList = await chrome.cookies.getAll({ domain: "muse.ai" }).catch(() => []);
  const existingByName = new Map();
  for (const item of Array.isArray(existingList) ? existingList : []) {
    if (item?.name && !existingByName.has(item.name)) {
      existingByName.set(item.name, item);
    }
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const expMap = activeAcc.cookie_expires || {};
  for (const [name, value] of Object.entries(activeAcc.cookies)) {
    if (!value) continue;
    const existing = existingByName.get(name);
    const rawExp = Number(expMap[name] || 0);
    const cookieDetails = {
      url: "https://muse.ai/",
      name,
      value: String(value),
      path: "/",
      secure: true,
      httpOnly: existing ? Boolean(existing.httpOnly) : name === "hatch_sess" || name.startsWith("__Host-"),
      expirationDate: rawExp > nowSec + 3600 ? rawExp : nowSec + 7 * 86400,
    };
    if (!name.startsWith("__Host-") && existing?.domain?.startsWith(".")) {
      cookieDetails.domain = ".muse.ai";
    }
    await chrome.cookies.set(cookieDetails).catch(() => {});
  }
  const tab = await findExistingMuseTab().catch(() => null);
  if (tab?.id) {
    await chrome.tabs.reload(tab.id).catch(() => {});
  }
  appendLog(`Đã chuyển phiên trình duyệt sang ${activeAcc.label || activeAcc.id}`);
  return true;
}

async function handleRpcRequest(req) {
  const method = String(req?.method || "GET").toUpperCase();
  const path = String(req?.path || "/");
  const params = req?.params || {};
  const body = req?.json;

  try {
    if (path === "/healthz") {
      return jsonRpcReply(200, { ok: true, driver: "browser-extension" });
    }

    if (path === "/__worker__/sync" && method === "POST") {
      const accounts = Array.isArray(body?.accounts) ? body.accounts : [];
      workerState = {
        enabled: body?.enabled ?? true,
        pinned_commit: DEFAULT_PINNED_COMMIT,
        accounts,
      };
      await chrome.storage.local.set({ [STORAGE_KEYS.WORKER]: workerState });
      const activeAcc = accounts.find((a) => a && a.enabled && a.status !== "invalid");
      const forceSwitch = Boolean(body?.force_switch);
      const current = await getMuseCookieSummary().catch(() => ({ hasRequired: false, cookies: {} }));
      if (activeAcc?.cookies?.hatch_sess && (forceSwitch || !current.hasRequired)) {
        await applyActiveAccountCookies(activeAcc);
      } else if (
        !forceSwitch &&
        current.hasRequired &&
        (!activeAcc || current.cookies?.hatch_sess !== activeAcc.cookies?.hatch_sess)
      ) {
        didInitialAutoSync = true;
        void syncBrowserCookiesToGateway().catch(() => {});
      } else if (!current.hasRequired && !didInitialAutoSync) {
        didInitialAutoSync = true;
        void syncBrowserCookiesToGateway().catch(() => {});
      }
      const cookies = await getMuseCookieSummary().catch(() => ({ hasRequired: false }));
      return jsonRpcReply(200, { ok: true, info: buildWorkerInfo(cookies.hasRequired) });
    }

    if (path === "/__worker__/status") {
      const cookies = await getMuseCookieSummary().catch(() => ({ hasRequired: false }));
      return jsonRpcReply(200, { ok: true, info: buildWorkerInfo(cookies.hasRequired) });
    }

    if (path === "/__worker__/restart" && method === "POST") {
      quotaCache.clear();
      runtimeError = "";
      appendLog("Đã làm mới trạng thái Extension");
      const cookies = await getMuseCookieSummary().catch(() => ({ hasRequired: false }));
      return jsonRpcReply(200, { ok: true, info: buildWorkerInfo(cookies.hasRequired) });
    }

    if (path === "/__worker__/update" && method === "POST") {
      const requestedSha = String(body?.target_sha || "").trim() || DEFAULT_PINNED_COMMIT;
      if (requestedSha !== DEFAULT_PINNED_COMMIT) {
        return jsonRpcReply(400, {
          error: {
            code: "EXTENSION_UPDATE_REQUIRES_REBUILD",
            message: `Extension trình duyệt đang ghim commit ${DEFAULT_PINNED_COMMIT.slice(0, 7)}; cần cập nhật gói Extension`,
          },
        });
      }
      workerState.pinned_commit = requestedSha;
      await chrome.storage.local.set({ [STORAGE_KEYS.WORKER]: workerState });
      const cookies = await getMuseCookieSummary().catch(() => ({ hasRequired: false }));
      return jsonRpcReply(200, { ok: true, info: buildWorkerInfo(cookies.hasRequired) });
    }

    if (path === "/__worker__/rollback" && method === "POST") {
      return jsonRpcReply(400, {
        error: {
          code: "NO_PREVIOUS_VERSION",
          message: "Extension trình duyệt không hỗ trợ rollback trực tuyến",
        },
      });
    }

    if (path === "/admin/accounts" && method === "GET") {
      const list = (workerState.accounts || []).map((a) => ({
        id: a.id,
        label: a.label,
        enabled: Boolean(a.enabled),
        status: a.status || "active",
        meta: a.meta || {},
      }));
      return jsonRpcReply(200, { data: list });
    }

    const patchAccMatch = /^\/admin\/accounts\/([^/]+)$/.exec(path);
    if (patchAccMatch && method === "PATCH") {
      const accId = decodeURIComponent(patchAccMatch[1]);
      for (const acc of workerState.accounts || []) {
        if (acc.id === accId && typeof body?.enabled === "boolean") {
          acc.enabled = body.enabled;
        }
      }
      return jsonRpcReply(200, { ok: true });
    }

    const resetMatch = /^\/admin\/accounts\/([^/]+)\/reset$/.exec(path);
    if (resetMatch && method === "POST") {
      const accId = decodeURIComponent(resetMatch[1]);
      for (const acc of workerState.accounts || []) {
        if (acc.id === accId) {
          acc.status = "active";
          acc.cooldown_until = 0;
          acc.last_error = null;
        }
      }
      return jsonRpcReply(200, { status: "active" });
    }

    const renewMatch = /^\/admin\/accounts\/([^/]+)\/renew$/.exec(path);
    if (renewMatch && method === "POST") {
      const tabId = await getOrCreateMuseTab({ requireChat: false });
      const res = await execMain(tabId, domRenewSessionInPage);
      return jsonRpcReply(res?.ok ? 200 : 401, res || { ok: false, error: "renew failed" });
    }

    const quotaMatch = /^\/admin\/accounts\/([^/]+)\/quota$/.exec(path);
    if (quotaMatch && method === "GET") {
      const accId = decodeURIComponent(quotaMatch[1]);
      const data = await readQuotaOverBrowser(accId, String(params.refresh || "") === "true");
      return jsonRpcReply(200, data);
    }

    if (path === "/v1/chat/completions" && method === "POST") {
      const data = await runChatCompletion(body);
      return jsonRpcReply(200, data);
    }

    if (path === "/v1/images/generations" && method === "POST") {
      const task = launchMediaTask("image", body);
      return jsonRpcReply(200, publicTaskView(task));
    }

    const imgGetMatch = /^\/v1\/images\/generations\/([^/]+)$/.exec(path);
    if (imgGetMatch && method === "GET") {
      const task = tasksMap.get(imgGetMatch[1]);
      if (!task) return jsonRpcReply(404, { error: { code: "not_found", message: "task not found" } });
      return jsonRpcReply(200, publicTaskView(task));
    }

    if (path === "/v1/videos" && method === "POST") {
      const task = launchMediaTask("video", body);
      return jsonRpcReply(200, publicTaskView(task));
    }

    const vidGetMatch = /^\/v1\/videos\/([^/]+)$/.exec(path);
    if (vidGetMatch && method === "GET") {
      const task = tasksMap.get(vidGetMatch[1]);
      if (!task) return jsonRpcReply(404, { error: { code: "not_found", message: "task not found" } });
      return jsonRpcReply(200, publicTaskView(task));
    }

    const cancelMatch = /^\/admin\/tasks\/([^/]+)\/cancel$/.exec(path);
    if (cancelMatch && method === "POST") {
      const taskId = cancelMatch[1];
      const task = tasksMap.get(taskId);
      if (task) {
        task._cancelled = true;
        if (task.status === "queued") {
          task.status = "cancelled";
        }
      }
      if (activeCancelCtx && activeCancelCtx.taskId === taskId) {
        activeCancelCtx.cancelled = true;
        if (activeCancelCtx.tabId) {
          await execMain(activeCancelCtx.tabId, domClickStop).catch(() => {});
        }
      }
      return jsonRpcReply(200, { cancelled: Boolean(task) });
    }

    return jsonRpcReply(404, { error: { code: "not_found", message: `Unsupported route ${path}` } });
  } catch (err) {
    const status = err?.statusCode || 502;
    const message = err instanceof Error ? err.message : String(err);
    const code = err?.code || "upstream_error";
    appendLog(`Lỗi ${path}: ${message}`);
    return jsonRpcReply(status, { error: { code, message } });
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return false;

  if (message.target === "sw") {
    if (message.action === "get_tunnel_boot_config") {
      buildBootConfig()
        .then((config) => sendResponse({ ok: true, config }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (message.action === "get_worker_info") {
      getMuseCookieSummary()
        .then((cs) => sendResponse({ ok: true, info: buildWorkerInfo(cs.hasRequired) }))
        .catch(() => sendResponse({ ok: true, info: buildWorkerInfo(false) }));
      return true;
    }

    if (message.action === "tunnel_status_update") {
      tunnelStatus = { ...tunnelStatus, ...(message.status || {}) };
      chrome.storage.local.set({ [STORAGE_KEYS.TUNNEL]: tunnelStatus }).catch(() => {});
      sendResponse({ ok: true });
      return false;
    }

    if (message.action === "tunnel_hello_ack") {
      didInitialAutoSync = false;
      appendLog(`Đã kết nối đường hầm (${message.sessionId || "ok"})`);
      sendResponse({ ok: true });
      return false;
    }

    if (message.action === "tunnel_url_upgraded") {
      const upgradedUrl = normalizeGatewayUrl(message.gatewayUrl || "");
      if (!upgradedUrl) {
        sendResponse({ ok: false });
        return false;
      }
      ensureConfig()
        .then((cfg) =>
          chrome.storage.local.set({
            [STORAGE_KEYS.CONFIG]: { ...cfg, gatewayUrl: upgradedUrl },
          }),
        )
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (message.action === "rpc_request") {
      handleRpcRequest(message.req)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
  }

  if (message.target === "popup_action") {
    if (message.action === "get_popup_state") {
      Promise.all([ensureConfig(), getMuseCookieSummary().catch(() => ({ hasRequired: false, missing: [] })), ensureOffscreenDocument().catch(() => {})])
        .then(async ([cfg, cookies]) => {
          const live = await chrome.runtime
            .sendMessage({ target: "offscreen", action: "get_status" })
            .catch(() => null);
          const status = live?.status || tunnelStatus;
          sendResponse({
            ok: true,
            config: cfg,
            status,
            cookies,
            logs: recentLogs.slice(-10),
          });
        })
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (message.action === "save_and_connect") {
      (async () => {
        const cfg = await ensureConfig();
        const parsed = parsePairingInput(message.pairingInput || "", message.gatewayUrl || cfg.gatewayUrl);
        if (parsed.error || !parsed.token) {
          return { ok: false, error: parsed.error || "Vui lòng nhập Mã kết nối hoặc Token" };
        }
        const gatewayUrl = normalizeGatewayUrl(parsed.gatewayUrl || message.gatewayUrl || cfg.gatewayUrl);
        if (!gatewayUrl) {
          return { ok: false, error: "Địa chỉ máy chủ không hợp lệ" };
        }
        const nextCfg = {
          ...cfg,
          gatewayUrl,
          token: parsed.token,
          manualDisconnect: false,
        };
        await chrome.storage.local.set({ [STORAGE_KEYS.CONFIG]: nextCfg });
        appendLog(`Đang kết nối tới ${gatewayUrl}`);
        const res = await connectTunnel();
        return { ok: true, config: nextCfg, status: res?.status || tunnelStatus };
      })()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (message.action === "disconnect") {
      (async () => {
        const cfg = await ensureConfig();
        await chrome.storage.local.set({
          [STORAGE_KEYS.CONFIG]: { ...cfg, manualDisconnect: true },
        });
        await chrome.runtime
          .sendMessage({ target: "offscreen", action: "disconnect" })
          .catch(() => {});
        appendLog("Đã ngắt kết nối thủ công");
        return { ok: true };
      })()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (message.action === "sync_now") {
      syncBrowserCookiesToGateway(message.label || "")
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
  }

  return false;
});

async function bootstrapExtension() {
  chrome.alarms.create("mppmp-keepalive", { periodInMinutes: 1 });
  const boot = await buildBootConfig();
  if (boot.wsUrl && boot.token && !boot.manualDisconnect) {
    await connectTunnel().catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void bootstrapExtension();
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrapExtension();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "mppmp-keepalive") {
    void (async () => {
      const boot = await buildBootConfig();
      if (!boot.wsUrl || !boot.token || boot.manualDisconnect) return;
      await ensureOffscreenDocument().catch(() => {});
      const live = await chrome.runtime
        .sendMessage({ target: "offscreen", action: "get_status" })
        .catch(() => null);
      if (!live?.status?.connected && !live?.status?.connecting) {
        await connectTunnel().catch(() => {});
      }
    })();
  }
});

void bootstrapExtension();

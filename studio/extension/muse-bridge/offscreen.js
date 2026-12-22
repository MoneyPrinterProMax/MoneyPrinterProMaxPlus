import { getMediaItem } from "./media_idb.js";
import { textToBase64 } from "./muse_core.js";

const PING_INTERVAL_MS = 20_000;
const BASE_BACKOFF_MS = 1_500;
const MAX_BACKOFF_MS = 30_000;

let ws = null;
let desiredConfig = null;
let manualDisconnect = false;
let reconnectTimer = null;
let pingTimer = null;
let backoffMs = BASE_BACKOFF_MS;
let sessionId = "";
let sessionEverAcked = false;
let lastError = "";
let lastConnectedAt = 0;

function isLoopbackWsUrl(wsUrl) {
  return /^ws:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(String(wsUrl || ""));
}

const pendingSyncRequests = new Map();

function buildStatus() {
  const readyState = ws ? ws.readyState : WebSocket.CLOSED;
  return {
    connected: readyState === WebSocket.OPEN,
    connecting: readyState === WebSocket.CONNECTING,
    wsUrl: desiredConfig?.wsUrl || "",
    gatewayUrl: desiredConfig?.gatewayUrl || "",
    sessionId,
    lastConnectedAt,
    lastError,
    manualDisconnect,
  };
}

function pushStatusToSw() {
  chrome.runtime
    .sendMessage({
      target: "sw",
      action: "tunnel_status_update",
      status: buildStatus(),
    })
    .catch(() => {});
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function rejectPendingSyncs(message) {
  for (const [reqId, waiter] of pendingSyncRequests.entries()) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error(message));
    pendingSyncRequests.delete(reqId);
  }
}

function scheduleReconnect() {
  if (manualDisconnect || !desiredConfig?.wsUrl || !desiredConfig?.token) return;
  clearTimeout(reconnectTimer);
  const wait = backoffMs;
  backoffMs = Math.min(MAX_BACKOFF_MS, Math.round(backoffMs * 1.8));
  reconnectTimer = setTimeout(() => {
    openTunnel();
  }, wait);
}

function closeSocketOnly() {
  clearTimers();
  if (ws) {
    const old = ws;
    ws = null;
    old.onopen = null;
    old.onmessage = null;
    old.onerror = null;
    old.onclose = null;
    try {
      old.close(1000, "Client closing");
    } catch {
      // Ignore WebSocket teardown errors.
    }
  }
  sessionId = "";
  rejectPendingSyncs("Tunnel closed");
}

function sendJson(frame) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  ws.send(JSON.stringify(frame));
  return true;
}

async function handleHttpRequestFrame(frame) {
  const reqId = String(frame.req_id || "");
  const method = String(frame.method || "GET").toUpperCase();
  const path = String(frame.path || "/");
  if (!reqId) return;

  try {
    if (method === "GET" && path.startsWith("/v1/media/")) {
      const name = path.slice("/v1/media/".length).split("/")[0].split("?")[0];
      const item = await getMediaItem(name);
      if (!item || !item.b64) {
        sendJson({
          type: "http_response",
          req_id: reqId,
          status: 404,
          headers: { "content-type": "application/json" },
          body_b64: textToBase64(JSON.stringify({ detail: "media not found" })),
        });
        return;
      }
      sendJson({
        type: "http_response",
        req_id: reqId,
        status: 200,
        headers: { "content-type": item.mime || "application/octet-stream" },
        body_b64: item.b64,
      });
      return;
    }

    const reply = await chrome.runtime.sendMessage({
      target: "sw",
      action: "rpc_request",
      req: frame,
    });
    if (!reply || !reply.ok) {
      sendJson({
        type: "http_error",
        req_id: reqId,
        error: reply?.error || "Extension RPC error",
      });
      return;
    }
    sendJson({
      type: "http_response",
      req_id: reqId,
      status: reply.status || 200,
      headers: reply.headers || { "content-type": "application/json" },
      body_b64: reply.body_b64 || "",
    });
  } catch (err) {
    sendJson({
      type: "http_error",
      req_id: reqId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function openTunnel() {
  if (manualDisconnect || !desiredConfig?.wsUrl || !desiredConfig?.token) {
    pushStatusToSw();
    return;
  }
  closeSocketOnly();
  lastError = "";
  pushStatusToSw();

  let socket;
  try {
    socket = new WebSocket(desiredConfig.wsUrl);
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    pushStatusToSw();
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    backoffMs = BASE_BACKOFF_MS;
    lastConnectedAt = Date.now();
    sendJson({
      type: "hello",
      token: desiredConfig.token,
      worker_id: desiredConfig.workerId,
      hostname: desiredConfig.hostname,
      info: desiredConfig.info || {},
    });
    clearInterval(pingTimer);
    pingTimer = setInterval(async () => {
      if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      let latestInfo = desiredConfig.info || {};
      try {
        const res = await chrome.runtime.sendMessage({
          target: "sw",
          action: "get_worker_info",
        });
        if (res?.info) {
          latestInfo = res.info;
          desiredConfig.info = res.info;
        }
      } catch {
        // Keep last cached info during brief SW restarts.
      }
      sendJson({ type: "ping", info: latestInfo });
    }, PING_INTERVAL_MS);
    pushStatusToSw();
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let frame;
    try {
      frame = JSON.parse(String(event.data || ""));
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "hello_ack") {
      sessionEverAcked = true;
      sessionId = String(frame.session_id || "");
      pushStatusToSw();
      chrome.runtime
        .sendMessage({
          target: "sw",
          action: "tunnel_hello_ack",
          sessionId,
        })
        .catch(() => {});
    } else if (frame.type === "browser_account_synced") {
      const reqId = String(frame.req_id || "");
      const waiter = pendingSyncRequests.get(reqId);
      if (waiter) {
        clearTimeout(waiter.timer);
        pendingSyncRequests.delete(reqId);
        waiter.resolve(frame);
      }
    } else if (frame.type === "http_request") {
      void handleHttpRequestFrame(frame);
    }
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    if (!lastError) {
      lastError = "Không thể kết nối WebSocket tới máy chủ";
    }
  };

  socket.onclose = (ev) => {
    if (ws !== socket) return;
    ws = null;
    clearInterval(pingTimer);
    pingTimer = null;
    sessionId = "";
    rejectPendingSyncs("WebSocket disconnected");
    if (
      !manualDisconnect &&
      !sessionEverAcked &&
      ev.code === 1006 &&
      /^ws:\/\//i.test(desiredConfig?.wsUrl || "") &&
      !isLoopbackWsUrl(desiredConfig.wsUrl)
    ) {
      const upgradedWsUrl = desiredConfig.wsUrl.replace(/^ws:\/\//i, "wss://");
      const upgradedGatewayUrl = String(desiredConfig.gatewayUrl || "").replace(/^http:\/\//i, "https://");
      desiredConfig = {
        ...desiredConfig,
        wsUrl: upgradedWsUrl,
        gatewayUrl: upgradedGatewayUrl,
      };
      if (upgradedGatewayUrl) {
        chrome.runtime
          .sendMessage({
            target: "sw",
            action: "tunnel_url_upgraded",
            gatewayUrl: upgradedGatewayUrl,
          })
          .catch(() => {});
      }
      openTunnel();
      return;
    }
    if (ev.code === 4401 || ev.code === 4403) {
      lastError = `Từ chối xác thực (${ev.reason || ev.code}) - kiểm tra lại Mã kết nối`;
      manualDisconnect = true;
    } else if (!manualDisconnect) {
      lastError = ev.reason ? `Mất kết nối (${ev.reason})` : `Mất kết nối (${ev.code})`;
    }
    pushStatusToSw();
    if (!manualDisconnect) {
      scheduleReconnect();
    }
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "offscreen") return false;

  if (message.action === "connect") {
    manualDisconnect = false;
    backoffMs = BASE_BACKOFF_MS;
    sessionEverAcked = false;
    desiredConfig = message.config || null;
    openTunnel();
    sendResponse({ ok: true, status: buildStatus() });
    return false;
  }

  if (message.action === "disconnect") {
    manualDisconnect = true;
    sessionEverAcked = false;
    lastError = "";
    closeSocketOnly();
    pushStatusToSw();
    sendResponse({ ok: true, status: buildStatus() });
    return false;
  }

  if (message.action === "update_info") {
    if (desiredConfig && message.info) {
      desiredConfig.info = message.info;
    }
    sendJson({ type: "status_report", info: message.info || {} });
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === "send_ws_frame") {
    const frame = message.frame || {};
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      sendResponse({ ok: false, error: "Chưa kết nối tới máy chủ" });
      return false;
    }
    if (frame.type === "sync_browser_account" && frame.req_id) {
      const reqId = String(frame.req_id);
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingSyncRequests.delete(reqId);
          reject(new Error("Quá thời gian đồng bộ tài khoản"));
        }, 15_000);
        pendingSyncRequests.set(reqId, { resolve, reject, timer });
      });
      sendJson(frame);
      promise
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    sendJson(frame);
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === "get_status") {
    sendResponse({ ok: true, status: buildStatus() });
    return false;
  }

  return false;
});

async function bootstrap() {
  try {
    const res = await chrome.runtime.sendMessage({
      target: "sw",
      action: "get_tunnel_boot_config",
    });
    if (desiredConfig || ws) return;
    if (res?.config?.wsUrl && res?.config?.token && !res.config.manualDisconnect) {
      sessionEverAcked = false;
      desiredConfig = res.config;
      openTunnel();
    }
  } catch {
    // SW may call connect explicitly right after creating offscreen document.
  }
}

void bootstrap();

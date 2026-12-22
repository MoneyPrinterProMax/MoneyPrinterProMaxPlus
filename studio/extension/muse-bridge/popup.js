import { normalizeGatewayUrl, parsePairingInput } from "./muse_core.js";

const $ = (id) => document.getElementById(id);
let autoFeedbackActive = false;

function setBadge(el, text, variant) {
  el.textContent = text;
  el.className = `badge badge-${variant}`;
}

function showFeedback(text, isError = false) {
  const box = $("feedbackBox");
  if (!text) {
    box.className = "feedback hidden";
    box.textContent = "";
    return;
  }
  box.textContent = text;
  box.className = `feedback ${isError ? "feedback-err" : "feedback-ok"}`;
}

function renderState(res) {
  const cfg = res?.config || {};
  const status = res?.status || {};
  const cookies = res?.cookies || {};
  const logs = res?.logs || [];

  if (!$("gatewayInput").value && cfg.gatewayUrl) {
    $("gatewayInput").value = cfg.gatewayUrl;
  }
  if (!$("pairingInput").value && cfg.token) {
    $("pairingInput").value = cfg.token;
  }

  if (status.connected) {
    setBadge($("tunnelBadge"), "Đã kết nối", "ok");
    $("disconnectBtn").classList.remove("hidden");
    if (autoFeedbackActive) {
      autoFeedbackActive = false;
      showFeedback("");
    }
  } else if (status.connecting) {
    setBadge($("tunnelBadge"), "Đang kết nối...", "warn");
    $("disconnectBtn").classList.remove("hidden");
  } else if (status.lastError) {
    setBadge($("tunnelBadge"), "Mất kết nối", "bad");
    $("disconnectBtn").classList.add("hidden");
    autoFeedbackActive = true;
    showFeedback(status.lastError, true);
  } else {
    setBadge($("tunnelBadge"), "Chưa nối", "neutral");
    $("disconnectBtn").classList.add("hidden");
  }

  if (cookies.hasRequired) {
    setBadge($("museBadge"), "Đã đăng nhập", "ok");
  } else {
    setBadge($("museBadge"), "Chưa đăng nhập", "warn");
  }

  if (logs.length > 0) {
    $("logsBox").textContent = logs.join("\n");
    $("logsBox").classList.remove("hidden");
  } else {
    $("logsBox").classList.add("hidden");
  }
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({
    target: "popup_action",
    action: "get_popup_state",
  });
  if (res?.ok) {
    renderState(res);
  }
}

async function ensureOriginPermission(gatewayUrl) {
  const clean = normalizeGatewayUrl(gatewayUrl);
  if (!clean) return true;
  try {
    const originPattern = `${clean}/*`;
    const already = await chrome.permissions.contains({ origins: [originPattern] });
    if (already) return true;
    return await chrome.permissions.request({ origins: [originPattern] });
  } catch {
    return true;
  }
}

$("connectBtn").addEventListener("click", async () => {
  autoFeedbackActive = false;
  showFeedback("");
  $("connectBtn").disabled = true;
  try {
    const pairingRaw = $("pairingInput").value.trim();
    const gatewayRaw = $("gatewayInput").value.trim();
    const parsed = parsePairingInput(pairingRaw, gatewayRaw);
    if (parsed.error || !parsed.token) {
      showFeedback(parsed.error || "Vui lòng dán Mã kết nối từ Cài đặt Studio", true);
      return;
    }
    const targetUrl = parsed.gatewayUrl || gatewayRaw;
    if (targetUrl) {
      $("gatewayInput").value = targetUrl;
      await ensureOriginPermission(targetUrl);
    }
    const res = await chrome.runtime.sendMessage({
      target: "popup_action",
      action: "save_and_connect",
      pairingInput: pairingRaw,
      gatewayUrl: targetUrl,
    });
    if (!res?.ok) {
      showFeedback(res?.error || "Không kết nối được máy chủ", true);
      return;
    }
    autoFeedbackActive = true;
    showFeedback("Đã lưu cấu hình và đang kết nối tới máy chủ...");
    setTimeout(() => void refresh(), 700);
  } finally {
    $("connectBtn").disabled = false;
  }
});

$("disconnectBtn").addEventListener("click", async () => {
  autoFeedbackActive = false;
  await chrome.runtime.sendMessage({
    target: "popup_action",
    action: "disconnect",
  });
  showFeedback("Đã ngắt kết nối");
  await refresh();
});

$("syncBtn").addEventListener("click", async () => {
  autoFeedbackActive = false;
  $("syncBtn").disabled = true;
  showFeedback("");
  try {
    const res = await chrome.runtime.sendMessage({
      target: "popup_action",
      action: "sync_now",
    });
    if (!res?.ok) {
      showFeedback(res?.error || "Đồng bộ phiên muse.ai thất bại", true);
      return;
    }
    showFeedback(`Đã đồng bộ phiên ${res.account?.label || "muse.ai"} lên máy chủ`);
    await refresh();
  } finally {
    $("syncBtn").disabled = false;
  }
});

$("openMuseBtn").addEventListener("click", () => {
  chrome.tabs.create({ url: "https://muse.ai/thread/new" });
});

void refresh();
setInterval(() => {
  void refresh();
}, 2500);

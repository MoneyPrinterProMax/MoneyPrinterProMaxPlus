/**
 * Self-contained DOM functions executed via chrome.scripting.executeScript({ world: "MAIN" })
 * inside a muse.ai tab. Each exported function MUST remain standalone (no outer closures).
 */

export function domPageState() {
  const body = document.body ? document.body.innerText : "";
  const hydration = document.querySelector("[data-hatch-shell-hydration-state]");
  const hydrationState = hydration
    ? hydration.getAttribute("data-hatch-shell-hydration-state") || ""
    : "";
  const inputEl =
    document.querySelector("textarea") ||
    document.querySelector(
      '[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-lexical-editor]',
    );
  const connecting = body.includes("Connecting...");
  return {
    ready:
      document.readyState === "complete" &&
      Boolean(inputEl) &&
      (!hydration || hydrationState === "hydrated") &&
      !connecting,
    readyState: document.readyState,
    hydrationState,
    connecting,
    hasInput: Boolean(inputEl),
    path: location.pathname,
    href: location.href,
    head: body.slice(0, 800),
  };
}

export function domSoftNewThread() {
  const router = window.next && window.next.router;
  if (
    !location.hostname.endsWith("muse.ai") ||
    !router ||
    typeof router.push !== "function"
  ) {
    return false;
  }
  router.push("/thread/new");
  return true;
}

export function domIsFreshThread() {
  const body = document.body ? document.body.innerText : "";
  const hydration = document.querySelector("[data-hatch-shell-hydration-state]");
  const hydrationState = hydration
    ? hydration.getAttribute("data-hatch-shell-hydration-state") || ""
    : "";
  const inputEl =
    document.querySelector("textarea") ||
    document.querySelector(
      '[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-lexical-editor]',
    );
  const connecting = body.includes("Connecting...");
  const ready =
    document.readyState === "complete" &&
    Boolean(inputEl) &&
    (!hydration || hydrationState === "hydrated") &&
    !connecting;
  return (
    ready &&
    location.pathname === "/thread/new" &&
    document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]').length === 0
  );
}

export function domAttachFile(b64, mime, filename) {
  try {
    const input = document.querySelector('input[type="file"]');
    if (!input) return { ok: false, err: "no-file-input" };
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], filename, { type: mime || "image/png" }));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  } catch (err) {
    return { ok: false, err: String(err) };
  }
}

export function domFillText(text) {
  const inputEl =
    document.querySelector("textarea") ||
    document.querySelector(
      '[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-lexical-editor]',
    );
  if (!inputEl) return { ok: false, err: "no-input" };
  inputEl.focus();
  if (inputEl.tagName === "TEXTAREA") {
    const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    if (desc && typeof desc.set === "function") {
      desc.set.call(inputEl, text);
    } else {
      inputEl.value = text;
    }
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, len: inputEl.value.length };
  }
  document.execCommand("selectAll", false);
  document.execCommand("insertText", false, text);
  return { ok: true, len: (inputEl.innerText || inputEl.textContent || "").length };
}

export function domClickSend() {
  const btn = [...document.querySelectorAll("button,[role=button]")]
    .filter((b) => b.offsetParent !== null)
    .find((b) =>
      /send|发送|發送|submit/i.test(
        `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-testid") || ""}`,
      ),
    );
  if (!btn) return "missing";
  if (btn.disabled) return "disabled";
  btn.click();
  return "clicked";
}

export function domSubmitEnter() {
  const inputEl =
    document.querySelector("textarea") ||
    document.querySelector(
      '[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-lexical-editor]',
    );
  if (!inputEl) return false;
  inputEl.focus();
  const opts = {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  };
  inputEl.dispatchEvent(new KeyboardEvent("keydown", opts));
  inputEl.dispatchEvent(new KeyboardEvent("keypress", opts));
  inputEl.dispatchEvent(new KeyboardEvent("keyup", opts));
  return true;
}

export function domIsInputEmpty() {
  const inputEl =
    document.querySelector("textarea") ||
    document.querySelector(
      '[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-lexical-editor]',
    );
  if (!inputEl) return true;
  if (inputEl.tagName === "TEXTAREA") {
    return !inputEl.value;
  }
  return !(inputEl.innerText || inputEl.textContent || "").trim();
}

export function domChatState() {
  const scrollers = [...document.querySelectorAll("*")].filter((e) => {
    const s = getComputedStyle(e);
    return (
      (s.overflowY === "auto" || s.overflowY === "scroll") &&
      e.scrollHeight > e.clientHeight + 50
    );
  });
  for (const el of scrollers) {
    el.scrollTop = el.scrollHeight;
  }
  const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')];
  const lastEl = bubbles.length ? bubbles[bubbles.length - 1] : null;
  const lastText = lastEl ? (lastEl.innerText || "").trim() : "";
  const lastHtml = lastEl ? lastEl.innerHTML || "" : "";
  const attachments = [];
  for (const a of document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')) {
    if (a.closest('[data-testid*="user-message" i], [class*="hatch-user-bubble" i]')) {
      continue;
    }
    const tid = a.getAttribute("data-testid") || "";
    const v = a.querySelector("video");
    const vSource = v ? v.querySelector("source") : a.querySelector("source");
    const aLink = a.querySelector("a[href]");
    const i = a.querySelector("img");
    const linkHref = aLink ? aLink.href || "" : "";
    const isVideoHref =
      /\.(mp4|webm|mov|m4v)(?:$|[?#])/i.test(linkHref) ||
      (linkHref.startsWith("blob:") && /video/i.test(tid));
    const kind =
      v || /video/i.test(tid) || isVideoHref
        ? "video"
        : i || /image/i.test(tid)
          ? "image"
          : "unknown";
    const src =
      kind === "video"
        ? (v && (v.currentSrc || v.src)) ||
          (vSource && vSource.src) ||
          (isVideoHref ? linkHref : "") ||
          ""
        : kind === "image"
          ? (i && (i.currentSrc || i.src)) || linkHref || ""
          : "";
    const m = kind === "video" ? v : i;
    attachments.push({
      tid,
      kind,
      src,
      w: m ? m.videoWidth || m.naturalWidth || 0 : 0,
      h: m ? m.videoHeight || m.naturalHeight || 0 : 0,
    });
  }
  if (lastEl) {
    for (const v of lastEl.querySelectorAll("video")) {
      if (v.closest('[data-testid^="hatch-chat-attachment-presentation-"]')) continue;
      const vSource = v.querySelector("source");
      attachments.push({
        tid: "agent-inline-video",
        kind: "video",
        src: v.currentSrc || v.src || (vSource && vSource.src) || "",
        w: v.videoWidth || 0,
        h: v.videoHeight || 0,
      });
    }
  }
  const tail = document.body ? document.body.innerText.slice(-1500) : "";
  return {
    agentCount: bubbles.length,
    lastText,
    lastHtml,
    generating: Boolean(document.querySelector('button[aria-label*="Stop" i]')),
    approval: Boolean(document.querySelector('[data-testid="hatch-inline-approval-card"]')),
    attachments,
    tail,
    href: location.href,
  };
}

export function domDenyApprovals() {
  const denied = [];
  const denyRe = /^(deny|decline|reject|don.t allow|cancel|skip|no|từ chối|hủy|bỏ qua|取消|拒绝|拒絕)$/i;
  const allowRe = /^(allow|approve|accept|confirm|yes|continue|đồng ý|cho phép|允许|允許)$/i;
  for (const card of document.querySelectorAll('[data-testid="hatch-inline-approval-card"]')) {
    const buttons = [...card.querySelectorAll("button,[role=button]")].filter(
      (b) => b && !b.disabled,
    );
    const btn =
      buttons.find((b) => denyRe.test((b.innerText || "").trim())) ||
      buttons.find((b) => !allowRe.test((b.innerText || "").trim()));
    if (btn) {
      btn.click();
      denied.push(card.getAttribute("aria-label") || "approval request");
    }
  }
  return denied;
}

export function domHydratePendingVideo() {
  let nudged = 0;
  for (const card of document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')) {
    const tid = card.getAttribute("data-testid") || "";
    if (!/video/i.test(tid)) continue;
    const v = card.querySelector("video");
    const vSource = v ? v.querySelector("source") : card.querySelector("source");
    const hasSrc = Boolean((v && (v.currentSrc || v.src)) || (vSource && vSource.src));
    if (hasSrc) continue;
    if (v && v.preload === "none" && typeof v.load === "function") {
      try {
        v.load();
        nudged += 1;
      } catch {
        // Ignore video load errors.
      }
    }
    const btn = [...card.querySelectorAll("button,[role=button]")]
      .filter((b) => b && !b.disabled && b.getClientRects().length > 0)
      .find(
        (b) =>
          !/delete|remove|share|report/i.test(
            `${b.innerText || ""} ${b.getAttribute("aria-label") || ""} ${b.getAttribute("title") || ""}`,
          ),
      );
    if (btn) {
      btn.click();
      nudged += 1;
    }
  }
  return nudged;
}

export function domLastBubbleMedia() {
  const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')];
  const b = bubbles.length ? bubbles[bubbles.length - 1] : null;
  if (!b) return { links: [], html: "" };
  const urls = [];
  const push = (u) => {
    if (u && !urls.includes(u)) urls.push(u);
  };
  for (const m of b.querySelectorAll("video, source")) {
    push(m.currentSrc || m.src || "");
  }
  for (const a of b.querySelectorAll("a[href]")) {
    push(a.href || "");
  }
  for (const m of b.querySelectorAll("img")) {
    push(m.currentSrc || m.src || "");
  }
  const text = b.innerText || "";
  const re = /https?:\/\/[^\s)<>"']+/g;
  let mm = re.exec(text);
  while (mm) {
    push(mm[0]);
    mm = re.exec(text);
  }
  return { links: urls, html: (b.outerHTML || "").slice(0, 2000) };
}

export async function domFetchAsBase64(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) {
      return { ok: false, err: `HTTP ${r.status}` };
    }
    const b = await r.blob();
    const buf = new Uint8Array(await b.arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) {
      s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    }
    return { ok: true, mime: b.type || "", b64: btoa(s) };
  } catch (err) {
    return { ok: false, err: String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export function domClickStop() {
  const btn = document.querySelector('button[aria-label*="Stop" i]');
  if (btn && !btn.disabled) {
    btn.click();
    return true;
  }
  return false;
}

export function domClickQuotaEntry() {
  const visible = (e) =>
    e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
  const labels = ["Settings", "設定", "设置"];
  const btn =
    [...document.querySelectorAll('[data-testid="hatch-dock-more"]')].find(visible) ||
    [...document.querySelectorAll("button,[role=button]")].find(
      (e) => visible(e) && labels.includes((e.getAttribute("aria-label") || "").trim()),
    );
  if (!btn) return false;
  const r = btn.getBoundingClientRect();
  const baseOpts = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: Math.round(r.x + r.width / 2),
    clientY: Math.round(r.y + r.height / 2),
    button: 0,
    buttons: 1,
  };
  btn.dispatchEvent(
    new PointerEvent("pointerdown", { ...baseOpts, pointerType: "mouse", isPrimary: true }),
  );
  btn.dispatchEvent(new MouseEvent("mousedown", baseOpts));
  btn.dispatchEvent(
    new PointerEvent("pointerup", { ...baseOpts, buttons: 0, pointerType: "mouse", isPrimary: true }),
  );
  btn.dispatchEvent(new MouseEvent("mouseup", { ...baseOpts, buttons: 0 }));
  btn.click();
  return true;
}

export function domClickQuotaMenuItem() {
  const visible = (e) =>
    e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
  const labels = ["Settings", "設定", "设置"];
  const exact = (e) => labels.includes((e.textContent || "").trim());
  const item =
    [...document.querySelectorAll("[role=menuitem]")].find(
      (e) => visible(e) && (exact(e) || [...e.querySelectorAll("span,div")].some(exact)),
    ) ||
    [...document.querySelectorAll("[role=menu] button,[role=menu] span,[role=menu] div")].find(
      (e) => visible(e) && exact(e),
    );
  if (!item) return false;
  item.click();
  return true;
}

export function domReadQuotaDialog() {
  const d = [...document.querySelectorAll("[role=dialog],[aria-modal=true]")].find(
    (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden",
  );
  return d ? d.innerText || "" : "";
}

export function domCloseQuotaDialog() {
  const escOpts = {
    key: "Escape",
    code: "Escape",
    keyCode: 27,
    which: 27,
    bubbles: true,
    cancelable: true,
  };
  document.dispatchEvent(new KeyboardEvent("keydown", escOpts));
  document.dispatchEvent(new KeyboardEvent("keyup", escOpts));
  const d = [...document.querySelectorAll("[role=dialog],[aria-modal=true]")].find(
    (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden",
  );
  if (d) {
    const closeBtn = d.querySelector('[aria-label*="Close" i], button[aria-label*="關閉"], button[aria-label*="关闭"]');
    if (closeBtn) closeBtn.click();
  }
  return true;
}

export async function domRenewSessionInPage() {
  try {
    const res = await fetch("/api/session", { credentials: "include" });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: `session endpoint HTTP ${res.status}` };
    }
    let body = {};
    try {
      body = await res.json();
    } catch {
      body = {};
    }
    const meta = {
      session_status: body.status || null,
      vm_id: body.vm_id || null,
      vm_state: body.vm_state || null,
    };
    if (meta.vm_id && meta.vm_state !== "DISABLED") {
      try {
        const wakeRes = await fetch("/api/hatch/vm/wake", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            vm_id: meta.vm_id,
            retry_count: 0,
            connect_attempt_id: crypto.randomUUID(),
          }),
        });
        meta.vm_wake_http = String(wakeRes.status);
      } catch (err) {
        meta.vm_wake_http = String(err);
      }
    }
    return { ok: true, meta };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

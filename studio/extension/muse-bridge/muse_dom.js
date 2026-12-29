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
  const warmingUp = /connecting\.\.\.|is warming up|warming up/i.test(body);
  const idleVm = /\bMuse\s*\r?\n\s*Idle\b/i.test(body);
  const connecting = warmingUp || idleVm;
  return {
    ready:
      document.readyState === "complete" &&
      Boolean(inputEl) &&
      (!hydration || hydrationState === "hydrated") &&
      !connecting,
    readyState: document.readyState,
    hydrationState,
    connecting,
    warmingUp,
    idleVm,
    vmConnected: /\bConnected\b/.test(body),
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
  const connecting = /connecting\.\.\.|is warming up|warming up/i.test(body);
  const ready =
    document.readyState === "complete" &&
    Boolean(inputEl) &&
    (!hydration || hydrationState === "hydrated") &&
    !connecting;
  const agentBubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')].filter(
    (e) =>
      !e.closest('.ms-auto, [data-testid*="user-message" i], [class*="hatch-user-bubble" i], form'),
  );
  return (
    ready &&
    location.pathname === "/thread/new" &&
    agentBubbles.length === 0
  );
}

export function domAttachFiles(items) {
  try {
    const input =
      Array.from(document.querySelectorAll('input[type="file"]')).find(
        (el) => !el.closest('[role="dialog"], [aria-modal="true"]'),
      ) || document.querySelector('input[type="file"]');
    if (!input) return { ok: false, err: "no-file-input" };
    const list = Array.isArray(items) ? items : [];
    const dt = new DataTransfer();
    for (const item of list) {
      if (!item || !item.b64) continue;
      const bin = atob(item.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
      dt.items.add(
        new File([bytes], item.filename || "input.png", { type: item.mime || "image/png" }),
      );
    }
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, count: dt.files.length };
  } catch (err) {
    return { ok: false, err: String(err) };
  }
}

export function domComposerAttachmentState() {
  const composer =
    document.querySelector("textarea") ||
    document.querySelector('[contenteditable="true"][role="textbox"]');
  if (!composer) return { previewCount: 0, uploading: false };
  let root = composer;
  for (let i = 0; i < 4 && root.parentElement; i += 1) {
    root = root.parentElement;
  }
  const imgs = Array.from(root.querySelectorAll("img")).filter(
    (el) => !/\b(avatar|logo)\b/i.test(String(el.alt || "")),
  ).length;
  const videos = root.querySelectorAll("video").length;
  const chips = root.querySelectorAll('[data-testid*="attachment" i]').length;
  const removeBtns = root.querySelectorAll(
    'button[aria-label*="remove" i], button[aria-label*="delete" i], button[aria-label*="xóa" i], button[title*="remove" i]',
  ).length;
  const uploading =
    Boolean(root.querySelector('[role="progressbar"], [aria-busy="true"]')) ||
    /\buploading\b/i.test(String(root.innerText || ""));
  return {
    previewCount: Math.max(imgs, videos, removeBtns, chips),
    uploading,
  };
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

export function domResetCapturedMedia() {
  window.__mppmpCapturedVideoUrl = "";
  window.__mppmpCapturedVideoBlob = null;
  window.__mppmpCapturedFromAnchor = false;
  window.__mppmpDownloading = false;
  window.__mppmpDownloadFailed = false;
  return true;
}

export function domChatState() {
  if (!window.__mppmpUrlHookV2Installed) {
    window.__mppmpUrlHookV2Installed = true;
    if (!(window.__mppmpRecentBlobs instanceof Map)) {
      window.__mppmpRecentBlobs = new Map();
    }
    const origCreate = URL.createObjectURL.bind(URL);
    const origClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = function (obj) {
      const u = origCreate(obj);
      if (window.__mppmpProbingVideo) {
        return u;
      }
      if (obj instanceof Blob) {
        window.__mppmpRecentBlobs.set(u, obj);
        while (window.__mppmpRecentBlobs.size > 12) {
          const oldest = window.__mppmpRecentBlobs.keys().next().value;
          window.__mppmpRecentBlobs.delete(oldest);
        }
        const tp = String(obj.type || "").toLowerCase();
        const qualifies =
          window.__mppmpDownloading &&
          !window.__mppmpCapturedFromAnchor &&
          !tp.startsWith("image/") &&
          obj.size >= 450_000 &&
          (tp.startsWith("video/") || !tp || tp === "application/octet-stream");
        if (qualifies) {
          window.__mppmpCapturedVideoUrl = u;
          window.__mppmpCapturedVideoBlob = obj;
          window.__mppmpCapturedThreadHref = location.href;
          window.__mppmpDownloadFailed = false;
        } else if (window.__mppmpCapturedVideoUrl === u && !window.__mppmpCapturedFromAnchor) {
          window.__mppmpCapturedVideoUrl = "";
          window.__mppmpCapturedVideoBlob = null;
        }
      }
      return u;
    };
    HTMLAnchorElement.prototype.click = function () {
      if (window.__mppmpDownloading && this.hasAttribute("download")) {
        const href = String(this.href || "").trim();
        const dlName = String(this.getAttribute("download") || "").toLowerCase();
        const blob =
          window.__mppmpRecentBlobs instanceof Map ? window.__mppmpRecentBlobs.get(href) || null : null;
        const tp = String(blob?.type || "").toLowerCase();
        const looksImage =
          tp.startsWith("image/") || /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(dlName);
        if (href && !looksImage && (!blob || blob.size >= 300_000)) {
          window.__mppmpCapturedVideoUrl = href;
          if (blob) {
            window.__mppmpCapturedVideoBlob = blob;
          }
          window.__mppmpCapturedFromAnchor = true;
          window.__mppmpCapturedThreadHref = location.href;
          window.__mppmpDownloadFailed = false;
        }
        return;
      }
      return origClick.apply(this, arguments);
    };
  }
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
  const extractFiberVideoUrl = (rootEl) => {
    if (!rootEl) return "";
    const posterBlobs = new Set();
    const recordPoster = (val) => {
      const s = typeof val === "string" ? val.trim() : "";
      if (s) posterBlobs.add(s);
    };
    recordPoster(rootEl.getAttribute?.("data-hatch-video-poster"));
    for (const el of rootEl.querySelectorAll?.("[data-hatch-video-poster]") || []) {
      recordPoster(el.getAttribute("data-hatch-video-poster"));
    }
    for (const av of document.querySelectorAll("video[data-hatch-avatar-layer]")) {
      recordPoster(av.currentSrc || av.src);
    }
    for (const im of rootEl.querySelectorAll?.("img") || []) {
      recordPoster(im.currentSrc || im.src);
    }
    const isUsableVideoUrl = (raw) => {
      const s = String(raw || "").trim();
      if (!s || posterBlobs.has(s)) return false;
      if (/\.metaaivm\.com\b/i.test(s) || s.startsWith("sandbox://")) return false;
      if (/\.(png|jpe?g|webp|gif|avif|svg)(?:$|[?#])/i.test(s)) return false;
      if (
        /^https?:\/\/(?:[^/]+\.)?muse\.ai\/(?:_next\/|api\/(?:hatch|falco|consent|marketing|session)|images\/|manifest\.json|thread|login|settings)(?:\/|$|\?)/i.test(
          s,
        )
      ) {
        return false;
      }
      return s.startsWith("blob:https://muse.ai/") || s.startsWith("https://") || s.startsWith("/api/");
    };
    const wrapper = rootEl.matches?.("[data-hatch-video-wrapper]")
      ? rootEl
      : rootEl.querySelector?.("[data-hatch-video-wrapper]");
    const attrSrc = wrapper ? String(wrapper.getAttribute("data-hatch-video-src") || "").trim() : "";
    if (isUsableVideoUrl(attrSrc)) return attrSrc;

    const visited = new Set();
    const queue = [];
    const seeds = [
      rootEl,
      ...[
        ...(rootEl.querySelectorAll?.(
          '[data-hatch-video-wrapper], video:not([data-hatch-avatar-layer]), [role="button"], button, a',
        ) || []),
      ].slice(0, 10),
    ];
    for (const node of seeds) {
      if (!node) continue;
      for (const key of Object.getOwnPropertyNames(node)) {
        if (key.startsWith("__reactFiber$") || key.startsWith("__reactProps$")) {
          let cur = node[key];
          for (let depth = 0; cur && depth < 12; depth += 1) {
            if (typeof cur === "object") {
              if (cur.memoizedProps && typeof cur.memoizedProps === "object") {
                queue.push(cur.memoizedProps);
              }
              queue.push(cur);
            }
            cur = cur.return || null;
          }
        }
      }
    }
    const videoExtRe = /\.(mp4|webm|mov|m4v)(?:$|[?#])/i;
    const imgExtRe = /\.(png|jpe?g|webp|gif|avif|svg)(?:$|[?#])/i;
    const badKeyRe = /poster|thumb|preview|cover|avatar|icon|image|img/i;
    const goodKeyRe = /video|playable|stream|download|mp4|media_?url|file_?url/i;
    const cdnHintRe =
      /(metaaiusercontent\.com|ecto1usercontent\.com|fbcdn\.net|\/api\/(?:files|media))/i;
    let count = 0;
    while (queue.length > 0 && count < 140) {
      const obj = queue.shift();
      if (!obj || typeof obj !== "object" || obj instanceof Element || visited.has(obj)) {
        continue;
      }
      visited.add(obj);
      count += 1;
      recordPoster(obj.posterSrc);
      recordPoster(obj.replyPreviewUrl);
      recordPoster(obj.thumbnail);
      if (obj.mediaItem && typeof obj.mediaItem === "object") {
        recordPoster(obj.mediaItem.variants?.thumbnail);
      }
      for (const directKey of ["src", "playableUrl", "videoUrl", "downloadUrl"]) {
        if (typeof obj[directKey] === "string" && isUsableVideoUrl(obj[directKey])) {
          return obj[directKey].trim();
        }
      }
      const objMime = String(obj.mimeType || obj.mime_type || obj.contentType || "").toLowerCase();
      const objIsImage = objMime.startsWith("image/");
      const entries = Array.isArray(obj)
        ? obj.map((v, idx) => [String(idx), v])
        : Object.entries(obj);
      for (const [k, val] of entries) {
        if (
          k === "_owner" ||
          k === "stateNode" ||
          k === "return" ||
          k === "child" ||
          k === "sibling"
        ) {
          continue;
        }
        if (typeof val === "string") {
          const s = val.trim();
          if (!isUsableVideoUrl(s) || imgExtRe.test(s) || badKeyRe.test(k) || objIsImage) continue;
          const isSrcKey = /^(url|src|href|uri)$/i.test(k) && cdnHintRe.test(s);
          if (videoExtRe.test(s) || goodKeyRe.test(k) || isSrcKey) {
            return s;
          }
        } else if (
          val &&
          typeof val === "object" &&
          !(val instanceof Element) &&
          typeof val !== "function"
        ) {
          queue.push(val);
        }
      }
    }
    return "";
  };

  const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')].filter(
    (e) =>
      !e.closest('.ms-auto, [data-testid*="user-message" i], [class*="hatch-user-bubble" i], form'),
  );
  const lastEl = bubbles.length ? bubbles[bubbles.length - 1] : null;
  const mdEl = lastEl ? lastEl.querySelector("[data-hatch-markdown-streaming]") : null;
  const isBubbleStreaming = mdEl
    ? mdEl.getAttribute("data-hatch-markdown-streaming") === "true"
    : false;
  const contentEl = mdEl || lastEl;
  const lastText = contentEl ? (contentEl.innerText || "").trim() : "";
  const lastHtml = contentEl ? contentEl.innerHTML || "" : "";

  const presCards = [
    ...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation"]'),
  ].filter((el) => !el.closest('[data-testid*="user-message" i], [class*="hatch-user-bubble" i], form'));
  const durMatches = [...document.querySelectorAll('div, button, [role="button"], figure')].filter(
    (el) => {
      if (el.closest('[data-testid*="user-message" i], [class*="hatch-user-bubble" i], form')) {
        return false;
      }
      if (!el.querySelector("img, video")) return false;
      const txt = (el.innerText || "").trim();
      return txt.length > 0 && txt.length <= 24 && /^\d{1,2}:\d{2}$/m.test(txt);
    },
  );
  const durInnermost = durMatches.filter(
    (el) => !durMatches.some((other) => other !== el && el.contains(other)),
  );
  const cards = [...presCards];
  for (const el of durInnermost) {
    if (!cards.some((c) => c === el || c.contains(el) || el.contains(c))) {
      cards.push(el);
    }
  }

  const isMascotVideo = (el) =>
    !el ||
    el.hasAttribute("data-hatch-avatar-layer") ||
    Boolean(el.closest("[data-hatch-avatar-layer], header, nav, aside")) ||
    (el.videoWidth > 0 && el.videoHeight > 0 && Math.max(el.videoWidth, el.videoHeight) <= 540);

  const attachments = [];
  for (const a of cards) {
    const tid = a.getAttribute("data-testid") || (durInnermost.includes(a) ? "duration-card-video" : "");
    const v = [...a.querySelectorAll("video")].find((el) => !isMascotVideo(el)) || null;
    const vSource = v ? v.querySelector("source") : null;
    const dlLink = a.querySelector("a[download]");
    const aLink = dlLink || a.querySelector("a[href]");
    const i = a.querySelector("img");
    const wrapper = a.querySelector("[data-hatch-video-wrapper]") || (a.matches?.("[data-hatch-video-wrapper]") ? a : null);
    const wrapSrc = wrapper ? String(wrapper.getAttribute("data-hatch-video-src") || "").trim() : "";
    const linkHref = aLink ? aLink.href || "" : "";
    const hasDurationBadge = /\b\d{1,2}:\d{2}\b/.test((a.innerText || "").trim());
    const isVideoHref =
      /\.(mp4|webm|mov|m4v)(?:$|[?#])/i.test(linkHref) ||
      (linkHref.startsWith("blob:") && (/video/i.test(tid) || hasDurationBadge)) ||
      (Boolean(dlLink) &&
        Boolean(linkHref) &&
        !/\.(png|jpe?g|webp|gif|avif|svg)(?:$|[?#])/i.test(linkHref));
    const looksVideo = Boolean(v) || /video/i.test(tid) || isVideoHref || hasDurationBadge;
    const fiberVideoUrl =
      looksVideo && !(v && (v.currentSrc || v.src)) && !wrapSrc ? extractFiberVideoUrl(a) : "";
    const kind =
      looksVideo || Boolean(fiberVideoUrl) || Boolean(wrapSrc)
        ? "video"
        : i || /image/i.test(tid)
          ? "image"
          : "unknown";
    const src =
      kind === "video"
        ? (v && (v.currentSrc || v.src)) ||
          (vSource && vSource.src) ||
          wrapSrc ||
          (isVideoHref ? linkHref : "") ||
          fiberVideoUrl ||
          ""
        : kind === "image"
          ? (i && (i.currentSrc || i.src)) || linkHref || ""
          : "";
    const m = kind === "video" ? v : i;
    const posterCard = Boolean(
      looksVideo &&
        !src &&
        (/-video$/i.test(tid) ||
          a.querySelector(
            '[aria-label^="Open animated video" i], [aria-label^="Open video" i]',
          )),
    );
    attachments.push({
      tid,
      kind,
      src,
      posterCard,
      w: m ? m.videoWidth || m.naturalWidth || 0 : 0,
      h: m ? m.videoHeight || m.naturalHeight || 0 : 0,
    });
  }
  if (lastEl) {
    for (const v of lastEl.querySelectorAll("video:not([data-hatch-avatar-layer])")) {
      if (isMascotVideo(v)) continue;
      if (v.closest('[data-testid^="hatch-chat-attachment-presentation"]')) continue;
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
  for (const dlg of document.querySelectorAll('[data-hatch-media-lightbox="true"]')) {
    const v = [...dlg.querySelectorAll("video")].find((el) => !isMascotVideo(el)) || null;
    if (v && v.loop) continue;
    const vSource = v ? v.querySelector("source") : dlg.querySelector("source");
    const dl = dlg.querySelector("a[download]");
    const dlHref = dl ? dl.href || "" : "";
    const dlgFiber = !(v && (v.currentSrc || v.src)) ? extractFiberVideoUrl(dlg) : "";
    const src =
      (v && (v.currentSrc || v.src)) ||
      (vSource && vSource.src) ||
      (dlHref && !/\.(png|jpe?g|webp|gif|avif|svg)(?:$|[?#])/i.test(dlHref) ? dlHref : "") ||
      dlgFiber ||
      "";
    if (v) {
      try {
        v.muted = true;
        if (!v.paused) v.pause();
      } catch {
        // Ignore mute/pause errors.
      }
    }
    if (src || v) {
      attachments.push({
        tid: "dialog-video",
        kind: "video",
        src,
        w: v ? v.videoWidth || 0 : 0,
        h: v ? v.videoHeight || 0 : 0,
      });
    }
  }
  if (
    window.__mppmpCapturedThreadHref &&
    window.__mppmpCapturedThreadHref !== location.href
  ) {
    window.__mppmpCapturedVideoUrl = "";
    window.__mppmpCapturedVideoBlob = null;
    window.__mppmpCapturedFromAnchor = false;
    window.__mppmpDownloading = false;
    window.__mppmpDownloadFailed = false;
  }
  if (
    typeof window.__mppmpCapturedVideoUrl === "string" &&
    window.__mppmpCapturedVideoUrl.startsWith("blob:") &&
    window.__mppmpCapturedThreadHref === location.href
  ) {
    attachments.push({
      tid: "direct-captured-video",
      kind: "video",
      src: window.__mppmpCapturedVideoUrl,
      w: 0,
      h: 0,
    });
  }
  const bodyText = document.body ? document.body.innerText : "";
  const tail = bodyText.slice(-1500);
  const liveTail = bodyText.slice(-900);
  const hasFinishedReply = /\bhere(?:'s| is)\b|\bi(?:'ve| have)\s+(?:generated|created|attached)/i.test(
    lastText,
  );
  const retryBtn = lastEl
    ? [...lastEl.querySelectorAll("[data-copy-exclude] button, button")].find(
        (b) =>
          b.offsetParent !== null &&
          !b.disabled &&
          b.getAttribute("aria-disabled") !== "true" &&
          /\b(?:retry(?:\s+generating)?|try\s+again)\b/i.test((b.innerText || "").trim()),
      )
    : null;
  const transientFailure =
    !isBubbleStreaming &&
    (Boolean(retryBtn) ||
      /\b(?:didn['\u2019]t generate(?:\s+this\s+time)?|couldn['\u2019]t generate(?:\s+this\s+time)?|failed to generate|(?:model|server|system|service)\s+(?:was|is)\s+overloaded|temporarily overloaded|high demand|ready to retry|try again in a moment)\b/i.test(
        lastText,
      ));
  const hasStopBtn = Boolean(document.querySelector('button[aria-label*="Stop" i]'));
  const perfCount =
    window.performance && window.performance.getEntriesByType
      ? window.performance.getEntriesByType("resource").length
      : 0;
  return {
    agentCount: bubbles.length,
    lastText,
    lastHtml,
    generating:
      hasStopBtn ||
      isBubbleStreaming ||
      (!hasFinishedReply &&
        !transientFailure &&
        cards.length === 0 &&
        /\b(?:preparing video project|(?:generating|rendering|animating|creating)\s+(?:[\w-]+\s+){0,5}video|is responding)\b/i.test(
          liveTail,
        )),
    retryableFailure: Boolean(transientFailure && !hasStopBtn),
    hasRetryButton: Boolean(retryBtn),
    approval: Boolean(document.querySelector('[data-testid="hatch-inline-approval-card"]')),
    attachments,
    tail,
    stillSending: /still sending/i.test(tail),
    deliveryFailed: /delivery not confirmed/i.test(tail),
    missingImagesReply:
      /didn['\u2019]t come through|weren['\u2019]t attached|upload both images/i.test(lastText),
    warmingUp: /connecting\.\.\.|is warming up|warming up/i.test(bodyText),
    fsDownloadFailed: Boolean(
      window.__mppmpDownloadFailed && window.__mppmpCapturedThreadHref === location.href,
    ),
    href: location.href,
    perfCount,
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

export function domHydratePendingVideo(baseAtts = 0, allowClick = false) {
  if (!window.__mppmpUrlHookV2Installed) {
    window.__mppmpUrlHookV2Installed = true;
    if (!(window.__mppmpRecentBlobs instanceof Map)) {
      window.__mppmpRecentBlobs = new Map();
    }
    const origCreate = URL.createObjectURL.bind(URL);
    const origClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = function (obj) {
      const u = origCreate(obj);
      if (window.__mppmpProbingVideo) {
        return u;
      }
      if (obj instanceof Blob) {
        window.__mppmpRecentBlobs.set(u, obj);
        while (window.__mppmpRecentBlobs.size > 12) {
          const oldest = window.__mppmpRecentBlobs.keys().next().value;
          window.__mppmpRecentBlobs.delete(oldest);
        }
        const tp = String(obj.type || "").toLowerCase();
        const qualifies =
          window.__mppmpDownloading &&
          !window.__mppmpCapturedFromAnchor &&
          !tp.startsWith("image/") &&
          obj.size >= 450_000 &&
          (tp.startsWith("video/") || !tp || tp === "application/octet-stream");
        if (qualifies) {
          window.__mppmpCapturedVideoUrl = u;
          window.__mppmpCapturedVideoBlob = obj;
          window.__mppmpCapturedThreadHref = location.href;
          window.__mppmpDownloadFailed = false;
        } else if (window.__mppmpCapturedVideoUrl === u && !window.__mppmpCapturedFromAnchor) {
          window.__mppmpCapturedVideoUrl = "";
          window.__mppmpCapturedVideoBlob = null;
        }
      }
      return u;
    };
    HTMLAnchorElement.prototype.click = function () {
      if (window.__mppmpDownloading && this.hasAttribute("download")) {
        const href = String(this.href || "").trim();
        const dlName = String(this.getAttribute("download") || "").toLowerCase();
        const blob =
          window.__mppmpRecentBlobs instanceof Map ? window.__mppmpRecentBlobs.get(href) || null : null;
        const tp = String(blob?.type || "").toLowerCase();
        const looksImage =
          tp.startsWith("image/") || /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(dlName);
        if (href && !looksImage && (!blob || blob.size >= 300_000)) {
          window.__mppmpCapturedVideoUrl = href;
          if (blob) {
            window.__mppmpCapturedVideoBlob = blob;
          }
          window.__mppmpCapturedFromAnchor = true;
          window.__mppmpCapturedThreadHref = location.href;
          window.__mppmpDownloadFailed = false;
        }
        return;
      }
      return origClick.apply(this, arguments);
    };
  }
  let nudged = 0;
  const presVideoCards = [
    ...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation"]'),
  ].filter((card) => {
    if (card.closest('[data-testid*="user-message" i], [class*="hatch-user-bubble" i], form')) {
      return false;
    }
    const tid = card.getAttribute("data-testid") || "";
    return (
      /video/i.test(tid) ||
      Boolean(card.querySelector("video:not([data-hatch-avatar-layer])")) ||
      /\b\d{1,2}:\d{2}\b/.test((card.innerText || "").trim())
    );
  });
  const durMatches = [...document.querySelectorAll('div, button, [role="button"], figure')].filter(
    (el) => {
      if (el.closest('[data-testid*="user-message" i], [class*="hatch-user-bubble" i], form')) {
        return false;
      }
      if (!el.querySelector("img, video")) return false;
      const txt = (el.innerText || "").trim();
      return txt.length > 0 && txt.length <= 24 && /^\d{1,2}:\d{2}$/m.test(txt);
    },
  );
  const durInnermost = durMatches.filter(
    (el) => !durMatches.some((other) => other !== el && el.contains(other)),
  );
  const cards = [...presVideoCards];
  for (const el of durInnermost) {
    if (!cards.some((c) => c === el || c.contains(el) || el.contains(c))) {
      cards.push(el);
    }
  }
  if (!cards.length) return nudged;
  const recent = cards.slice(Math.max(0, Number(baseAtts) || 0));
  const card = recent.length ? recent[recent.length - 1] : cards[cards.length - 1];
  const wrapper = card.querySelector("[data-hatch-video-wrapper]") || card;
  try {
    wrapper.scrollIntoView({ block: "center", behavior: "instant" });
  } catch {
    wrapper.scrollIntoView();
  }
  const reqNodes = [wrapper, card, ...card.querySelectorAll('[role="button"], button')];
  for (const node of reqNodes) {
    if (!node) continue;
    for (const key of Object.getOwnPropertyNames(node)) {
      if (key.startsWith("__reactFiber$") || key.startsWith("__reactProps$")) {
        let cur = node[key];
        for (let depth = 0; cur && depth < 12; depth += 1) {
          const p = cur.memoizedProps;
          if (p && typeof p.requestPlayback === "function" && !p.src) {
            try {
              p.requestPlayback(true);
              nudged += 1;
            } catch {
              // Ignore Fiber playback request error.
            }
          }
          cur = cur.return || null;
        }
      }
    }
  }
  if (
    window.__mppmpCapturedThreadHref &&
    window.__mppmpCapturedThreadHref !== location.href
  ) {
    window.__mppmpCapturedVideoUrl = "";
    window.__mppmpCapturedVideoBlob = null;
    window.__mppmpCapturedFromAnchor = false;
    window.__mppmpDownloading = false;
    window.__mppmpDownloadFailed = false;
  }
  if (!window.__mppmpCapturedVideoUrl && !window.__mppmpDownloading) {
    let downloadFn = null;
    for (const key of Object.getOwnPropertyNames(wrapper)) {
      if (key.startsWith("__reactFiber$")) {
        let cur = wrapper[key];
        for (let depth = 0; cur && depth < 30; depth += 1) {
          if (
            typeof cur.type === "function" &&
            cur.type.toString().includes("media_context_menu_download")
          ) {
            let st = cur.memoizedState;
            let idx = 0;
            while (st && idx < 40) {
              const ms = st.memoizedState;
              if (
                Array.isArray(ms) &&
                typeof ms[0] === "function" &&
                ms[0].toString().includes("media_context_menu_video_download_fallback")
              ) {
                downloadFn = ms[0];
                break;
              }
              st = st.next;
              idx += 1;
            }
            if (downloadFn) break;
          }
          cur = cur.return || null;
        }
      }
      if (downloadFn) break;
    }
    if (downloadFn) {
      nudged += 1;
      window.__mppmpDownloading = true;
      window.__mppmpDownloadFailed = false;
      window.__mppmpCapturedThreadHref = location.href;
      Promise.resolve()
        .then(() => downloadFn("download"))
        .catch(() => {
          window.__mppmpDownloadFailed = true;
        })
        .finally(() => {
          setTimeout(() => {
            window.__mppmpDownloading = false;
          }, 15_000);
        });
    }
  }
  const videos = [
    ...card.querySelectorAll("video:not([data-hatch-avatar-layer])"),
    ...document.querySelectorAll('[data-hatch-media-lightbox="true"] video:not([data-hatch-avatar-layer])'),
  ];
  for (const v of videos) {
    const vSource = v.querySelector("source");
    const hasSrc = Boolean(v.currentSrc || v.src || (vSource && vSource.src));
    try {
      v.muted = true;
      if (!hasSrc && typeof v.load === "function") {
        v.load();
        nudged += 1;
      }
      if (typeof v.play === "function") {
        Promise.resolve(v.play())
          .then(() => {
            try {
              v.pause();
            } catch {
              // Ignore pause errors.
            }
          })
          .catch(() => {});
        nudged += 1;
      }
    } catch {
      // Ignore video wake errors.
    }
  }
  const rHover = wrapper.getBoundingClientRect();
  const hoverOpts = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: Math.round(rHover.x + rHover.width / 2),
    clientY: Math.round(rHover.y + rHover.height / 2),
  };
  try {
    wrapper.dispatchEvent(new PointerEvent("pointerenter", hoverOpts));
    wrapper.dispatchEvent(new MouseEvent("mouseenter", hoverOpts));
    wrapper.dispatchEvent(new PointerEvent("pointerover", hoverOpts));
    wrapper.dispatchEvent(new MouseEvent("mouseover", hoverOpts));
    nudged += 1;
  } catch {
    // Ignore hover trigger errors.
  }
  if (allowClick && !document.querySelector('[data-hatch-media-lightbox="true"]')) {
    const target =
      card.querySelector("[data-hatch-video-wrapper]") ||
      [...card.querySelectorAll('button, [role="button"], a')]
        .filter((b) => b && !b.disabled && b.getClientRects().length > 0)
        .find(
          (b) =>
            !/delete|remove|share|report/i.test(
              `${b.innerText || ""} ${b.getAttribute("aria-label") || ""} ${b.getAttribute("title") || ""}`,
            ),
        ) ||
      card;
    if (target) {
      const r = target.getBoundingClientRect();
      const baseOpts = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: Math.round(r.x + r.width / 2),
        clientY: Math.round(r.y + r.height / 2),
        button: 0,
        buttons: 1,
      };
      try {
        target.dispatchEvent(new PointerEvent("pointerdown", baseOpts));
        target.dispatchEvent(new MouseEvent("mousedown", baseOpts));
        target.dispatchEvent(new PointerEvent("pointerup", { ...baseOpts, buttons: 0 }));
        target.dispatchEvent(new MouseEvent("mouseup", { ...baseOpts, buttons: 0 }));
        target.click();
        nudged += 1;
      } catch {
        // Ignore synthetic click errors.
      }
    }
  }
  return nudged;
}

export function domLastBubbleMedia(kind = "video", basePerfCount = 0) {
  const urls = [];
  const posterBlobs = new Set();
  for (const el of document.querySelectorAll("[data-hatch-video-poster]")) {
    const p = el.getAttribute("data-hatch-video-poster");
    if (p) posterBlobs.add(p.trim());
  }
  for (const av of document.querySelectorAll("video[data-hatch-avatar-layer]")) {
    const s = av.currentSrc || av.src;
    if (s) posterBlobs.add(s.trim());
  }
  for (const im of document.querySelectorAll("img")) {
    const s = im.currentSrc || im.src;
    if (s && s.startsWith("blob:")) posterBlobs.add(s.trim());
  }
  const push = (u) => {
    const s = String(u || "").trim();
    if (!s || posterBlobs.has(s) || /\.metaaivm\.com\b/i.test(s) || s.startsWith("sandbox://")) {
      return;
    }
    if (!urls.includes(s)) urls.push(s);
  };
  if (
    kind === "video" &&
    typeof window.__mppmpCapturedVideoUrl === "string" &&
    window.__mppmpCapturedVideoUrl.startsWith("blob:") &&
    window.__mppmpCapturedThreadHref === location.href
  ) {
    push(window.__mppmpCapturedVideoUrl);
  }
  const extractFiberVideoUrl = (rootEl) => {
    if (!rootEl) return "";
    const posterBlobs = new Set();
    const recordPoster = (val) => {
      const s = typeof val === "string" ? val.trim() : "";
      if (s) posterBlobs.add(s);
    };
    recordPoster(rootEl.getAttribute?.("data-hatch-video-poster"));
    for (const el of rootEl.querySelectorAll?.("[data-hatch-video-poster]") || []) {
      recordPoster(el.getAttribute("data-hatch-video-poster"));
    }
    for (const av of document.querySelectorAll("video[data-hatch-avatar-layer]")) {
      recordPoster(av.currentSrc || av.src);
    }
    for (const im of rootEl.querySelectorAll?.("img") || []) {
      recordPoster(im.currentSrc || im.src);
    }
    const isUsableVideoUrl = (raw) => {
      const s = String(raw || "").trim();
      if (!s || posterBlobs.has(s)) return false;
      if (/\.metaaivm\.com\b/i.test(s) || s.startsWith("sandbox://")) return false;
      if (/\.(png|jpe?g|webp|gif|avif|svg)(?:$|[?#])/i.test(s)) return false;
      if (
        /^https?:\/\/(?:[^/]+\.)?muse\.ai\/(?:_next\/|api\/(?:hatch|falco|consent|marketing|session)|images\/|manifest\.json|thread|login|settings)(?:\/|$|\?)/i.test(
          s,
        )
      ) {
        return false;
      }
      return s.startsWith("blob:https://muse.ai/") || s.startsWith("https://") || s.startsWith("/api/");
    };
    const wrapper = rootEl.matches?.("[data-hatch-video-wrapper]")
      ? rootEl
      : rootEl.querySelector?.("[data-hatch-video-wrapper]");
    const attrSrc = wrapper ? String(wrapper.getAttribute("data-hatch-video-src") || "").trim() : "";
    if (isUsableVideoUrl(attrSrc)) return attrSrc;

    const visited = new Set();
    const queue = [];
    const seeds = [
      rootEl,
      ...[
        ...(rootEl.querySelectorAll?.(
          '[data-hatch-video-wrapper], video:not([data-hatch-avatar-layer]), [role="button"], button, a',
        ) || []),
      ].slice(0, 10),
    ];
    for (const node of seeds) {
      if (!node) continue;
      for (const key of Object.getOwnPropertyNames(node)) {
        if (key.startsWith("__reactFiber$") || key.startsWith("__reactProps$")) {
          let cur = node[key];
          for (let depth = 0; cur && depth < 12; depth += 1) {
            if (typeof cur === "object") {
              if (cur.memoizedProps && typeof cur.memoizedProps === "object") {
                queue.push(cur.memoizedProps);
              }
              queue.push(cur);
            }
            cur = cur.return || null;
          }
        }
      }
    }
    const videoExtRe = /\.(mp4|webm|mov|m4v)(?:$|[?#])/i;
    const imgExtRe = /\.(png|jpe?g|webp|gif|avif|svg)(?:$|[?#])/i;
    const badKeyRe = /poster|thumb|preview|cover|avatar|icon|image|img/i;
    const goodKeyRe = /video|playable|stream|download|mp4|media_?url|file_?url/i;
    const cdnHintRe =
      /(metaaiusercontent\.com|ecto1usercontent\.com|fbcdn\.net|\/api\/(?:files|media))/i;
    let count = 0;
    while (queue.length > 0 && count < 140) {
      const obj = queue.shift();
      if (!obj || typeof obj !== "object" || obj instanceof Element || visited.has(obj)) {
        continue;
      }
      visited.add(obj);
      count += 1;
      recordPoster(obj.posterSrc);
      recordPoster(obj.replyPreviewUrl);
      recordPoster(obj.thumbnail);
      if (obj.mediaItem && typeof obj.mediaItem === "object") {
        recordPoster(obj.mediaItem.variants?.thumbnail);
      }
      for (const directKey of ["src", "playableUrl", "videoUrl", "downloadUrl"]) {
        if (typeof obj[directKey] === "string" && isUsableVideoUrl(obj[directKey])) {
          return obj[directKey].trim();
        }
      }
      const objMime = String(obj.mimeType || obj.mime_type || obj.contentType || "").toLowerCase();
      const objIsImage = objMime.startsWith("image/");
      const entries = Array.isArray(obj)
        ? obj.map((v, idx) => [String(idx), v])
        : Object.entries(obj);
      for (const [k, val] of entries) {
        if (
          k === "_owner" ||
          k === "stateNode" ||
          k === "return" ||
          k === "child" ||
          k === "sibling"
        ) {
          continue;
        }
        if (typeof val === "string") {
          const s = val.trim();
          if (!isUsableVideoUrl(s) || imgExtRe.test(s) || badKeyRe.test(k) || objIsImage) continue;
          const isSrcKey = /^(url|src|href|uri)$/i.test(k) && cdnHintRe.test(s);
          if (videoExtRe.test(s) || goodKeyRe.test(k) || isSrcKey) {
            return s;
          }
        } else if (
          val &&
          typeof val === "object" &&
          !(val instanceof Element) &&
          typeof val !== "function"
        ) {
          queue.push(val);
        }
      }
    }
    return "";
  };

  const isMascotVideo = (el) =>
    !el ||
    el.hasAttribute("data-hatch-avatar-layer") ||
    Boolean(el.closest("[data-hatch-avatar-layer], header, nav, aside")) ||
    (el.videoWidth > 0 && el.videoHeight > 0 && Math.max(el.videoWidth, el.videoHeight) <= 540);

  for (const dlg of document.querySelectorAll('[data-hatch-media-lightbox="true"]')) {
    for (const v of dlg.querySelectorAll("video:not([data-hatch-avatar-layer])")) {
      if (v.loop || isMascotVideo(v)) continue;
      const vSource = v.querySelector("source");
      push(v.currentSrc || v.src || (vSource && vSource.src) || "");
    }
    for (const a of dlg.querySelectorAll("a[download], a[href]")) {
      push(a.href || "");
    }
    if (kind === "video") {
      push(extractFiberVideoUrl(dlg));
    }
  }

  const presCards = [
    ...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation"]'),
  ].filter((el) => !el.closest('[data-testid*="user-message" i], [class*="hatch-user-bubble" i], form'));
  const durMatches = [...document.querySelectorAll('div, button, [role="button"], figure')].filter(
    (el) => {
      if (el.closest('[data-testid*="user-message" i], [class*="hatch-user-bubble" i], form')) {
        return false;
      }
      if (!el.querySelector("img, video")) return false;
      const txt = (el.innerText || "").trim();
      return txt.length > 0 && txt.length <= 24 && /^\d{1,2}:\d{2}$/m.test(txt);
    },
  );
  const durInnermost = durMatches.filter(
    (el) => !durMatches.some((other) => other !== el && el.contains(other)),
  );
  const cards = [...presCards];
  for (const el of durInnermost) {
    if (!cards.some((c) => c === el || c.contains(el) || el.contains(c))) {
      cards.push(el);
    }
  }
  for (const card of cards.slice().reverse()) {
    for (const v of card.querySelectorAll("video:not([data-hatch-avatar-layer])")) {
      if (isMascotVideo(v)) continue;
      const vSource = v.querySelector("source");
      push(v.currentSrc || v.src || (vSource && vSource.src) || "");
    }
    const cardWrap = card.querySelector("[data-hatch-video-wrapper]") || card;
    push(cardWrap?.getAttribute?.("data-hatch-video-src") || "");
    for (const a of card.querySelectorAll("a[download], a[href]")) {
      push(a.href || "");
    }
    if (kind === "video") {
      push(extractFiberVideoUrl(card));
    } else if (kind === "image") {
      for (const m of card.querySelectorAll("img")) {
        push(m.currentSrc || m.src || "");
      }
    }
  }

  const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')].filter(
    (e) =>
      !e.closest('.ms-auto, [data-testid*="user-message" i], [class*="hatch-user-bubble" i], form'),
  );
  const b = bubbles.length ? bubbles[bubbles.length - 1] : null;
  if (b) {
    const scopes = [b];
    if (
      b.parentElement &&
      !b.parentElement.querySelector('[data-testid*="user-message" i], [class*="hatch-user-bubble" i]')
    ) {
      scopes.push(b.parentElement);
      if (
        b.parentElement.parentElement &&
        !b.parentElement.parentElement.querySelector(
          '[data-testid*="user-message" i], [class*="hatch-user-bubble" i]',
        )
      ) {
        scopes.push(b.parentElement.parentElement);
      }
    }
    for (const scope of scopes) {
      for (const v of scope.querySelectorAll("video:not([data-hatch-avatar-layer])")) {
        if (isMascotVideo(v)) continue;
        const vSource = v.querySelector("source");
        push(v.currentSrc || v.src || (vSource && vSource.src) || "");
      }
      for (const a of scope.querySelectorAll("a[download], a[href]")) {
        push(a.href || "");
      }
      if (kind === "image") {
        for (const m of scope.querySelectorAll("img")) {
          push(m.currentSrc || m.src || "");
        }
      }
      const text = scope.innerText || "";
      const re = /https?:\/\/[^\s)<>"']+/g;
      let mm = re.exec(text);
      while (mm) {
        push(mm[0]);
        mm = re.exec(text);
      }
    }
  }

  if (kind === "video" && window.performance && window.performance.getEntriesByType) {
    const entries = window.performance
      .getEntriesByType("resource")
      .slice(Math.max(0, Number(basePerfCount) || 0))
      .reverse();
    for (const entry of entries) {
      const name = String(entry?.name || "");
      if (!name) continue;
      const isCdnVideo =
        /(metaaiusercontent\.com|ecto1usercontent\.com|fbcdn\.net|\/api\/(?:files|media))/i.test(
          name,
        ) &&
        entry.initiatorType !== "img" &&
        !/\.(png|jpe?g|webp|gif|avif|svg|css|js|woff2?|json)(?:$|[?#])/i.test(name) &&
        (entry.decodedBodySize === 0 || entry.decodedBodySize > 20000);
      if (
        entry.initiatorType === "video" ||
        entry.initiatorType === "media" ||
        /\.(mp4|webm|mov|m4v)(?:$|[?#])/i.test(name) ||
        isCdnVideo
      ) {
        push(name);
      }
    }
  }
  return { links: urls, html: b ? (b.outerHTML || "").slice(0, 2000) : "" };
}

export async function domFetchAsBase64(url, expectedKind = "") {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    let b = null;
    let headerMime = "";
    if (
      expectedKind === "video" &&
      url &&
      url === window.__mppmpCapturedVideoUrl &&
      window.__mppmpCapturedVideoBlob instanceof Blob
    ) {
      b = window.__mppmpCapturedVideoBlob;
    } else {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) {
        return { ok: false, err: `HTTP ${r.status}` };
      }
      headerMime = r.headers.get("content-type") || "";
      b = await r.blob();
    }
    const mime = (b.type || headerMime).toLowerCase();
    const clearCaptured = () => {
      if (url && url === window.__mppmpCapturedVideoUrl) {
        window.__mppmpCapturedVideoUrl = "";
        window.__mppmpCapturedVideoBlob = null;
        window.__mppmpCapturedFromAnchor = false;
      }
    };
    if (
      expectedKind === "video" &&
      (mime.startsWith("image/") ||
        mime.includes("text/html") ||
        mime.includes("application/json") ||
        b.size < 300_000)
    ) {
      clearCaptured();
      return { ok: false, err: `unexpected-video-payload:${mime || "unknown"}:${b.size}` };
    }
    if (expectedKind === "video") {
      const dims = await new Promise((resolve) => {
        const vid = document.createElement("video");
        window.__mppmpProbingVideo = true;
        const probeUrl = URL.createObjectURL(b);
        window.__mppmpProbingVideo = false;
        let done = false;
        const finish = (res) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          try {
            vid.removeAttribute("src");
            vid.load();
          } catch {
            // Ignore cleanup errors.
          }
          URL.revokeObjectURL(probeUrl);
          resolve(res);
        };
        const t = setTimeout(() => finish({ w: 0, h: 0 }), 2500);
        vid.preload = "metadata";
        vid.muted = true;
        vid.onloadedmetadata = () => finish({ w: vid.videoWidth || 0, h: vid.videoHeight || 0 });
        vid.onerror = () => finish({ w: 0, h: 0 });
        vid.src = probeUrl;
      });
      if (dims.w > 0 && dims.h > 0 && Math.max(dims.w, dims.h) <= 540) {
        clearCaptured();
        return { ok: false, err: `unexpected-avatar-video:${dims.w}x${dims.h}` };
      }
    }
    const buf = new Uint8Array(await b.arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) {
      s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    }
    return { ok: true, mime: b.type || "", b64: btoa(s) };
  } catch (err) {
    return { ok: false, err: String(err) };
  } finally {
    window.__mppmpProbingVideo = false;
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

export function domClickRetryGeneration() {
  const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')].filter(
    (e) =>
      !e.closest('.ms-auto, [data-testid*="user-message" i], [class*="hatch-user-bubble" i], form'),
  );
  const lastEl = bubbles.length ? bubbles[bubbles.length - 1] : null;
  if (!lastEl) return { clicked: false };
  const btn = [...lastEl.querySelectorAll("[data-copy-exclude] button, button")].find(
    (b) =>
      b.offsetParent !== null &&
      !b.disabled &&
      b.getAttribute("aria-disabled") !== "true" &&
      /\b(?:retry(?:\s+generating)?|try\s+again)\b/i.test((b.innerText || "").trim()),
  );
  if (!btn) return { clicked: false };
  const label = (btn.innerText || "").trim();
  btn.click();
  return { clicked: true, label };
}

export function domOpenFullresPreview() {
  const btns = [...document.querySelectorAll('button[aria-label^="Open generated image" i]')].filter(
    (b) => b.offsetParent !== null && !b.disabled,
  );
  const btn = btns.length ? btns[btns.length - 1] : null;
  if (!btn) return "missing";
  btn.click();
  return "clicked";
}

export function domViewerFullresImg() {
  const dlg = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].find(
    (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden",
  );
  if (!dlg) return null;
  let best = null;
  let bestArea = 0;
  for (const im of dlg.querySelectorAll("img")) {
    const src = String(im.currentSrc || im.src || "").trim();
    const w = im.naturalWidth || 0;
    const h = im.naturalHeight || 0;
    if (!src || Math.max(w, h) < 1000 || Math.min(w, h) < 200) continue;
    const area = w * h;
    if (area > bestArea) {
      bestArea = area;
      best = { src, w, h };
    }
  }
  return best;
}

export function domCloseFullresViewer() {
  const dlg = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].find(
    (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden",
  );
  if (dlg) {
    const btns = [...dlg.querySelectorAll("button, [role=button]")].filter(
      (b) => b.offsetParent !== null && !b.disabled,
    );
    const closeBtn =
      btns.find((b) => /^(close|关闭|關閉|đóng)$/i.test((b.getAttribute("aria-label") || "").trim())) ||
      btns.find((b) => /\bclose\b/i.test(b.getAttribute("aria-label") || ""));
    if (closeBtn) {
      closeBtn.click();
      return true;
    }
  }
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
  return true;
}

export function domOpenVideoViewer() {
  const cards = [...document.querySelectorAll('[data-testid$="-presentation-video"]')].filter(
    (c) => !c.closest('[data-testid*="user-message" i], [class*="hatch-user-bubble" i], form'),
  );
  const lastCard = cards.length ? cards[cards.length - 1] : null;
  if (!lastCard) return "missing";
  const target =
    [...lastCard.querySelectorAll("*")].find((e) =>
      /^Open (animated )?video/i.test((e.getAttribute("aria-label") || "").trim()),
    ) ||
    lastCard.querySelector("[data-hatch-video-wrapper]") ||
    lastCard;
  target.click();
  return "clicked";
}

export function domViewerVideo() {
  const dlg = [
    ...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-hatch-media-lightbox="true"]'),
  ].find((e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden");
  if (!dlg) return null;
  for (const v of dlg.querySelectorAll("video:not([data-hatch-avatar-layer])")) {
    if (v.loop) continue;
    const vSource = v.querySelector("source");
    const src = String(v.currentSrc || v.src || (vSource && vSource.src) || "").trim();
    const w = v.videoWidth || 0;
    const h = v.videoHeight || 0;
    if (!src || !w) continue;
    try {
      v.muted = true;
      if (!v.paused) v.pause();
    } catch {
      // Ignore mute/pause errors.
    }
    return { src, w, h };
  }
  return null;
}

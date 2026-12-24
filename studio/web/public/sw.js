const SHELL_CACHE = "mppm-shell-v5";
const SHELL_ASSETS = ["/", "/manifest.webmanifest", "/favicon.png", "/icons/icon-192.png"];
const IS_TAURI =
  self.location.hostname === "tauri.localhost" || self.location.protocol === "tauri:";

self.addEventListener("install", (event) => {
  if (IS_TAURI) {
    self.skipWaiting();
    return;
  }
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => IS_TAURI || key !== SHELL_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => (IS_TAURI ? self.registration.unregister() : self.clients.claim())),
  );
});

function shouldBypass(request, url) {
  if (IS_TAURI) return true;
  if (request.method !== "GET") return true;
  if (url.origin !== self.location.origin) return true;
  if (request.headers.has("range")) return true;
  const p = url.pathname;
  return (
    p === "/sw.js" ||
    p.startsWith("/api/") ||
    p === "/mcp" ||
    p.startsWith("/mcp/") ||
    p === "/ping" ||
    p === "/privacy" ||
    p === "/privacy.html" ||
    p.startsWith("/tasks/")
  );
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (shouldBypass(event.request, url)) {
    return;
  }
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("/", copy)).catch(() => undefined);
          }
          return response;
        })
        .catch(() => caches.match("/")),
    );
    return;
  }
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          const contentType = (response.headers.get("content-type") || "").toLowerCase();
          if (response.ok && !contentType.includes("text/html")) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, copy)).catch(() => undefined);
          }
          return response;
        });
      }),
    );
  }
});

self.addEventListener("push", (event) => {
  let payload = {
    title: "MPPMP Studio",
    body: "Tác vụ đã hoàn tất",
    url: "/",
    tag: "mppm-job",
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        payload = {
          title: typeof parsed.title === "string" && parsed.title ? parsed.title : payload.title,
          body: typeof parsed.body === "string" ? parsed.body : payload.body,
          url: typeof parsed.url === "string" && parsed.url.startsWith("/") && !parsed.url.startsWith("//")
            ? parsed.url
            : "/",
          tag: typeof parsed.tag === "string" && parsed.tag ? parsed.tag : payload.tag,
        };
      }
    } catch {
      const rawText = event.data.text();
      if (rawText) payload.body = rawText.slice(0, 180);
    }
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icons/icon-192.png",
      badge: "/favicon.png",
      tag: payload.tag,
      data: { url: payload.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl = event.notification.data && event.notification.data.url;
  const targetPath =
    typeof rawUrl === "string" && rawUrl.startsWith("/") && !rawUrl.startsWith("//") ? rawUrl : "/";
  const targetUrl = new URL(targetPath, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client && client.url.startsWith(self.location.origin)) {
          return client.focus().then((focused) => {
            if (focused && "navigate" in focused && focused.url !== targetUrl) {
              return focused.navigate(targetUrl).catch(() => focused);
            }
            return focused;
          });
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});

import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { STUDIO_ENV } from "./env";

export interface BackendInfo {
  baseUrl: string;
  token: string;
  mode: "local" | "remote";
  isRemote: boolean;
  configuredByEnv?: boolean;
  startupError?: string;
}

export interface StoredRemoteBackend {
  baseUrl: string;
  token: string;
}

interface NativeBackendConnection {
  baseUrl?: string;
  token?: string;
  mode?: string;
}

const REMOTE_BACKEND_STORAGE_KEY = "mppm-remote-backend";
let cachedBackendInfo: Promise<BackendInfo> | null = null;

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function normalizeBackendUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Địa chỉ máy chủ không hợp lệ");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Địa chỉ máy chủ phải dùng http:// hoặc https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Địa chỉ máy chủ không được chứa thông tin đăng nhập");
  }
  const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function loadStoredRemoteBackend(): StoredRemoteBackend | null {
  try {
    const raw = localStorage.getItem(REMOTE_BACKEND_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { baseUrl?: unknown; token?: unknown };
    if (typeof parsed.baseUrl !== "string") return null;
    const normalized = normalizeBackendUrl(parsed.baseUrl);
    if (!normalized) return null;
    return {
      baseUrl: normalized,
      token: typeof parsed.token === "string" ? parsed.token.trim() : "",
    };
  } catch {
    return null;
  }
}

export function saveRemoteBackend(baseUrl: string, token: string): void {
  const normalized = normalizeBackendUrl(baseUrl);
  try {
    if (!normalized) {
      localStorage.removeItem(REMOTE_BACKEND_STORAGE_KEY);
    } else {
      localStorage.setItem(
        REMOTE_BACKEND_STORAGE_KEY,
        JSON.stringify({ baseUrl: normalized, token: token.trim() }),
      );
    }
  } catch {
    // Ignore storage write error.
  }
  cachedBackendInfo = null;
}

export function clearRemoteBackend(): void {
  try {
    localStorage.removeItem(REMOTE_BACKEND_STORAGE_KEY);
  } catch {
    // Ignore storage delete error.
  }
  cachedBackendInfo = null;
}

export function resetBackendInfoCache(): void {
  cachedBackendInfo = null;
}

function resolveEnvBackendUrl(): string {
  try {
    return normalizeBackendUrl(STUDIO_ENV.apiBaseUrl);
  } catch {
    return "";
  }
}

function appendStudioToken(url: string, token: string): string {
  if (!token) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}studio_token=${encodeURIComponent(token)}`;
}

function sameOriginAsBackend(url: string, backendBaseUrl: string): boolean {
  if (!backendBaseUrl) return false;
  try {
    return new URL(url).origin === new URL(backendBaseUrl).origin;
  } catch {
    return false;
  }
}

export function getBackendInfo(): Promise<BackendInfo> {
  if (!cachedBackendInfo) {
    if (isTauriRuntime()) {
      cachedBackendInfo = invoke<NativeBackendConnection>("get_backend_info")
        .then((native) => {
          const isRemote = native.mode === "remote";
          if (!isRemote) {
            return {
              baseUrl: (native.baseUrl ?? "").replace(/\/+$/, ""),
              token: native.token ?? "",
              mode: "local" as const,
              isRemote: false,
            };
          }
          const envFromNative = (native.baseUrl ?? "").trim();
          if (envFromNative) {
            return {
              baseUrl: envFromNative.replace(/\/+$/, ""),
              token: (native.token ?? "").trim(),
              mode: "remote" as const,
              isRemote: true,
              configuredByEnv: true,
            };
          }
          const stored = loadStoredRemoteBackend();
          if (stored) {
            return {
              baseUrl: stored.baseUrl,
              token: stored.token,
              mode: "remote" as const,
              isRemote: true,
              configuredByEnv: false,
            };
          }
          const envFallback = resolveEnvBackendUrl();
          return {
            baseUrl: envFallback,
            token: "",
            mode: "remote" as const,
            isRemote: true,
            configuredByEnv: Boolean(envFallback),
          };
        })
        .catch((err) => {
          cachedBackendInfo = null;
          return {
            baseUrl: "",
            token: "",
            mode: "local" as const,
            isRemote: false,
            startupError: err instanceof Error ? err.message : String(err),
          };
        });
    } else {
      const stored = loadStoredRemoteBackend();
      const envUrl = resolveEnvBackendUrl();
      if (stored) {
        cachedBackendInfo = Promise.resolve({
          baseUrl: stored.baseUrl,
          token: stored.token,
          mode: "remote",
          isRemote: true,
          configuredByEnv: false,
        });
      } else if (envUrl) {
        cachedBackendInfo = Promise.resolve({
          baseUrl: envUrl,
          token: "",
          mode: "remote",
          isRemote: true,
          configuredByEnv: true,
        });
      } else {
        cachedBackendInfo = Promise.resolve({
          baseUrl: "",
          token: "",
          mode: "local",
          isRemote: false,
        });
      }
    }
  }
  return cachedBackendInfo;
}

export function resolveMediaSrc(pathOrUrl: string, backend: BackendInfo): string {
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("blob:")) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    if (backend.token && sameOriginAsBackend(trimmed, backend.baseUrl)) {
      return appendStudioToken(trimmed, backend.token);
    }
    return trimmed;
  }
  const isApiOrTasksRoute =
    trimmed.startsWith("/tasks/") || trimmed.startsWith("/api/") || trimmed.startsWith("tasks/");
  if (!isApiOrTasksRoute && isTauriRuntime() && !backend.isRemote) {
    return convertFileSrc(trimmed);
  }
  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  return appendStudioToken(`${base}${normalizedPath}`, backend.token);
}

export function resolveDownloadUrl(pathOrUrl: string, backend: BackendInfo): string {
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return "";

  let pathname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (backend.baseUrl && parsed.origin !== new URL(backend.baseUrl).origin) {
        return "";
      }
      pathname = parsed.pathname;
    } catch {
      return "";
    }
  }

  let rel = "";
  for (const prefix of ["/tasks/", "tasks/", "/api/v1/stream/", "/api/v1/download/"]) {
    if (pathname.startsWith(prefix)) {
      rel = pathname.slice(prefix.length).replace(/^\/+/, "");
      break;
    }
  }
  if (!rel) return "";

  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  return appendStudioToken(`${base}/api/v1/download/${rel}`, backend.token);
}

export async function startWindowDrag(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("start_window_drag");
}

export async function pickStorageDirectory(currentPath?: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const backend = await getBackendInfo();
  if (backend.isRemote) return null;
  return invoke<string | null>("pick_storage_directory", {
    current: currentPath ?? "",
  });
}

export async function openPathInExplorer(targetPath: string): Promise<void> {
  const backend = await getBackendInfo();
  if (backend.isRemote) {
    throw new Error("Không hỗ trợ mở thư mục trên máy chủ từ xa");
  }
  if (isTauriRuntime()) {
    await invoke("open_path_in_explorer", { path: targetPath });
    return;
  }
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (backend.token) headers["x-studio-token"] = backend.token;
  const response = await fetch(`${base}/api/studio/settings/storage/open`, {
    method: "POST",
    headers,
    body: JSON.stringify({ path: targetPath }),
  });
  if (!response.ok) {
    throw new Error(`Cannot open path (HTTP ${response.status})`);
  }
}

import { convertFileSrc, invoke } from "@tauri-apps/api/core";

export interface BackendInfo {
  baseUrl: string;
  token: string;
}

let cachedBackendInfo: Promise<BackendInfo> | null = null;

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function getBackendInfo(): Promise<BackendInfo> {
  if (!cachedBackendInfo) {
    if (isTauriRuntime()) {
      cachedBackendInfo = invoke<BackendInfo>("get_backend_info").catch(() => ({
        baseUrl: "",
        token: "",
      }));
    } else {
      cachedBackendInfo = Promise.resolve({ baseUrl: "", token: "" });
    }
  }
  return cachedBackendInfo;
}

export function resolveMediaSrc(pathOrUrl: string, backend: BackendInfo): string {
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("blob:")) {
    return trimmed;
  }
  const isApiOrTasksRoute =
    trimmed.startsWith("/tasks/") || trimmed.startsWith("/api/") || trimmed.startsWith("tasks/");
  if (!isApiOrTasksRoute && isTauriRuntime()) {
    return convertFileSrc(trimmed);
  }
  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  const url = `${base}${normalizedPath}`;
  if (!backend.token) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}studio_token=${encodeURIComponent(backend.token)}`;
}

export async function pickStorageDirectory(currentPath?: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>("pick_storage_directory", {
    current: currentPath ?? "",
  });
}

export async function openPathInExplorer(targetPath: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("open_path_in_explorer", { path: targetPath });
    return;
  }
  const backend = await getBackendInfo();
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

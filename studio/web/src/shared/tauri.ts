import { STUDIO_ENV } from "./env";

export const LOCAL_SERVER_ID = "local";
export const DEFAULT_LOCAL_BACKEND_URL = "http://127.0.0.1:23262";

export interface BackendInfo {
  serverId?: string;
  serverName?: string;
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

export interface ServerProfile {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
}

export interface ServerProfilesState {
  activeId: string;
  profiles: ServerProfile[];
}

const SERVER_PROFILES_STORAGE_KEY = "mppm-server-profiles";
const REMOTE_BACKEND_STORAGE_KEY = "mppm-remote-backend";
let cachedBackendInfo: Promise<BackendInfo> | null = null;

type TauriInternals = {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
};

function getTauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  const raw = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  return raw && typeof raw.invoke === "function" ? raw : null;
}

export function isTauriRuntime(): boolean {
  return getTauriInternals() !== null;
}

export async function invokeTauri<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const tauri = getTauriInternals();
  if (!tauri) {
    throw new Error("Chỉ hỗ trợ trong ứng dụng Desktop Tauri");
  }
  return tauri.invoke<T>(cmd, args);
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

export function isLoopbackBackendUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function safeHostname(rawUrl: string, fallback = "Máy chủ"): string {
  try {
    return new URL(rawUrl).hostname || fallback;
  } catch {
    return fallback;
  }
}

function defaultLocalProfile(): ServerProfile {
  return {
    id: LOCAL_SERVER_ID,
    name: "Máy này",
    baseUrl: DEFAULT_LOCAL_BACKEND_URL,
    token: "",
  };
}

function defaultServerName(baseUrl: string): string {
  return isLoopbackBackendUrl(baseUrl) ? "Máy này" : safeHostname(baseUrl);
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

function normalizeProfilesState(
  rawState: Partial<ServerProfilesState> | null | undefined,
): ServerProfilesState {
  const rawList = Array.isArray(rawState?.profiles) ? rawState.profiles : [];
  const seenIds = new Set<string>();
  const profiles: ServerProfile[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as {
      id?: unknown;
      name?: unknown;
      baseUrl?: unknown;
      token?: unknown;
    };
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    if (!id || seenIds.has(id) || typeof candidate.baseUrl !== "string") continue;
    let baseUrl = "";
    try {
      baseUrl = normalizeBackendUrl(candidate.baseUrl);
    } catch {
      continue;
    }
    if (!baseUrl) {
      if (id !== LOCAL_SERVER_ID) continue;
      baseUrl = DEFAULT_LOCAL_BACKEND_URL;
    }
    seenIds.add(id);
    const rawName = typeof candidate.name === "string" ? candidate.name.trim() : "";
    const token = typeof candidate.token === "string" ? candidate.token.trim() : "";
    profiles.push({
      id,
      name: rawName || defaultServerName(baseUrl),
      baseUrl,
      token,
    });
  }

  const localIdx = profiles.findIndex((p) => p.id === LOCAL_SERVER_ID);
  if (localIdx < 0) {
    profiles.unshift(defaultLocalProfile());
  } else if (localIdx > 0) {
    const [localProfile] = profiles.splice(localIdx, 1);
    if (localProfile) {
      profiles.unshift(localProfile);
    }
  }

  const candidateActive = typeof rawState?.activeId === "string" ? rawState.activeId.trim() : "";
  const activeId = profiles.some((p) => p.id === candidateActive)
    ? candidateActive
    : LOCAL_SERVER_ID;

  return { activeId, profiles };
}

export function loadServerProfiles(): ServerProfilesState {
  try {
    const raw = localStorage.getItem(SERVER_PROFILES_STORAGE_KEY);
    if (raw) {
      return normalizeProfilesState(JSON.parse(raw) as Partial<ServerProfilesState>);
    }
  } catch {
    // Ignore parse error and fall back to legacy single-server config.
  }

  const legacy = loadStoredRemoteBackend();
  if (legacy) {
    if (isLoopbackBackendUrl(legacy.baseUrl)) {
      return {
        activeId: LOCAL_SERVER_ID,
        profiles: [
          {
            ...defaultLocalProfile(),
            baseUrl: legacy.baseUrl,
            token: legacy.token,
          },
        ],
      };
    }
    return {
      activeId: "remote-1",
      profiles: [
        defaultLocalProfile(),
        {
          id: "remote-1",
          name: safeHostname(legacy.baseUrl),
          baseUrl: legacy.baseUrl,
          token: legacy.token,
        },
      ],
    };
  }

  return {
    activeId: LOCAL_SERVER_ID,
    profiles: [defaultLocalProfile()],
  };
}

export function saveServerProfiles(state: ServerProfilesState): void {
  const normalized = normalizeProfilesState(state);
  try {
    localStorage.setItem(SERVER_PROFILES_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage write error.
  }
  cachedBackendInfo = null;
}

export function upsertServerProfile(
  profile: { id?: string; name: string; baseUrl: string; token: string },
  makeActive = true,
): ServerProfile {
  const normalizedUrl = normalizeBackendUrl(profile.baseUrl);
  if (!normalizedUrl) {
    throw new Error("Địa chỉ máy chủ không hợp lệ");
  }
  const state = loadServerProfiles();
  const explicitId = profile.id?.trim() ?? "";
  const id =
    explicitId || `srv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const existing = state.profiles.find((p) => p.id === id);
  const nextProfile: ServerProfile = {
    id,
    name: profile.name.trim() || existing?.name || defaultServerName(normalizedUrl),
    baseUrl: normalizedUrl,
    token: profile.token.trim(),
  };

  const profiles = existing
    ? state.profiles.map((p) => (p.id === id ? nextProfile : p))
    : [...state.profiles, nextProfile];
  saveServerProfiles({
    activeId: makeActive ? id : state.activeId,
    profiles,
  });
  return nextProfile;
}

export function selectServerProfile(id: string): ServerProfile | null {
  const state = loadServerProfiles();
  const target = state.profiles.find((p) => p.id === id);
  if (!target) return null;
  saveServerProfiles({ ...state, activeId: target.id });
  return target;
}

export function removeServerProfile(id: string): ServerProfilesState {
  const state = loadServerProfiles();
  if (id === LOCAL_SERVER_ID) {
    return state;
  }
  const profiles = state.profiles.filter((p) => p.id !== id);
  const nextState = normalizeProfilesState({
    activeId: state.activeId === id ? LOCAL_SERVER_ID : state.activeId,
    profiles,
  });
  saveServerProfiles(nextState);
  return nextState;
}

export function saveRemoteBackend(baseUrl: string, token: string): void {
  const normalized = normalizeBackendUrl(baseUrl);
  try {
    if (!normalized) {
      localStorage.removeItem(REMOTE_BACKEND_STORAGE_KEY);
      selectServerProfile(LOCAL_SERVER_ID);
    } else {
      const cleanToken = token.trim();
      localStorage.setItem(
        REMOTE_BACKEND_STORAGE_KEY,
        JSON.stringify({ baseUrl: normalized, token: cleanToken }),
      );
      if (isLoopbackBackendUrl(normalized)) {
        upsertServerProfile(
          { id: LOCAL_SERVER_ID, name: "Máy này", baseUrl: normalized, token: cleanToken },
          true,
        );
      } else {
        upsertServerProfile(
          {
            id: "remote-1",
            name: safeHostname(normalized),
            baseUrl: normalized,
            token: cleanToken,
          },
          true,
        );
      }
    }
  } catch {
    // Ignore storage write error.
  }
  cachedBackendInfo = null;
}

export function clearRemoteBackend(): void {
  try {
    localStorage.removeItem(REMOTE_BACKEND_STORAGE_KEY);
    const state = loadServerProfiles();
    saveServerProfiles({
      activeId: LOCAL_SERVER_ID,
      profiles: state.profiles.filter((p) => p.id !== "remote-1"),
    });
  } catch {
    // Ignore storage delete error.
  }
  cachedBackendInfo = null;
}

export function resetBackendInfoCache(): void {
  cachedBackendInfo = null;
}

export function saveActiveBackendToken(token: string): void {
  const cleanToken = token.trim();
  const explicitStored = hasExplicitStoredConfig();
  const envUrl = resolveEnvBackendUrl();
  if (!explicitStored && envUrl) {
    const id = isLoopbackBackendUrl(envUrl) ? LOCAL_SERVER_ID : "remote-1";
    upsertServerProfile(
      {
        id,
        name: defaultServerName(envUrl),
        baseUrl: envUrl,
        token: cleanToken,
      },
      true,
    );
    return;
  }
  const state = loadServerProfiles();
  const active = state.profiles.find((p) => p.id === state.activeId) ?? state.profiles[0];
  if (active) {
    upsertServerProfile(
      {
        id: active.id,
        name: active.name,
        baseUrl: active.baseUrl,
        token: cleanToken,
      },
      true,
    );
  }
}

function resolveEnvBackendUrl(): string {
  try {
    return normalizeBackendUrl(STUDIO_ENV.apiBaseUrl);
  } catch {
    return "";
  }
}

function hasExplicitStoredConfig(): boolean {
  try {
    return Boolean(
      localStorage.getItem(SERVER_PROFILES_STORAGE_KEY) ||
        localStorage.getItem(REMOTE_BACKEND_STORAGE_KEY),
    );
  } catch {
    return false;
  }
}

function buildInfoFromProfile(profile: ServerProfile): BackendInfo {
  const remoteHost = !isLoopbackBackendUrl(profile.baseUrl);
  return {
    serverId: profile.id,
    serverName: profile.name,
    baseUrl: profile.baseUrl,
    token: profile.token,
    mode: remoteHost ? "remote" : "local",
    isRemote: remoteHost,
    configuredByEnv: false,
  };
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
    const explicitStored = hasExplicitStoredConfig();
    const envUrl = resolveEnvBackendUrl();
    const state = loadServerProfiles();
    const active =
      state.profiles.find((p) => p.id === state.activeId) ??
      state.profiles[0] ??
      defaultLocalProfile();

    if (!explicitStored && envUrl) {
      const remoteHost = !isLoopbackBackendUrl(envUrl);
      cachedBackendInfo = Promise.resolve({
        serverId: remoteHost ? "env" : LOCAL_SERVER_ID,
        serverName: defaultServerName(envUrl),
        baseUrl: envUrl,
        token: "",
        mode: remoteHost ? "remote" : "local",
        isRemote: remoteHost,
        configuredByEnv: true,
      });
    } else if (
      explicitStored &&
      (active.id !== LOCAL_SERVER_ID ||
        active.baseUrl !== DEFAULT_LOCAL_BACKEND_URL ||
        Boolean(active.token))
    ) {
      cachedBackendInfo = Promise.resolve(buildInfoFromProfile(active));
    } else {
      cachedBackendInfo = Promise.resolve({
        serverId: LOCAL_SERVER_ID,
        serverName: active.name,
        baseUrl: "",
        token: "",
        mode: "local",
        isRemote: false,
      });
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
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return "";
  }
  if (trimmed.startsWith("r2://tasks/")) {
    const rest = trimmed.slice("r2://tasks/".length).replace(/^\/+/, "");
    const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
    return appendStudioToken(`${base}/tasks/${rest}`, backend.token);
  }
  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  return appendStudioToken(`${base}${normalizedPath}`, backend.token);
}

export function resolveDownloadUrl(pathOrUrl: string, backend: BackendInfo): string {
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return "";

  let pathname = trimmed.startsWith("r2://tasks/")
    ? `/tasks/${trimmed.slice("r2://tasks/".length).replace(/^\/+/, "")}`
    : trimmed;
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

function slugifyDownloadName(raw: string): string {
  const ascii = raw
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .toLowerCase();
  return (
    ascii
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80) || "video"
  );
}

function parseContentDispositionFilename(header: string | null): string {
  if (!header) return "";
  const match = /filename\*?=(?:UTF-8''|")?([^";\r\n]+)"?/i.exec(header);
  if (!match?.[1]) return "";
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return match[1].trim();
  }
}

/**
 * Fetch an authenticated media/image file and trigger a same-origin `blob:` save without navigating the window.
 */
export async function downloadMediaFile(
  url: string,
  filename: string,
  headers?: Record<string, string>,
): Promise<void> {
  const cleanUrl = url.trim();
  const cleanName = filename.trim() || "download";
  if (!cleanUrl) {
    throw new Error("Không tìm thấy đường dẫn tệp để tải xuống");
  }
  const response = await fetch(cleanUrl, {
    credentials: "include",
    ...(headers ? { headers } : {}),
  });
  if (!response.ok) {
    throw new Error(`Không thể tải tệp (HTTP ${response.status})`);
  }
  const serverName = parseContentDispositionFilename(response.headers.get("content-disposition"));
  const blob = await response.blob();
  const blobUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = serverName || cleanName;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
  }
}

/**
 * Download `<slug>.zip` containing final MP4, thumbnail-1.jpg, and YT/FB metadata.md.
 */
export async function downloadTaskExportZip(
  taskId: string,
  fallbackTitle: string,
  backend: BackendInfo,
): Promise<void> {
  const cleanTaskId = taskId.trim();
  if (!cleanTaskId) {
    throw new Error("Chưa có video đã xuất để tải xuống");
  }
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  const url = `${base}/api/studio/tasks/${encodeURIComponent(cleanTaskId)}/export-zip`;
  const headers: Record<string, string> = {};
  if (backend.token) {
    headers["x-studio-token"] = backend.token;
  }
  await downloadMediaFile(url, `${slugifyDownloadName(fallbackTitle)}.zip`, headers);
}

export async function openPathInExplorer(targetPath: string): Promise<void> {
  const backend = await getBackendInfo();
  if (backend.isRemote) {
    throw new Error("Không hỗ trợ mở thư mục trên máy chủ từ xa");
  }
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (backend.token) headers["x-studio-token"] = backend.token;
  const response = await fetch(`${base}/api/studio/settings/storage/open`, {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify({ path: targetPath }),
  });
  if (!response.ok) {
    throw new Error(`Cannot open path (HTTP ${response.status})`);
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error("Liên kết không hợp lệ");
  }
  if (isTauriRuntime()) {
    await invokeTauri("open_external_url", { url: trimmed });
    return;
  }
  window.open(trimmed, "_blank", "noopener,noreferrer");
}

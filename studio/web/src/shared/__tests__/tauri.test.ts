import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: vi.fn((path: string) => `asset://localhost/${encodeURIComponent(path)}`),
  invoke: vi.fn(),
}));

import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import {
  clearRemoteBackend,
  getBackendInfo,
  loadStoredRemoteBackend,
  normalizeBackendUrl,
  resetBackendInfoCache,
  resolveDownloadUrl,
  resolveMediaSrc,
  saveRemoteBackend,
} from "../tauri";

function setTauriFlag(enabled: boolean) {
  const win = window as unknown as Record<string, unknown>;
  if (enabled) {
    win.__TAURI_INTERNALS__ = {};
  } else {
    delete win.__TAURI_INTERNALS__;
  }
}

describe("tauri remote connection and media helpers", () => {
  afterEach(() => {
    setTauriFlag(false);
    localStorage.clear();
    resetBackendInfoCache();
    vi.clearAllMocks();
  });

  it("normalizes and validates backend URLs", () => {
    expect(normalizeBackendUrl("  ")).toBe("");
    expect(normalizeBackendUrl("https://render-pc.tailnet.ts.net/")).toBe(
      "https://render-pc.tailnet.ts.net",
    );
    expect(normalizeBackendUrl("http://100.64.0.10:23262/")).toBe("http://100.64.0.10:23262");
    expect(() => normalizeBackendUrl("ftp://render-pc.tailnet.ts.net")).toThrow();
    expect(() => normalizeBackendUrl("https://user:pass@render-pc.tailnet.ts.net")).toThrow();
  });

  it("persists remote backend config and uses it in Tauri thin-client mode", async () => {
    setTauriFlag(true);
    vi.mocked(invoke).mockResolvedValueOnce({
      baseUrl: "",
      token: "",
      mode: "remote",
    });

    saveRemoteBackend("https://render-pc.tailnet.ts.net/", "secret-123");
    expect(loadStoredRemoteBackend()).toEqual({
      baseUrl: "https://render-pc.tailnet.ts.net",
      token: "secret-123",
    });

    const info = await getBackendInfo();
    expect(info).toEqual({
      baseUrl: "https://render-pc.tailnet.ts.net",
      token: "secret-123",
      mode: "remote",
      isRemote: true,
      configuredByEnv: false,
    });

    clearRemoteBackend();
    expect(loadStoredRemoteBackend()).toBeNull();
  });

  it("resolves media URLs safely across local and remote Tauri modes", () => {
    setTauriFlag(true);

    const localBackend = {
      baseUrl: "http://127.0.0.1:23262",
      token: "tok-local",
      mode: "local" as const,
      isRemote: false,
    };
    expect(resolveMediaSrc("C:\\Videos\\final-1.mp4", localBackend)).toBe(
      "asset://localhost/C%3A%5CVideos%5Cfinal-1.mp4",
    );
    expect(convertFileSrc).toHaveBeenCalledTimes(1);

    const remoteBackend = {
      baseUrl: "https://render-pc.tailnet.ts.net",
      token: "tok-remote",
      mode: "remote" as const,
      isRemote: true,
    };
    expect(resolveMediaSrc("/tasks/abc/final-1.mp4", remoteBackend)).toBe(
      "https://render-pc.tailnet.ts.net/tasks/abc/final-1.mp4?studio_token=tok-remote",
    );
    // Remote mode never feeds server-side file paths into local asset:// protocol.
    resolveMediaSrc("C:\\Videos\\final-1.mp4", remoteBackend);
    expect(convertFileSrc).toHaveBeenCalledTimes(1);

    // Do not leak studio_token onto unrelated third-party URLs.
    expect(resolveMediaSrc("https://cdn.example.com/clip.mp4", remoteBackend)).toBe(
      "https://cdn.example.com/clip.mp4",
    );
  });

  it("converts task media paths to authenticated download URLs", () => {
    const remoteBackend = {
      baseUrl: "https://render-pc.tailnet.ts.net",
      token: "tok-remote",
      mode: "remote" as const,
      isRemote: true,
    };
    expect(resolveDownloadUrl("/tasks/t1/final-1.mp4", remoteBackend)).toBe(
      "https://render-pc.tailnet.ts.net/api/v1/download/t1/final-1.mp4?studio_token=tok-remote",
    );
    expect(
      resolveDownloadUrl("https://render-pc.tailnet.ts.net/tasks/t1/final-1.mp4", remoteBackend),
    ).toBe(
      "https://render-pc.tailnet.ts.net/api/v1/download/t1/final-1.mp4?studio_token=tok-remote",
    );
    expect(resolveDownloadUrl("C:\\server\\tasks\\t1\\final-1.mp4", remoteBackend)).toBe("");
    expect(resolveDownloadUrl("https://evil.example.com/tasks/t1/final-1.mp4", remoteBackend)).toBe(
      "",
    );
  });
});

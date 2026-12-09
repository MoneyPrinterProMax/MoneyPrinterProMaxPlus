import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: vi.fn((path: string) => `asset://localhost/${encodeURIComponent(path)}`),
  invoke: vi.fn(),
}));

import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import {
  clearRemoteBackend,
  DEFAULT_LOCAL_BACKEND_URL,
  downloadMediaFile,
  getBackendInfo,
  isLoopbackBackendUrl,
  LOCAL_SERVER_ID,
  loadServerProfiles,
  loadStoredRemoteBackend,
  normalizeBackendUrl,
  openExternalUrl,
  removeServerProfile,
  resetBackendInfoCache,
  resolveDownloadUrl,
  resolveMediaSrc,
  saveRemoteBackend,
  selectServerProfile,
  upsertServerProfile,
} from "../tauri";

function setTauriFlag(enabled: boolean) {
  const win = window as unknown as Record<string, unknown>;
  if (enabled) {
    win.__TAURI_INTERNALS__ = {};
  } else {
    delete win.__TAURI_INTERNALS__;
  }
}

describe("tauri server profiles, connection and media helpers", () => {
  afterEach(() => {
    setTauriFlag(false);
    localStorage.clear();
    resetBackendInfoCache();
    vi.clearAllMocks();
  });

  it("normalizes and validates backend URLs and loopback detection", () => {
    expect(normalizeBackendUrl("  ")).toBe("");
    expect(normalizeBackendUrl("https://render-pc.tailnet.ts.net/")).toBe(
      "https://render-pc.tailnet.ts.net",
    );
    expect(normalizeBackendUrl("http://100.64.0.10:23262/")).toBe("http://100.64.0.10:23262");
    expect(() => normalizeBackendUrl("ftp://render-pc.tailnet.ts.net")).toThrow();
    expect(() => normalizeBackendUrl("https://user:pass@render-pc.tailnet.ts.net")).toThrow();

    expect(isLoopbackBackendUrl("")).toBe(true);
    expect(isLoopbackBackendUrl("http://127.0.0.1:23262")).toBe(true);
    expect(isLoopbackBackendUrl("http://localhost:23262")).toBe(true);
    expect(isLoopbackBackendUrl("http://[::1]:23262")).toBe(true);
    expect(isLoopbackBackendUrl("https://render-pc.tailnet.ts.net")).toBe(false);
  });

  it("persists remote backend config and uses it in Tauri thin-client mode", async () => {
    setTauriFlag(true);
    vi.mocked(invoke).mockResolvedValue({
      baseUrl: "",
      token: "",
      mode: "remote",
    });

    // Fresh Tauri thin-client defaults to local loopback backend (isRemote=false).
    const initial = await getBackendInfo();
    expect(initial).toEqual({
      serverId: LOCAL_SERVER_ID,
      serverName: "Máy này",
      baseUrl: DEFAULT_LOCAL_BACKEND_URL,
      token: "",
      mode: "local",
      isRemote: false,
      configuredByEnv: false,
    });

    resetBackendInfoCache();
    saveRemoteBackend("https://render-pc.tailnet.ts.net/", "secret-123");
    expect(loadStoredRemoteBackend()).toEqual({
      baseUrl: "https://render-pc.tailnet.ts.net",
      token: "secret-123",
    });

    const info = await getBackendInfo();
    expect(info).toEqual({
      serverId: "remote-1",
      serverName: "render-pc.tailnet.ts.net",
      baseUrl: "https://render-pc.tailnet.ts.net",
      token: "secret-123",
      mode: "remote",
      isRemote: true,
      configuredByEnv: false,
    });

    clearRemoteBackend();
    expect(loadStoredRemoteBackend()).toBeNull();
    const afterClear = await getBackendInfo();
    expect(afterClear.serverId).toBe(LOCAL_SERVER_ID);
    expect(afterClear.isRemote).toBe(false);
  });

  it("supports switching saved multi-server profiles and protecting local profile", async () => {
    setTauriFlag(true);
    vi.mocked(invoke).mockResolvedValue({
      baseUrl: "",
      token: "",
      mode: "remote",
    });

    const gpu = upsertServerProfile(
      {
        name: "RX 6600 Studio",
        baseUrl: "https://rx6600.tailnet.ts.net/",
        token: "gpu-tok",
      },
      true,
    );
    expect(loadServerProfiles().profiles.map((p) => p.id)).toEqual([LOCAL_SERVER_ID, gpu.id]);

    const onGpu = await getBackendInfo();
    expect(onGpu).toMatchObject({
      serverId: gpu.id,
      serverName: "RX 6600 Studio",
      baseUrl: "https://rx6600.tailnet.ts.net",
      token: "gpu-tok",
      mode: "remote",
      isRemote: true,
    });

    selectServerProfile(LOCAL_SERVER_ID);
    const backLocal = await getBackendInfo();
    expect(backLocal).toMatchObject({
      serverId: LOCAL_SERVER_ID,
      serverName: "Máy này",
      baseUrl: DEFAULT_LOCAL_BACKEND_URL,
      mode: "local",
      isRemote: false,
    });

    // Cannot delete protected local profile; deleting active remote falls back to local.
    removeServerProfile(LOCAL_SERVER_ID);
    expect(loadServerProfiles().profiles).toHaveLength(2);
    selectServerProfile(gpu.id);
    const afterDelete = removeServerProfile(gpu.id);
    expect(afterDelete.activeId).toBe(LOCAL_SERVER_ID);
    expect(afterDelete.profiles).toHaveLength(1);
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
    expect(resolveMediaSrc("/tasks/abc/final-1.mp4", localBackend)).toBe(
      "http://127.0.0.1:23262/tasks/abc/final-1.mp4?studio_token=tok-local",
    );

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

  it("opens only http/https URLs in the external browser", async () => {
    setTauriFlag(true);
    vi.mocked(invoke).mockResolvedValue(undefined);
    await openExternalUrl(" https://youtu.be/demo123 ");
    expect(invoke).toHaveBeenCalledWith("open_external_url", { url: "https://youtu.be/demo123" });
    await expect(openExternalUrl("file:///C:/secret.txt")).rejects.toThrow();
    await expect(openExternalUrl("javascript:alert(1)")).rejects.toThrow();
  });

  it("downloads media via blob URL without navigating top-level window", async () => {
    const origFetch = globalThis.fetch;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const clicked: Array<{ href: string; download: string }> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.href, download: this.download });
    });
    URL.createObjectURL = vi.fn(() => "blob:tauri.localhost/test-blob-1");
    URL.revokeObjectURL = vi.fn();

    try {
      globalThis.fetch = vi.fn(async () => new Response(new Blob(["img"]), { status: 200 }));
      await downloadMediaFile(
        "http://127.0.0.1:23262/api/studio/ingredients/media/ing_1/nha_hoang.jpg?download=1",
        "nha_hoang.jpg",
      );
      expect(clicked).toEqual([
        { href: "blob:tauri.localhost/test-blob-1", download: "nha_hoang.jpg" },
      ]);

      globalThis.fetch = vi.fn(async () => new Response("not found", { status: 404 }));
      await expect(
        downloadMediaFile("http://127.0.0.1:23262/missing.jpg", "missing.jpg"),
      ).rejects.toThrow("HTTP 404");
      expect(clicked).toHaveLength(1);
    } finally {
      clickSpy.mockRestore();
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});

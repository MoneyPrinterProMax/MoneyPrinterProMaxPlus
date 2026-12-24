import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearRemoteBackend,
  downloadMediaFile,
  getBackendInfo,
  invokeTauri,
  isLoopbackBackendUrl,
  isTauriRuntime,
  LOCAL_SERVER_ID,
  loadServerProfiles,
  loadStoredRemoteBackend,
  normalizeBackendUrl,
  openExternalUrl,
  removeServerProfile,
  resetBackendInfoCache,
  resolveDownloadUrl,
  resolveMediaSrc,
  saveActiveBackendToken,
  saveRemoteBackend,
  selectServerProfile,
  upsertServerProfile,
} from "../tauri";

describe("web runtime server profiles, connection and media helpers", () => {
  afterEach(() => {
    localStorage.clear();
    resetBackendInfoCache();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("reports web-only runtime instead of Tauri", () => {
    expect(isTauriRuntime()).toBe(false);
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

  it("persists remote backend config and uses same-origin by default in web mode", async () => {
    const initial = await getBackendInfo();
    expect(initial).toEqual({
      serverId: LOCAL_SERVER_ID,
      serverName: "Máy này",
      baseUrl: "",
      token: "",
      mode: "local",
      isRemote: false,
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
      baseUrl: "",
      mode: "local",
      isRemote: false,
    });

    removeServerProfile(LOCAL_SERVER_ID);
    expect(loadServerProfiles().profiles).toHaveLength(2);
    selectServerProfile(gpu.id);
    const afterDelete = removeServerProfile(gpu.id);
    expect(afterDelete.activeId).toBe(LOCAL_SERVER_ID);
    expect(afterDelete.profiles).toHaveLength(1);
  });

  it("resolves media URLs safely without leaking tokens or calling local asset protocol", () => {
    const localBackend = {
      baseUrl: "http://127.0.0.1:23262",
      token: "tok-local",
      mode: "local" as const,
      isRemote: false,
    };
    expect(resolveMediaSrc("C:\\Videos\\final-1.mp4", localBackend)).toBe("");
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

  it("opens only http/https URLs via window.open", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    await openExternalUrl(" https://youtu.be/demo123 ");
    expect(openSpy).toHaveBeenCalledWith(
      "https://youtu.be/demo123",
      "_blank",
      "noopener,noreferrer",
    );
    await expect(openExternalUrl("file:///C:/secret.txt")).rejects.toThrow();
    await expect(openExternalUrl("javascript:alert(1)")).rejects.toThrow();
  });

  it("downloads media via blob URL with include credentials", async () => {
    const origFetch = globalThis.fetch;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const clicked: Array<{ href: string; download: string }> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.href, download: this.download });
    });
    URL.createObjectURL = vi.fn(() => "blob:http://localhost/test-blob-1");
    URL.revokeObjectURL = vi.fn();

    try {
      const fetchMock = vi.fn(async () => new Response(new Blob(["img"]), { status: 200 }));
      globalThis.fetch = fetchMock;
      await downloadMediaFile(
        "http://127.0.0.1:23262/api/studio/ingredients/media/ing_1/nha_hoang.jpg?download=1",
        "nha_hoang.jpg",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:23262/api/studio/ingredients/media/ing_1/nha_hoang.jpg?download=1",
        { credentials: "include" },
      );
      expect(clicked).toEqual([
        { href: "blob:http://localhost/test-blob-1", download: "nha_hoang.jpg" },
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

  it("detects Tauri runtime, invokes commands, and persists mppm_sess_ token over remote profile", async () => {
    const invokeMock = vi.fn(async () => ({ connected: true }));
    const win = window as unknown as { __TAURI_INTERNALS__?: { invoke: typeof invokeMock } };
    win.__TAURI_INTERNALS__ = { invoke: invokeMock };
    try {
      expect(isTauriRuntime()).toBe(true);
      await expect(invokeTauri("get_muse_worker_state", { ping: 1 })).resolves.toEqual({
        connected: true,
      });
      expect(invokeMock).toHaveBeenCalledWith("get_muse_worker_state", { ping: 1 });
    } finally {
      delete win.__TAURI_INTERNALS__;
    }

    saveRemoteBackend("https://mppmp.pegacorn.dev", "");
    saveActiveBackendToken("mppm_sess_abc123");
    const info = await getBackendInfo();
    expect(info.baseUrl).toBe("https://mppmp.pegacorn.dev");
    expect(info.token).toBe("mppm_sess_abc123");
    expect(info.isRemote).toBe(true);
  });
});

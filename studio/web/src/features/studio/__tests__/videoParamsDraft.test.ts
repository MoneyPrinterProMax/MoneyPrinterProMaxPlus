import { afterEach, describe, expect, it } from "vitest";
import type { BootstrapInfo, CatalogsResponse } from "../../../shared/api";
import {
  DEFAULT_VIDEO_PARAMS,
  loadServerMachinePrefs,
  reconcileParamsForServer,
  saveServerMachinePrefs,
} from "../utils/videoParamsDraft";

function makeBootstrap(overrides?: Partial<BootstrapInfo>): BootstrapInfo {
  return {
    app_name: "MoneyPrinterProMaxPlus",
    upstream_version: "1.3.12",
    runtime_root: "D:\\MPPM",
    storage_root: "D:\\MPPM\\storage",
    configured_storage_dir: "",
    desktop_mode: false,
    ffmpeg_ready: true,
    ffmpeg_path: "ffmpeg.exe",
    redis_enabled: false,
    active_task_count: 0,
    total_task_count: 0,
    active_llm_provider: "moonshot",
    active_voice_name: "vi-VN-NamMinhNeural-Male",
    machine: {
      hostname: "RX6600-PC",
      os_platform: "win32",
      cpu_threads: 12,
      recommended_n_threads: 6,
      available_video_codecs: ["libx264", "h264_amf"],
      codecs_probed: true,
      cuda_available: false,
      subtitle_provider: "whisper",
      defaults: {
        video_source: "pexels",
        voice_name: "vi-VN-NamMinhNeural-Male",
        font_name: "BeVietnamPro-Bold.ttf",
        bgm_type: "random",
        bgm_volume: 0.2,
        subtitle_enabled: true,
        subtitle_position: "bottom",
        subtitle_display_mode: "sentence",
        subtitle_animation: "none",
      },
    },
    ...overrides,
  };
}

function makeCatalogs(overrides?: Partial<CatalogsResponse>): CatalogsResponse {
  return {
    llm_providers: [],
    voice_groups: [
      {
        provider: "azure-tts-v1",
        label: "Azure V1",
        supports_rate: true,
        voices: ["vi-VN-HoaiMyNeural-Female", "vi-VN-NamMinhNeural-Male"],
      },
    ],
    fonts: [
      { value: "BeVietnamPro-Bold.ttf", label: "Be Vietnam Pro", vietnamese_ready: true },
      { value: "Fallback.ttf", label: "Fallback", vietnamese_ready: false },
    ],
    bgm_files: [{ name: "Chill", file: "chill.mp3", size: 1024 }],
    video_sources: [
      { id: "pexels", category: "stock_video" },
      { id: "local", category: "local" },
    ],
    task_video_schema: {},
    ...overrides,
  };
}

describe("per-server draft reconciliation", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("applies recommended threads and server defaults while preserving script content", () => {
    const draft = {
      ...DEFAULT_VIDEO_PARAMS,
      video_subject: "Chủ đề đang soạn",
      video_script: "Kịch bản trên laptop",
      video_terms: ["coding", "setup"],
      n_threads: 2,
    };

    const { next, changed } = reconcileParamsForServer(draft, {
      serverPrefs: null,
      applyServerPrefs: true,
      bootstrap: makeBootstrap(),
      catalogs: makeCatalogs(),
    });

    expect(changed).toBe(true);
    expect(next.video_subject).toBe("Chủ đề đang soạn");
    expect(next.video_script).toBe("Kịch bản trên laptop");
    expect(next.video_terms).toEqual(["coding", "setup"]);
    expect(next.n_threads).toBe(6);
    expect(next.voice_name).toBe("vi-VN-NamMinhNeural-Male");
  });

  it("restores saved server machine prefs and falls back invalid voices, fonts, bgm, and local materials", () => {
    saveServerMachinePrefs("gpu-1", {
      ...DEFAULT_VIDEO_PARAMS,
      n_threads: 8,
      voice_name: "elevenlabs:custom-missing",
      font_name: "MissingFont.ttf",
      bgm_type: "custom",
      bgm_file: "only-on-laptop.mp3",
      video_source: "local",
      video_materials: [{ provider: "local", url: "missing-clip.mp4", duration: 0 }],
    });

    const prefs = loadServerMachinePrefs("gpu-1");
    expect(prefs?.n_threads).toBe(8);

    const { next, changed, adjustments } = reconcileParamsForServer(DEFAULT_VIDEO_PARAMS, {
      serverPrefs: prefs,
      applyServerPrefs: true,
      bootstrap: makeBootstrap({
        machine: {
          hostname: "MINI-PC",
          os_platform: "win32",
          cpu_threads: 4,
          recommended_n_threads: 2,
          available_video_codecs: ["libx264"],
          codecs_probed: true,
          cuda_available: false,
          subtitle_provider: "edge",
          defaults: {
            video_source: "pexels",
            voice_name: "vi-VN-HoaiMyNeural-Female",
            font_name: "BeVietnamPro-Bold.ttf",
            bgm_type: "random",
            bgm_volume: 0.2,
            subtitle_enabled: true,
            subtitle_position: "bottom",
            subtitle_display_mode: "sentence",
            subtitle_animation: "none",
          },
        },
      }),
      catalogs: makeCatalogs(),
      localMaterialFiles: new Set<string>(),
    });

    expect(changed).toBe(true);
    expect(next.n_threads).toBe(4);
    expect(next.voice_name).toBe("vi-VN-NamMinhNeural-Male");
    expect(next.font_name).toBe("BeVietnamPro-Bold.ttf");
    expect(next.bgm_type).toBe("random");
    expect(next.bgm_file).toBe("");
    expect(next.video_source).toBe("pexels");
    expect(next.video_materials).toBeNull();
    expect(adjustments).toEqual(["giọng đọc", "phông chữ", "nhạc nền", "tệp cục bộ"]);
  });
});

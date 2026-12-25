import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  type BootstrapInfo,
  type CatalogsResponse,
  fetchSocialAccounts,
  removeFacebookSocialPage,
  removeYoutubeSocialChannel,
  type SettingsResponse,
  subscribeFacebookWebhook,
  updateAutoReplyConfig,
} from "../../../shared/api";
import { SettingsPage } from "../SettingsPage";

const SAMPLE_SETTINGS: SettingsResponse = {
  sections: {
    app: {
      llm_provider: "gemini",
      gemini_model_name: "gemini-2.5-flash",
      video_codec: "h264_amf",
      max_concurrent_tasks: 2,
      video_clip_concurrency: 4,
    },
    azure: { speech_region: "eastasia" },
    elevenlabs: {},
    whisper: { model_size: "large-v3", device: "cpu", compute_type: "int8" },
    proxy: {},
    diagnostics: { log_level: "INFO", log_requests: false },
  },
  secrets: {
    app: {
      gemini_api_key: { configured: true, masked: "AIza...1234", count: 1 },
      pexels_api_keys: { configured: true, masked: "px_...9999", count: 1 },
    },
    azure: {
      speech_key: { configured: true, masked: "az_...8888", count: 1 },
    },
    proxy: {
      http: { configured: false, masked: "", count: 0 },
      https: { configured: false, masked: "", count: 0 },
    },
  },
  storage: {
    active_directory: "D:/MPT_Data",
    configured_directory: "D:/MPT_Data",
    can_pick_directory: false,
  },
  config_file: "D:/MPT_Data/config.toml",
};

const SAMPLE_CATALOGS: CatalogsResponse = {
  llm_providers: [
    {
      provider_id: "gemini",
      default_label: "Gemini",
      adapter: "google",
      default_model: "gemini-2.5-flash",
      default_base_url: "",
      api_key_url: "https://aistudio.google.com/apikey",
      model_docs_url: "",
      requires_api_key: true,
      requires_base_url: false,
      show_api_key: true,
      show_base_url: false,
      requires_model_name: true,
      default_endpoint_id: "",
      international_endpoint_id: "",
      endpoints: [],
      extra_fields: [],
    },
    {
      provider_id: "moonshot",
      default_label: "Moonshot",
      adapter: "openai",
      default_model: "moonshot-v1-8k",
      default_base_url: "https://api.moonshot.cn/v1",
      api_key_url: "",
      model_docs_url: "",
      requires_api_key: true,
      requires_base_url: true,
      show_api_key: true,
      show_base_url: true,
      requires_model_name: true,
      default_endpoint_id: "",
      international_endpoint_id: "",
      endpoints: [],
      extra_fields: [],
    },
  ],
  voice_groups: [],
  video_sources: [],
  fonts: [],
  bgm_files: [],
  task_video_schema: {},
};

const SAMPLE_BOOTSTRAP: BootstrapInfo = {
  app_name: "MPPMP",
  upstream_version: "1.0.0",
  runtime_root: "D:/Projects/MoneyPrinterProMax",
  storage_root: "D:/MPT_Data",
  configured_storage_dir: "D:/MPT_Data",
  desktop_mode: true,
  ffmpeg_ready: true,
  ffmpeg_path: "ffmpeg.exe",
  redis_enabled: false,
  active_task_count: 0,
  total_task_count: 0,
  active_llm_provider: "gemini",
  active_voice_name: "vi-VN-HoaiMyNeural",
  video_codec_effective: "h264_amf",
  machine: {
    hostname: "WORKSTATION",
    os_platform: "Windows",
    cpu_threads: 16,
    recommended_n_threads: 4,
    available_video_codecs: ["libx264", "h264_amf"],
    codecs_probed: true,
    cuda_available: false,
    subtitle_provider: "whisper",
    defaults: {
      video_source: "pexels",
      voice_name: "vi-VN-HoaiMyNeural",
      font_name: "BeVietnamPro.ttf",
      bgm_type: "none",
      bgm_volume: 0.2,
      subtitle_enabled: true,
      subtitle_position: "bottom",
      subtitle_display_mode: "sentence",
      subtitle_animation: "none",
    },
  },
};

vi.mock("../../../shared/api", async () => {
  const actual = await vi.importActual<typeof import("../../../shared/api")>("../../../shared/api");
  return {
    ...actual,
    fetchSettings: vi.fn(async () => SAMPLE_SETTINGS),
    fetchSocialAccounts: vi.fn(async () => ({
      youtube: {
        connected: true,
        channel_id: "ch1",
        channel_title: "Tuấn Channel",
        channels: [{ id: "ch1", title: "Tuấn Channel" }],
        client_id: "cid-1",
        has_client_secret: true,
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: false,
        app_id: "",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [],
      },
    })),
    removeYoutubeSocialChannel: vi.fn(async () => ({
      youtube: {
        connected: true,
        channel_id: "ch2",
        channel_title: "Kênh YT 2",
        channels: [{ id: "ch2", title: "Kênh YT 2" }],
        client_id: "cid-1",
        has_client_secret: true,
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app-1",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [
          { id: "pg1", name: "Fanpage 1" },
          { id: "pg2", name: "Fanpage 2" },
        ],
      },
    })),
    removeFacebookSocialPage: vi.fn(async () => ({
      youtube: {
        connected: true,
        channel_id: "ch2",
        channel_title: "Kênh YT 2",
        channels: [{ id: "ch2", title: "Kênh YT 2" }],
        client_id: "cid-1",
        has_client_secret: true,
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app-1",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [{ id: "pg2", name: "Fanpage 2" }],
      },
    })),
    fetchMcpStatus: vi.fn(async () => ({
      server_ready: true,
      connected_count: 1,
      http_tools_count: 26,
      stdio_tools_count: 29,
      sessions: [],
    })),
    fetchOAuthStatus: vi.fn(async () => ({
      openai_chatgpt: { authorized: false },
      openai_codex: { authorized: false },
      kimi_code: { authorized: false },
    })),
    fetchAutoReplyState: vi.fn(async () => ({
      config: {
        mode: "semi_auto",
        platforms: ["youtube", "facebook"],
        lookback_days: 14,
        min_delay_sec: 300,
        max_delay_sec: 900,
        max_replies_per_hour: 8,
        tone_instructions: "Friendly ASMR tone",
      },
      counts: { draft_ready: 1, queued: 0, replied: 0, failed: 0, ignored: 0 },
      replied_last_hour: 0,
      last_scan_at: 0,
      last_scan_warnings: [],
    })),
    updateAutoReplyConfig: vi.fn(async (payload) => ({
      config: {
        mode: payload?.mode ?? "full_auto",
        platforms: ["youtube", "facebook"],
        lookback_days: payload?.lookback_days ?? 14,
        min_delay_sec: payload?.min_delay_sec ?? 300,
        max_delay_sec: payload?.max_delay_sec ?? 900,
        max_replies_per_hour: payload?.max_replies_per_hour ?? 8,
        tone_instructions: payload?.tone_instructions ?? "Friendly ASMR tone",
      },
      counts: { draft_ready: 1, queued: 0, replied: 0, failed: 0, ignored: 0 },
      replied_last_hour: 0,
      last_scan_at: 0,
      last_scan_warnings: [],
    })),
    fetchFacebookWebhookConfig: vi.fn(async () => ({
      active: false,
      app_subscribed: false,
      subscribed_page_ids: [],
      callback_url: "http://127.0.0.1:23262/api/studio/social/facebook/webhook",
      verify_token: "verify-tok-1",
      events_received: 0,
      last_event_at: 0,
      last_error: "",
    })),
    subscribeFacebookWebhook: vi.fn(async () => ({
      active: true,
      app_subscribed: true,
      subscribed_page_ids: ["pg1", "pg2"],
      callback_url: "https://mppmp.pegacorn.dev/api/studio/social/facebook/webhook",
      verify_token: "verify-tok-1",
      events_received: 0,
      last_event_at: 0,
      last_error: "",
    })),
  };
});

function renderWithQuery(section: "llm" | "tts" | "social" | "mcp" | "system") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SettingsPage
        section={section}
        catalogs={SAMPLE_CATALOGS}
        bootstrap={SAMPLE_BOOTSTRAP}
        theme="dark"
        onThemeChange={() => {}}
        onSettingsChanged={() => {}}
      />
    </QueryClientProvider>,
  );
}

describe("SettingsPage workstation layout", () => {
  it("shows live status pills in the docked rail and lets user preview LLM providers before saving", async () => {
    renderWithQuery("llm");

    const nav = screen.getByRole("navigation", { name: "Mục cài đặt" });
    await waitFor(() => {
      expect(within(nav).getByText("2 khóa")).toBeInTheDocument();
      expect(within(nav).getByText("YT")).toBeInTheDocument();
      expect(within(nav).getByText("AMF")).toBeInTheDocument();
    });

    expect(screen.getByText("Cấu hình: Gemini")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Moonshot/ }));
    expect(screen.getByText("Cấu hình: Moonshot")).toBeInTheDocument();
    expect(screen.getByText("Chưa lưu")).toBeInTheDocument();
    expect(screen.getByText("Chờ lưu làm mặc định")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Hoàn tác" }));
    expect(screen.getByText("Cấu hình: Gemini")).toBeInTheDocument();
    expect(screen.queryByText("Chưa lưu")).not.toBeInTheDocument();
  });

  it("switches TTS engines in Master-Detail while preserving unsaved edits across engines", async () => {
    renderWithQuery("tts");

    await waitFor(() => {
      expect(screen.getByText("Nguồn tư liệu video Stock")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /ElevenLabs/ }));
    expect(screen.getByRole("heading", { name: "ElevenLabs" })).toBeInTheDocument();

    const apiKeyInput = screen.getByLabelText("Khóa API") as HTMLInputElement;
    fireEvent.change(apiKeyInput, { target: { value: "el-test-key" } });
    expect(screen.getByText("Chưa lưu")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Azure Speech/ }));
    fireEvent.click(screen.getByRole("button", { name: /ElevenLabs/ }));
    expect((screen.getByLabelText("Khóa API") as HTMLInputElement).value).toBe("el-test-key");
  });

  it("places diagnostics controls inside Proxy & Nhật ký rather than Whisper ASR", async () => {
    renderWithQuery("system");

    await waitFor(() => {
      expect(screen.getByText("Phụ đề Whisper ASR")).toBeInTheDocument();
    });
    expect(screen.queryByText("Chưa lưu")).not.toBeInTheDocument();

    const whisperSection = screen
      .getByRole("heading", { name: "Phụ đề Whisper ASR" })
      .closest("section");
    const proxySection = screen
      .getByRole("heading", { name: "Mạng Proxy & Nhật ký" })
      .closest("section");
    expect(whisperSection).not.toBeNull();
    expect(proxySection).not.toBeNull();

    expect(
      within(whisperSection as HTMLElement).queryByText("Mức ghi nhật ký"),
    ).not.toBeInTheDocument();
    expect(within(proxySection as HTMLElement).getByText("Mức ghi nhật ký")).toBeInTheDocument();
    expect(
      within(proxySection as HTMLElement).getByRole("switch", { name: "Ghi chi tiết yêu cầu API" }),
    ).toBeInTheDocument();
  });

  it("shows manual IDE MCP guide directly with copy-prompt button and no wall of prompt text", async () => {
    renderWithQuery("mcp");

    await waitFor(() => {
      expect(screen.getByText("Cài đặt theo IDE")).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Sao chép prompt cài" })).toBeInTheDocument();
    expect(screen.getByText("~/.gemini/config/mcp_config.json")).toBeInTheDocument();
    expect(screen.queryByText(/BƯỚC 0 - KIỂM TRA HỆ THỐNG HIỆN TẠI/)).not.toBeInTheDocument();
  });

  it("shows add-only social channel lists in Settings and supports per-channel removal", async () => {
    const twoByTwo = {
      youtube: {
        connected: true,
        channel_id: "ch1",
        channel_title: "Kênh YT 1",
        channels: [
          { id: "ch1", title: "Kênh YT 1" },
          { id: "ch2", title: "Kênh YT 2" },
        ],
        client_id: "cid-1",
        has_client_secret: true,
        default_privacy: "private" as const,
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app-1",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto" as const,
        pages: [
          { id: "pg1", name: "Fanpage 1" },
          { id: "pg2", name: "Fanpage 2" },
        ],
      },
    };
    const afterYtRemove = {
      ...twoByTwo,
      youtube: {
        ...twoByTwo.youtube,
        channel_id: "ch2",
        channel_title: "Kênh YT 2",
        channels: [{ id: "ch2", title: "Kênh YT 2" }],
      },
    };
    const afterFbRemove = {
      ...afterYtRemove,
      facebook: {
        ...afterYtRemove.facebook,
        pages: [{ id: "pg2", name: "Fanpage 2" }],
      },
    };
    vi.mocked(fetchSocialAccounts)
      .mockResolvedValueOnce(twoByTwo)
      .mockResolvedValueOnce(afterYtRemove)
      .mockResolvedValueOnce(afterFbRemove);

    renderWithQuery("social");

    await waitFor(() => {
      expect(screen.getByText("Kênh YT 1")).toBeInTheDocument();
      expect(screen.getByText("Fanpage 2")).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Thêm kênh YouTube" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Thêm Fanpage" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Quyền hiển thị" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Fanpage nhận bài" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Định dạng" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Gỡ Kênh YT 1" }));
    await waitFor(() => {
      expect(removeYoutubeSocialChannel).toHaveBeenCalledWith("ch1");
    });

    fireEvent.click(screen.getByRole("button", { name: "Gỡ Fanpage 1" }));
    await waitFor(() => {
      expect(removeFacebookSocialPage).toHaveBeenCalledWith("pg1");
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Kích hoạt Webhook" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Kích hoạt Webhook" }));
    await waitFor(() => {
      expect(subscribeFacebookWebhook).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(screen.getByText("Tự động trả lời bình luận")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("tab", { name: "Tự động" }));
    fireEvent.click(screen.getByRole("button", { name: "Lưu phản hồi" }));
    await waitFor(() => {
      expect(updateAutoReplyConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "full_auto",
          min_delay_sec: 300,
          max_delay_sec: 900,
          max_replies_per_hour: 8,
          lookback_days: 14,
        }),
      );
    });
  });
});

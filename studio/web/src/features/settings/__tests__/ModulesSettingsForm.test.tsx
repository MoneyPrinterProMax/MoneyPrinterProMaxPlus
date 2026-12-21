import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../../../shared/api";
import { ModulesSettingsForm } from "../ModulesSettingsForm";
import { SettingsPage } from "../SettingsPage";

const SAMPLE_ACCOUNT: api.Muse2ApiAccountSummary = {
  id: "acc_1",
  label: "muse-main",
  enabled: true,
  status: "active",
  cookie_count: 2,
  has_required_cookies: true,
  missing_cookies: [],
  earliest_expiry: 1999999999,
  last_used_at: 0,
  last_error: "",
  success_count: 1,
  fail_count: 0,
};

const BASE_STATUS: api.Muse2ApiStatusResponse = {
  module_id: "muse2api",
  repo: "www222fff/muse2api",
  pinned_commit: "c975324ad7e649c0e6bc068b7a57bd48f82bf932",
  enabled: true,
  state: "awaiting_account",
  ready: false,
  running: false,
  port: 23264,
  cdp_port: 23265,
  check_interval_hours: 24,
  source_installed: true,
  has_previous_version: false,
  installed_commit: "c975324ad7e649c0e6bc068b7a57bd48f82bf932",
  installed_version: "0.6.0",
  previous_commit: "",
  latest_commit: "deadbeef1234567890abcdef1234567890abcdef",
  latest_commit_date: "2026-12-22T01:00:00Z",
  latest_commit_message: "fix: selector refresh",
  latest_tag: "v0.7.0",
  last_checked_at: 1766360000,
  update_available: true,
  last_check_error: "",
  runtime_error: "",
  chromium_available: true,
  accounts: [SAMPLE_ACCOUNT],
  logs: [],
};

describe("ModulesSettingsForm", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows 24h upstream warning banner without UI update button, toggles module, and manages cookie accounts", async () => {
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue(BASE_STATUS);
    const toggleSpy = vi
      .spyOn(api, "patchMuse2ApiConfig")
      .mockResolvedValue({ ...BASE_STATUS, enabled: false, state: "disabled" });
    const checkSpy = vi.spyOn(api, "checkMuse2ApiUpdate").mockResolvedValue(BASE_STATUS);
    const addSpy = vi.spyOn(api, "addMuse2ApiAccount").mockResolvedValue({
      account: SAMPLE_ACCOUNT,
      status: BASE_STATUS,
    });
    const delSpy = vi
      .spyOn(api, "deleteMuse2ApiAccount")
      .mockResolvedValue({ deleted: "acc_1", status: { ...BASE_STATUS, accounts: [] } });

    const onSaved = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" onSaved={onSaved} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/muse2api có bản mới/)).toBeInTheDocument();
    expect(screen.getByText(/Yêu cầu Agent cập nhật qua MCP/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Cập nhật ngay/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: /Tự cập nhật/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Bật module muse2api" }));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith({ enabled: false }));

    fireEvent.click(screen.getByRole("button", { name: "Kiểm tra mới" }));
    await waitFor(() => expect(checkSpy).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText("Nhãn tài khoản"), { target: { value: "acc-two" } });
    fireEvent.change(screen.getByLabelText("Cookie phiên"), {
      target: { value: "hatch_sess=abc; hatch_native_auth_device=def" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Thêm tài khoản" }));
    await waitFor(() => {
      expect(addSpy).toHaveBeenCalledWith({
        label: "acc-two",
        cookies: "hatch_sess=abc; hatch_native_auth_device=def",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Xóa muse-main" }));
    await waitFor(() => expect(delSpy).toHaveBeenCalledWith("acc_1"));
  });

  it("renders Module section badge in SettingsPage from bootstrap summary", async () => {
    vi.spyOn(api, "fetchSettings").mockResolvedValue({
      sections: { app: {}, azure: {}, elevenlabs: {}, whisper: {}, proxy: {}, diagnostics: {} },
      secrets: {},
      storage: { active_directory: "", configured_directory: "", can_pick_directory: false },
      config_file: "",
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: false,
        channel_id: "",
        channel_title: "",
        channels: [],
        client_id: "",
        has_client_secret: false,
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
    });
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue(BASE_STATUS);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <SettingsPage
          section="modules"
          theme="dark"
          onThemeChange={vi.fn()}
          onSettingsChanged={vi.fn()}
          bootstrap={{
            app_name: "MPPMP",
            upstream_version: "1.0.0",
            runtime_root: "",
            storage_root: "",
            configured_storage_dir: "",
            desktop_mode: false,
            ffmpeg_ready: true,
            ffmpeg_path: "ffmpeg",
            redis_enabled: false,
            active_task_count: 0,
            total_task_count: 0,
            active_llm_provider: "gemini",
            active_voice_name: "",
            modules: {
              muse2api: {
                enabled: true,
                state: "awaiting_account",
                ready: false,
                source_installed: true,
                installed_commit: "c975324ad7e649c0e6bc068b7a57bd48f82bf932",
                installed_version: "0.6.0",
                latest_commit: "deadbeef",
                update_available: true,
                last_checked_at: 1766360000,
                account_count: 0,
                chromium_available: true,
              },
            },
          }}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Bản mới")).toBeInTheDocument();
    expect(await screen.findByText("Module mở rộng")).toBeInTheDocument();
  });
});

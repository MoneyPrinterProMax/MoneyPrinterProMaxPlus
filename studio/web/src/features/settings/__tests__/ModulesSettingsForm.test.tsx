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
  is_active: true,
  quota_exhausted: false,
  quota: {
    plan: "Free",
    used_pct: 35,
    resets_at: "Mon",
    extra_left: "",
    found: true,
    checked_at: 1766360000,
  },
  cooldown_until: 0,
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

const STANDBY_ACCOUNT: api.Muse2ApiAccountSummary = {
  ...SAMPLE_ACCOUNT,
  id: "acc_2",
  label: "muse-backup",
  enabled: false,
  is_active: false,
  quota: null,
};

const BASE_STATUS: api.Muse2ApiStatusResponse = {
  module_id: "muse2api",
  repo: "www222fff/muse2api",
  pinned_commit: "c975324ad7e62af2fc8f0490cedd23937a4613d2",
  enabled: true,
  state: "awaiting_account",
  ready: false,
  running: false,
  port: 23264,
  cdp_port: 23265,
  check_interval_hours: 24,
  source_installed: true,
  has_previous_version: false,
  installed_commit: "c975324ad7e62af2fc8f0490cedd23937a4613d2",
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
  active_account_id: "acc_1",
  active_account_label: "muse-main",
  standby_account_count: 1,
  quota_exhausted: false,
  quota_message: "",
  accounts: [SAMPLE_ACCOUNT, STANDBY_ACCOUNT],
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
      account: STANDBY_ACCOUNT,
      status: BASE_STATUS,
    });
    const selectSpy = vi.spyOn(api, "selectMuse2ApiAccount").mockResolvedValue({
      account: { ...STANDBY_ACCOUNT, enabled: true, is_active: true },
      status: BASE_STATUS,
    });
    const delSpy = vi.spyOn(api, "deleteMuse2ApiAccount").mockResolvedValue({
      deleted: "acc_1",
      status: { ...BASE_STATUS, accounts: [STANDBY_ACCOUNT] },
    });
    const renewSpy = vi.spyOn(api, "renewMuse2ApiAccount").mockResolvedValue({
      results: [{ account_id: "acc_1", ok: true, error: "" }],
      status: BASE_STATUS,
    });
    const testSpy = vi.spyOn(api, "testMuse2ApiAccount").mockResolvedValue({
      ok: true,
      busy: false,
      account_id: "acc_1",
      latency_ms: 120,
      quota: SAMPLE_ACCOUNT.quota ?? null,
      message: "Tài khoản 'muse-main' hoạt động tốt · Đã dùng 35% quota · hồi Mon",
      status: BASE_STATUS,
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onSaved = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" onSaved={onSaved} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/muse2api có bản mới/)).toBeInTheDocument();
    expect(screen.getByText(/Quota 35% \(Free\)/)).toBeInTheDocument();
    expect(screen.getByText(/Yêu cầu Agent cập nhật qua MCP/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Cập nhật ngay/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: /Tự cập nhật/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy Prompt" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toContain("studio_manage_module");
    expect(writeText.mock.calls[0]?.[0]).toContain('action: "update"');
    expect(writeText.mock.calls[0]?.[0]).toContain(BASE_STATUS.latest_commit);
    expect(screen.getByRole("button", { name: "Đã chép" })).toBeInTheDocument();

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
        activate: false,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Chọn dùng" }));
    await waitFor(() => expect(selectSpy).toHaveBeenCalledWith("acc_2"));

    const testButtons = screen.getAllByRole("button", { name: "Kiểm tra" });
    expect(testButtons[0]).toBeDefined();
    if (testButtons[0]) fireEvent.click(testButtons[0]);
    await waitFor(() => expect(testSpy).toHaveBeenCalledWith("acc_1"));

    const renewButtons = screen.getAllByRole("button", { name: "Làm mới" });
    expect(renewButtons[0]).toBeDefined();
    if (renewButtons[0]) fireEvent.click(renewButtons[0]);
    await waitFor(() => expect(renewSpy).toHaveBeenCalledWith("acc_1"));
    expect(selectSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Xóa muse-main" }));
    await waitFor(() => expect(delSpy).toHaveBeenCalledWith("acc_1"));
  });

  it("shows explicit quota alert banner and defaults to immediate activation when active account is exhausted", async () => {
    const quotaStatus: api.Muse2ApiStatusResponse = {
      ...BASE_STATUS,
      update_available: false,
      quota_exhausted: true,
      quota_message: "Tai khoan muse-main da het quota (429)",
      accounts: [{ ...SAMPLE_ACCOUNT, quota_exhausted: true, status: "cooling" }, STANDBY_ACCOUNT],
    };
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue(quotaStatus);
    const addSpy = vi.spyOn(api, "addMuse2ApiAccount").mockResolvedValue({
      account: {
        ...STANDBY_ACCOUNT,
        id: "acc_3",
        label: "acc-fresh",
        enabled: true,
        is_active: true,
      },
      status: { ...quotaStatus, quota_exhausted: false, active_account_id: "acc_3" },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/Tài khoản muse-main hết quota/)).toBeInTheDocument();
    expect(screen.getByText(/Chọn 1 trong 1 tài khoản dự phòng bên dưới/)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Dùng ngay sau khi thêm" })).toBeChecked();

    fireEvent.change(screen.getByLabelText("Nhãn tài khoản"), { target: { value: "acc-fresh" } });
    fireEvent.change(screen.getByLabelText("Cookie phiên"), {
      target: { value: "hatch_sess=new; hatch_native_auth_device=dev" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Thêm tài khoản" }));
    await waitFor(() => {
      expect(addSpy).toHaveBeenCalledWith({
        label: "acc-fresh",
        cookies: "hatch_sess=new; hatch_native_auth_device=dev",
        activate: true,
      });
    });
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
                installed_commit: "c975324ad7e62af2fc8f0490cedd23937a4613d2",
                installed_version: "0.6.0",
                latest_commit: "deadbeef",
                update_available: true,
                last_checked_at: 1766360000,
                account_count: 0,
                chromium_available: true,
                quota_exhausted: true,
              },
            },
          }}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Hết quota")).toBeInTheDocument();
    expect(await screen.findByText("Module mở rộng")).toBeInTheDocument();
  });
});

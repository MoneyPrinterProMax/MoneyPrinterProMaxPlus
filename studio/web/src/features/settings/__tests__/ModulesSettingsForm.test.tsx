import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../../../shared/api";
import { FlowSettingsSidebar } from "../../canvas/FlowSettingsSidebar";
import { ModulesSettingsForm } from "../ModulesSettingsForm";
import { SettingsPage } from "../SettingsPage";
import { TtsProviderForm } from "../TtsProviderForm";

const SAMPLE_ACCOUNT: api.Muse2ApiAccountSummary = {
  id: "acc_1",
  label: "muse-main",
  enabled: true,
  is_active: true,
  quota_exhausted: false,
  quota_exhausted_at: 0,
  quota: {
    plan: "Free",
    used_pct: 35,
    resets_at: "Mon",
    extra_used_pct: 0,
    extra_left: "2B tokens left",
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
  enabled: true,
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

const SAMPLE_WS_ACCOUNT: api.WaveSpeedAccountSummary = {
  id: "ws_1",
  label: "ws-main",
  masked_key: "...9876",
  is_active: true,
  credit_exhausted: false,
  balance_usd: 1.0,
  currency: "USD",
  checked_at: 1766360000,
  last_used_at: 0,
  last_error: "",
  success_count: 2,
  fail_count: 0,
};

const SAMPLE_WS_STATUS: api.WaveSpeedStatusResponse = {
  module_id: "wavespeed",
  enabled: true,
  state: "ready",
  ready: true,
  i2v_model: "wavespeed-ai/wan-2.2/i2v-5b-720p",
  t2v_model: "alibaba/wan-3.0/text-to-video",
  default_duration_mode: "auto",
  max_concurrency: 2,
  i2v_presets: [
    {
      id: "wavespeed-ai/wan-2.2/i2v-5b-720p",
      label: "Wan 2.2 5B 720p ($0.05/clip)",
      price_hint: "$0.05 / clip 5s",
    },
    {
      id: "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast",
      label: "Wan 2.2 720p Fast ($0.02/s)",
      price_hint: "$0.10 / 5s · $0.16 / 8s",
    },
  ],
  t2v_presets: [{ id: "alibaba/wan-3.0/text-to-video", label: "Wan 3.0 Text-to-Video" }],
  active_account_id: "ws_1",
  active_account_label: "ws-main",
  active_balance_usd: 1.0,
  standby_account_count: 0,
  credit_exhausted: false,
  credit_message: "",
  accounts: [SAMPLE_WS_ACCOUNT],
};

describe("ModulesSettingsForm", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows 24h upstream warning banner without UI update button, toggles module, and manages ordered accounts without manual select/renew", async () => {
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue(BASE_STATUS);
    const toggleSpy = vi
      .spyOn(api, "patchMuse2ApiConfig")
      .mockResolvedValue({ ...BASE_STATUS, enabled: false, state: "disabled" });
    const checkSpy = vi.spyOn(api, "checkMuse2ApiUpdate").mockResolvedValue(BASE_STATUS);
    const addSpy = vi.spyOn(api, "addMuse2ApiAccount").mockResolvedValue({
      account: STANDBY_ACCOUNT,
      status: BASE_STATUS,
    });
    const delSpy = vi.spyOn(api, "deleteMuse2ApiAccount").mockResolvedValue({
      deleted: "acc_1",
      status: { ...BASE_STATUS, accounts: [STANDBY_ACCOUNT] },
    });
    const testSpy = vi.spyOn(api, "testMuse2ApiAccount").mockResolvedValue({
      ok: true,
      busy: false,
      account_id: "acc_1",
      latency_ms: 120,
      quota: SAMPLE_ACCOUNT.quota ?? null,
      message:
        "Tài khoản 'muse-main' hoạt động tốt · Free 35% · Thêm 0% (2B tokens left) · hồi Mon",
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
    expect(screen.getByText("#1")).toBeInTheDocument();
    expect(screen.getByText("#2")).toBeInTheDocument();
    expect(screen.getByText(/Free 35% · Thêm 0% \(2B tokens left\) · Hồi Mon/)).toBeInTheDocument();
    expect(screen.getByText(/Yêu cầu Agent cập nhật qua MCP/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Cập nhật ngay/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: /Tự cập nhật/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Chọn dùng" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Làm mới" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Dùng ngay sau khi thêm" }),
    ).not.toBeInTheDocument();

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
        activate: true,
      });
    });

    const testButtons = screen.getAllByRole("button", { name: "Kiểm tra" });
    expect(testButtons[0]).toBeDefined();
    if (testButtons[0]) fireEvent.click(testButtons[0]);
    await waitFor(() => expect(testSpy).toHaveBeenCalledWith("acc_1"));

    fireEvent.click(screen.getByRole("button", { name: "Xóa muse-main" }));
    await waitFor(() => expect(delSpy).toHaveBeenCalledWith("acc_1"));
  });

  it("switches muse2api Chromium execution target to remote Worker and shows tunnel badge", async () => {
    const workerStatus: api.Muse2ApiStatusResponse = {
      ...BASE_STATUS,
      execution_target: "worker",
      worker_connected: false,
      state: "awaiting_worker",
      running: false,
      chromium_available: false,
      update_available: false,
    };
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue(workerStatus);
    const patchSpy = vi.spyOn(api, "patchMuse2ApiConfig").mockResolvedValue({
      ...workerStatus,
      execution_target: "local",
      state: "awaiting_account",
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" defaultModule="muse2api" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Chờ Worker")).toBeInTheDocument();
    expect(screen.getByText("Chưa kết nối")).toBeInTheDocument();
    const targetSelect = screen.getByLabelText("Nơi chạy muse2api");
    expect(targetSelect).toHaveValue("worker");

    fireEvent.change(targetSelect, { target: { value: "local" } });
    await waitFor(() => expect(patchSpy).toHaveBeenCalledWith({ execution_target: "local" }));
  });

  it("shows explicit quota alert banner with cooldown timestamps when all accounts are exhausted", async () => {
    const quotaStatus: api.Muse2ApiStatusResponse = {
      ...BASE_STATUS,
      update_available: false,
      quota_exhausted: true,
      quota_message: "Tất cả tài khoản hết quota (429)",
      accounts: [
        {
          ...SAMPLE_ACCOUNT,
          quota_exhausted: true,
          quota_exhausted_at: 1798509000,
          cooldown_until: 1799113800,
          status: "cooling",
          profile_state: "quota_exhausted",
        },
        {
          ...STANDBY_ACCOUNT,
          quota_exhausted: true,
          quota_exhausted_at: 1798509100,
          cooldown_until: 1799113900,
          status: "cooling",
          profile_state: "quota_exhausted",
        },
      ],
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

    expect(await screen.findByText(/Tất cả tài khoản muse\.ai đã hết quota/)).toBeInTheDocument();
    expect(screen.getByText(/chờ hồi hạn mức 7 ngày/)).toBeInTheDocument();
    expect(screen.getAllByText(/Hết từ .* · Mở lại /).length).toBeGreaterThanOrEqual(1);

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

  it("switches between WaveSpeed AI and muse2api in master-detail, edits presets, tests USD balance, and manages keys", async () => {
    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue({
      ...BASE_STATUS,
      update_available: false,
      quota_exhausted: false,
    });
    const patchWsSpy = vi.spyOn(api, "patchWaveSpeedConfig").mockResolvedValue({
      ...SAMPLE_WS_STATUS,
      i2v_model: "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast",
      max_concurrency: 3,
    });
    const testWsSpy = vi.spyOn(api, "testWaveSpeedAccount").mockResolvedValue({
      ok: true,
      account_id: "ws_1",
      latency_ms: 85,
      balance_usd: 1.0,
      currency: "USD",
      message: "Khóa 'ws-main' hoạt động tốt · Số dư $1.00 USD",
      status: SAMPLE_WS_STATUS,
    });
    const addWsSpy = vi.spyOn(api, "addWaveSpeedAccount").mockResolvedValue({
      account: {
        ...SAMPLE_WS_ACCOUNT,
        id: "ws_2",
        label: "ws-backup",
        masked_key: "...1111",
        is_active: false,
      },
      status: SAMPLE_WS_STATUS,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/Số dư \$1\.00 USD/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Mô hình I2V WaveSpeed"), {
      target: { value: "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast" },
    });
    fireEvent.change(screen.getByLabelText("Luồng song song WaveSpeed"), {
      target: { value: "3" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Lưu cấu hình" }));
    await waitFor(() =>
      expect(patchWsSpy).toHaveBeenCalledWith({
        i2v_model: "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast",
        t2v_model: "alibaba/wan-3.0/text-to-video",
        default_duration_mode: "auto",
        max_concurrency: 3,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Kiểm tra" }));
    await waitFor(() => expect(testWsSpy).toHaveBeenCalledWith("ws_1"));

    fireEvent.change(screen.getByLabelText("Nhãn khóa"), { target: { value: "ws-backup" } });
    fireEvent.change(screen.getByLabelText("Khóa API"), {
      target: { value: "ws_live_secret_1111" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Thêm khóa" }));
    await waitFor(() =>
      expect(addWsSpy).toHaveBeenCalledWith({
        label: "ws-backup",
        api_key: "ws_live_secret_1111",
        activate: false,
      }),
    );

    // Switching rail tab to muse2api renders muse2api management panel.
    fireEvent.click(screen.getByRole("button", { name: /muse2api/ }));
    expect(await screen.findByText("Tài khoản muse.ai")).toBeInTheDocument();
  });

  it("renders browser extension download and pairing controls in worker mode", async () => {
    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue({
      ...BASE_STATUS,
      execution_target: "worker",
      local_chromium_available: false,
      worker_connected: true,
      worker_id: "ext_abc123",
      worker_hostname: "Chrome/Edge Extension",
      installed_version: "1.0.0-ext",
      update_available: false,
      quota_exhausted: false,
      running: true,
      ready: true,
      state: "running",
    });
    const downloadSpy = vi.spyOn(api, "downloadMuse2ApiExtensionZip").mockResolvedValue();
    const pairSpy = vi.spyOn(api, "createMuse2ApiBridgePairing").mockResolvedValue({
      pairing_code: "mppm_pair_test123",
      gateway_url: "https://mppmp.pegacorn.dev",
      worker_token: "mppm_wrk_test",
      status: { ...BASE_STATUS, execution_target: "worker" },
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" defaultModule="muse2api" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    const downloadBtn = await screen.findByRole("button", { name: "Tải Extension (.zip)" });
    fireEvent.click(downloadBtn);
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledTimes(1));

    const copyBtn = screen.getByRole("button", { name: "Chép mã kết nối" });
    fireEvent.click(copyBtn);
    await waitFor(() => expect(pairSpy).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith("mppm_pair_test123");
    expect(screen.queryByText(/CDP 23265/)).not.toBeInTheDocument();
  });

  it("removes WaveSpeed key field from TtsProviderForm and renders quick model switcher in FlowSettingsSidebar", async () => {
    render(
      <TtsProviderForm
        settings={{
          sections: { app: {}, azure: {}, elevenlabs: {}, whisper: {}, proxy: {}, diagnostics: {} },
          secrets: {},
          storage: { active_directory: "", configured_directory: "", can_pick_directory: false },
          config_file: "",
        }}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.queryByLabelText("Khóa WaveSpeed")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Khóa Pexels")).toBeInTheDocument();

    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    const patchWsSpy = vi.spyOn(api, "patchWaveSpeedConfig").mockResolvedValue({
      ...SAMPLE_WS_STATUS,
      i2v_model: "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast",
    });

    render(
      <FlowSettingsSidebar
        project={null}
        timeline={{
          id: "tl_1",
          project_id: "p1",
          name: "Ep 1",
          aspect: "9:16",
          resolution: "1080p",
          target_duration_sec: 60,
          fps: 30,
          strict_continuity: true,
          auto_duck_bgm: true,
          subtitle_style: {
            enabled: true,
            font_name: "BeVietnamPro-Bold.ttf",
            font_size: 58,
            text_color: "#FFFFFF",
            stroke_color: "#000000",
            stroke_width: 4,
            x_pct: 50,
            y_pct: 68,
            max_width_pct: 84,
            display_mode: "word_by_word",
            animation: "pop_spring",
          },
          v1_clips: [],
          v2_clips: [],
          a1_clips: [],
          a2_clips: [],
          t1_items: [],
          track_muted: { v1: false, v2: false, t1: false, a1: false, a2: false },
          v1_layout: [],
          total_duration: 0,
          last_task_id: "",
          preview_filename: "",
          flow_slots: [],
          created_at: 1,
          updated_at: 1,
        }}
        ingredients={[]}
        selectedIngredientIds={[]}
        backendInfo={null}
        generatorId="wavespeed"
        generatorHasKey
        executionMode="parallel"
        onChangeAspect={vi.fn()}
        onChangeResolution={vi.fn()}
        onChangeGenerator={vi.fn()}
        onChangeExecutionMode={vi.fn()}
        onChangeIngredientIds={vi.fn()}
      />,
    );

    const modelSelect = await screen.findByLabelText("Mô hình WaveSpeed");
    expect(modelSelect).toBeInTheDocument();
    expect(screen.getByText("$1.00")).toBeInTheDocument();
    fireEvent.change(modelSelect, {
      target: { value: "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast" },
    });
    await waitFor(() =>
      expect(patchWsSpy).toHaveBeenCalledWith({
        i2v_model: "wavespeed-ai/wan-2.2/i2v-720p-ultra-fast",
      }),
    );
  });

  it("manages companion_profile pool alerts, batch OTP import, and inline rename", async () => {
    const poolAcc: api.Muse2ApiAccountSummary = {
      ...SAMPLE_ACCOUNT,
      id: "acc_pool_1",
      label: "Acc 1",
      email: "user1@tuan89.site",
      otp_host: "tuan89.site",
      auth_mode: "companion_profile",
      profile_state: "needs_manual_action",
      is_active: true,
    };
    const poolStatus: api.Muse2ApiStatusResponse = {
      ...BASE_STATUS,
      execution_target: "worker",
      worker_connected: true,
      worker_id: "cmp_win_1",
      worker_hostname: "Win11-PC",
      manual_action_count: 1,
      accounts: [poolAcc],
    };

    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue(poolStatus);
    const focusSpy = vi
      .spyOn(api, "focusMuse2ApiAccount")
      .mockResolvedValue({ ok: true, account_id: "acc_pool_1", minimized: false });
    const batchSpy = vi.spyOn(api, "addMuse2ApiAccountsBatch").mockResolvedValue({
      accounts: [poolAcc],
      status: poolStatus,
    });
    const renameSpy = vi.spyOn(api, "patchMuse2ApiAccount").mockResolvedValue({
      account: { ...poolAcc, label: "Acc VIP" },
      status: poolStatus,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" defaultModule="muse2api" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    const alerts = await screen.findAllByText("Cần xác minh tay");
    expect(alerts.length).toBeGreaterThanOrEqual(2);
    const showBtns = screen.getAllByRole("button", { name: "Hiện cửa sổ" });
    const firstShowBtn = showBtns[0];
    expect(firstShowBtn).toBeDefined();
    if (firstShowBtn) {
      fireEvent.click(firstShowBtn);
    }
    await waitFor(() => expect(focusSpy).toHaveBeenCalledWith("acc_pool_1", false));

    fireEvent.change(screen.getByLabelText("Tiền tố nhãn"), { target: { value: "MusePool" } });
    fireEvent.change(screen.getByLabelText("Danh sách tài khoản"), {
      target: { value: "u2@tuan89.site | https://tuan89.site/?email=u2%40tuan89.site" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Thêm vào Pool" }));
    await waitFor(() =>
      expect(batchSpy).toHaveBeenCalledWith({
        accounts_text: "u2@tuan89.site | https://tuan89.site/?email=u2%40tuan89.site",
        label_prefix: "MusePool",
        activate: true,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Đổi tên Acc 1" }));
    fireEvent.change(screen.getByLabelText("Nhãn mới"), { target: { value: "Acc VIP" } });
    fireEvent.click(screen.getByRole("button", { name: "Lưu" }));
    await waitFor(() => expect(renameSpy).toHaveBeenCalledWith("acc_pool_1", { label: "Acc VIP" }));
  });

  it("renders external_api 3rd-party Muse API form, saves config, and tests connection", async () => {
    const extStatus: api.Muse2ApiStatusResponse = {
      ...BASE_STATUS,
      execution_target: "external_api",
      state: "running",
      ready: true,
      external_api: {
        base_url: "https://muse-gateway.example.com",
        video_model: "muse-video",
        image_model: "muse-image",
        chat_model: "muse-spark-1.3",
        video_submit_path: "/v1/videos",
        video_poll_path_template: "/v1/videos/{id}",
        video_url_jmespath: "result.url || url",
        image_submit_path: "/v1/images/generations",
        image_poll_path_template: "/v1/images/generations/{id}",
        image_url_jmespath: "data[0].url",
        chat_path: "/v1/chat/completions",
        headers_json: "",
        max_concurrency: 2,
        supports_end_frame: true,
        has_api_key: false,
      },
    };
    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue(extStatus);
    const patchSpy = vi.spyOn(api, "patchMuse2ApiConfig").mockResolvedValue(extStatus);
    const testSpy = vi.spyOn(api, "testMuse2ApiExternalApi").mockResolvedValue({
      ok: true,
      latency_ms: 42,
      message: "Kết nối API Muse thành công (42 ms)",
      status: extStatus,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" defaultModule="muse2api" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("API Muse bên thứ 3")).toBeInTheDocument();
    expect(screen.queryByText("Tài khoản muse.ai")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://api.custom-muse.dev" },
    });
    fireEvent.change(screen.getByLabelText("Khóa API"), {
      target: { value: "sk_live_muse_123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Lưu API Muse" }));
    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith({
        external_api: expect.objectContaining({
          base_url: "https://api.custom-muse.dev",
          api_key: "sk_live_muse_123",
        }),
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Kiểm tra API" }));
    await waitFor(() => expect(testSpy).toHaveBeenCalledTimes(1));
  });

  it("imports multi-account cookie .txt file in Cookie thủ công mode", async () => {
    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue(BASE_STATUS);
    const txtContent = [
      "u1@merepost.com|Pass@1!|NO_2FA|hatch_sess=s1; hatch_native_auth_device=d1",
      "u2@fexpost.com|Pass@2!|NO_2FA|hatch_sess=s2; hatch_native_auth_device=d2",
    ].join("\n");
    const addSpy = vi.spyOn(api, "addMuse2ApiAccount").mockResolvedValue({
      account: { ...SAMPLE_ACCOUNT, id: "acc_u1", label: "u1@merepost.com" },
      accounts: [
        { ...SAMPLE_ACCOUNT, id: "acc_u1", label: "u1@merepost.com" },
        { ...STANDBY_ACCOUNT, id: "acc_u2", label: "u2@fexpost.com" },
      ],
      added_count: 1,
      updated_count: 1,
      status: BASE_STATUS,
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" defaultModule="muse2api" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    const fileInput = await screen.findByLabelText("Nhập file cookie");
    const txtFile = new File([txtContent], "accounts.txt", { type: "text/plain" });
    if (typeof txtFile.text !== "function") {
      Object.defineProperty(txtFile, "text", { value: async () => txtContent });
    }
    fireEvent.change(fileInput, { target: { files: [txtFile] } });

    await waitFor(() => {
      expect(addSpy).toHaveBeenCalledWith({
        label: "",
        cookies: txtContent,
        activate: true,
      });
    });
  });

  it("bulk-selects and deletes selected muse.ai accounts including partial failure retention", async () => {
    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    const statusSpy = vi
      .spyOn(api, "fetchMuse2ApiStatus")
      .mockResolvedValueOnce({ ...BASE_STATUS, update_available: false })
      .mockResolvedValueOnce({
        ...BASE_STATUS,
        update_available: false,
        accounts: [STANDBY_ACCOUNT],
      })
      .mockResolvedValueOnce({ ...BASE_STATUS, update_available: false, accounts: [] });
    const delSpy = vi
      .spyOn(api, "deleteMuse2ApiAccount")
      .mockResolvedValueOnce({ deleted: "acc_1", status: BASE_STATUS })
      .mockRejectedValueOnce(new Error("Delete failed"))
      .mockResolvedValueOnce({ deleted: "acc_2", status: BASE_STATUS });

    const onSaved = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" defaultModule="muse2api" onSaved={onSaved} />
      </QueryClientProvider>,
    );

    const selectAll = (await screen.findByRole("checkbox", {
      name: "Chọn tất cả tài khoản muse.ai",
    })) as HTMLInputElement;
    fireEvent.click(selectAll);

    expect(screen.getByText("Đã chọn 2/2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Xóa đã chọn (2)" }));

    await waitFor(() => {
      expect(delSpy).toHaveBeenNthCalledWith(1, "acc_1");
      expect(delSpy).toHaveBeenNthCalledWith(2, "acc_2");
    });

    // acc_1 succeeded, acc_2 failed -> only failed acc_2 remains checked for instant retry.
    await waitFor(() =>
      expect(screen.queryByRole("checkbox", { name: "Chọn muse-main" })).not.toBeInTheDocument(),
    );
    expect(statusSpy).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledTimes(1);
    const row2Box = screen.getByRole("checkbox", { name: "Chọn muse-backup" }) as HTMLInputElement;
    expect(row2Box.checked).toBe(true);
    expect(screen.getByRole("button", { name: "Xóa đã chọn (1)" })).toBeInTheDocument();

    // Retry remaining failed selection -> selection clears cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Xóa đã chọn (1)" }));
    await waitFor(() => expect(delSpy).toHaveBeenNthCalledWith(3, "acc_2"));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Xóa đã chọn/ })).not.toBeInTheDocument(),
    );
  });

  it("bulk-selects and deletes WaveSpeed keys via checkbox", async () => {
    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue({
      ...BASE_STATUS,
      update_available: false,
    });
    const delWsSpy = vi.spyOn(api, "deleteWaveSpeedAccount").mockResolvedValue({
      deleted: "ws_1",
      status: { ...SAMPLE_WS_STATUS, accounts: [] },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" defaultModule="wavespeed" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    const wsBox = (await screen.findByRole("checkbox", {
      name: "Chọn ws-main",
    })) as HTMLInputElement;
    fireEvent.click(wsBox);
    fireEvent.click(screen.getByRole("button", { name: "Xóa đã chọn (1)" }));

    await waitFor(() => expect(delWsSpy).toHaveBeenCalledWith("ws_1"));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Xóa đã chọn/ })).not.toBeInTheDocument(),
    );
  });

  it("locks only the busy muse.ai row so checking or deleting other accounts works concurrently", async () => {
    vi.spyOn(api, "fetchWaveSpeedStatus").mockResolvedValue(SAMPLE_WS_STATUS);
    vi.spyOn(api, "fetchMuse2ApiStatus").mockResolvedValue({
      ...BASE_STATUS,
      update_available: false,
      accounts: [
        {
          ...SAMPLE_ACCOUNT,
          id: "acc_1",
          label: "acc-one",
          auth_mode: "companion_profile",
          profile_state: "active",
          email: "u1@example.com",
        },
        {
          ...STANDBY_ACCOUNT,
          id: "acc_2",
          label: "acc-two",
          auth_mode: "companion_profile",
          profile_state: "active",
          email: "u2@example.com",
        },
      ],
    });

    let resolveAcc1!: (val: api.Muse2ApiAccountTestResponse) => void;
    let resolveAcc2!: (val: api.Muse2ApiAccountTestResponse) => void;
    const testSpy = vi
      .spyOn(api, "testMuse2ApiAccount")
      .mockImplementationOnce(
        () =>
          new Promise<api.Muse2ApiAccountTestResponse>((resolve) => {
            resolveAcc1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<api.Muse2ApiAccountTestResponse>((resolve) => {
            resolveAcc2 = resolve;
          }),
      );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ModulesSettingsForm serverKey="local" defaultModule="muse2api" onSaved={vi.fn()} />
      </QueryClientProvider>,
    );

    const checkBtns = await screen.findAllByRole("button", { name: "Kiểm tra" });
    expect(checkBtns).toHaveLength(2);
    const [checkBtn1, checkBtn2] = checkBtns;
    if (!checkBtn1 || !checkBtn2) {
      throw new Error("Expected two Kiểm tra buttons");
    }
    const delBtn1 = screen.getByRole("button", { name: "Xóa acc-one" });
    const delBtn2 = screen.getByRole("button", { name: "Xóa acc-two" });
    const focusBtns = screen.getAllByRole("button", { name: "Hiện cửa sổ" });
    const loginBtns = screen.getAllByRole("button", { name: "Đăng nhập OTP" });
    expect(checkBtn1).toHaveTextContent("");
    expect(delBtn1).toHaveTextContent("");
    expect(checkBtn1).toHaveAttribute("title", "Kiểm tra");
    expect(delBtn1).toHaveAttribute("title", "Xóa");
    expect(focusBtns[0]).toHaveAttribute("title", "Hiện cửa sổ");
    expect(loginBtns[0]).toHaveAttribute("title", "Đăng nhập OTP");
    const box1 = screen.getByRole("checkbox", { name: "Chọn acc-one" });
    const box2 = screen.getByRole("checkbox", { name: "Chọn acc-two" });

    // Start checking acc_1 (remains pending).
    fireEvent.click(checkBtn1);
    await waitFor(() => expect(testSpy).toHaveBeenCalledWith("acc_1"));

    // acc_1 controls disable while acc_2 controls remain enabled and clickable!
    expect(checkBtn1).toBeDisabled();
    expect(delBtn1).toBeDisabled();
    expect(box1).toBeDisabled();
    expect(checkBtn2).not.toBeDisabled();
    expect(delBtn2).not.toBeDisabled();
    expect(box2).not.toBeDisabled();

    // User checks acc_2 concurrently without waiting for acc_1.
    fireEvent.click(checkBtn2);
    await waitFor(() => expect(testSpy).toHaveBeenCalledWith("acc_2"));

    resolveAcc1({
      ok: true,
      busy: false,
      account_id: "acc_1",
      latency_ms: 100,
      quota: SAMPLE_ACCOUNT.quota ?? null,
      message: "OK 1",
      status: BASE_STATUS,
    });
    resolveAcc2({
      ok: true,
      busy: false,
      account_id: "acc_2",
      latency_ms: 120,
      quota: SAMPLE_ACCOUNT.quota ?? null,
      message: "OK 2",
      status: BASE_STATUS,
    });

    await waitFor(() => expect(checkBtn1).not.toBeDisabled());
    await waitFor(() => expect(checkBtn2).not.toBeDisabled());
  });
});

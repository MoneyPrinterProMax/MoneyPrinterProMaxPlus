import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineSequence } from "../../../shared/api";
import * as api from "../../../shared/api";
import { AuthScreen } from "../../auth/AuthScreen";
import { FlowManualDeck } from "../../canvas/FlowManualDeck";
import { CustomProvidersForm } from "../../settings/CustomProvidersForm";

function withQuery(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

describe("Web/PWA Cloud Gateway UI flows", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles owner setup and MFA challenge step in AuthScreen", async () => {
    const onAuthed = vi.fn();
    const setupSpy = vi.spyOn(api, "setupOwnerAccount").mockResolvedValue({
      authenticated: true,
      user: {
        id: "u1",
        username: "admin",
        display_name: "Admin",
        role: "owner",
        must_change_password: false,
        two_factor_required: false,
        totp_enabled: false,
        passkey_count: 0,
      },
    });

    const { rerender } = render(
      <AuthScreen
        authStatus={{
          auth_enabled: true,
          needs_setup: true,
          user_count: 0,
          mfa_service_configured: true,
          enforce_2fa: false,
          authenticated: false,
          user: null,
        }}
        onAuthenticated={onAuthed}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("admin"), { target: { value: "owner1" } });
    fireEvent.change(screen.getByPlaceholderText("Tối thiểu 8 ký tự"), {
      target: { value: "Pass12345!" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Tạo tài khoản/ }));

    await waitFor(() => expect(setupSpy).toHaveBeenCalledTimes(1));
    expect(onAuthed).toHaveBeenCalled();

    const loginSpy = vi.spyOn(api, "loginWithPassword").mockResolvedValue({
      authenticated: false,
      mfa_required: true,
      mfa_token: "mfa-jwt-1",
      methods: ["totp"],
      user: null,
    });
    const totpSpy = vi.spyOn(api, "verifyMfaTotp").mockResolvedValue({
      authenticated: true,
      method: "totp",
      user: {
        id: "u1",
        username: "owner1",
        display_name: "Owner",
        role: "owner",
        must_change_password: false,
        two_factor_required: false,
        totp_enabled: true,
        passkey_count: 0,
      },
    });

    rerender(
      <AuthScreen
        authStatus={{
          auth_enabled: true,
          needs_setup: false,
          user_count: 1,
          mfa_service_configured: true,
          enforce_2fa: false,
          authenticated: false,
          user: null,
        }}
        onAuthenticated={onAuthed}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("admin"), { target: { value: "owner1" } });
    fireEvent.change(screen.getByPlaceholderText("Nhập mật khẩu"), {
      target: { value: "Pass12345!" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Đăng nhập" }));

    await waitFor(() => expect(loginSpy).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByPlaceholderText("123456")).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText("123456"), { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: "Xác nhận" }));

    await waitFor(() =>
      expect(totpSpy).toHaveBeenCalledWith({
        mfa_token: "mfa-jwt-1",
        code: "654321",
        allow_recovery: true,
      }),
    );
  });

  it("renders CustomProvidersForm and submits async REST video provider", async () => {
    vi.spyOn(api, "fetchCustomProviders").mockResolvedValue({ providers: [] });
    const createSpy = vi.spyOn(api, "createCustomProvider").mockResolvedValue({
      provider: {
        id: "custom_video_kling",
        category: "video",
        label: "Kling Custom",
        adapter: "async_rest_poll",
        config: {},
        secrets: {},
        enabled: true,
        is_default: false,
        created_at: 1,
        updated_at: 1,
      },
    });

    withQuery(<CustomProvidersForm />);
    fireEvent.click(screen.getByRole("button", { name: /Thêm API/ }));
    fireEvent.click(screen.getByRole("button", { name: /Chèn mẫu Video/ }));
    fireEvent.change(screen.getByPlaceholderText("Ví dụ: OpenRouter / Kling"), {
      target: { value: "Kling Custom" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Lưu API/ }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0]?.[0]).toMatchObject({
      category: "video",
      label: "Kling Custom",
      adapter: "async_rest_poll",
    });
  });

  it("renders CustomProvidersForm and submits Flow Kit preset provider", async () => {
    vi.spyOn(api, "fetchCustomProviders").mockResolvedValue({ providers: [] });
    const createSpy = vi.spyOn(api, "createCustomProvider").mockResolvedValue({
      provider: {
        id: "custom_video_flow_kit",
        category: "video",
        label: "Flow Kit",
        adapter: "flowkit",
        config: { base_url: "http://127.0.0.1:8100" },
        secrets: {},
        enabled: true,
        is_default: false,
        created_at: 1,
        updated_at: 1,
      },
    });

    withQuery(<CustomProvidersForm />);
    fireEvent.click(screen.getByRole("button", { name: /Thêm API/ }));
    fireEvent.click(screen.getByRole("button", { name: /Mẫu Flow Kit/ }));
    fireEvent.click(screen.getByRole("button", { name: /Lưu API/ }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0]?.[0]).toMatchObject({
      category: "video",
      label: "Flow Kit",
      adapter: "flowkit",
      config: expect.objectContaining({
        base_url: "http://127.0.0.1:8100",
        requires_api_key: false,
      }),
    });
  });

  it("copies prompt and triggers Cloud concat in FlowManualDeck", async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const onConcatCloud = vi.fn();
    const timeline: TimelineSequence = {
      id: "tl_1",
      project_id: "proj_1",
      name: "Manual Flow Demo",
      aspect: "9:16",
      fps: 30,
      strict_continuity: true,
      auto_duck_bgm: true,
      subtitle_style: {
        enabled: true,
        font_name: "Arial",
        font_size: 40,
        text_color: "#ffffff",
        stroke_color: "#000000",
        stroke_width: 2,
        x_pct: 50,
        y_pct: 80,
        max_width_pct: 90,
      },
      track_muted: { v1: false, v2: false, t1: false, a1: false, a2: false },
      v1_clips: [],
      v2_clips: [],
      t1_items: [],
      a1_clips: [],
      a2_clips: [],
      v1_layout: [],
      total_duration: 8,
      last_task_id: "",
      preview_filename: "",
      created_at: 1,
      updated_at: 1,
      flow_slots: [
        {
          id: "s1",
          slot_index: 1,
          title_vi: "Cảnh mở đầu",
          slug_filename: "S01_mo_dau.mp4",
          voiceover_vi: "Chào bạn",
          veo_prompt_en: "A cozy cat cafe morning light",
          flow_mode: "ingredients",
          camera_motion: "slow_push",
          anchor_ingredient_id: "",
          ingredient_tags: [],
          tts_duration_sec: 4,
          recommended_flow_seconds: 8,
          extend_needed: false,
          status: "missing",
          status_note: "",
          matched_files: [],
          selected_file: "",
          alternate_takes: [],
          matched_duration_sec: 0,
          end_frame_url: "",
          prev_end_frame_url: "",
        },
      ],
    };

    render(
      <FlowManualDeck
        timeline={timeline}
        project={null}
        ingredients={[]}
        backendInfo={null}
        rendering={false}
        slotUploadProgress={{}}
        batchUploadStatus=""
        onUploadSlotFile={vi.fn()}
        onBatchUploadFiles={vi.fn()}
        onSwapTake={vi.fn()}
        onConcatCloud={onConcatCloud}
        onRenderWorker={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Chép Prompt/ }));
    await waitFor(() =>
      expect(writeTextMock).toHaveBeenCalledWith("A cozy cat cafe morning light"),
    );
    expect(screen.getByRole("button", { name: /Đã chép/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Ghép nhanh Cloud/ }));
    expect(onConcatCloud).toHaveBeenCalledTimes(1);
  });
});

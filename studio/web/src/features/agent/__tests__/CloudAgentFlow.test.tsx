import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineSequence } from "../../../shared/api";
import * as api from "../../../shared/api";
import { AuthScreen } from "../../auth/AuthScreen";
import { FlowNodeCanvas } from "../../canvas/FlowNodeCanvas";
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

  it("enforces login-only when unseeded and handles MFA challenge step in AuthScreen", async () => {
    const onAuthed = vi.fn();

    const { rerender } = render(
      <AuthScreen
        authStatus={{
          auth_enabled: true,
          registration_disabled: true,
          user_count: 0,
          mfa_service_configured: true,
          enforce_2fa: true,
          authenticated: false,
          user: null,
        }}
        onAuthenticated={onAuthed}
      />,
    );

    expect(screen.queryByRole("button", { name: /Tạo tài khoản/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Đăng nhập" })).toBeDisabled();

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
        username: "admin",
        display_name: "Admin",
        role: "owner",
        must_change_password: false,
        two_factor_required: true,
        totp_enabled: true,
        passkey_count: 0,
      },
    });

    rerender(
      <AuthScreen
        authStatus={{
          auth_enabled: true,
          registration_disabled: true,
          user_count: 1,
          mfa_service_configured: true,
          enforce_2fa: true,
          authenticated: false,
          user: null,
        }}
        onAuthenticated={onAuthed}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("admin"), { target: { value: "admin" } });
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
    expect(onAuthed).toHaveBeenCalled();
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
    expect(screen.queryByRole("button", { name: /Mẫu Flow Kit/ })).not.toBeInTheDocument();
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
      config: expect.objectContaining({
        requires_api_key: false,
      }),
    });
  });

  it("copies prompt in FlowNodeCanvas and hides removed NLE button", async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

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
      v1_clips: [
        {
          id: "c1",
          label: "Clip 1",
          source_type: "local_material",
          filename: "clip.mp4",
          ingredient_id: "",
          asset_id: "",
          task_id: "",
          is_image: false,
          natural_duration: 4,
          trim_start: 0,
          trim_end: 4,
          speed: 1,
          volume: 1,
          fit_mode: "cover",
          motion: "none",
          transition_in: "none",
          transition_duration: 0,
          anchor_ingredient_id: "",
          linked_prev_end_frame: false,
          intentional_scene_break: false,
          auto_color_match: false,
          color_adjust: { brightness: 0, contrast: 1, red_shift: 0, blue_shift: 0 },
          prompt: "",
          beat_text: "",
          first_frame_url: "",
          last_frame_url: "",
        },
      ],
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

    const baseProps = {
      project: null,
      ingredients: [],
      selectedIngredientIds: [],
      backendInfo: null,
      generatorId: "manual" as const,
      generatorHasKey: false,
      executionMode: "parallel" as const,
      onPatchSlots: vi.fn(async () => {}),
      onUploadSlotFile: vi.fn(async () => {}),
      onGenerateSlot: vi.fn(async () => {}),
      onCancelGeneration: vi.fn(async () => {}),
      onSwapTake: vi.fn(async () => {}),
    };

    const { rerender } = render(<FlowNodeCanvas {...baseProps} timeline={timeline} />);

    const copyBtn = screen.getAllByRole("button", { name: /Copy Prompt/ })[0];
    if (!copyBtn) throw new Error("Missing Copy Prompt button");
    fireEvent.click(copyBtn);
    await waitFor(() =>
      expect(writeTextMock).toHaveBeenCalledWith("A cozy cat cafe morning light"),
    );
    expect(screen.getAllByRole("button", { name: /Đã chép/ }).length).toBeGreaterThanOrEqual(1);

    rerender(<FlowNodeCanvas {...baseProps} timeline={{ ...timeline, flow_slots: [] }} />);
    expect(screen.queryByRole("button", { name: /Bàn cắt NLE/ })).not.toBeInTheDocument();
  });
});

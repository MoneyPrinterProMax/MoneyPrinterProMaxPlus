import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthStatusResponse } from "../../../shared/api";

const apiMocks = vi.hoisted(() => ({
  loginWithPassword: vi.fn(),
  verifyMfaTotp: vi.fn(),
  startMfaPasskey: vi.fn(),
  finishMfaPasskey: vi.fn(),
  startPasskeyLogin: vi.fn(),
  finishPasskeyLogin: vi.fn(),
  fetchSecurityProfile: vi.fn(),
  setupTotp2fa: vi.fn(),
  enableTotp2fa: vi.fn(),
  changeAccountPassword: vi.fn(),
  regenerateRecoveryCodes: vi.fn(),
  disableTotp2fa: vi.fn(),
  startPasskeyRegister: vi.fn(),
  finishPasskeyRegister: vi.fn(),
  renamePasskey: vi.fn(),
  deletePasskey: vi.fn(),
  createApiToken: vi.fn(),
  revokeApiToken: vi.fn(),
}));

vi.mock("../../../shared/api", async () => {
  const actual = await vi.importActual<typeof import("../../../shared/api")>("../../../shared/api");
  return {
    ...actual,
    ...apiMocks,
  };
});

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,fakeqr"),
  },
}));

import { AuthScreen } from "../AuthScreen";
import { SecurityMfaForm } from "../SecurityMfaForm";

const BASE_STATUS: AuthStatusResponse = {
  auth_enabled: true,
  registration_disabled: true,
  user_count: 1,
  mfa_service_configured: true,
  enforce_2fa: true,
  authenticated: false,
  user: null,
};

describe("AuthScreen and SecurityMfaForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, "PublicKeyCredential", {
      value: function MockPublicKeyCredential() {},
      configurable: true,
    });
    Object.defineProperty(navigator, "credentials", {
      value: { create: vi.fn(), get: vi.fn() },
      configurable: true,
    });
  });

  it("renders login-only UI even when zero users exist (no registration form)", () => {
    render(<AuthScreen authStatus={{ ...BASE_STATUS, user_count: 0 }} onAuthenticated={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Đăng nhập" })).toBeInTheDocument();
    expect(screen.getByText("Chưa khởi tạo tài khoản quản trị trên máy chủ")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Tạo quản trị/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Tên hiển thị")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Đăng nhập" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Đăng nhập Passkey" })).not.toBeInTheDocument();
  });

  it("toggles Passkey login button based on mfa_service_configured", () => {
    const { rerender } = render(
      <AuthScreen
        authStatus={{ ...BASE_STATUS, mfa_service_configured: false }}
        onAuthenticated={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Đăng nhập Passkey" })).not.toBeInTheDocument();

    rerender(
      <AuthScreen
        authStatus={{ ...BASE_STATUS, mfa_service_configured: true }}
        onAuthenticated={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Đăng nhập Passkey" })).toBeInTheDocument();
  });

  it("transitions to 2FA TOTP step when login returns mfa_required", async () => {
    apiMocks.loginWithPassword.mockResolvedValue({
      authenticated: false,
      mfa_required: true,
      mfa_token: "mfa.jwt.token",
      methods: ["totp"],
      user: null,
    });

    render(<AuthScreen authStatus={BASE_STATUS} onAuthenticated={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/Tên đăng nhập/i), { target: { value: "admin" } });
    fireEvent.change(screen.getByLabelText(/Mật khẩu/i), { target: { value: "TestPass!123" } });
    fireEvent.click(screen.getByRole("button", { name: "Đăng nhập" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Mã 2FA" })).toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Mã 6 số/i)).toBeInTheDocument();
  });

  it("hides Password and API Token cards in mandatory 2FA mode and waits for recovery code ack", async () => {
    apiMocks.fetchSecurityProfile.mockResolvedValue({
      user: {
        id: "usr_1",
        username: "admin",
        display_name: "Admin",
        role: "owner",
        must_change_password: false,
        two_factor_required: true,
        totp_enabled: false,
        passkey_count: 0,
      },
      mfa_service_configured: true,
      subject: {
        totpEnabled: false,
        recoveryCodesRemaining: 0,
        passkeyCount: 0,
        passkeys: [],
      },
      tokens: [],
    });
    apiMocks.setupTotp2fa.mockResolvedValue({
      setupToken: "setup-1",
      manualKey: "JBSWY3DPEHPK3PXP",
      otpauthUrl: "otpauth://totp/MPPMP:admin?secret=JBSWY3DPEHPK3PXP",
    });
    apiMocks.enableTotp2fa.mockResolvedValue({
      totpEnabledAt: "2026-12-16T05:00:00Z",
      recoveryCodes: ["AAAA-BBBB", "CCCC-DDDD"],
    });

    const onSecurityUpdated = vi.fn();
    render(
      <SecurityMfaForm
        mandatoryReason="SETUP_2FA_REQUIRED"
        onSecurityUpdated={onSecurityUpdated}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("2FA TOTP")).toBeInTheDocument();
    });
    expect(screen.queryByText("Token API")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Lưu mật khẩu mới" })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Mật khẩu xác nhận/i), {
      target: { value: "TestPass!123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Thiết lập 2FA" }));

    await waitFor(() => {
      expect(screen.getByAltText("Mã QR TOTP 2FA")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText(/Mã 6 số/i), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Kích hoạt 2FA" }));

    await waitFor(() => {
      expect(screen.getByText("AAAA-BBBB")).toBeInTheDocument();
    });
    expect(onSecurityUpdated).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Đã lưu mã khôi phục, vào Studio" }));
    expect(onSecurityUpdated).toHaveBeenCalledTimes(1);
  });

  it("skips profile fetch and hides MFA/API Token cards in CHANGE_PASSWORD_REQUIRED mode", () => {
    render(
      <SecurityMfaForm mandatoryReason="CHANGE_PASSWORD_REQUIRED" onSecurityUpdated={vi.fn()} />,
    );

    expect(apiMocks.fetchSecurityProfile).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Lưu mật khẩu mới" })).toBeInTheDocument();
    expect(screen.queryByText("2FA TOTP")).not.toBeInTheDocument();
    expect(screen.queryByText("Passkey")).not.toBeInTheDocument();
    expect(screen.queryByText("Token API")).not.toBeInTheDocument();
    expect(screen.getByText("Cần đổi mật khẩu")).toBeInTheDocument();
  });
});

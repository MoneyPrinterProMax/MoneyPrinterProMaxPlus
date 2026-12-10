import { Fingerprint, KeyRound, Lock, ShieldCheck } from "lucide-react";
import { type FormEvent, useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { AppLogo } from "../../components/ui/AppLogo";
import {
  ApiError,
  type AuthStatusResponse,
  type AuthUser,
  finishMfaPasskey,
  finishPasskeyLogin,
  loginWithPassword,
  setupOwnerAccount,
  startMfaPasskey,
  startPasskeyLogin,
  verifyMfaTotp,
} from "../../shared/api";
import { VI } from "../../shared/i18n";
import { getPasskeyAssertion, isWebAuthnSupported } from "./webauthn";

interface AuthScreenProps {
  authStatus: AuthStatusResponse;
  onAuthenticated: (user: AuthUser) => void;
}

export function AuthScreen({ authStatus, onAuthenticated }: AuthScreenProps) {
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [mfaToken, setMfaToken] = useState<string | null>(null);
  const [mfaMethods, setMfaMethods] = useState<string[]>([]);
  const [totpCode, setTotpCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const isSetup = authStatus.needs_setup;
  const passkeySupported = isWebAuthnSupported();

  const extractMessage = (err: unknown) => {
    if (err instanceof ApiError) return err.message;
    if (err instanceof Error) return err.message;
    return "Không thể xác thực tài khoản";
  };

  const handleSetupSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    if (username.trim().length < 2) {
      setErrorMsg("Tên đăng nhập tối thiểu 2 ký tự");
      return;
    }
    if (password.length < 8) {
      setErrorMsg("Mật khẩu tối thiểu 8 ký tự");
      return;
    }
    setBusy(true);
    try {
      const res = await setupOwnerAccount({
        username: username.trim(),
        password,
        display_name: displayName.trim() || undefined,
      });
      onAuthenticated(res.user);
    } catch (err) {
      setErrorMsg(extractMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLoginSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setBusy(true);
    try {
      const res = await loginWithPassword({ username: username.trim(), password });
      if (res.mfa_required && res.mfa_token) {
        setMfaToken(res.mfa_token);
        setMfaMethods(res.methods ?? ["totp"]);
        setTotpCode("");
        return;
      }
      if (res.authenticated && res.user) {
        onAuthenticated(res.user);
      }
    } catch (err) {
      setErrorMsg(extractMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleOneTapPasskey = async () => {
    setErrorMsg("");
    setBusy(true);
    try {
      const { challengeId, options } = await startPasskeyLogin();
      const credential = await getPasskeyAssertion(options);
      const res = await finishPasskeyLogin({ challenge_id: challengeId, credential });
      if (res.authenticated && res.user) {
        onAuthenticated(res.user);
      }
    } catch (err) {
      setErrorMsg(extractMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleMfaTotpSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!mfaToken) return;
    setErrorMsg("");
    setBusy(true);
    try {
      const res = await verifyMfaTotp({
        mfa_token: mfaToken,
        code: totpCode.trim(),
        allow_recovery: true,
      });
      if (res.authenticated && res.user) {
        onAuthenticated(res.user);
      }
    } catch (err) {
      setErrorMsg(extractMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleMfaPasskey = async () => {
    if (!mfaToken) return;
    setErrorMsg("");
    setBusy(true);
    try {
      const { challengeId, options } = await startMfaPasskey(mfaToken);
      const credential = await getPasskeyAssertion(options);
      const res = await finishMfaPasskey({
        mfa_token: mfaToken,
        challenge_id: challengeId,
        credential,
      });
      if (res.authenticated && res.user) {
        onAuthenticated(res.user);
      }
    } catch (err) {
      setErrorMsg(extractMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const heading = mfaToken
    ? VI.authMfaHeading
    : isSetup
      ? VI.authSetupHeading
      : VI.authLoginHeading;

  const subtitle = mfaToken
    ? "Nhập mã 2FA hoặc dùng Passkey"
    : isSetup
      ? "Khởi tạo tài khoản quản trị"
      : "Đăng nhập để mở Studio";

  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-background p-4 text-foreground">
      <div className="w-full max-w-md">
        <AppCard>
          <div className="space-y-5">
            <div className="flex items-center gap-3">
              <AppLogo size="lg" appName={VI.brandName} showText={false} />
              <div className="min-w-0">
                <h1 className="m-0 text-base font-semibold tracking-[-0.01em] text-foreground">
                  {heading}
                </h1>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">{subtitle}</p>
              </div>
            </div>

            {errorMsg ? (
              <p
                role="alert"
                className="m-0 rounded-[8px] border border-destructive/40 bg-destructive-soft px-3 py-2 text-xs font-medium text-destructive-fg"
              >
                {errorMsg}
              </p>
            ) : null}

            {mfaToken ? (
              <form onSubmit={handleMfaTotpSubmit} className="space-y-3.5">
                <AppInput
                  label={VI.authTotpCodeLabel}
                  name="totp-code"
                  autoComplete="one-time-code"
                  required
                  value={totpCode}
                  onChange={setTotpCode}
                  placeholder="123456"
                  iconLeft={<ShieldCheck className="size-4" />}
                />

                <AppButton type="submit" variant="primary" size="lg" fullWidth loading={busy}>
                  {busy ? "Đang xác thực..." : VI.authVerifyBtn}
                </AppButton>

                {mfaMethods.includes("passkey") && passkeySupported ? (
                  <AppButton
                    variant="secondary"
                    size="lg"
                    fullWidth
                    disabled={busy}
                    iconLeft={<Fingerprint className="size-4" />}
                    onClick={() => void handleMfaPasskey()}
                  >
                    Xác thực Passkey
                  </AppButton>
                ) : null}

                <AppButton
                  variant="ghost"
                  size="md"
                  fullWidth
                  disabled={busy}
                  onClick={() => {
                    setMfaToken(null);
                    setErrorMsg("");
                  }}
                >
                  Quay lại đăng nhập
                </AppButton>
              </form>
            ) : isSetup ? (
              <form onSubmit={handleSetupSubmit} className="space-y-3.5">
                <AppInput
                  label={VI.authUsernameLabel}
                  name="setup-username"
                  autoComplete="username"
                  required
                  value={username}
                  onChange={setUsername}
                  placeholder="admin"
                />

                <AppInput
                  label={VI.authDisplayNameLabel}
                  name="setup-display-name"
                  autoComplete="name"
                  value={displayName}
                  onChange={setDisplayName}
                  placeholder="Chủ Studio"
                />

                <AppInput
                  type="password"
                  label={VI.authPasswordLabel}
                  name="setup-password"
                  autoComplete="new-password"
                  required
                  revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                  value={password}
                  onChange={setPassword}
                  placeholder="Tối thiểu 8 ký tự"
                />

                <AppButton
                  type="submit"
                  variant="primary"
                  size="lg"
                  fullWidth
                  loading={busy}
                  iconLeft={<KeyRound className="size-4" />}
                >
                  {busy ? "Đang tạo..." : "Tạo tài khoản"}
                </AppButton>
              </form>
            ) : (
              <form onSubmit={handleLoginSubmit} className="space-y-3.5">
                <AppInput
                  label={VI.authUsernameLabel}
                  name="login-username"
                  autoComplete="username"
                  required
                  value={username}
                  onChange={setUsername}
                  placeholder="admin"
                />

                <AppInput
                  type="password"
                  label={VI.authPasswordLabel}
                  name="login-password"
                  autoComplete="current-password"
                  required
                  revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                  value={password}
                  onChange={setPassword}
                  placeholder="Nhập mật khẩu"
                />

                <AppButton
                  type="submit"
                  variant="primary"
                  size="lg"
                  fullWidth
                  loading={busy}
                  iconLeft={<Lock className="size-4" />}
                >
                  {busy ? "Đang đăng nhập..." : "Đăng nhập"}
                </AppButton>

                {passkeySupported ? (
                  <AppButton
                    variant="secondary"
                    size="lg"
                    fullWidth
                    disabled={busy}
                    iconLeft={<Fingerprint className="size-4" />}
                    onClick={() => void handleOneTapPasskey()}
                  >
                    {VI.authPasskeyBtn}
                  </AppButton>
                ) : null}
              </form>
            )}
          </div>
        </AppCard>
      </div>
    </div>
  );
}

import {
  Check,
  Copy,
  Download,
  Fingerprint,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import QRCode from "qrcode";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import {
  ApiError,
  type AuthSecurityResponse,
  changeAccountPassword,
  createApiToken,
  deletePasskey,
  disableTotp2fa,
  enableTotp2fa,
  fetchSecurityProfile,
  finishPasskeyRegister,
  regenerateRecoveryCodes,
  renamePasskey,
  revokeApiToken,
  setupTotp2fa,
  startPasskeyRegister,
} from "../../shared/api";
import { formatDateTime } from "../../shared/dateTime";
import { VI } from "../../shared/i18n";
import { createPasskeyCredential, isWebAuthnSupported } from "./webauthn";

interface SecurityMfaFormProps {
  mandatoryReason?: "CHANGE_PASSWORD_REQUIRED" | "SETUP_2FA_REQUIRED" | null;
  onSecurityUpdated?: () => void;
}

const TOKEN_KIND_OPTIONS = [
  { value: "mcp" as const, label: "MCP Agent (mppm_mcp_)" },
  { value: "worker" as const, label: "Máy trạm Windows (mppm_wrk_)" },
];

export function SecurityMfaForm({ mandatoryReason, onSecurityUpdated }: SecurityMfaFormProps) {
  const [profile, setProfile] = useState<AuthSecurityResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  // Password form
  const [curPwd, setCurPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");

  // TOTP Setup
  const [totpPwd, setTotpPwd] = useState("");
  const [setupData, setSetupData] = useState<{
    setupToken: string;
    manualKey: string;
    otpauthUrl: string;
    qrDataUrl: string;
  } | null>(null);
  const [totpVerifyCode, setTotpVerifyCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [pendingContinueAfter2fa, setPendingContinueAfter2fa] = useState(false);
  const [manageTotpPwd, setManageTotpPwd] = useState("");
  const [manageTotpCode, setManageTotpCode] = useState("");

  // Passkey
  const [passkeyName, setPasskeyName] = useState("Thiết bị này");
  const [passkeyPwd, setPasskeyPwd] = useState("");
  const [editingPasskeyId, setEditingPasskeyId] = useState<string | null>(null);
  const [editingPasskeyName, setEditingPasskeyName] = useState("");
  const [deletePasskeyTarget, setDeletePasskeyTarget] = useState<string | null>(null);
  const [deletePasskeyPwd, setDeletePasskeyPwd] = useState("");

  // API tokens
  const [tokenName, setTokenName] = useState("");
  const [tokenKind, setTokenKind] = useState<"mcp" | "worker">("mcp");
  const [createdRawToken, setCreatedRawToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (mandatoryReason === "CHANGE_PASSWORD_REQUIRED") {
      setLoading(false);
      setErrorMsg("");
      return;
    }
    setLoading(true);
    setErrorMsg("");
    try {
      const data = await fetchSecurityProfile();
      setProfile(data);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Không tải được hồ sơ bảo mật");
    } finally {
      setLoading(false);
    }
  }, [mandatoryReason]);

  useEffect(() => {
    void load();
  }, [load]);

  const notifyCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      setErrorMsg("Không thể sao chép");
    }
  };

  const handlePasswordChange = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setStatusMsg("");
    if (newPwd.length < 8) {
      setErrorMsg("Mật khẩu mới tối thiểu 8 ký tự");
      return;
    }
    if (newPwd !== confirmPwd) {
      setErrorMsg("Mật khẩu xác nhận không khớp");
      return;
    }
    try {
      await changeAccountPassword({ current_password: curPwd, new_password: newPwd });
      setCurPwd("");
      setNewPwd("");
      setConfirmPwd("");
      setStatusMsg("Đã cập nhật mật khẩu");
      onSecurityUpdated?.();
      await load();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Đổi mật khẩu thất bại");
    }
  };

  const handleStartTotpSetup = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setStatusMsg("");
    try {
      const res = await setupTotp2fa(totpPwd);
      const qrDataUrl = await QRCode.toDataURL(res.otpauthUrl, {
        width: 176,
        margin: 1,
        errorCorrectionLevel: "M",
      });
      setSetupData({
        setupToken: res.setupToken,
        manualKey: res.manualKey,
        otpauthUrl: res.otpauthUrl,
        qrDataUrl,
      });
      setTotpPwd("");
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Không khởi tạo được TOTP");
    }
  };

  const handleEnableTotp = async (e: FormEvent) => {
    e.preventDefault();
    if (!setupData) return;
    setErrorMsg("");
    try {
      const res = await enableTotp2fa({
        setup_token: setupData.setupToken,
        code: totpVerifyCode.trim(),
      });
      setSetupData(null);
      setTotpVerifyCode("");
      setRecoveryCodes(res.recoveryCodes);
      setStatusMsg("Đã bật xác thực 2FA");
      if (mandatoryReason === "SETUP_2FA_REQUIRED") {
        setPendingContinueAfter2fa(true);
      } else {
        onSecurityUpdated?.();
      }
      await load();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Mã TOTP không đúng");
    }
  };

  const handleRegenerateCodes = async () => {
    setErrorMsg("");
    try {
      const res = await regenerateRecoveryCodes({
        current_password: manageTotpPwd,
        code: manageTotpCode.trim(),
      });
      setRecoveryCodes(res.recoveryCodes);
      setManageTotpPwd("");
      setManageTotpCode("");
      setStatusMsg("Đã tạo bộ mã khôi phục mới");
      await load();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Không tạo lại được mã khôi phục");
    }
  };

  const handleDisableTotp = async () => {
    setErrorMsg("");
    try {
      await disableTotp2fa({
        current_password: manageTotpPwd,
        code: manageTotpCode.trim(),
      });
      setManageTotpPwd("");
      setManageTotpCode("");
      setRecoveryCodes(null);
      setStatusMsg("Đã tắt xác thực 2FA");
      onSecurityUpdated?.();
      await load();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Không thể tắt 2FA");
    }
  };

  const downloadRecoveryTxt = (codes: string[]) => {
    const blob = new Blob([`MPPMP Recovery Codes\n\n${codes.join("\n")}\n`], {
      type: "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "mppmp-recovery-codes.txt";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const handleAddPasskey = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    try {
      const { challengeId, options } = await startPasskeyRegister(passkeyPwd);
      const credential = await createPasskeyCredential(options);
      await finishPasskeyRegister({
        challenge_id: challengeId,
        name: passkeyName.trim() || "Thiết bị của tôi",
        credential,
      });
      setPasskeyPwd("");
      setStatusMsg("Đã thêm Passkey mới");
      onSecurityUpdated?.();
      await load();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError ? err.message : ((err as Error)?.message ?? "Lỗi đăng ký Passkey"),
      );
    }
  };

  const handleRenamePasskey = async (id: string) => {
    if (!editingPasskeyName.trim()) return;
    setErrorMsg("");
    try {
      await renamePasskey(id, editingPasskeyName.trim());
      setEditingPasskeyId(null);
      await load();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Đổi tên Passkey thất bại");
    }
  };

  const handleDeletePasskey = async (id: string) => {
    setErrorMsg("");
    try {
      await deletePasskey(id, deletePasskeyPwd);
      setDeletePasskeyTarget(null);
      setDeletePasskeyPwd("");
      setStatusMsg("Đã xóa Passkey");
      await load();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Không xóa được Passkey");
    }
  };

  const handleCreateToken = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    try {
      const res = await createApiToken({
        name: tokenName.trim() || (tokenKind === "worker" ? "Windows RX 6600" : "MCP Agent"),
        kind: tokenKind,
      });
      setCreatedRawToken(res.raw_token);
      setTokenName("");
      setStatusMsg("Đã tạo khóa truy cập");
      await load();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Không tạo được khóa truy cập");
    }
  };

  const handleRevokeToken = async (id: string) => {
    setErrorMsg("");
    try {
      await revokeApiToken(id);
      setStatusMsg("Đã thu hồi khóa truy cập");
      await load();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Thu hồi thất bại");
    }
  };

  if (loading && !profile) {
    return <p className="m-0 text-xs text-muted-foreground">Đang tải...</p>;
  }

  const showPasswordCard = mandatoryReason !== "SETUP_2FA_REQUIRED";
  const showMfaCards = mandatoryReason !== "CHANGE_PASSWORD_REQUIRED";
  const showTokenCard = !mandatoryReason;

  return (
    <div className="space-y-2.5">
      {mandatoryReason ? (
        <p
          role="alert"
          className="m-0 rounded-[7px] border border-warning/40 bg-warning-soft px-3 py-2 text-xs font-medium text-warning-fg"
        >
          {mandatoryReason === "CHANGE_PASSWORD_REQUIRED"
            ? "Cần đổi mật khẩu"
            : "Cần bật 2FA hoặc Passkey"}
        </p>
      ) : null}

      {errorMsg ? (
        <p
          role="alert"
          className="m-0 rounded-[7px] border border-destructive/40 bg-destructive-soft px-3 py-2 text-xs font-medium text-destructive-fg"
        >
          {errorMsg}
        </p>
      ) : null}

      {statusMsg ? (
        <p
          role="status"
          className="m-0 rounded-[7px] border border-success/40 bg-success-soft px-3 py-2 text-xs font-medium text-success-fg"
        >
          {statusMsg}
        </p>
      ) : null}

      {recoveryCodes ? (
        <AppCard
          title="Mã khôi phục 2FA"
          actions={
            <>
              <AppButton
                size="sm"
                iconLeft={
                  copiedKey === "recovery" ? (
                    <Check className="size-3.5" />
                  ) : (
                    <Copy className="size-3.5" />
                  )
                }
                onClick={() => void notifyCopy("recovery", recoveryCodes.join("\n"))}
              >
                Chép mã
              </AppButton>
              <AppButton
                size="sm"
                iconLeft={<Download className="size-3.5" />}
                onClick={() => downloadRecoveryTxt(recoveryCodes)}
              >
                Tải tệp
              </AppButton>
            </>
          }
        >
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-1.5 font-mono text-xs tabular-nums sm:grid-cols-4">
              {recoveryCodes.map((code) => (
                <div
                  key={code}
                  className="rounded-[6px] border border-border bg-muted px-2 py-1 text-center"
                >
                  {code}
                </div>
              ))}
            </div>
            {pendingContinueAfter2fa ? (
              <AppButton
                variant="primary"
                size="sm"
                onClick={() => {
                  setPendingContinueAfter2fa(false);
                  onSecurityUpdated?.();
                }}
              >
                Đã lưu mã khôi phục, vào Studio
              </AppButton>
            ) : null}
          </div>
        </AppCard>
      ) : null}

      {/* Change Password */}
      {showPasswordCard ? (
        <AppCard title="Mật khẩu" actions={<KeyRound className="size-3.5 text-muted-foreground" />}>
          <form onSubmit={handlePasswordChange} className="space-y-2.5">
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
              <AppInput
                type="password"
                label="Mật khẩu hiện tại"
                required
                autoComplete="current-password"
                revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                value={curPwd}
                onChange={setCurPwd}
                placeholder="Nhập mật khẩu cũ"
              />
              <AppInput
                type="password"
                label="Mật khẩu mới"
                required
                autoComplete="new-password"
                revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                value={newPwd}
                onChange={setNewPwd}
                placeholder="Tối thiểu 8 ký tự"
              />
              <AppInput
                type="password"
                label="Xác nhận mật khẩu"
                required
                autoComplete="new-password"
                revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                value={confirmPwd}
                onChange={setConfirmPwd}
                placeholder="Nhập lại mật khẩu"
              />
            </div>
            <AppButton type="submit" variant="primary" size="sm">
              Lưu mật khẩu mới
            </AppButton>
          </form>
        </AppCard>
      ) : null}

      {/* TOTP 2FA */}
      {showMfaCards ? (
        <>
          <AppCard
            title="2FA TOTP"
            actions={
              <AppBadge
                size="sm"
                variant={profile?.subject.totpEnabled ? "success" : "neutral"}
                iconLeft={<ShieldCheck className="size-3" />}
                label={profile?.subject.totpEnabled ? "Đã bật" : "Chưa bật"}
              />
            }
          >
            {!profile?.mfa_service_configured ? (
              <p className="m-0 text-xs text-muted-foreground">Chưa cấu hình MFA_SERVICE_URL</p>
            ) : profile.subject.totpEnabled ? (
              <div className="space-y-2.5">
                <p className="m-0 text-xs text-muted-foreground tabular-nums">
                  Còn {profile.subject.recoveryCodesRemaining} mã khôi phục
                </p>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <AppInput
                    type="password"
                    label="Mật khẩu hiện tại"
                    revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                    value={manageTotpPwd}
                    onChange={setManageTotpPwd}
                    placeholder="Nhập mật khẩu"
                  />
                  <AppInput
                    label="Mã TOTP hiện tại"
                    value={manageTotpCode}
                    onChange={setManageTotpCode}
                    placeholder="123456"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  <AppButton size="sm" onClick={() => void handleRegenerateCodes()}>
                    Tạo lại mã khôi phục
                  </AppButton>
                  <AppButton size="sm" variant="danger" onClick={() => void handleDisableTotp()}>
                    Tắt 2FA
                  </AppButton>
                </div>
              </div>
            ) : setupData ? (
              <form
                onSubmit={handleEnableTotp}
                className="flex flex-col items-start gap-3 sm:flex-row"
              >
                <img
                  src={setupData.qrDataUrl}
                  alt="Mã QR TOTP 2FA"
                  className="size-40 shrink-0 rounded-[7px] bg-white p-1.5 outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
                />
                <div className="min-w-0 flex-1 space-y-2.5">
                  <div className="flex items-center gap-2">
                    <code className="break-all rounded-[6px] border border-border bg-muted px-2.5 py-1.5 font-mono text-xs">
                      {setupData.manualKey}
                    </code>
                    <AppButton
                      size="sm"
                      aria-label="Chép khóa"
                      iconLeft={
                        copiedKey === "manualKey" ? (
                          <Check className="size-3.5" />
                        ) : (
                          <Copy className="size-3.5" />
                        )
                      }
                      onClick={() => void notifyCopy("manualKey", setupData.manualKey)}
                    />
                  </div>
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="w-40">
                      <AppInput
                        label="Mã 6 số"
                        required
                        value={totpVerifyCode}
                        onChange={setTotpVerifyCode}
                        placeholder="123456"
                      />
                    </div>
                    <AppButton type="submit" variant="primary">
                      Kích hoạt 2FA
                    </AppButton>
                  </div>
                </div>
              </form>
            ) : (
              <form onSubmit={handleStartTotpSetup} className="flex flex-wrap items-end gap-2">
                <div className="min-w-[220px] flex-1">
                  <AppInput
                    type="password"
                    label="Mật khẩu xác nhận"
                    required
                    revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                    value={totpPwd}
                    onChange={setTotpPwd}
                    placeholder="Nhập mật khẩu hiện tại"
                  />
                </div>
                <AppButton type="submit" variant="primary">
                  Thiết lập 2FA
                </AppButton>
              </form>
            )}
          </AppCard>

          {/* Passkeys */}
          <AppCard
            title="Passkey"
            actions={<Fingerprint className="size-3.5 text-muted-foreground" />}
          >
            <div className="space-y-2.5">
              {profile?.subject.passkeys?.length ? (
                <div className="divide-y divide-border rounded-[7px] border border-border">
                  {profile.subject.passkeys.map((pk) => (
                    <div
                      key={pk.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                    >
                      {editingPasskeyId === pk.id ? (
                        <div className="flex flex-1 items-center gap-2">
                          <AppInput value={editingPasskeyName} onChange={setEditingPasskeyName} />
                          <AppButton
                            size="sm"
                            variant="primary"
                            onClick={() => void handleRenamePasskey(pk.id)}
                          >
                            Lưu
                          </AppButton>
                        </div>
                      ) : (
                        <div>
                          <div className="text-[13px] font-medium text-foreground">{pk.name}</div>
                          <div className="text-xs text-muted-foreground tabular-nums">
                            {pk.deviceType || "Passkey"}
                            {pk.lastUsedAt
                              ? ` · Dùng ${formatDateTime(pk.lastUsedAt)}`
                              : pk.createdAt
                                ? ` · Tạo ${formatDateTime(pk.createdAt)}`
                                : ""}
                          </div>
                        </div>
                      )}

                      <div className="flex items-center gap-1.5">
                        <AppButton
                          size="sm"
                          onClick={() => {
                            setEditingPasskeyId(pk.id);
                            setEditingPasskeyName(pk.name);
                          }}
                        >
                          Đổi tên
                        </AppButton>
                        <AppButton
                          size="sm"
                          variant="ghost"
                          aria-label="Xóa Passkey"
                          iconLeft={<Trash2 className="size-3.5 text-destructive-fg" />}
                          onClick={() => setDeletePasskeyTarget(pk.id)}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              ) : !(isWebAuthnSupported() && profile?.mfa_service_configured) ? (
                <p className="m-0 text-xs text-muted-foreground">Chưa cấu hình MFA</p>
              ) : null}

              {deletePasskeyTarget ? (
                <div className="flex flex-wrap items-end gap-2 rounded-[8px] border border-destructive/40 bg-destructive-soft p-3">
                  <div className="min-w-[200px] flex-1">
                    <AppInput
                      type="password"
                      label="Mật khẩu xác nhận xóa"
                      value={deletePasskeyPwd}
                      onChange={setDeletePasskeyPwd}
                      placeholder="Nhập mật khẩu"
                    />
                  </div>
                  <AppButton
                    size="sm"
                    variant="danger"
                    onClick={() => void handleDeletePasskey(deletePasskeyTarget)}
                  >
                    Xóa ngay
                  </AppButton>
                  <AppButton size="sm" variant="ghost" onClick={() => setDeletePasskeyTarget(null)}>
                    {VI.cancelBtn}
                  </AppButton>
                </div>
              ) : null}

              {isWebAuthnSupported() && profile?.mfa_service_configured ? (
                <form
                  onSubmit={handleAddPasskey}
                  className="grid grid-cols-1 items-end gap-2 sm:grid-cols-3"
                >
                  <AppInput
                    label="Tên thiết bị"
                    value={passkeyName}
                    onChange={setPasskeyName}
                    placeholder="Thiết bị này"
                  />
                  <AppInput
                    type="password"
                    label="Mật khẩu hiện tại"
                    required
                    revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                    value={passkeyPwd}
                    onChange={setPasskeyPwd}
                    placeholder="Nhập mật khẩu"
                  />
                  <AppButton type="submit" iconLeft={<Plus className="size-3.5" />}>
                    Thêm Passkey
                  </AppButton>
                </form>
              ) : null}
            </div>
          </AppCard>
        </>
      ) : null}

      {/* API Tokens (MCP & Windows Worker) */}
      {showTokenCard ? (
        <AppCard title="Token API">
          <div className="space-y-2.5">
            {createdRawToken ? (
              <div className="space-y-1.5 rounded-[7px] border border-success/40 bg-success-soft p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-success-fg">Token mới</span>
                  <AppButton
                    size="sm"
                    iconLeft={
                      copiedKey === "rawToken" ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )
                    }
                    onClick={() => void notifyCopy("rawToken", createdRawToken)}
                  >
                    Chép khóa
                  </AppButton>
                </div>
                <code className="block break-all font-mono text-xs select-all">
                  {createdRawToken}
                </code>
              </div>
            ) : null}

            <form
              onSubmit={handleCreateToken}
              className="grid grid-cols-1 items-end gap-2 sm:grid-cols-3"
            >
              <AppInput
                label="Tên kết nối"
                value={tokenName}
                onChange={setTokenName}
                placeholder="Ví dụ: Claude"
              />
              <AppDropdown
                label="Loại khóa"
                searchable={false}
                options={TOKEN_KIND_OPTIONS}
                value={tokenKind}
                onChange={(next) => {
                  if (next) setTokenKind(next);
                }}
              />
              <AppButton type="submit" variant="primary" iconLeft={<Plus className="size-3.5" />}>
                Tạo khóa
              </AppButton>
            </form>

            {profile?.tokens?.length ? (
              <div className="divide-y divide-border rounded-[7px] border border-border">
                {profile.tokens.map((tok) => (
                  <div
                    key={tok.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-medium text-foreground">{tok.name}</span>
                      <AppBadge size="sm" variant="neutral" label={tok.kind} />
                      <span className="font-mono text-muted-foreground">{tok.prefix}...</span>
                      <span className="text-muted-foreground tabular-nums">
                        {tok.last_used_at
                          ? `Dùng ${formatDateTime(tok.last_used_at)}`
                          : `Tạo ${formatDateTime(tok.created_at)}`}
                      </span>
                    </div>
                    <AppButton
                      size="sm"
                      variant="outline"
                      onClick={() => void handleRevokeToken(tok.id)}
                    >
                      Thu hồi
                    </AppButton>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </AppCard>
      ) : null}
    </div>
  );
}

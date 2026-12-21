import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  FlaskConical,
  KeyRound,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { AppBadge, type AppBadgeVariant } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { AppTextarea } from "../../components/ui/AppTextarea";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  addMuse2ApiAccount,
  checkMuse2ApiUpdate,
  deleteMuse2ApiAccount,
  fetchMuse2ApiStatus,
  type Muse2ApiStatusResponse,
  patchMuse2ApiConfig,
  renewMuse2ApiAccount,
  selectMuse2ApiAccount,
  testMuse2ApiAccount,
} from "../../shared/api";
import { formatDateTime } from "../../shared/dateTime";
import { toast } from "../../shared/toastStore";

interface ModulesSettingsFormProps {
  serverKey?: string;
  onSaved?: () => void;
}

function stateBadgeProps(state: string): { label: string; variant: AppBadgeVariant } {
  if (state === "running") return { label: "Đang chạy", variant: "success" };
  if (state === "awaiting_account") return { label: "Chờ tài khoản", variant: "warning" };
  if (state === "missing_chromium") return { label: "Thiếu Chromium", variant: "warning" };
  if (state === "not_installed") return { label: "Chưa tải mã", variant: "neutral" };
  if (state === "disabled") return { label: "Đang tắt", variant: "neutral" };
  if (state === "degraded") return { label: "Lỗi khởi động", variant: "danger" };
  return { label: "Đang bật", variant: "default" };
}

export function buildMuse2ApiUpdatePrompt(status: Muse2ApiStatusResponse): string {
  const currentSha =
    (status.installed_commit || status.pinned_commit || "").slice(0, 7) || "mặc định";
  const targetSha = status.latest_commit.trim();
  const targetShort = targetSha.slice(0, 7) || status.latest_tag || "mới nhất";
  const msgPart = status.latest_commit_message ? ` (${status.latest_commit_message})` : "";
  const shaArg = targetSha ? `, target_sha: "${targetSha}"` : "";
  return [
    `Hãy cập nhật module muse2api của MoneyPrinterProMaxPlus từ ${currentSha} lên ${targetShort}${msgPart} qua MCP tool studio_manage_module:`,
    `1. Gọi studio_manage_module({ action: "status" }) để kiểm tra trạng thái hiện tại.`,
    `2. Gọi studio_manage_module({ action: "update"${shaArg} }) để tải bản mới, kiểm tra /healthz và tự rollback nếu lỗi khởi động.`,
    `3. Gọi lại studio_manage_module({ action: "status" }) xác nhận installed_commit đã lên ${targetShort} và báo kết quả.`,
  ].join("\n");
}

export function ModulesSettingsForm({ serverKey = "local", onSaved }: ModulesSettingsFormProps) {
  const [labelInput, setLabelInput] = useState("");
  const [cookiesInput, setCookiesInput] = useState("");
  const [activateOverride, setActivateOverride] = useState<boolean | null>(null);
  const [toggling, setToggling] = useState(false);
  const [checking, setChecking] = useState(false);
  const [copiedUpdatePrompt, setCopiedUpdatePrompt] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [busyAction, setBusyAction] = useState<{
    id: string;
    kind: "select" | "test" | "renew" | "delete";
  } | null>(null);

  const statusQuery = useQuery({
    queryKey: ["studio-module-muse2api", serverKey],
    queryFn: fetchMuse2ApiStatus,
  });

  const status = statusQuery.data;
  const defaultActivate = !status?.active_account_id || Boolean(status?.quota_exhausted);
  const activateInput = activateOverride ?? defaultActivate;
  const stateMeta = stateBadgeProps(status?.state ?? (status?.enabled ? "starting" : "disabled"));

  async function handleToggle(nextEnabled: boolean) {
    setToggling(true);
    try {
      await patchMuse2ApiConfig({ enabled: nextEnabled });
      await statusQuery.refetch();
      onSaved?.();
      toast.success(nextEnabled ? "Đã bật module muse2api" : "Đã tắt module muse2api");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi trạng thái module");
    } finally {
      setToggling(false);
    }
  }

  async function handleCheckUpdate() {
    setChecking(true);
    try {
      const next = await checkMuse2ApiUpdate();
      await statusQuery.refetch();
      onSaved?.();
      if (next.update_available) {
        toast.info("Phát hiện bản cập nhật muse2api mới");
      } else {
        toast.success("Đang ở bản muse2api mới nhất");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kiểm tra cập nhật thất bại");
    } finally {
      setChecking(false);
    }
  }

  async function handleCopyUpdatePrompt() {
    if (!status) return;
    try {
      await navigator.clipboard.writeText(buildMuse2ApiUpdatePrompt(status));
      setCopiedUpdatePrompt(true);
      window.setTimeout(() => setCopiedUpdatePrompt(false), 1_500);
      toast.success("Đã chép prompt cập nhật muse2api");
    } catch {
      toast.error("Không thể sao chép vào clipboard");
    }
  }

  async function handleAddAccount(event: FormEvent) {
    event.preventDefault();
    if (!cookiesInput.trim()) {
      toast.error("Vui lòng dán cookie phiên muse.ai");
      return;
    }
    setAddingAccount(true);
    try {
      const res = await addMuse2ApiAccount({
        label: labelInput.trim(),
        cookies: cookiesInput.trim(),
        activate: activateInput,
      });
      setLabelInput("");
      setCookiesInput("");
      setActivateOverride(null);
      await statusQuery.refetch();
      onSaved?.();
      if (!res.account.has_required_cookies) {
        toast.info(`Đã lưu nhưng thiếu: ${res.account.missing_cookies.join(", ")}`);
      } else {
        toast.success(
          res.account.is_active
            ? "Đã thêm và kích hoạt tài khoản muse.ai"
            : "Đã lưu tài khoản dự phòng muse.ai",
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể thêm tài khoản muse.ai");
    } finally {
      setAddingAccount(false);
    }
  }

  async function handleSelect(accountId: string) {
    setBusyAction({ id: accountId, kind: "select" });
    try {
      const res = await selectMuse2ApiAccount(accountId);
      setActivateOverride(null);
      await statusQuery.refetch();
      onSaved?.();
      toast.success(`Đang dùng ${res.account.label || res.account.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể chuyển tài khoản muse.ai");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTest(accountId: string) {
    setBusyAction({ id: accountId, kind: "test" });
    try {
      const res = await testMuse2ApiAccount(accountId);
      await statusQuery.refetch();
      onSaved?.();
      if (!res.ok) {
        toast.error(res.message);
      } else if ((res.quota?.used_pct ?? 0) >= 100) {
        toast.info(res.message);
      } else {
        toast.success(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể kiểm tra tài khoản muse.ai");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRenew(accountId: string) {
    setBusyAction({ id: accountId, kind: "renew" });
    try {
      await renewMuse2ApiAccount(accountId);
      await statusQuery.refetch();
      onSaved?.();
      toast.success("Đã làm mới phiên tài khoản");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể làm mới phiên");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDelete(accountId: string) {
    setBusyAction({ id: accountId, kind: "delete" });
    try {
      await deleteMuse2ApiAccount(accountId);
      await statusQuery.refetch();
      onSaved?.();
      toast.success("Đã xóa tài khoản muse.ai");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa tài khoản");
    } finally {
      setBusyAction(null);
    }
  }

  const installedCommitShort = (status?.installed_commit || status?.pinned_commit || "").slice(
    0,
    7,
  );
  const latestCommitShort = (status?.latest_commit || "").slice(0, 7);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="m-0 text-section font-semibold tracking-[-0.01em] text-foreground">
            Module mở rộng
          </h2>
          <AppBadge size="sm" variant={stateMeta.variant} label={stateMeta.label} />
          {status?.quota_exhausted && <AppBadge size="sm" variant="danger" label="Hết quota" />}
          {status?.update_available && <AppBadge size="sm" variant="warning" label="Có bản mới" />}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <AppButton
            size="sm"
            variant="outline"
            loading={checking}
            iconLeft={<RefreshCw className="size-3.5" />}
            onClick={() => void handleCheckUpdate()}
          >
            Kiểm tra mới
          </AppButton>
          <div className="flex items-center gap-2 pl-1 text-xs">
            <span className="font-medium text-muted-foreground">Bật module</span>
            <AppToggle
              aria-label="Bật module muse2api"
              checked={status?.enabled ?? true}
              disabled={toggling || statusQuery.isLoading}
              onChange={(next) => void handleToggle(next)}
            />
          </div>
        </div>
      </header>

      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-3.5 sm:p-4">
        {status?.quota_exhausted && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-[10px] border border-destructive/40 bg-destructive-soft px-3.5 py-2.5 text-xs text-destructive-fg"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-semibold">
                Tài khoản {status.active_account_label || "muse.ai"} hết quota
              </div>
              <p className="m-0 mt-0.5 text-foreground/90">
                {status.quota_message || "Hạn mức muse.ai hiện đã hết."}{" "}
                {(status.standby_account_count ?? 0) > 0
                  ? `Chọn 1 trong ${status.standby_account_count} tài khoản dự phòng bên dưới.`
                  : "Thêm hoặc chọn tài khoản dự phòng bên dưới."}
              </p>
            </div>
          </div>
        )}

        {status?.update_available && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-[10px] border border-warning/40 bg-warning-soft px-3.5 py-2.5 text-xs text-warning-fg"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="font-semibold">
                  muse2api có bản mới ({latestCommitShort || status.latest_tag})
                </div>
                <p className="m-0 mt-0.5 text-foreground/90">
                  Hiện tại{" "}
                  {status.installed_commit
                    ? status.installed_commit.slice(0, 7)
                    : `pin ${installedCommitShort}`}{" "}
                  - {status.latest_commit_message || "Cập nhật từ upstream"}. Yêu cầu Agent cập nhật
                  qua MCP.
                </p>
              </div>
            </div>
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={
                copiedUpdatePrompt ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
              }
              onClick={() => void handleCopyUpdatePrompt()}
            >
              {copiedUpdatePrompt ? "Đã chép" : "Copy Prompt"}
            </AppButton>
          </div>
        )}

        {(status?.runtime_error || status?.last_check_error) && (
          <div className="rounded-[10px] border border-destructive/40 bg-destructive-soft px-3.5 py-2.5 text-xs text-destructive-fg">
            {status.runtime_error || status.last_check_error}
          </div>
        )}

        <AppCard
          title="muse2api · muse.ai"
          subtitle="Tự kiểm tra nguồn GitHub mỗi 24 giờ qua ETag"
          noPadding
        >
          <div className="divide-y divide-border text-xs">
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="text-muted-foreground">Phiên bản nguồn</span>
              <span className="font-mono text-foreground tabular-nums">
                {status?.source_installed
                  ? `${status.installed_version || "custom"} · ${installedCommitShort}`
                  : `Chờ kích hoạt (pin ${installedCommitShort})`}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="text-muted-foreground">Kiểm tra gần nhất</span>
              <span className="text-foreground tabular-nums">
                {status?.last_checked_at ? formatDateTime(status.last_checked_at) : "Chưa kiểm tra"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="text-muted-foreground">Trình duyệt Chromium</span>
              <AppBadge
                size="sm"
                variant={status?.chromium_available ? "success" : "warning"}
                label={status?.chromium_available ? "Sẵn sàng" : "Chưa cài"}
              />
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="text-muted-foreground">Cổng nội bộ</span>
              <span className="font-mono text-muted-foreground tabular-nums">
                127.0.0.1:{status?.port ?? 23264} · CDP {status?.cdp_port ?? 23265}
              </span>
            </div>
          </div>
        </AppCard>

        <AppCard
          title="Tài khoản muse.ai"
          subtitle="Chọn 1 tài khoản chính, các tài khoản khác dự phòng"
        >
          <div className="flex flex-col gap-3">
            {(status?.accounts ?? []).length > 0 && (
              <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border">
                {(status?.accounts ?? []).map((acc) => (
                  <div
                    key={acc.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate font-medium text-foreground">
                          {acc.label || acc.id}
                        </span>
                        <AppBadge
                          size="sm"
                          variant={acc.is_active ? "success" : "neutral"}
                          label={acc.is_active ? "Đang dùng" : "Dự phòng"}
                        />
                        {acc.quota_exhausted && (
                          <AppBadge size="sm" variant="danger" label="Hết quota" />
                        )}
                        {!acc.quota_exhausted && acc.status && acc.status !== "active" && (
                          <AppBadge
                            size="sm"
                            variant={acc.status === "cooling" ? "warning" : "danger"}
                            label={acc.status}
                          />
                        )}
                        {!acc.has_required_cookies && (
                          <AppBadge
                            size="sm"
                            variant="warning"
                            label={`Thiếu ${acc.missing_cookies.join(", ")}`}
                          />
                        )}
                      </div>
                      <span className="mt-0.5 block text-[11px] text-muted-foreground tabular-nums">
                        {acc.cookie_count} cookie
                        {acc.earliest_expiry ? ` · Hạn ${formatDateTime(acc.earliest_expiry)}` : ""}
                        {acc.quota?.used_pct != null
                          ? ` · Quota ${acc.quota.used_pct}%`
                          : acc.quota?.checked_at
                            ? " · Đã kiểm tra"
                            : ""}
                        {acc.quota?.plan ? ` (${acc.quota.plan})` : ""}
                        {acc.quota?.resets_at ? ` · Hồi ${acc.quota.resets_at}` : ""}
                      </span>
                      {acc.last_error && (
                        <span className="mt-0.5 block truncate text-[11px] text-destructive-fg">
                          {acc.last_error}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {!acc.is_active && (
                        <AppButton
                          size="sm"
                          variant="outline"
                          loading={busyAction?.id === acc.id && busyAction.kind === "select"}
                          disabled={busyAction !== null}
                          onClick={() => void handleSelect(acc.id)}
                        >
                          Chọn dùng
                        </AppButton>
                      )}
                      <AppButton
                        size="sm"
                        variant="ghost"
                        loading={busyAction?.id === acc.id && busyAction.kind === "test"}
                        disabled={busyAction !== null}
                        iconLeft={<FlaskConical className="size-3.5" />}
                        onClick={() => void handleTest(acc.id)}
                      >
                        Kiểm tra
                      </AppButton>
                      <AppButton
                        size="sm"
                        variant="ghost"
                        loading={busyAction?.id === acc.id && busyAction.kind === "renew"}
                        disabled={busyAction !== null}
                        iconLeft={<RefreshCw className="size-3.5" />}
                        onClick={() => void handleRenew(acc.id)}
                      >
                        Làm mới
                      </AppButton>
                      <AppButton
                        size="sm"
                        variant="ghost"
                        aria-label={`Xóa ${acc.label || acc.id}`}
                        loading={busyAction?.id === acc.id && busyAction.kind === "delete"}
                        disabled={busyAction !== null}
                        iconLeft={<Trash2 className="size-3.5 text-destructive-fg" />}
                        onClick={() => void handleDelete(acc.id)}
                      >
                        Xóa
                      </AppButton>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <form onSubmit={(e) => void handleAddAccount(e)} className="flex flex-col gap-2.5">
              <AppInput
                size="sm"
                label="Nhãn tài khoản"
                placeholder="muse-main"
                value={labelInput}
                onChange={setLabelInput}
              />
              <AppTextarea
                label="Cookie phiên"
                rows={3}
                placeholder="hatch_sess=...; hatch_native_auth_device=..."
                value={cookiesInput}
                onChange={setCookiesInput}
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <AppToggle
                    aria-label="Dùng ngay sau khi thêm"
                    checked={activateInput}
                    disabled={addingAccount}
                    onChange={(next) => setActivateOverride(next)}
                  />
                  <span>Dùng ngay sau khi thêm</span>
                </div>
                <AppButton
                  type="submit"
                  size="sm"
                  variant="primary"
                  loading={addingAccount}
                  iconLeft={<Plus className="size-3.5" />}
                >
                  Thêm tài khoản
                </AppButton>
              </div>
            </form>
          </div>
        </AppCard>
      </div>
    </div>
  );
}

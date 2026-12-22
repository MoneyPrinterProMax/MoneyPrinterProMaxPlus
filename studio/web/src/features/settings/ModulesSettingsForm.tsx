import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  FlaskConical,
  KeyRound,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { AppBadge, type AppBadgeVariant } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { AppTextarea } from "../../components/ui/AppTextarea";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  addMuse2ApiAccount,
  addWaveSpeedAccount,
  checkMuse2ApiUpdate,
  createMuse2ApiBridgePairing,
  deleteMuse2ApiAccount,
  deleteWaveSpeedAccount,
  downloadMuse2ApiExtensionZip,
  fetchMuse2ApiStatus,
  fetchWaveSpeedStatus,
  type Muse2ApiExecutionTarget,
  type Muse2ApiStatusResponse,
  patchMuse2ApiConfig,
  patchWaveSpeedConfig,
  renewMuse2ApiAccount,
  selectMuse2ApiAccount,
  selectWaveSpeedAccount,
  testMuse2ApiAccount,
  testWaveSpeedAccount,
  type WaveSpeedStatusResponse,
} from "../../shared/api";
import { formatDateTime } from "../../shared/dateTime";
import { VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";

export type ModuleTabId = "wavespeed" | "muse2api";

interface ModulesSettingsFormProps {
  serverKey?: string;
  defaultModule?: ModuleTabId;
  onSaved?: () => void;
}

interface WaveSpeedDraft {
  i2v_model: string;
  t2v_model: string;
  default_duration_mode: "auto" | "5" | "8";
  max_concurrency: number;
}

const SELECT_CLS =
  "ui-transition h-[var(--ctrl-md-h)] w-full rounded-ctrl border border-input bg-input-bg px-2.5 text-field text-foreground hover:border-input-hover focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none";

function museStateBadge(state: string): { label: string; variant: AppBadgeVariant } {
  if (state === "running") return { label: "Đang chạy", variant: "success" };
  if (state === "awaiting_worker") return { label: "Chờ Worker", variant: "warning" };
  if (state === "awaiting_account") return { label: "Chờ tài khoản", variant: "warning" };
  if (state === "missing_chromium") return { label: "Thiếu Chromium", variant: "warning" };
  if (state === "not_installed") return { label: "Chưa tải mã", variant: "neutral" };
  if (state === "disabled") return { label: "Đang tắt", variant: "neutral" };
  if (state === "degraded") return { label: "Lỗi khởi động", variant: "danger" };
  return { label: "Đang bật", variant: "default" };
}

function waveSpeedStateBadge(state: string): { label: string; variant: AppBadgeVariant } {
  if (state === "ready") return { label: "Sẵn sàng", variant: "success" };
  if (state === "awaiting_key") return { label: "Chờ khóa", variant: "warning" };
  if (state === "credit_exhausted") return { label: "Hết số dư", variant: "danger" };
  if (state === "disabled") return { label: "Đang tắt", variant: "neutral" };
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

function makeWsDraft(status?: WaveSpeedStatusResponse): WaveSpeedDraft {
  return {
    i2v_model: status?.i2v_model || "wavespeed-ai/wan-2.2/i2v-5b-720p",
    t2v_model: status?.t2v_model || "alibaba/wan-3.0/text-to-video",
    default_duration_mode: status?.default_duration_mode || "auto",
    max_concurrency: status?.max_concurrency || 2,
  };
}

export function ModulesSettingsForm({
  serverKey = "local",
  defaultModule,
  onSaved,
}: ModulesSettingsFormProps) {
  const [selectedOverride, setSelectedOverride] = useState<ModuleTabId | null>(null);

  // WaveSpeed states
  const [wsDraft, setWsDraft] = useState<WaveSpeedDraft>(() => makeWsDraft());
  const [wsSaving, setWsSaving] = useState(false);
  const [wsToggling, setWsToggling] = useState(false);
  const [wsLabelInput, setWsLabelInput] = useState("");
  const [wsKeyInput, setWsKeyInput] = useState("");
  const [wsActivateOverride, setWsActivateOverride] = useState<boolean | null>(null);
  const [wsAddingKey, setWsAddingKey] = useState(false);
  const [wsBusyAction, setWsBusyAction] = useState<{
    id: string;
    kind: "select" | "test" | "delete";
  } | null>(null);

  // muse2api states
  const [labelInput, setLabelInput] = useState("");
  const [cookiesInput, setCookiesInput] = useState("");
  const [activateOverride, setActivateOverride] = useState<boolean | null>(null);
  const [toggling, setToggling] = useState(false);
  const [savingTarget, setSavingTarget] = useState(false);
  const [downloadingExtension, setDownloadingExtension] = useState(false);
  const [pairingBridge, setPairingBridge] = useState(false);
  const [copiedPairingCode, setCopiedPairingCode] = useState(false);
  const [checking, setChecking] = useState(false);
  const [copiedUpdatePrompt, setCopiedUpdatePrompt] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [busyAction, setBusyAction] = useState<{
    id: string;
    kind: "select" | "test" | "renew" | "delete";
  } | null>(null);

  const wsQuery = useQuery({
    queryKey: ["studio-module-wavespeed", serverKey],
    queryFn: fetchWaveSpeedStatus,
  });
  const museQuery = useQuery({
    queryKey: ["studio-module-muse2api", serverKey],
    queryFn: fetchMuse2ApiStatus,
  });

  const wsStatus = wsQuery.data;
  const museStatus = museQuery.data;

  useEffect(() => {
    if (wsStatus) {
      setWsDraft(makeWsDraft(wsStatus));
    }
  }, [wsStatus]);

  const activeModule: ModuleTabId =
    selectedOverride ??
    defaultModule ??
    ((wsQuery.isError && museStatus?.update_available) || museStatus?.quota_exhausted
      ? "muse2api"
      : "wavespeed");

  const wsSaved = useMemo(() => makeWsDraft(wsStatus), [wsStatus]);
  const wsDirty =
    Boolean(wsStatus) &&
    (wsDraft.i2v_model.trim() !== wsSaved.i2v_model ||
      wsDraft.t2v_model.trim() !== wsSaved.t2v_model ||
      wsDraft.default_duration_mode !== wsSaved.default_duration_mode ||
      wsDraft.max_concurrency !== wsSaved.max_concurrency);

  const wsDefaultActivate = !wsStatus?.active_account_id || Boolean(wsStatus?.credit_exhausted);
  const wsActivateInput = wsActivateOverride ?? wsDefaultActivate;

  const museDefaultActivate =
    !museStatus?.active_account_id || Boolean(museStatus?.quota_exhausted);
  const museActivateInput = activateOverride ?? museDefaultActivate;

  const wsMeta = waveSpeedStateBadge(
    wsStatus?.state ?? (wsStatus?.enabled === false ? "disabled" : "awaiting_key"),
  );
  const museMeta = museStateBadge(
    museStatus?.state ?? (museStatus?.enabled === false ? "disabled" : "starting"),
  );

  const enabledCount = Number(wsStatus?.enabled ?? true) + Number(museStatus?.enabled ?? true);

  // --- WaveSpeed handlers ---

  async function handleWsSave() {
    setWsSaving(true);
    try {
      await patchWaveSpeedConfig({
        i2v_model: wsDraft.i2v_model.trim(),
        t2v_model: wsDraft.t2v_model.trim(),
        default_duration_mode: wsDraft.default_duration_mode,
        max_concurrency: wsDraft.max_concurrency,
      });
      await wsQuery.refetch();
      onSaved?.();
      toast.success("Đã lưu cấu hình WaveSpeed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình WaveSpeed thất bại");
    } finally {
      setWsSaving(false);
    }
  }

  async function handleWsToggle(nextEnabled: boolean) {
    setWsToggling(true);
    try {
      await patchWaveSpeedConfig({ enabled: nextEnabled });
      await wsQuery.refetch();
      onSaved?.();
      toast.success(nextEnabled ? "Đã bật module WaveSpeed" : "Đã tắt module WaveSpeed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi trạng thái WaveSpeed");
    } finally {
      setWsToggling(false);
    }
  }

  async function handleWsAddAccount(event: FormEvent) {
    event.preventDefault();
    const cleanKey = wsKeyInput.trim();
    if (cleanKey.length < 8) {
      toast.error("Khóa API cần tối thiểu 8 ký tự");
      return;
    }
    setWsAddingKey(true);
    try {
      const res = await addWaveSpeedAccount({
        label: wsLabelInput.trim(),
        api_key: cleanKey,
        activate: wsActivateInput,
      });
      setWsLabelInput("");
      setWsKeyInput("");
      setWsActivateOverride(null);
      await wsQuery.refetch();
      onSaved?.();
      toast.success(
        res.account.is_active
          ? `Đã thêm và kích hoạt ${res.account.label}`
          : `Đã lưu khóa dự phòng ${res.account.label}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể thêm khóa WaveSpeed");
    } finally {
      setWsAddingKey(false);
    }
  }

  async function handleWsSelect(accountId: string) {
    setWsBusyAction({ id: accountId, kind: "select" });
    try {
      const res = await selectWaveSpeedAccount(accountId);
      setWsActivateOverride(null);
      await wsQuery.refetch();
      onSaved?.();
      toast.success(`Đang dùng ${res.account?.label || accountId}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể chuyển khóa WaveSpeed");
    } finally {
      setWsBusyAction(null);
    }
  }

  async function handleWsTest(accountId: string) {
    setWsBusyAction({ id: accountId, kind: "test" });
    try {
      const res = await testWaveSpeedAccount(accountId);
      await wsQuery.refetch();
      onSaved?.();
      if (!res.ok) {
        toast.error(res.message);
      } else if (res.balance_usd !== null && res.balance_usd <= 0) {
        toast.info(res.message);
      } else {
        toast.success(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kiểm tra số dư WaveSpeed thất bại");
    } finally {
      setWsBusyAction(null);
    }
  }

  async function handleWsDelete(accountId: string) {
    setWsBusyAction({ id: accountId, kind: "delete" });
    try {
      await deleteWaveSpeedAccount(accountId);
      await wsQuery.refetch();
      onSaved?.();
      toast.success("Đã xóa khóa WaveSpeed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa khóa WaveSpeed");
    } finally {
      setWsBusyAction(null);
    }
  }

  // --- muse2api handlers ---

  async function handleMuseToggle(nextEnabled: boolean) {
    setToggling(true);
    try {
      await patchMuse2ApiConfig({ enabled: nextEnabled });
      await museQuery.refetch();
      onSaved?.();
      toast.success(nextEnabled ? "Đã bật module muse2api" : "Đã tắt module muse2api");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi trạng thái module");
    } finally {
      setToggling(false);
    }
  }

  async function handleMuseTargetChange(nextTarget: Muse2ApiExecutionTarget) {
    setSavingTarget(true);
    try {
      await patchMuse2ApiConfig({ execution_target: nextTarget });
      await museQuery.refetch();
      onSaved?.();
      toast.success(
        nextTarget === "worker"
          ? "Đã chuyển muse2api sang Extension / Worker"
          : "Đã chuyển về máy chủ",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi nơi chạy module");
    } finally {
      setSavingTarget(false);
    }
  }

  async function handleDownloadExtensionZip() {
    setDownloadingExtension(true);
    try {
      await downloadMuse2ApiExtensionZip();
      toast.success("Đã tải mppmp-muse-bridge.zip");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tải Extension");
    } finally {
      setDownloadingExtension(false);
    }
  }

  async function handleCopyBridgePairing() {
    setPairingBridge(true);
    try {
      const res = await createMuse2ApiBridgePairing();
      await navigator.clipboard.writeText(res.pairing_code);
      setCopiedPairingCode(true);
      window.setTimeout(() => setCopiedPairingCode(false), 1_500);
      await museQuery.refetch();
      onSaved?.();
      toast.success("Đã tạo và chép mã kết nối Extension");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo mã kết nối");
    } finally {
      setPairingBridge(false);
    }
  }

  async function handleCheckUpdate() {
    setChecking(true);
    try {
      const next = await checkMuse2ApiUpdate();
      await museQuery.refetch();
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
    if (!museStatus) return;
    try {
      await navigator.clipboard.writeText(buildMuse2ApiUpdatePrompt(museStatus));
      setCopiedUpdatePrompt(true);
      window.setTimeout(() => setCopiedUpdatePrompt(false), 1_500);
      toast.success("Đã chép prompt cập nhật muse2api");
    } catch {
      toast.error("Không thể sao chép vào clipboard");
    }
  }

  async function handleAddMuseAccount(event: FormEvent) {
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
        activate: museActivateInput,
      });
      setLabelInput("");
      setCookiesInput("");
      setActivateOverride(null);
      await museQuery.refetch();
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

  async function handleSelectMuse(accountId: string) {
    setBusyAction({ id: accountId, kind: "select" });
    try {
      const res = await selectMuse2ApiAccount(accountId);
      setActivateOverride(null);
      await museQuery.refetch();
      onSaved?.();
      toast.success(`Đang dùng ${res.account.label || res.account.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể chuyển tài khoản muse.ai");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTestMuse(accountId: string) {
    setBusyAction({ id: accountId, kind: "test" });
    try {
      const res = await testMuse2ApiAccount(accountId);
      await museQuery.refetch();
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

  async function handleRenewMuse(accountId: string) {
    setBusyAction({ id: accountId, kind: "renew" });
    try {
      await renewMuse2ApiAccount(accountId);
      await museQuery.refetch();
      onSaved?.();
      toast.success("Đã làm mới phiên tài khoản");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể làm mới phiên");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDeleteMuse(accountId: string) {
    setBusyAction({ id: accountId, kind: "delete" });
    try {
      await deleteMuse2ApiAccount(accountId);
      await museQuery.refetch();
      onSaved?.();
      toast.success("Đã xóa tài khoản muse.ai");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa tài khoản");
    } finally {
      setBusyAction(null);
    }
  }

  const installedCommitShort = (
    museStatus?.installed_commit ||
    museStatus?.pinned_commit ||
    ""
  ).slice(0, 7);
  const latestCommitShort = (museStatus?.latest_commit || "").slice(0, 7);

  const selectedI2vPreset = (wsStatus?.i2v_presets ?? []).find(
    (p) => p.id === wsDraft.i2v_model.trim(),
  );
  const selectedT2vPreset = (wsStatus?.t2v_presets ?? []).find(
    (p) => p.id === wsDraft.t2v_model.trim(),
  );
  const wsActivePresetHint =
    selectedI2vPreset?.price_hint ??
    (wsDraft.i2v_model.includes("i2v-5b") ? "$0.05 / clip 5s" : "Tính phí theo giây chạy thực tế");

  const isExtensionWorker =
    (museStatus?.worker_id || "").startsWith("ext_") ||
    (museStatus?.installed_version || "").endsWith("-ext");
  const showLocalOption =
    museStatus?.local_chromium_available !== false ||
    (museStatus?.execution_target ?? "local") === "local";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="m-0 text-section font-semibold tracking-[-0.01em] text-foreground">
            Module mở rộng
          </h2>
          <AppBadge
            size="sm"
            variant={enabledCount > 0 ? "success" : "neutral"}
            label={`${enabledCount}/2 đang bật`}
          />
          {activeModule === "wavespeed" && wsDirty && (
            <AppBadge size="sm" variant="warning" label="Chưa lưu" />
          )}
          {activeModule === "muse2api" && museStatus?.quota_exhausted && (
            <AppBadge size="sm" variant="danger" label="Hết quota" />
          )}
          {activeModule === "muse2api" && museStatus?.update_available && (
            <AppBadge size="sm" variant="warning" label="Có bản mới" />
          )}
        </div>

        {activeModule === "wavespeed" ? (
          <div className="flex flex-wrap items-center gap-2">
            {wsDirty && (
              <AppButton
                size="sm"
                variant="ghost"
                iconLeft={<RotateCcw className="size-3.5" />}
                onClick={() => setWsDraft(wsSaved)}
              >
                Hoàn tác
              </AppButton>
            )}
            <AppButton
              size="sm"
              variant="ghost"
              href="https://wavespeed.ai/accesskey"
              target="_blank"
              rel="noopener noreferrer"
              iconRight={<ExternalLink className="size-3.5" />}
            >
              Lấy khóa API
            </AppButton>
            <AppButton
              size="sm"
              variant="primary"
              disabled={!wsDirty}
              loading={wsSaving}
              iconLeft={<Save className="size-3.5" />}
              onClick={() => void handleWsSave()}
            >
              {VI.saveSettingsBtn}
            </AppButton>
            <div className="flex items-center gap-2 pl-1 text-xs">
              <span className="font-medium text-muted-foreground">Bật module</span>
              <AppToggle
                aria-label="Bật module WaveSpeed"
                checked={wsStatus?.enabled ?? true}
                disabled={wsToggling || wsQuery.isLoading}
                onChange={(next) => void handleWsToggle(next)}
              />
            </div>
          </div>
        ) : (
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
                checked={museStatus?.enabled ?? true}
                disabled={toggling || museQuery.isLoading}
                onChange={(next) => void handleMuseToggle(next)}
              />
            </div>
          </div>
        )}
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[248px_minmax(0,1fr)] md:overflow-hidden lg:grid-cols-[276px_minmax(0,1fr)]">
        {/* Left Module Selector Rail */}
        <aside className="flex flex-col gap-2 border-b border-border bg-card/40 p-3 md:min-h-0 md:border-r md:border-b-0">
          <div className="flex items-center justify-between gap-2 px-1">
            <h3 className="m-0 text-label font-semibold text-foreground">Danh sách module</h3>
            <span className="text-meta text-muted-foreground tabular-nums">2</span>
          </div>

          <div className="grid grid-cols-2 gap-1.5 md:flex md:flex-col md:gap-1">
            <button
              type="button"
              aria-pressed={activeModule === "wavespeed"}
              onClick={() => setSelectedOverride("wavespeed")}
              className={[
                "ui-transition flex w-full flex-col gap-1 rounded-[8px] border px-2.5 py-2 text-left",
                activeModule === "wavespeed"
                  ? "border-primary/40 bg-accent-soft text-accent-fg"
                  : "border-transparent bg-transparent text-foreground hover:bg-secondary",
              ].join(" ")}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={[
                      "size-1.5 shrink-0 rounded-full",
                      wsStatus?.ready ? "bg-emerald-500" : "bg-muted-foreground/40",
                    ].join(" ")}
                  />
                  <span className="truncate text-[13px] font-semibold">WaveSpeed AI</span>
                </span>
                <AppBadge size="sm" variant={wsMeta.variant} label={wsMeta.label} />
              </div>
              <span className="truncate text-[11px] text-muted-foreground tabular-nums">
                {wsStatus?.active_balance_usd != null
                  ? `$${wsStatus.active_balance_usd.toFixed(2)} USD · ${wsStatus.i2v_model.split("/").pop()}`
                  : wsStatus?.i2v_model
                    ? wsStatus.i2v_model.split("/").pop()
                    : "Video I2V · T2V"}
              </span>
            </button>

            <button
              type="button"
              aria-pressed={activeModule === "muse2api"}
              onClick={() => setSelectedOverride("muse2api")}
              className={[
                "ui-transition flex w-full flex-col gap-1 rounded-[8px] border px-2.5 py-2 text-left",
                activeModule === "muse2api"
                  ? "border-primary/40 bg-accent-soft text-accent-fg"
                  : "border-transparent bg-transparent text-foreground hover:bg-secondary",
              ].join(" ")}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={[
                      "size-1.5 shrink-0 rounded-full",
                      museStatus?.ready ? "bg-emerald-500" : "bg-muted-foreground/40",
                    ].join(" ")}
                  />
                  <span className="truncate text-[13px] font-semibold">muse2api</span>
                </span>
                <AppBadge size="sm" variant={museMeta.variant} label={museMeta.label} />
              </div>
              <span className="truncate text-[11px] text-muted-foreground tabular-nums">
                {museStatus?.quota_exhausted
                  ? "Hết quota"
                  : museStatus?.update_available
                    ? "Có bản mới"
                    : installedCommitShort
                      ? `muse.ai · ${installedCommitShort}`
                      : "muse.ai · Ảnh & Video"}
              </span>
            </button>
          </div>
        </aside>

        {/* Right Detail Workbench */}
        <div className="flex min-w-0 flex-col gap-3 p-3.5 sm:p-4 md:overflow-y-auto">
          {activeModule === "wavespeed" ? (
            <>
              {wsStatus?.credit_exhausted && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-[10px] border border-destructive/40 bg-destructive-soft px-3.5 py-2.5 text-xs text-destructive-fg"
                >
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold">
                      Khóa {wsStatus.active_account_label || "WaveSpeed"} hết số dư USD
                    </div>
                    <p className="m-0 mt-0.5 text-destructive-fg">
                      {wsStatus.credit_message || "Số dư WaveSpeed hiện bằng 0."}{" "}
                      {wsStatus.standby_account_count > 0
                        ? `Chọn 1 trong ${wsStatus.standby_account_count} khóa dự phòng bên dưới.`
                        : "Nạp thêm tiền hoặc thêm khóa mới bên dưới."}
                    </p>
                  </div>
                </div>
              )}

              <AppCard
                title="Cấu hình mô hình"
                subtitle="Chỉnh mô hình I2V khung đầu, T2V và giới hạn luồng"
              >
                <div className="flex flex-col gap-3.5">
                  <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                    <label className="flex flex-col gap-[var(--sp-label)]">
                      <span className="text-label font-medium text-muted-foreground">
                        Mô hình I2V
                      </span>
                      <select
                        aria-label="Mô hình I2V WaveSpeed"
                        value={selectedI2vPreset ? selectedI2vPreset.id : "__custom__"}
                        onChange={(e) => {
                          if (e.target.value !== "__custom__") {
                            setWsDraft((prev) => ({ ...prev, i2v_model: e.target.value }));
                          }
                        }}
                        className={SELECT_CLS}
                      >
                        {(wsStatus?.i2v_presets ?? []).map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                        {!selectedI2vPreset && (
                          <option value="__custom__">Tùy chỉnh ({wsDraft.i2v_model})</option>
                        )}
                      </select>
                    </label>

                    <AppInput
                      label="Mã model I2V"
                      value={wsDraft.i2v_model}
                      placeholder="wavespeed-ai/wan-2.2/i2v-5b-720p"
                      className="font-mono"
                      onChange={(next) => setWsDraft((prev) => ({ ...prev, i2v_model: next }))}
                    />

                    <label className="flex flex-col gap-[var(--sp-label)]">
                      <span className="text-label font-medium text-muted-foreground">
                        Mô hình T2V
                      </span>
                      <select
                        aria-label="Mô hình T2V WaveSpeed"
                        value={selectedT2vPreset ? selectedT2vPreset.id : "__custom__"}
                        onChange={(e) => {
                          if (e.target.value !== "__custom__") {
                            setWsDraft((prev) => ({ ...prev, t2v_model: e.target.value }));
                          }
                        }}
                        className={SELECT_CLS}
                      >
                        {(wsStatus?.t2v_presets ?? []).map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                        {!selectedT2vPreset && (
                          <option value="__custom__">Tùy chỉnh ({wsDraft.t2v_model})</option>
                        )}
                      </select>
                    </label>

                    <label className="flex flex-col gap-[var(--sp-label)]">
                      <span className="text-label font-medium text-muted-foreground">
                        Thời lượng cảnh
                      </span>
                      <select
                        aria-label="Thời lượng cảnh WaveSpeed"
                        value={wsDraft.default_duration_mode}
                        onChange={(e) =>
                          setWsDraft((prev) => ({
                            ...prev,
                            default_duration_mode: e.target.value as "auto" | "5" | "8",
                          }))
                        }
                        className={SELECT_CLS}
                      >
                        <option value="auto">Tự động theo thoại</option>
                        <option value="5">Cố định 5 giây</option>
                        <option value="8">Cố định 8 giây</option>
                      </select>
                    </label>

                    <label className="flex flex-col gap-[var(--sp-label)]">
                      <span className="text-label font-medium text-muted-foreground">
                        Luồng song song
                      </span>
                      <select
                        aria-label="Luồng song song WaveSpeed"
                        value={String(wsDraft.max_concurrency)}
                        onChange={(e) =>
                          setWsDraft((prev) => ({
                            ...prev,
                            max_concurrency: Number(e.target.value) || 2,
                          }))
                        }
                        className={SELECT_CLS}
                      >
                        <option value="1">1 luồng (Tuần tự)</option>
                        <option value="2">2 luồng (Bronze $1 trial)</option>
                        <option value="3">3 luồng (Silver đã nạp)</option>
                        <option value="4">4 luồng</option>
                      </select>
                    </label>

                    <div className="flex flex-col justify-end">
                      <div className="flex h-[var(--ctrl-md-h)] items-center justify-between gap-2 rounded-ctrl border border-border bg-muted/40 px-3 text-xs">
                        <span className="text-muted-foreground">Ước tính chi phí</span>
                        <span className="font-mono font-semibold text-foreground tabular-nums">
                          {wsActivePresetHint}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </AppCard>

              <AppCard
                title="Khóa API & Số dư"
                subtitle="Tự động chuyển sang khóa dự phòng khi hết USD"
              >
                <div className="flex flex-col gap-3">
                  {(wsStatus?.accounts ?? []).length > 0 && (
                    <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border">
                      {(wsStatus?.accounts ?? []).map((acc) => (
                        <div
                          key={acc.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                              <span className="truncate font-medium text-foreground">
                                {acc.label}
                              </span>
                              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                {acc.masked_key}
                              </span>
                              <AppBadge
                                size="sm"
                                variant={acc.is_active ? "success" : "neutral"}
                                label={acc.is_active ? "Đang dùng" : "Dự phòng"}
                              />
                              {acc.credit_exhausted && (
                                <AppBadge size="sm" variant="danger" label="Hết số dư" />
                              )}
                            </div>
                            <span className="mt-0.5 block text-[11px] text-muted-foreground tabular-nums">
                              {acc.balance_usd != null
                                ? `Số dư $${acc.balance_usd.toFixed(2)} ${acc.currency}`
                                : "Chưa kiểm tra số dư"}
                              {acc.checked_at ? ` · ${formatDateTime(acc.checked_at)}` : ""}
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
                                loading={
                                  wsBusyAction?.id === acc.id && wsBusyAction.kind === "select"
                                }
                                disabled={wsBusyAction !== null}
                                onClick={() => void handleWsSelect(acc.id)}
                              >
                                Chọn dùng
                              </AppButton>
                            )}
                            <AppButton
                              size="sm"
                              variant="ghost"
                              loading={wsBusyAction?.id === acc.id && wsBusyAction.kind === "test"}
                              disabled={wsBusyAction !== null}
                              iconLeft={<FlaskConical className="size-3.5" />}
                              onClick={() => void handleWsTest(acc.id)}
                            >
                              Kiểm tra
                            </AppButton>
                            <AppButton
                              size="sm"
                              variant="ghost"
                              aria-label={`Xóa ${acc.label}`}
                              loading={
                                wsBusyAction?.id === acc.id && wsBusyAction.kind === "delete"
                              }
                              disabled={wsBusyAction !== null}
                              iconLeft={<Trash2 className="size-3.5 text-destructive-fg" />}
                              onClick={() => void handleWsDelete(acc.id)}
                            >
                              Xóa
                            </AppButton>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <form
                    onSubmit={(e) => void handleWsAddAccount(e)}
                    className="flex flex-col gap-2.5"
                  >
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[180px_minmax(0,1fr)]">
                      <AppInput
                        size="sm"
                        label="Nhãn khóa"
                        placeholder="ws-main"
                        value={wsLabelInput}
                        onChange={setWsLabelInput}
                      />
                      <AppInput
                        size="sm"
                        type="password"
                        label="Khóa API"
                        placeholder="Dán khóa API WaveSpeed"
                        value={wsKeyInput}
                        onChange={setWsKeyInput}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <AppToggle
                          aria-label="Dùng khóa ngay sau khi thêm"
                          checked={wsActivateInput}
                          disabled={wsAddingKey}
                          onChange={(next) => setWsActivateOverride(next)}
                        />
                        <span>Dùng ngay sau khi thêm</span>
                      </div>
                      <AppButton
                        type="submit"
                        size="sm"
                        variant="primary"
                        loading={wsAddingKey}
                        iconLeft={<Plus className="size-3.5" />}
                      >
                        Thêm khóa
                      </AppButton>
                    </div>
                  </form>
                </div>
              </AppCard>
            </>
          ) : (
            <>
              {museStatus?.quota_exhausted && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-[10px] border border-destructive/40 bg-destructive-soft px-3.5 py-2.5 text-xs text-destructive-fg"
                >
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold">
                      Tài khoản {museStatus.active_account_label || "muse.ai"} hết quota
                    </div>
                    <p className="m-0 mt-0.5 text-destructive-fg">
                      {museStatus.quota_message || "Hạn mức muse.ai hiện đã hết."}{" "}
                      {(museStatus.standby_account_count ?? 0) > 0
                        ? `Chọn 1 trong ${museStatus.standby_account_count} tài khoản dự phòng bên dưới.`
                        : "Thêm hoặc chọn tài khoản dự phòng bên dưới."}
                    </p>
                  </div>
                </div>
              )}

              {museStatus?.update_available && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-[10px] border border-warning/40 bg-warning-soft px-3.5 py-2.5 text-xs text-warning-fg"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold">
                        muse2api có bản mới ({latestCommitShort || museStatus.latest_tag})
                      </div>
                      <p className="m-0 mt-0.5 text-warning-fg">
                        Hiện tại{" "}
                        {museStatus.installed_commit
                          ? museStatus.installed_commit.slice(0, 7)
                          : `pin ${installedCommitShort}`}{" "}
                        - {museStatus.latest_commit_message || "Cập nhật từ upstream"}. Yêu cầu
                        Agent cập nhật qua MCP.
                      </p>
                    </div>
                  </div>
                  <AppButton
                    size="sm"
                    variant="outline"
                    iconLeft={
                      copiedUpdatePrompt ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )
                    }
                    onClick={() => void handleCopyUpdatePrompt()}
                  >
                    {copiedUpdatePrompt ? "Đã chép" : "Copy Prompt"}
                  </AppButton>
                </div>
              )}

              {(museStatus?.runtime_error || museStatus?.last_check_error) && (
                <div className="rounded-[10px] border border-destructive/40 bg-destructive-soft px-3.5 py-2.5 text-xs text-destructive-fg">
                  {museStatus.runtime_error || museStatus.last_check_error}
                </div>
              )}

              <AppCard
                title="muse2api · muse.ai"
                subtitle="Tự kiểm tra nguồn GitHub mỗi 24 giờ qua ETag"
                noPadding
              >
                <div className="divide-y divide-border text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-muted-foreground">Nơi chạy Chromium</span>
                    <select
                      aria-label="Nơi chạy muse2api"
                      value={museStatus?.execution_target ?? "local"}
                      disabled={savingTarget || museQuery.isLoading}
                      onChange={(e) =>
                        void handleMuseTargetChange(e.target.value as Muse2ApiExecutionTarget)
                      }
                      className={`${SELECT_CLS} max-w-[220px]`}
                    >
                      {showLocalOption && (
                        <option
                          value="local"
                          disabled={museStatus?.local_chromium_available === false}
                        >
                          Máy chủ hiện tại
                        </option>
                      )}
                      <option value="worker">Extension / Worker</option>
                    </select>
                  </div>
                  {(museStatus?.execution_target ?? "local") === "worker" && (
                    <>
                      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                        <span className="text-muted-foreground">Kết nối Worker</span>
                        <AppBadge
                          size="sm"
                          variant={museStatus?.worker_connected ? "success" : "warning"}
                          label={
                            museStatus?.worker_connected
                              ? `Đã nối · ${museStatus.worker_hostname || museStatus.worker_id || "Extension"}`
                              : "Chưa kết nối"
                          }
                        />
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                        <div className="min-w-0 flex-1">
                          <span className="block font-medium text-foreground">
                            Cầu nối trình duyệt
                          </span>
                          <span className="mt-0.5 block text-[11px] text-muted-foreground">
                            Tải zip, nạp unpacked vào Edge hoặc Chrome rồi dán mã kết nối
                          </span>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <AppButton
                            size="sm"
                            variant="outline"
                            loading={downloadingExtension}
                            iconLeft={<Download className="size-3.5" />}
                            onClick={() => void handleDownloadExtensionZip()}
                          >
                            Tải Extension (.zip)
                          </AppButton>
                          <AppButton
                            size="sm"
                            variant="primary"
                            loading={pairingBridge}
                            iconLeft={
                              copiedPairingCode ? (
                                <Check className="size-3.5" />
                              ) : (
                                <Copy className="size-3.5" />
                              )
                            }
                            onClick={() => void handleCopyBridgePairing()}
                          >
                            {copiedPairingCode ? "Đã chép mã" : "Chép mã kết nối"}
                          </AppButton>
                        </div>
                      </div>
                    </>
                  )}
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-muted-foreground">Phiên bản nguồn</span>
                    <span className="font-mono text-foreground tabular-nums">
                      {museStatus?.source_installed
                        ? `${museStatus.installed_version || "custom"} · ${installedCommitShort}`
                        : `Chờ kích hoạt (pin ${installedCommitShort})`}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-muted-foreground">Kiểm tra gần nhất</span>
                    <span className="text-foreground tabular-nums">
                      {museStatus?.last_checked_at
                        ? formatDateTime(museStatus.last_checked_at)
                        : "Chưa kiểm tra"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span className="text-muted-foreground">
                      {(museStatus?.execution_target ?? "local") === "worker"
                        ? "Trình duyệt xử lý"
                        : "Trình duyệt Chromium"}
                    </span>
                    <AppBadge
                      size="sm"
                      variant={
                        (museStatus?.execution_target ?? "local") === "worker" &&
                        !museStatus?.worker_connected
                          ? "neutral"
                          : museStatus?.chromium_available
                            ? "success"
                            : "warning"
                      }
                      label={
                        (museStatus?.execution_target ?? "local") === "worker" &&
                        !museStatus?.worker_connected
                          ? "Chờ Extension"
                          : isExtensionWorker && museStatus?.chromium_available
                            ? "Extension sẵn sàng"
                            : museStatus?.chromium_available
                              ? "Sẵn sàng"
                              : "Chưa cài"
                      }
                    />
                  </div>
                  {!isExtensionWorker && (
                    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <span className="text-muted-foreground">Cổng nội bộ</span>
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {(museStatus?.execution_target ?? "local") === "worker" ? "Worker · " : ""}
                        127.0.0.1:{museStatus?.port ?? 23264} · CDP {museStatus?.cdp_port ?? 23265}
                      </span>
                    </div>
                  )}
                </div>
              </AppCard>

              <AppCard
                title="Tài khoản muse.ai"
                subtitle="Chọn 1 tài khoản chính, các tài khoản khác dự phòng"
              >
                <div className="flex flex-col gap-3">
                  {(museStatus?.accounts ?? []).length > 0 && (
                    <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border">
                      {(museStatus?.accounts ?? []).map((acc) => (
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
                              {acc.earliest_expiry
                                ? ` · Hạn ${formatDateTime(acc.earliest_expiry)}`
                                : ""}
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
                                onClick={() => void handleSelectMuse(acc.id)}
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
                              onClick={() => void handleTestMuse(acc.id)}
                            >
                              Kiểm tra
                            </AppButton>
                            <AppButton
                              size="sm"
                              variant="ghost"
                              loading={busyAction?.id === acc.id && busyAction.kind === "renew"}
                              disabled={busyAction !== null}
                              iconLeft={<RefreshCw className="size-3.5" />}
                              onClick={() => void handleRenewMuse(acc.id)}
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
                              onClick={() => void handleDeleteMuse(acc.id)}
                            >
                              Xóa
                            </AppButton>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <form
                    onSubmit={(e) => void handleAddMuseAccount(e)}
                    className="flex flex-col gap-2.5"
                  >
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
                          checked={museActivateInput}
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}

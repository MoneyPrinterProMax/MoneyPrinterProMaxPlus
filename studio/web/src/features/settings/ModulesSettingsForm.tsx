import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FlaskConical,
  KeyRound,
  LogIn,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type ChangeEvent, type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { AppBadge, type AppBadgeVariant } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { AppTextarea } from "../../components/ui/AppTextarea";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  addMuse2ApiAccount,
  addMuse2ApiAccountsBatch,
  addWaveSpeedAccount,
  checkMuse2ApiUpdate,
  createMuse2ApiBridgePairing,
  deleteMuse2ApiAccount,
  deleteWaveSpeedAccount,
  downloadMuse2ApiExtensionZip,
  fetchMuse2ApiStatus,
  fetchWaveSpeedStatus,
  focusMuse2ApiAccount,
  loginMuse2ApiAccount,
  type Muse2ApiExecutionTarget,
  type Muse2ApiExternalApiConfig,
  type Muse2ApiStatusResponse,
  patchMuse2ApiAccount,
  patchMuse2ApiConfig,
  patchWaveSpeedConfig,
  renewMuse2ApiAccount,
  selectMuse2ApiAccount,
  selectWaveSpeedAccount,
  testMuse2ApiAccount,
  testMuse2ApiExternalApi,
  testWaveSpeedAccount,
  type WaveSpeedStatusResponse,
} from "../../shared/api";
import { formatDateTime } from "../../shared/dateTime";
import { VI } from "../../shared/i18n";
import { getBackendInfo, invokeTauri, isTauriRuntime } from "../../shared/tauri";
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

const CHECKBOX_CLS =
  "size-3.5 shrink-0 cursor-pointer rounded border-input accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50";

function toggleAccountSelection(prev: string[], accountId: string, checked: boolean): string[] {
  if (checked) return prev.includes(accountId) ? prev : [...prev, accountId];
  return prev.filter((id) => id !== accountId);
}

async function runBulkAccountDelete(
  ids: string[],
  entityLabel: string,
  deleteOne: (accountId: string) => Promise<unknown>,
  setSelectedIds: (ids: string[]) => void,
  setBulkDeleting: (busy: boolean) => void,
  refetch: () => Promise<unknown>,
  onSaved?: () => void,
) {
  if (ids.length === 0) return;
  setBulkDeleting(true);
  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  try {
    // Delete sequentially to avoid concurrent worker sync or state write races.
    for (const id of ids) {
      try {
        await deleteOne(id);
        deletedIds.push(id);
      } catch {
        failedIds.push(id);
      }
    }
    setSelectedIds(failedIds);
    if (deletedIds.length > 0) {
      await refetch();
      onSaved?.();
    }
    if (failedIds.length === 0) {
      toast.success(`Đã xóa ${deletedIds.length} ${entityLabel}`);
    } else if (deletedIds.length > 0) {
      toast.error(
        `Đã xóa ${deletedIds.length}/${ids.length} ${entityLabel}, ${failedIds.length} lỗi`,
      );
    } else {
      toast.error(`Không thể xóa các ${entityLabel} đã chọn`);
    }
  } finally {
    setBulkDeleting(false);
  }
}

interface AccountSelectionHeaderProps {
  selectAllLabel: string;
  totalCount: number;
  selectedCount: number;
  allSelected: boolean;
  someSelected: boolean;
  disabled: boolean;
  deleting: boolean;
  actionDisabled: boolean;
  onToggleAll: (checked: boolean) => void;
  onDeleteSelected: () => void;
}

function AccountSelectionHeader({
  selectAllLabel,
  totalCount,
  selectedCount,
  allSelected,
  someSelected,
  disabled,
  deleting,
  actionDisabled,
  onToggleAll,
  onDeleteSelected,
}: AccountSelectionHeaderProps) {
  return (
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-2 bg-muted/40 px-3 py-1.5 text-xs">
      <label className="flex cursor-pointer items-center gap-2 text-muted-foreground select-none hover:text-foreground">
        <input
          type="checkbox"
          aria-label={selectAllLabel}
          ref={(el) => {
            if (el) el.indeterminate = someSelected;
          }}
          checked={allSelected}
          disabled={disabled}
          onChange={(e) => onToggleAll(e.target.checked)}
          className={CHECKBOX_CLS}
        />
        <span className="font-medium tabular-nums">
          {selectedCount > 0
            ? `Đã chọn ${selectedCount}/${totalCount}`
            : `Chọn tất cả (${totalCount})`}
        </span>
      </label>
      {selectedCount > 0 && (
        <AppButton
          size="sm"
          variant="danger"
          loading={deleting}
          disabled={actionDisabled}
          iconLeft={<Trash2 className="size-3.5" />}
          onClick={onDeleteSelected}
        >
          Xóa đã chọn ({selectedCount})
        </AppButton>
      )}
    </div>
  );
}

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
    `Hãy cập nhật module muse2api của MPPMP từ ${currentSha} lên ${targetShort}${msgPart} qua MCP tool studio_manage_module:`,
    `1. Gọi studio_manage_module({ action: "status" }) để kiểm tra trạng thái hiện tại.`,
    `2. Gọi studio_manage_module({ action: "update"${shaArg} }) để tải bản mới, kiểm tra /healthz và tự rollback nếu lỗi khởi động.`,
    `3. Gọi lại studio_manage_module({ action: "status" }) xác nhận installed_commit đã lên ${targetShort} và báo kết quả.`,
  ].join("\n");
}

function profileStateBadge(state: string): { label: string; variant: AppBadgeVariant } {
  if (state === "active") return { label: "Sẵn sàng", variant: "success" };
  if (state === "busy") return { label: "Đang chạy", variant: "default" };
  if (state === "logging_in") return { label: "Đang đăng nhập", variant: "warning" };
  if (state === "needs_manual_action") return { label: "Cần xác minh tay", variant: "danger" };
  if (state === "quota_exhausted") return { label: "Hết quota", variant: "danger" };
  if (state === "error") return { label: "Lỗi đăng nhập", variant: "danger" };
  return { label: "Đang tạo hồ sơ", variant: "neutral" };
}

interface ExternalApiDraft {
  base_url: string;
  api_key: string;
  video_model: string;
  image_model: string;
  chat_model: string;
  video_submit_path: string;
  video_poll_path_template: string;
  video_url_jmespath: string;
  image_submit_path: string;
  image_poll_path_template: string;
  image_url_jmespath: string;
  chat_path: string;
  headers_json: string;
  max_concurrency: number;
  supports_end_frame: boolean;
}

function makeExternalApiDraft(cfg?: Muse2ApiExternalApiConfig): ExternalApiDraft {
  return {
    base_url: cfg?.base_url || "",
    api_key: "",
    video_model: cfg?.video_model || "muse-video",
    image_model: cfg?.image_model || "muse-image",
    chat_model: cfg?.chat_model || "muse-spark-1.3",
    video_submit_path: cfg?.video_submit_path || "/v1/videos",
    video_poll_path_template: cfg?.video_poll_path_template ?? "/v1/videos/{id}",
    video_url_jmespath:
      cfg?.video_url_jmespath || "result.url || url || data[0].url || output.video_url",
    image_submit_path: cfg?.image_submit_path || "/v1/images/generations",
    image_poll_path_template: cfg?.image_poll_path_template ?? "/v1/images/generations/{id}",
    image_url_jmespath: cfg?.image_url_jmespath || "result.data[0].url || data[0].url || url",
    chat_path: cfg?.chat_path || "/v1/chat/completions",
    headers_json: cfg?.headers_json || "",
    max_concurrency: cfg?.max_concurrency || 2,
    supports_end_frame: cfg?.supports_end_frame ?? true,
  };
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
  const [selectedWsIds, setSelectedWsIds] = useState<string[]>([]);
  const [bulkDeletingWs, setBulkDeletingWs] = useState(false);

  // muse2api states
  const cookieFileInputRef = useRef<HTMLInputElement | null>(null);
  const [labelInput, setLabelInput] = useState("");
  const [cookiesInput, setCookiesInput] = useState("");
  const [profilePrefixInput, setProfilePrefixInput] = useState("");
  const [batchAccountsInput, setBatchAccountsInput] = useState("");
  const [addModeOverride, setAddModeOverride] = useState<"profile" | "cookie" | null>(null);
  const [activateOverride, setActivateOverride] = useState<boolean | null>(null);
  const [toggling, setToggling] = useState(false);
  const [savingTarget, setSavingTarget] = useState(false);
  const [reconnectingDesktop, setReconnectingDesktop] = useState(false);
  const [downloadingExtension, setDownloadingExtension] = useState(false);
  const [pairingBridge, setPairingBridge] = useState(false);
  const [copiedPairingCode, setCopiedPairingCode] = useState(false);
  const [checking, setChecking] = useState(false);
  const [copiedUpdatePrompt, setCopiedUpdatePrompt] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
  const [editLabelInput, setEditLabelInput] = useState("");
  const [extAdvOpen, setExtAdvOpen] = useState(false);
  const [extDraft, setExtDraft] = useState<ExternalApiDraft>(() => makeExternalApiDraft());
  const [savingExtApi, setSavingExtApi] = useState(false);
  const [testingExtApi, setTestingExtApi] = useState(false);
  const [busyAction, setBusyAction] = useState<{
    id: string;
    kind: "select" | "test" | "renew" | "delete" | "login" | "focus" | "rename";
  } | null>(null);
  const [selectedMuseIds, setSelectedMuseIds] = useState<string[]>([]);
  const [bulkDeletingMuse, setBulkDeletingMuse] = useState(false);

  const wsQuery = useQuery({
    queryKey: ["studio-module-wavespeed", serverKey],
    queryFn: fetchWaveSpeedStatus,
  });
  const museQuery = useQuery({
    queryKey: ["studio-module-muse2api", serverKey],
    queryFn: fetchMuse2ApiStatus,
    refetchInterval: (query) => {
      const accounts = query.state.data?.accounts ?? [];
      const transitional = accounts.some(
        (a) =>
          a.auth_mode === "companion_profile" &&
          ["provisioning", "logging_in", "needs_manual_action", "busy"].includes(
            a.profile_state || "",
          ),
      );
      return transitional ? 4_000 : false;
    },
  });

  const wsStatus = wsQuery.data;
  const museStatus = museQuery.data;

  useEffect(() => {
    if (wsStatus) {
      setWsDraft(makeWsDraft(wsStatus));
    }
  }, [wsStatus]);

  useEffect(() => {
    if (museStatus?.external_api) {
      setExtDraft(makeExternalApiDraft(museStatus.external_api));
    }
  }, [museStatus?.external_api]);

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

  const wsAccounts = wsStatus?.accounts ?? [];
  const wsAccountIdSet = new Set(wsAccounts.map((a) => a.id));
  const activeSelectedWsIds = selectedWsIds.filter((id) => wsAccountIdSet.has(id));
  const allWsSelected = wsAccounts.length > 0 && activeSelectedWsIds.length === wsAccounts.length;
  const someWsSelected = activeSelectedWsIds.length > 0 && !allWsSelected;
  const wsAnyBusy = wsBusyAction !== null || bulkDeletingWs;

  const museDefaultActivate =
    !museStatus?.active_account_id || Boolean(museStatus?.quota_exhausted);
  const museActivateInput = activateOverride ?? museDefaultActivate;

  const museAccounts = museStatus?.accounts ?? [];
  const museAccountIdSet = new Set(museAccounts.map((a) => a.id));
  const activeSelectedMuseIds = selectedMuseIds.filter((id) => museAccountIdSet.has(id));
  const allMuseSelected =
    museAccounts.length > 0 && activeSelectedMuseIds.length === museAccounts.length;
  const someMuseSelected = activeSelectedMuseIds.length > 0 && !allMuseSelected;
  const museAnyBusy = busyAction !== null || bulkDeletingMuse;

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
      setSelectedWsIds((prev) => prev.filter((id) => id !== accountId));
      await wsQuery.refetch();
      onSaved?.();
      toast.success("Đã xóa khóa WaveSpeed");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa khóa WaveSpeed");
    } finally {
      setWsBusyAction(null);
    }
  }

  async function handleBulkDeleteWs() {
    await runBulkAccountDelete(
      activeSelectedWsIds,
      "khóa WaveSpeed",
      deleteWaveSpeedAccount,
      setSelectedWsIds,
      setBulkDeletingWs,
      () => wsQuery.refetch(),
      onSaved,
    );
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
        nextTarget === "external_api"
          ? "Đã chuyển muse2api sang API bên thứ 3"
          : nextTarget === "worker"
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

  async function submitMuseCookieAccounts(rawCookies: string, rawLabel: string) {
    setAddingAccount(true);
    try {
      const res = await addMuse2ApiAccount({
        label: rawLabel,
        cookies: rawCookies,
        activate: museActivateInput,
      });
      setLabelInput("");
      setCookiesInput("");
      setActivateOverride(null);
      await museQuery.refetch();
      onSaved?.();
      const total = res.accounts?.length ?? 1;
      const added = res.added_count ?? (total === 1 ? 1 : total);
      const updated = res.updated_count ?? 0;
      if (total === 1 && updated === 0) {
        if (!res.account.has_required_cookies) {
          toast.info(`Đã lưu nhưng thiếu: ${res.account.missing_cookies.join(", ")}`);
        } else {
          toast.success(
            res.account.is_active
              ? "Đã thêm và kích hoạt tài khoản muse.ai"
              : "Đã lưu tài khoản dự phòng muse.ai",
          );
        }
      } else {
        const msg =
          added > 0 && updated > 0
            ? `Đã thêm ${added} và cập nhật ${updated} tài khoản muse.ai`
            : updated > 0
              ? `Đã cập nhật ${updated} tài khoản muse.ai`
              : `Đã thêm ${added} tài khoản muse.ai`;
        toast.success(msg);
        if ((res.accounts ?? []).some((a) => !a.has_required_cookies)) {
          toast.info("Một số tài khoản thiếu cookie phiên bắt buộc");
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể thêm tài khoản muse.ai");
    } finally {
      setAddingAccount(false);
    }
  }

  async function handleAddMuseAccount(event: FormEvent) {
    event.preventDefault();
    if (!cookiesInput.trim()) {
      toast.error("Vui lòng dán cookie phiên muse.ai");
      return;
    }
    await submitMuseCookieAccounts(cookiesInput.trim(), labelInput.trim());
  }

  async function handleCookieFilesChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0) return;
    try {
      const texts = await Promise.all(files.map((file) => file.text()));
      const joined = texts
        .map((txt) => txt.trim())
        .filter(Boolean)
        .join("\n");
      if (!joined) {
        toast.error("File cookie trống");
        return;
      }
      await submitMuseCookieAccounts(joined, labelInput.trim());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đọc file cookie");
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
      setSelectedMuseIds((prev) => prev.filter((id) => id !== accountId));
      await museQuery.refetch();
      onSaved?.();
      toast.success("Đã xóa tài khoản muse.ai");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa tài khoản");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleBulkDeleteMuse() {
    await runBulkAccountDelete(
      activeSelectedMuseIds,
      "tài khoản muse.ai",
      deleteMuse2ApiAccount,
      setSelectedMuseIds,
      setBulkDeletingMuse,
      () => museQuery.refetch(),
      onSaved,
    );
  }

  async function handleAddBatchProfiles(event: FormEvent) {
    event.preventDefault();
    if (!batchAccountsInput.trim()) {
      toast.error("Vui lòng nhập danh sách email | link OTP");
      return;
    }
    setAddingAccount(true);
    try {
      const res = await addMuse2ApiAccountsBatch({
        accounts_text: batchAccountsInput.trim(),
        label_prefix: profilePrefixInput.trim(),
        activate: true,
      });
      setBatchAccountsInput("");
      setProfilePrefixInput("");
      await museQuery.refetch();
      onSaved?.();
      toast.success(`Đã thêm ${res.accounts.length} hồ sơ muse.ai`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể thêm danh sách tài khoản");
    } finally {
      setAddingAccount(false);
    }
  }

  async function handleLoginMuse(accountId: string) {
    setBusyAction({ id: accountId, kind: "login" });
    try {
      const res = await loginMuse2ApiAccount(accountId);
      await museQuery.refetch();
      onSaved?.();
      if (res.ok) {
        toast.success("Đã cập nhật phiên đăng nhập muse.ai");
      } else {
        toast.info("Cần kiểm tra trạng thái đăng nhập hồ sơ");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đăng nhập OTP tự động");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleFocusMuse(accountId: string) {
    setBusyAction({ id: accountId, kind: "focus" });
    try {
      if (isTauriRuntime()) {
        await invokeTauri("focus_muse_profile_local", { accountId, minimize: false });
      } else {
        await focusMuse2ApiAccount(accountId, false);
      }
      toast.success("Đã mở cửa sổ hồ sơ Edge");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể mở cửa sổ hồ sơ");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveRenameMuse(event: FormEvent, accountId: string) {
    event.preventDefault();
    const clean = editLabelInput.trim();
    if (!clean) {
      toast.error("Nhãn không được để trống");
      return;
    }
    setBusyAction({ id: accountId, kind: "rename" });
    try {
      await patchMuse2ApiAccount(accountId, { label: clean });
      setEditingAccountId(null);
      setEditLabelInput("");
      await museQuery.refetch();
      onSaved?.();
      toast.success("Đã đổi nhãn hồ sơ");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi nhãn hồ sơ");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveExternalApi(event: FormEvent) {
    event.preventDefault();
    setSavingExtApi(true);
    try {
      await patchMuse2ApiConfig({
        external_api: {
          base_url: extDraft.base_url.trim(),
          video_model: extDraft.video_model.trim(),
          image_model: extDraft.image_model.trim(),
          chat_model: extDraft.chat_model.trim(),
          video_submit_path: extDraft.video_submit_path.trim(),
          video_poll_path_template: extDraft.video_poll_path_template.trim(),
          video_url_jmespath: extDraft.video_url_jmespath.trim(),
          image_submit_path: extDraft.image_submit_path.trim(),
          image_poll_path_template: extDraft.image_poll_path_template.trim(),
          image_url_jmespath: extDraft.image_url_jmespath.trim(),
          chat_path: extDraft.chat_path.trim(),
          headers_json: extDraft.headers_json.trim(),
          max_concurrency: extDraft.max_concurrency,
          supports_end_frame: extDraft.supports_end_frame,
          ...(extDraft.api_key.trim() ? { api_key: extDraft.api_key.trim() } : {}),
        },
      });
      setExtDraft((prev) => ({ ...prev, api_key: "" }));
      await museQuery.refetch();
      onSaved?.();
      toast.success("Đã lưu cấu hình API Muse");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình API Muse thất bại");
    } finally {
      setSavingExtApi(false);
    }
  }

  async function handleTestExternalApi() {
    setTestingExtApi(true);
    try {
      const res = await testMuse2ApiExternalApi();
      await museQuery.refetch();
      onSaved?.();
      if (res.ok) {
        toast.success(res.message);
      } else {
        toast.error(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kiểm tra API Muse thất bại");
    } finally {
      setTestingExtApi(false);
    }
  }

  async function handleReconnectTauriWorker() {
    setReconnectingDesktop(true);
    try {
      const backend = await getBackendInfo();
      const pair = await createMuse2ApiBridgePairing();
      await invokeTauri("connect_muse_worker", {
        gatewayUrl: pair.gateway_url || backend.baseUrl,
        workerToken: pair.worker_token,
      });
      window.setTimeout(() => {
        void museQuery.refetch();
        onSaved?.();
      }, 900);
      toast.success("Đã nối lại cầu nối Tauri");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể kết nối lại Tauri Worker");
    } finally {
      setReconnectingDesktop(false);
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

  const isTauri = isTauriRuntime();
  const isCompanionWorker = isTauri || (museStatus?.worker_id || "").startsWith("cmp_");
  const isExtensionWorker =
    !isCompanionWorker &&
    ((museStatus?.worker_id || "").startsWith("ext_") ||
      (museStatus?.installed_version || "").endsWith("-ext"));
  const showLocalOption =
    museStatus?.local_chromium_available !== false ||
    (museStatus?.execution_target ?? "local") === "local";
  const preferProfileMode =
    isTauri ||
    isCompanionWorker ||
    (museStatus?.accounts ?? []).some((a) => a.auth_mode === "companion_profile");
  const addMode = addModeOverride ?? (preferProfileMode ? "profile" : "cookie");
  const manualActionAccounts = (museStatus?.accounts ?? []).filter(
    (a) => a.auth_mode === "companion_profile" && a.profile_state === "needs_manual_action",
  );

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
                  {wsAccounts.length > 0 && (
                    <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border">
                      <AccountSelectionHeader
                        selectAllLabel="Chọn tất cả khóa WaveSpeed"
                        totalCount={wsAccounts.length}
                        selectedCount={activeSelectedWsIds.length}
                        allSelected={allWsSelected}
                        someSelected={someWsSelected}
                        disabled={wsAnyBusy}
                        deleting={bulkDeletingWs}
                        actionDisabled={wsBusyAction !== null}
                        onToggleAll={(checked) =>
                          setSelectedWsIds(checked ? wsAccounts.map((a) => a.id) : [])
                        }
                        onDeleteSelected={() => void handleBulkDeleteWs()}
                      />
                      {wsAccounts.map((acc) => {
                        const isSelected = activeSelectedWsIds.includes(acc.id);
                        return (
                          <div
                            key={acc.id}
                            className={[
                              "flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs",
                              isSelected ? "bg-accent-soft/40" : "",
                            ].join(" ")}
                          >
                            <div className="flex min-w-0 flex-1 items-center gap-2.5">
                              <input
                                type="checkbox"
                                aria-label={`Chọn ${acc.label}`}
                                checked={isSelected}
                                disabled={wsAnyBusy}
                                onChange={(e) =>
                                  setSelectedWsIds((prev) =>
                                    toggleAccountSelection(prev, acc.id, e.target.checked),
                                  )
                                }
                                className={CHECKBOX_CLS}
                              />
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
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              {!acc.is_active && (
                                <AppButton
                                  size="sm"
                                  variant="outline"
                                  loading={
                                    wsBusyAction?.id === acc.id && wsBusyAction.kind === "select"
                                  }
                                  disabled={wsAnyBusy}
                                  onClick={() => void handleWsSelect(acc.id)}
                                >
                                  Chọn dùng
                                </AppButton>
                              )}
                              <AppButton
                                size="sm"
                                variant="ghost"
                                loading={
                                  wsBusyAction?.id === acc.id && wsBusyAction.kind === "test"
                                }
                                disabled={wsAnyBusy}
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
                                disabled={wsAnyBusy}
                                iconLeft={<Trash2 className="size-3.5 text-destructive-fg" />}
                                onClick={() => void handleWsDelete(acc.id)}
                              >
                                Xóa
                              </AppButton>
                            </div>
                          </div>
                        );
                      })}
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
                      <option value="external_api">API bên thứ 3</option>
                    </select>
                  </div>
                  {(museStatus?.execution_target ?? "local") === "worker" && (
                    <>
                      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                        <span className="text-muted-foreground">
                          {isCompanionWorker ? "App Tauri Desktop" : "Kết nối Worker"}
                        </span>
                        <div className="flex items-center gap-2">
                          <AppBadge
                            size="sm"
                            variant={museStatus?.worker_connected ? "success" : "warning"}
                            label={
                              museStatus?.worker_connected
                                ? isCompanionWorker
                                  ? `Đã nối tự động · ${museStatus.worker_hostname || "Tauri"}`
                                  : `Đã nối · ${museStatus.worker_hostname || museStatus.worker_id || "Extension"}`
                                : "Chưa kết nối"
                            }
                          />
                          {isTauri && (
                            <AppButton
                              size="sm"
                              variant="outline"
                              loading={reconnectingDesktop}
                              onClick={() => void handleReconnectTauriWorker()}
                            >
                              Kết nối lại
                            </AppButton>
                          )}
                        </div>
                      </div>
                      {!isCompanionWorker && (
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
                      )}
                    </>
                  )}
                  {(museStatus?.execution_target ?? "local") !== "external_api" && (
                    <>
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
                            {(museStatus?.execution_target ?? "local") === "worker"
                              ? "Worker · "
                              : ""}
                            127.0.0.1:{museStatus?.port ?? 23264} · CDP{" "}
                            {museStatus?.cdp_port ?? 23265}
                          </span>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </AppCard>

              {(museStatus?.execution_target ?? "local") === "external_api" ? (
                <AppCard
                  title="API Muse bên thứ 3"
                  subtitle="Gọi trực tiếp API bên ngoài thay cho trình duyệt"
                >
                  <form
                    onSubmit={(e) => void handleSaveExternalApi(e)}
                    className="flex flex-col gap-3"
                  >
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <AppInput
                        size="sm"
                        label="Base URL"
                        placeholder="https://api.example.com"
                        value={extDraft.base_url}
                        onChange={(v) => setExtDraft((prev) => ({ ...prev, base_url: v }))}
                      />
                      <AppInput
                        size="sm"
                        type="password"
                        label="Khóa API"
                        placeholder={
                          museStatus?.external_api?.has_api_key
                            ? "Đã lưu - nhập mới để thay"
                            : "Tùy chọn"
                        }
                        value={extDraft.api_key}
                        onChange={(v) => setExtDraft((prev) => ({ ...prev, api_key: v }))}
                      />
                      <AppInput
                        size="sm"
                        label="Model Video"
                        value={extDraft.video_model}
                        onChange={(v) => setExtDraft((prev) => ({ ...prev, video_model: v }))}
                      />
                      <AppInput
                        size="sm"
                        label="Model Ảnh"
                        value={extDraft.image_model}
                        onChange={(v) => setExtDraft((prev) => ({ ...prev, image_model: v }))}
                      />
                      <AppInput
                        size="sm"
                        label="Model Chat"
                        value={extDraft.chat_model}
                        onChange={(v) => setExtDraft((prev) => ({ ...prev, chat_model: v }))}
                      />
                      <label className="flex flex-col gap-[var(--sp-label)]">
                        <span className="text-label font-medium text-muted-foreground">
                          Luồng song song
                        </span>
                        <select
                          aria-label="Luồng song song API Muse"
                          value={extDraft.max_concurrency}
                          onChange={(e) =>
                            setExtDraft((prev) => ({
                              ...prev,
                              max_concurrency: Number(e.target.value) || 2,
                            }))
                          }
                          className={SELECT_CLS}
                        >
                          {[1, 2, 3, 4].map((n) => (
                            <option key={n} value={n}>
                              {n} luồng
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <div className="flex items-center gap-2">
                        <AppToggle
                          aria-label="Hỗ trợ ảnh cuối"
                          checked={extDraft.supports_end_frame}
                          onChange={(next) =>
                            setExtDraft((prev) => ({ ...prev, supports_end_frame: next }))
                          }
                        />
                        <span>Hỗ trợ ảnh cuối</span>
                      </div>
                      <AppButton
                        size="sm"
                        variant="ghost"
                        iconLeft={
                          extAdvOpen ? (
                            <ChevronUp className="size-3.5" />
                          ) : (
                            <ChevronDown className="size-3.5" />
                          )
                        }
                        onClick={() => setExtAdvOpen((v) => !v)}
                      >
                        {extAdvOpen ? "Ẩn nâng cao" : "Đường dẫn nâng cao"}
                      </AppButton>
                    </div>

                    {extAdvOpen && (
                      <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2">
                        <AppInput
                          size="sm"
                          label="Đường dẫn tạo video"
                          value={extDraft.video_submit_path}
                          onChange={(v) =>
                            setExtDraft((prev) => ({ ...prev, video_submit_path: v }))
                          }
                        />
                        <AppInput
                          size="sm"
                          label="Mẫu URL poll video"
                          value={extDraft.video_poll_path_template}
                          onChange={(v) =>
                            setExtDraft((prev) => ({ ...prev, video_poll_path_template: v }))
                          }
                        />
                        <AppInput
                          size="sm"
                          label="JMESPath URL video"
                          value={extDraft.video_url_jmespath}
                          onChange={(v) =>
                            setExtDraft((prev) => ({ ...prev, video_url_jmespath: v }))
                          }
                        />
                        <AppInput
                          size="sm"
                          label="Đường dẫn tạo ảnh"
                          value={extDraft.image_submit_path}
                          onChange={(v) =>
                            setExtDraft((prev) => ({ ...prev, image_submit_path: v }))
                          }
                        />
                        <AppInput
                          size="sm"
                          label="Mẫu URL poll ảnh"
                          value={extDraft.image_poll_path_template}
                          onChange={(v) =>
                            setExtDraft((prev) => ({ ...prev, image_poll_path_template: v }))
                          }
                        />
                        <AppInput
                          size="sm"
                          label="JMESPath URL ảnh"
                          value={extDraft.image_url_jmespath}
                          onChange={(v) =>
                            setExtDraft((prev) => ({ ...prev, image_url_jmespath: v }))
                          }
                        />
                        <AppInput
                          size="sm"
                          label="Đường dẫn Chat API"
                          value={extDraft.chat_path}
                          onChange={(v) => setExtDraft((prev) => ({ ...prev, chat_path: v }))}
                        />
                        <div className="sm:col-span-2">
                          <AppTextarea
                            label="Headers JSON"
                            rows={2}
                            value={extDraft.headers_json}
                            onChange={(v) => setExtDraft((prev) => ({ ...prev, headers_json: v }))}
                          />
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap justify-end gap-2">
                      <AppButton
                        size="sm"
                        variant="outline"
                        loading={testingExtApi}
                        iconLeft={<FlaskConical className="size-3.5" />}
                        onClick={() => void handleTestExternalApi()}
                      >
                        Kiểm tra API
                      </AppButton>
                      <AppButton
                        type="submit"
                        size="sm"
                        variant="primary"
                        loading={savingExtApi}
                        iconLeft={<Save className="size-3.5" />}
                      >
                        Lưu API Muse
                      </AppButton>
                    </div>
                  </form>
                </AppCard>
              ) : (
                <>
                  {manualActionAccounts.length > 0 && (
                    <div
                      role="alert"
                      className="flex flex-wrap items-center justify-between gap-2.5 rounded-[10px] border border-warning/40 bg-warning-soft px-3.5 py-2.5 text-xs text-warning-fg"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold">Cần xác minh tay</div>
                          <p className="m-0 mt-0.5 text-warning-fg">
                            {manualActionAccounts.map((a) => a.label || a.email || a.id).join(", ")}{" "}
                            đang chờ xác minh trên cửa sổ Edge.
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {manualActionAccounts.map((acc) => (
                          <AppButton
                            key={acc.id}
                            size="sm"
                            variant="outline"
                            loading={busyAction?.id === acc.id && busyAction.kind === "focus"}
                            disabled={museAnyBusy}
                            iconLeft={<Eye className="size-3.5" />}
                            onClick={() => void handleFocusMuse(acc.id)}
                          >
                            Hiện cửa sổ
                          </AppButton>
                        ))}
                      </div>
                    </div>
                  )}

                  <AppCard
                    title="Tài khoản muse.ai"
                    subtitle="Hồ sơ Edge tách riêng hoặc cookie thủ công"
                    actions={
                      <div className="inline-flex rounded-[7px] border border-border bg-muted/60 p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setAddModeOverride("profile")}
                          className={[
                            "ui-transition rounded-[5px] px-2 py-0.5 font-medium",
                            addMode === "profile"
                              ? "bg-card text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground",
                          ].join(" ")}
                        >
                          Profile tự động
                        </button>
                        <button
                          type="button"
                          onClick={() => setAddModeOverride("cookie")}
                          className={[
                            "ui-transition rounded-[5px] px-2 py-0.5 font-medium",
                            addMode === "cookie"
                              ? "bg-card text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground",
                          ].join(" ")}
                        >
                          Cookie thủ công
                        </button>
                      </div>
                    }
                  >
                    <div className="flex flex-col gap-3">
                      {museAccounts.length > 0 && (
                        <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border">
                          <AccountSelectionHeader
                            selectAllLabel="Chọn tất cả tài khoản muse.ai"
                            totalCount={museAccounts.length}
                            selectedCount={activeSelectedMuseIds.length}
                            allSelected={allMuseSelected}
                            someSelected={someMuseSelected}
                            disabled={museAnyBusy}
                            deleting={bulkDeletingMuse}
                            actionDisabled={busyAction !== null}
                            onToggleAll={(checked) =>
                              setSelectedMuseIds(checked ? museAccounts.map((a) => a.id) : [])
                            }
                            onDeleteSelected={() => void handleBulkDeleteMuse()}
                          />
                          {museAccounts.map((acc) => {
                            const isPool = acc.auth_mode === "companion_profile";
                            const pMeta = profileStateBadge(acc.profile_state || "provisioning");
                            const isEditing = editingAccountId === acc.id;
                            const isSelected = activeSelectedMuseIds.includes(acc.id);
                            return (
                              <div
                                key={acc.id}
                                className={[
                                  "flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs",
                                  isSelected ? "bg-accent-soft/40" : "",
                                ].join(" ")}
                              >
                                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                  <input
                                    type="checkbox"
                                    aria-label={`Chọn ${acc.label || acc.email || acc.id}`}
                                    checked={isSelected}
                                    disabled={museAnyBusy}
                                    onChange={(e) =>
                                      setSelectedMuseIds((prev) =>
                                        toggleAccountSelection(prev, acc.id, e.target.checked),
                                      )
                                    }
                                    className={CHECKBOX_CLS}
                                  />
                                  <div className="min-w-0 flex-1">
                                    {isEditing ? (
                                      <form
                                        onSubmit={(e) => void handleSaveRenameMuse(e, acc.id)}
                                        className="flex flex-wrap items-center gap-1.5"
                                      >
                                        <div className="w-44">
                                          <AppInput
                                            size="sm"
                                            aria-label="Nhãn mới"
                                            value={editLabelInput}
                                            onChange={setEditLabelInput}
                                            placeholder="Acc 1 - Isabella"
                                          />
                                        </div>
                                        <AppButton
                                          type="submit"
                                          size="sm"
                                          variant="primary"
                                          loading={
                                            busyAction?.id === acc.id &&
                                            busyAction.kind === "rename"
                                          }
                                          iconLeft={<Check className="size-3.5" />}
                                        >
                                          Lưu
                                        </AppButton>
                                        <AppButton
                                          size="sm"
                                          variant="ghost"
                                          iconLeft={<X className="size-3.5" />}
                                          onClick={() => {
                                            setEditingAccountId(null);
                                            setEditLabelInput("");
                                          }}
                                        >
                                          Hủy
                                        </AppButton>
                                      </form>
                                    ) : (
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                                        <span className="truncate font-medium text-foreground">
                                          {acc.label || acc.email || acc.id}
                                        </span>
                                        <button
                                          type="button"
                                          aria-label={`Đổi tên ${acc.label || acc.id}`}
                                          onClick={() => {
                                            setEditingAccountId(acc.id);
                                            setEditLabelInput(acc.label || "");
                                          }}
                                          className="rounded p-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                                        >
                                          <Pencil className="size-3" />
                                        </button>
                                        {isPool ? (
                                          <AppBadge
                                            size="sm"
                                            variant={pMeta.variant}
                                            label={pMeta.label}
                                          />
                                        ) : (
                                          <AppBadge
                                            size="sm"
                                            variant={acc.is_active ? "success" : "neutral"}
                                            label={acc.is_active ? "Đang dùng" : "Dự phòng"}
                                          />
                                        )}
                                        {acc.quota_exhausted &&
                                          (!isPool || acc.profile_state !== "quota_exhausted") && (
                                            <AppBadge
                                              size="sm"
                                              variant="danger"
                                              label="Hết quota"
                                            />
                                          )}
                                        {!isPool &&
                                          !acc.quota_exhausted &&
                                          acc.status &&
                                          acc.status !== "active" && (
                                            <AppBadge
                                              size="sm"
                                              variant={
                                                acc.status === "cooling" ? "warning" : "danger"
                                              }
                                              label={acc.status}
                                            />
                                          )}
                                        {!isPool && !acc.has_required_cookies && (
                                          <AppBadge
                                            size="sm"
                                            variant="warning"
                                            label={`Thiếu ${acc.missing_cookies.join(", ")}`}
                                          />
                                        )}
                                      </div>
                                    )}
                                    <span className="mt-0.5 block text-[11px] text-muted-foreground tabular-nums">
                                      {isPool ? (
                                        <>
                                          {acc.email || acc.id}
                                          {acc.otp_host ? ` · OTP ${acc.otp_host}` : ""}
                                        </>
                                      ) : (
                                        <>
                                          {acc.cookie_count} cookie
                                          {acc.earliest_expiry
                                            ? ` · Hạn ${formatDateTime(acc.earliest_expiry)}`
                                            : ""}
                                        </>
                                      )}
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
                                </div>
                                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                  {isPool ? (
                                    <>
                                      <AppButton
                                        size="sm"
                                        variant={
                                          acc.profile_state === "needs_manual_action"
                                            ? "primary"
                                            : "outline"
                                        }
                                        loading={
                                          busyAction?.id === acc.id && busyAction.kind === "focus"
                                        }
                                        disabled={museAnyBusy}
                                        iconLeft={<Eye className="size-3.5" />}
                                        onClick={() => void handleFocusMuse(acc.id)}
                                      >
                                        Hiện cửa sổ
                                      </AppButton>
                                      <AppButton
                                        size="sm"
                                        variant="ghost"
                                        loading={
                                          busyAction?.id === acc.id && busyAction.kind === "login"
                                        }
                                        disabled={museAnyBusy}
                                        iconLeft={<LogIn className="size-3.5" />}
                                        onClick={() => void handleLoginMuse(acc.id)}
                                      >
                                        Đăng nhập OTP
                                      </AppButton>
                                    </>
                                  ) : (
                                    !acc.is_active && (
                                      <AppButton
                                        size="sm"
                                        variant="outline"
                                        loading={
                                          busyAction?.id === acc.id && busyAction.kind === "select"
                                        }
                                        disabled={museAnyBusy}
                                        onClick={() => void handleSelectMuse(acc.id)}
                                      >
                                        Chọn dùng
                                      </AppButton>
                                    )
                                  )}
                                  <AppButton
                                    size="sm"
                                    variant="ghost"
                                    loading={
                                      busyAction?.id === acc.id && busyAction.kind === "test"
                                    }
                                    disabled={museAnyBusy}
                                    iconLeft={<FlaskConical className="size-3.5" />}
                                    onClick={() => void handleTestMuse(acc.id)}
                                  >
                                    Kiểm tra
                                  </AppButton>
                                  {!isPool && (
                                    <AppButton
                                      size="sm"
                                      variant="ghost"
                                      loading={
                                        busyAction?.id === acc.id && busyAction.kind === "renew"
                                      }
                                      disabled={museAnyBusy}
                                      iconLeft={<RefreshCw className="size-3.5" />}
                                      onClick={() => void handleRenewMuse(acc.id)}
                                    >
                                      Làm mới
                                    </AppButton>
                                  )}
                                  <AppButton
                                    size="sm"
                                    variant="ghost"
                                    aria-label={`Xóa ${acc.label || acc.id}`}
                                    loading={
                                      busyAction?.id === acc.id && busyAction.kind === "delete"
                                    }
                                    disabled={museAnyBusy}
                                    iconLeft={<Trash2 className="size-3.5 text-destructive-fg" />}
                                    onClick={() => void handleDeleteMuse(acc.id)}
                                  >
                                    Xóa
                                  </AppButton>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {addMode === "profile" ? (
                        <form
                          onSubmit={(e) => void handleAddBatchProfiles(e)}
                          className="flex flex-col gap-2.5"
                        >
                          <AppInput
                            size="sm"
                            label="Tiền tố nhãn"
                            placeholder="Acc"
                            value={profilePrefixInput}
                            onChange={setProfilePrefixInput}
                          />
                          <AppTextarea
                            label="Danh sách tài khoản"
                            rows={4}
                            placeholder="user1@tuan89.site | https://tuan89.site/?email=user1%40tuan89.site"
                            value={batchAccountsInput}
                            onChange={setBatchAccountsInput}
                          />
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-muted-foreground">
                              Mỗi dòng email | link OTP (kèm | mã | cookie nếu có)
                            </span>
                            <AppButton
                              type="submit"
                              size="sm"
                              variant="primary"
                              loading={addingAccount}
                              iconLeft={<Plus className="size-3.5" />}
                            >
                              Thêm vào Pool
                            </AppButton>
                          </div>
                        </form>
                      ) : (
                        <form
                          onSubmit={(e) => void handleAddMuseAccount(e)}
                          className="flex flex-col gap-2.5"
                        >
                          <AppInput
                            size="sm"
                            label="Nhãn tài khoản"
                            placeholder="Tự lấy email nếu có"
                            value={labelInput}
                            onChange={setLabelInput}
                          />
                          <AppTextarea
                            label="Cookie phiên"
                            rows={3}
                            placeholder="email|pass|NO_2FA|cookie... hoặc hatch_sess=..."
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
                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                ref={cookieFileInputRef}
                                type="file"
                                accept=".txt,.json,text/plain,application/json"
                                multiple
                                aria-label="Nhập file cookie"
                                className="sr-only"
                                onChange={(e) => void handleCookieFilesChange(e)}
                              />
                              <AppButton
                                type="button"
                                size="sm"
                                variant="outline"
                                loading={addingAccount}
                                iconLeft={<Upload className="size-3.5" />}
                                onClick={() => cookieFileInputRef.current?.click()}
                              >
                                Nhập file .txt
                              </AppButton>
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
                          </div>
                        </form>
                      )}
                    </div>
                  </AppCard>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

import { FolderOpen, Save, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  type BootstrapInfo,
  patchSettings,
  type SettingsResponse,
  saveStorageDirectory,
} from "../../shared/api";
import { MASKED_PLACEHOLDER, VI } from "../../shared/i18n";
import {
  type BackendInfo,
  DEFAULT_LOCAL_BACKEND_URL,
  isTauriRuntime,
  openPathInExplorer,
  pickStorageDirectory,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { McpAgentCard } from "./McpAgentCard";
import { buildDirtySectionPatch, MASK_SENTINEL } from "./utils/settingsMask";

const VIDEO_CODEC_OPTIONS = [
  { label: "libx264 (CPU)", value: "libx264" },
  { label: "h264_amf (AMD RX)", value: "h264_amf" },
  { label: "h264_mf (Windows)", value: "h264_mf" },
  { label: "h264_nvenc (NVIDIA)", value: "h264_nvenc" },
  { label: "h264_qsv (Intel)", value: "h264_qsv" },
  { label: "h264_videotoolbox (macOS)", value: "h264_videotoolbox" },
];

function parseClampedInt(raw: string, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

interface StorageSystemFormProps {
  settings?: SettingsResponse;
  bootstrap?: BootstrapInfo;
  backendInfo?: BackendInfo;
  onOpenConnection?: () => void;
  onDisconnectRemote?: () => void;
  onSaved: () => void;
}

export function StorageSystemForm({
  settings,
  bootstrap,
  backendInfo,
  onOpenConnection,
  onDisconnectRemote,
  onSaved,
}: StorageSystemFormProps) {
  const [storagePath, setStoragePath] = useState("");
  const [whisper, setWhisper] = useState<Record<string, unknown>>({});
  const [proxy, setProxy] = useState<Record<string, unknown>>({});
  const [diagnostics, setDiagnostics] = useState<Record<string, unknown>>({});
  const [videoCodec, setVideoCodec] = useState("libx264");
  const [maxConcurrentText, setMaxConcurrentText] = useState("5");
  const [clipConcurrencyText, setClipConcurrencyText] = useState("1");
  const [busy, setBusy] = useState(false);

  const isRemote = backendInfo?.isRemote ?? bootstrap?.remote_mode ?? false;
  const canEditStorage = !isRemote && (bootstrap?.capabilities?.can_edit_storage ?? true);
  const canOpenFolder =
    !isRemote && (isTauriRuntime() || (bootstrap?.capabilities?.can_open_folder ?? true));

  const machine = bootstrap?.machine;
  const availableCodecs = machine?.available_video_codecs;
  const codecsProbed = machine?.codecs_probed ?? false;
  const availableCodecSet =
    codecsProbed && availableCodecs && availableCodecs.length > 0 ? new Set(availableCodecs) : null;
  const codecOptions = VIDEO_CODEC_OPTIONS.map((opt) => {
    const supported = !availableCodecSet || availableCodecSet.has(opt.value);
    return {
      ...opt,
      disabled: !supported && opt.value !== videoCodec,
      description: supported ? undefined : "Máy này không hỗ trợ",
    };
  });

  const cudaAvailable = machine?.cuda_available ?? true;
  const whisperDeviceOptions = [
    { label: "CPU", value: "cpu" },
    {
      label: "CUDA (GPU)",
      value: "cuda",
      disabled: !cudaAvailable && String(whisper.device ?? "cpu") !== "cuda",
      description: cudaAvailable ? undefined : "Không có GPU CUDA",
    },
  ];

  useEffect(() => {
    setStoragePath(
      settings?.storage.configured_directory || settings?.storage.active_directory || "",
    );
    setWhisper(settings?.sections.whisper ?? {});
    setProxy(settings?.sections.proxy ?? {});
    setDiagnostics(settings?.sections.diagnostics ?? {});

    const appSection = settings?.sections.app ?? {};
    setVideoCodec(String(appSection.video_codec ?? "libx264"));
    setMaxConcurrentText(String(appSection.max_concurrent_tasks ?? 5));
    setClipConcurrencyText(String(appSection.video_clip_concurrency ?? 1));
  }, [settings]);

  async function handlePickFolder() {
    const picked = await pickStorageDirectory(storagePath);
    if (picked) {
      setStoragePath(picked);
    }
  }

  async function handleSaveStorage() {
    if (!storagePath.trim()) return;
    setBusy(true);
    try {
      await saveStorageDirectory(storagePath.trim());
      onSaved();
      toast.success("Đã lưu thư mục mới (khởi động lại để áp dụng)");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Đường dẫn không hợp lệ");
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSystem() {
    const initialApp = settings?.sections.app ?? {};
    const initialMaxTasks = parseClampedInt(String(initialApp.max_concurrent_tasks ?? 5), 5, 1, 10);
    const initialClipConc = parseClampedInt(
      String(initialApp.video_clip_concurrency ?? 1),
      1,
      1,
      8,
    );
    const nextMaxTasks = parseClampedInt(maxConcurrentText, initialMaxTasks, 1, 10);
    const nextClipConc = parseClampedInt(clipConcurrencyText, initialClipConc, 1, 8);

    const appDraft = {
      ...initialApp,
      video_codec: videoCodec,
      max_concurrent_tasks: nextMaxTasks,
      video_clip_concurrency: nextClipConc,
    };

    const payload: Record<string, Record<string, unknown>> = {};
    const aDirty = buildDirtySectionPatch(appDraft, initialApp);
    const wDirty = buildDirtySectionPatch(whisper, settings?.sections.whisper ?? {});
    const pDirty = buildDirtySectionPatch(proxy, settings?.sections.proxy ?? {});
    const dDirty = buildDirtySectionPatch(diagnostics, settings?.sections.diagnostics ?? {});
    if (Object.keys(aDirty).length > 0) payload.app = aDirty;
    if (Object.keys(wDirty).length > 0) payload.whisper = wDirty;
    if (Object.keys(pDirty).length > 0) payload.proxy = pDirty;
    if (Object.keys(dDirty).length > 0) payload.diagnostics = dDirty;
    if (Object.keys(payload).length === 0) return;

    setBusy(true);
    try {
      await patchSettings(payload);
      onSaved();
      if ("max_concurrent_tasks" in aDirty) {
        toast.success("Đã lưu (khởi động lại backend để đổi số tác vụ)");
      } else {
        toast.success("Đã lưu cấu hình hệ thống");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình thất bại");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <AppCard title={VI.remoteServerTitle}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-foreground">
              <Server className="size-4 shrink-0 text-muted-foreground" />
              <span className="font-semibold">{backendInfo?.serverName || VI.localServerName}</span>
              <AppBadge
                size="sm"
                variant="neutral"
                label={isRemote ? VI.serverRemoteBadge : VI.serverLocalBadge}
              />
              <span className="truncate font-mono text-muted-foreground">
                {backendInfo?.baseUrl || DEFAULT_LOCAL_BACKEND_URL}
              </span>
            </div>
            {machine && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <AppBadge size="sm" variant="outline" label={machine.hostname} />
                <AppBadge size="sm" variant="neutral" label={`${machine.cpu_threads} luồng CPU`} />
                {bootstrap?.video_codec_effective && (
                  <AppBadge
                    size="sm"
                    variant={bootstrap.video_codec_fallback ? "warning" : "success"}
                    label={bootstrap.video_codec_effective}
                  />
                )}
                <AppBadge
                  size="sm"
                  variant="neutral"
                  label={
                    bootstrap?.whisper?.backend === "http" ? "Whisper Vulkan" : "Whisper cục bộ"
                  }
                />
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            {onOpenConnection && (
              <AppButton size="sm" variant="outline" onClick={onOpenConnection}>
                {VI.remoteChangeBtn}
              </AppButton>
            )}
            {isRemote && onDisconnectRemote && !backendInfo?.configuredByEnv && (
              <AppButton size="sm" variant="danger" onClick={onDisconnectRemote}>
                {VI.remoteDisconnectBtn}
              </AppButton>
            )}
          </div>
        </div>
      </AppCard>

      <McpAgentCard bootstrap={bootstrap} backendInfo={backendInfo} />

      <AppCard title="Lưu trữ dữ liệu">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[240px] flex-1">
              <AppInput
                label="Thư mục lưu trữ"
                placeholder="Documents/MoneyPrinterProMaxPlus/storage"
                value={storagePath}
                disabled={!canEditStorage}
                onChange={setStoragePath}
              />
            </div>
            {canEditStorage && settings?.storage.can_pick_directory && (
              <AppButton variant="outline" onClick={handlePickFolder}>
                {VI.pickFolderBtn}
              </AppButton>
            )}
            {canOpenFolder && (
              <AppButton
                variant="secondary"
                iconLeft={<FolderOpen className="size-3.5" />}
                onClick={() => {
                  const openTarget =
                    settings?.storage.configured_directory ||
                    settings?.storage.active_directory ||
                    storagePath;
                  void openPathInExplorer(openTarget).catch((err) => {
                    toast.error(err instanceof Error ? err.message : "Không thể mở thư mục");
                  });
                }}
              >
                {VI.openFolderBtn}
              </AppButton>
            )}
            {canEditStorage && (
              <AppButton variant="primary" loading={busy} onClick={handleSaveStorage}>
                Lưu thư mục
              </AppButton>
            )}
          </div>
          {!canEditStorage && (
            <p className="m-0 text-xs text-muted-foreground">Cấu hình qua biến MPT_HOME</p>
          )}
          <p className="m-0 text-xs text-muted-foreground">
            Tệp cấu hình: {settings?.config_file ?? "config.toml"}
          </p>
          {bootstrap?.last_backup && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
              <span>Sao lưu R2: {bootstrap.last_backup.last_run_utc || "-"}</span>
              <AppBadge
                size="sm"
                variant={bootstrap.last_backup.ok ? "success" : "danger"}
                label={bootstrap.last_backup.ok ? "OK" : "Lỗi"}
              />
            </div>
          )}
        </div>
      </AppCard>

      <AppCard title="Render & GPU">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <AppDropdown
              label="Video codec"
              searchable={false}
              options={codecOptions}
              value={videoCodec}
              onChange={(next) => setVideoCodec(next ?? "libx264")}
            />
            {bootstrap?.video_codec_effective && (
              <div className="flex items-center gap-1.5 text-xs">
                <AppBadge
                  size="sm"
                  variant={bootstrap.video_codec_fallback ? "warning" : "neutral"}
                  label={bootstrap.video_codec_effective}
                />
                {bootstrap.video_codec_fallback && (
                  <span className="text-muted-foreground">Đã chuyển về CPU</span>
                )}
              </div>
            )}
          </div>
          <AppInput
            type="number"
            label="Tác vụ song song"
            min={1}
            max={10}
            value={maxConcurrentText}
            onChange={setMaxConcurrentText}
          />
          <AppInput
            type="number"
            label="Luồng cắt ghép"
            min={1}
            max={8}
            value={clipConcurrencyText}
            onChange={setClipConcurrencyText}
          />
        </div>
      </AppCard>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <AppCard title="Nhận dạng giọng nói (Whisper)">
          <div className="flex flex-col gap-3">
            {bootstrap?.whisper?.backend === "http" && (
              <p className="m-0 text-xs text-accent-fg">
                Vulkan/HTTP: {bootstrap.whisper.endpoint} - Mục dưới chỉ dùng khi dự phòng CPU
              </p>
            )}
            <AppDropdown
              label="Mô hình"
              searchable={false}
              options={["tiny", "base", "small", "medium", "large-v3"].map((m) => ({
                label: m,
                value: m,
              }))}
              value={String(whisper.model_size ?? "large-v3")}
              onChange={(next) =>
                setWhisper((prev) => ({ ...prev, model_size: next ?? "large-v3" }))
              }
            />
            <div className="grid grid-cols-2 gap-3">
              <AppDropdown
                label="Thiết bị"
                searchable={false}
                options={whisperDeviceOptions}
                value={String(whisper.device ?? "cpu")}
                onChange={(next) => setWhisper((prev) => ({ ...prev, device: next ?? "cpu" }))}
              />
              <AppDropdown
                label="Độ chính xác"
                searchable={false}
                options={[
                  { label: "int8", value: "int8" },
                  { label: "float16", value: "float16" },
                  { label: "int8_float16", value: "int8_float16" },
                ]}
                value={String(whisper.compute_type ?? "int8")}
                onChange={(next) =>
                  setWhisper((prev) => ({ ...prev, compute_type: next ?? "int8" }))
                }
              />
            </div>
            <AppDropdown
              label="Mức ghi nhật ký"
              searchable={false}
              options={["DEBUG", "INFO", "WARNING", "ERROR"].map((lvl) => ({
                label: lvl,
                value: lvl,
              }))}
              value={String(diagnostics.log_level ?? "DEBUG")}
              onChange={(next) =>
                setDiagnostics((prev) => ({ ...prev, log_level: next ?? "DEBUG" }))
              }
            />
            <AppToggle
              checked={Boolean(diagnostics.log_requests)}
              onChange={(next) => setDiagnostics((prev) => ({ ...prev, log_requests: next }))}
              label="Ghi chi tiết yêu cầu API"
            />
          </div>
        </AppCard>

        <AppCard title="Máy chủ Proxy">
          <div className="flex flex-col gap-3">
            <AppInput
              type="password"
              revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
              label="Proxy HTTP"
              placeholder={
                settings?.secrets.proxy?.http?.configured
                  ? MASKED_PLACEHOLDER
                  : "http://127.0.0.1:7890"
              }
              value={String(proxy.http ?? "") === MASK_SENTINEL ? "" : String(proxy.http ?? "")}
              onChange={(next) => setProxy((prev) => ({ ...prev, http: next }))}
            />
            <AppInput
              type="password"
              revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
              label="Proxy HTTPS"
              placeholder={
                settings?.secrets.proxy?.https?.configured
                  ? MASKED_PLACEHOLDER
                  : "http://127.0.0.1:7890"
              }
              value={String(proxy.https ?? "") === MASK_SENTINEL ? "" : String(proxy.https ?? "")}
              onChange={(next) => setProxy((prev) => ({ ...prev, https: next }))}
            />
          </div>
        </AppCard>
      </div>

      <div>
        <AppButton
          variant="primary"
          iconLeft={<Save className="size-3.5" />}
          loading={busy}
          onClick={handleSaveSystem}
        >
          {VI.saveSettingsBtn}
        </AppButton>
      </div>
    </div>
  );
}

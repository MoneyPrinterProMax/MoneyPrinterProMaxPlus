import { FolderOpen, Save } from "lucide-react";
import { useEffect, useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppToggle } from "../../components/ui/AppToggle";
import { patchSettings, type SettingsResponse, saveStorageDirectory } from "../../shared/api";
import { MASKED_PLACEHOLDER, VI } from "../../shared/i18n";
import { openPathInExplorer, pickStorageDirectory } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { buildDirtySectionPatch, MASK_SENTINEL } from "./utils/settingsMask";

interface StorageSystemFormProps {
  settings?: SettingsResponse;
  onSaved: () => void;
}

export function StorageSystemForm({ settings, onSaved }: StorageSystemFormProps) {
  const [storagePath, setStoragePath] = useState("");
  const [whisper, setWhisper] = useState<Record<string, unknown>>({});
  const [proxy, setProxy] = useState<Record<string, unknown>>({});
  const [diagnostics, setDiagnostics] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setStoragePath(
      settings?.storage.configured_directory || settings?.storage.active_directory || "",
    );
    setWhisper(settings?.sections.whisper ?? {});
    setProxy(settings?.sections.proxy ?? {});
    setDiagnostics(settings?.sections.diagnostics ?? {});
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
    const payload: Record<string, Record<string, unknown>> = {};
    const wDirty = buildDirtySectionPatch(whisper, settings?.sections.whisper ?? {});
    const pDirty = buildDirtySectionPatch(proxy, settings?.sections.proxy ?? {});
    const dDirty = buildDirtySectionPatch(diagnostics, settings?.sections.diagnostics ?? {});
    if (Object.keys(wDirty).length > 0) payload.whisper = wDirty;
    if (Object.keys(pDirty).length > 0) payload.proxy = pDirty;
    if (Object.keys(dDirty).length > 0) payload.diagnostics = dDirty;
    if (Object.keys(payload).length === 0) return;

    setBusy(true);
    try {
      await patchSettings(payload);
      onSaved();
      toast.success("Đã lưu cấu hình hệ thống");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình thất bại");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <AppCard title="Lưu trữ dữ liệu">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[240px] flex-1">
              <AppInput
                label="Thư mục lưu trữ"
                placeholder="Documents/MoneyPrinterProMaxPlus/storage"
                value={storagePath}
                onChange={setStoragePath}
              />
            </div>
            {settings?.storage.can_pick_directory && (
              <AppButton variant="outline" onClick={handlePickFolder}>
                {VI.pickFolderBtn}
              </AppButton>
            )}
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
            <AppButton variant="primary" loading={busy} onClick={handleSaveStorage}>
              Lưu thư mục
            </AppButton>
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            Tệp cấu hình: {settings?.config_file ?? "config.toml"}
          </p>
        </div>
      </AppCard>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <AppCard title="Nhận dạng giọng nói (Whisper)">
          <div className="flex flex-col gap-3">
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
                options={[
                  { label: "CPU", value: "cpu" },
                  { label: "CUDA (GPU)", value: "cuda" },
                ]}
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

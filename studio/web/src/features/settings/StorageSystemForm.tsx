import { FolderOpen, Save } from "lucide-react";
import { useEffect, useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppToggle } from "../../components/ui/AppToggle";
import { patchSettings, type SettingsResponse, saveStorageDirectory } from "../../shared/api";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { openPathInExplorer, pickStorageDirectory } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { buildDirtySectionPatch, MASK_SENTINEL } from "./utils/settingsMask";

interface StorageSystemFormProps {
  locale: Locale;
  settings?: SettingsResponse;
  onSaved: () => void;
}

export function StorageSystemForm({ locale, settings, onSaved }: StorageSystemFormProps) {
  const t = MESSAGES[locale];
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
      toast.success(
        locale === "vi"
          ? "Đã lưu thư mục mới (khởi động lại để áp dụng)"
          : "Storage folder saved (restart required)",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Invalid path");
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
      toast.success(locale === "vi" ? "Đã lưu cấu hình hệ thống" : "System settings saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <AppCard title={locale === "vi" ? "Thư mục lưu trữ Desktop" : "Desktop storage folder"}>
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[240px] flex-1">
              <AppInput
                label="MPT_DESKTOP_STORAGE_DIR"
                placeholder="Documents/MoneyPrinterProMaxPlus/storage"
                value={storagePath}
                onChange={setStoragePath}
              />
            </div>
            {settings?.storage.can_pick_directory && (
              <AppButton variant="outline" onClick={handlePickFolder}>
                {t.pickFolderBtn}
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
                  toast.error(err instanceof Error ? err.message : "Open failed");
                });
              }}
            >
              {t.openFolderBtn}
            </AppButton>
            <AppButton variant="primary" loading={busy} onClick={handleSaveStorage}>
              {t.saveSettingsBtn}
            </AppButton>
          </div>
          <p className="m-0 text-[11px] text-muted-foreground">
            Config: {settings?.config_file ?? "config.toml"}
          </p>
        </div>
      </AppCard>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <AppCard title="Whisper & Diagnostics">
          <div className="flex flex-col gap-2.5">
            <AppDropdown
              label="Whisper model"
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
            <div className="grid grid-cols-2 gap-2">
              <AppDropdown
                label="Device"
                searchable={false}
                options={[
                  { label: "CPU", value: "cpu" },
                  { label: "CUDA", value: "cuda" },
                ]}
                value={String(whisper.device ?? "cpu")}
                onChange={(next) => setWhisper((prev) => ({ ...prev, device: next ?? "cpu" }))}
              />
              <AppDropdown
                label="Compute"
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
              label="Log level"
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
              label="Trace API requests"
            />
          </div>
        </AppCard>

        <AppCard title="Proxy">
          <div className="flex flex-col gap-2.5">
            <AppInput
              type="password"
              revealToggleLabel={{ show: t.showSecret, hide: t.hideSecret }}
              label="HTTP Proxy"
              placeholder={
                settings?.secrets.proxy?.http?.configured ? MASK_SENTINEL : "http://127.0.0.1:7890"
              }
              value={String(proxy.http ?? "") === MASK_SENTINEL ? "" : String(proxy.http ?? "")}
              onChange={(next) => setProxy((prev) => ({ ...prev, http: next }))}
            />
            <AppInput
              type="password"
              revealToggleLabel={{ show: t.showSecret, hide: t.hideSecret }}
              label="HTTPS Proxy"
              placeholder={
                settings?.secrets.proxy?.https?.configured ? MASK_SENTINEL : "http://127.0.0.1:7890"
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
          {t.saveSettingsBtn}
        </AppButton>
      </div>
    </div>
  );
}

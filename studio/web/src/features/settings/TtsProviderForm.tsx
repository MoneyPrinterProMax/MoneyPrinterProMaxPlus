import { Save } from "lucide-react";
import { useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { patchSettings, type SettingsResponse } from "../../shared/api";
import { MASKED_PLACEHOLDER, VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { buildDirtySectionPatch, MASK_SENTINEL } from "./utils/settingsMask";

interface TtsProviderFormProps {
  settings?: SettingsResponse;
  onSaved: () => void;
}

const MATERIAL_KEY_FIELDS = [
  "pexels_api_keys",
  "pixabay_api_keys",
  "coverr_api_keys",
  "wavespeed_api_keys",
] as const;

const MATERIAL_LABELS_VI: Record<(typeof MATERIAL_KEY_FIELDS)[number], string> = {
  pexels_api_keys: "Khóa Pexels",
  pixabay_api_keys: "Khóa Pixabay",
  coverr_api_keys: "Khóa Coverr",
  wavespeed_api_keys: "Khóa WaveSpeed",
};

const FIELD_LABELS_VI: Record<string, string> = {
  api_key: "Khóa API",
  speech_key: "Khóa Speech",
  speech_region: "Khu vực (Region)",
  base_url: "Đường dẫn API",
  model_id: "Mô hình",
  model: "Mô hình",
  voice_id: "Mã giọng đọc",
};

const TTS_SECTIONS = [
  { section: "azure", label: "Azure Speech", keys: ["speech_key", "speech_region"] },
  { section: "siliconflow", label: "SiliconFlow TTS", keys: ["api_key"] },
  {
    section: "minimax_tts",
    label: "MiniMax TTS",
    keys: ["api_key", "base_url", "model_id", "voice_id"],
  },
  { section: "elevenlabs", label: "ElevenLabs", keys: ["api_key", "model_id"] },
  { section: "fish_audio", label: "Fish Audio", keys: ["api_key", "model"] },
  { section: "kokoro", label: "Kokoro TTS", keys: ["base_url", "api_key", "model_id"] },
  { section: "chatterbox", label: "Chatterbox", keys: ["base_url", "api_key", "model_id"] },
  { section: "voxcpm", label: "VoxCPM", keys: ["base_url", "api_key", "model_id", "voice_id"] },
] as const;

export function TtsProviderForm({ settings, onSaved }: TtsProviderFormProps) {
  const [sectionsDraft, setSectionsDraft] = useState<Record<string, Record<string, unknown>>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSectionsDraft(settings?.sections ?? {});
  }, [settings]);

  function updateField(section: string, key: string, value: string) {
    setSectionsDraft((prev) => ({
      ...prev,
      [section]: {
        ...(prev[section] ?? {}),
        [key]: value,
      },
    }));
  }

  async function handleSave() {
    const payload: Record<string, Record<string, unknown>> = {};
    const initialSections = settings?.sections ?? {};

    const appDirty = buildDirtySectionPatch(
      sectionsDraft.app ?? {},
      initialSections.app ?? {},
      MATERIAL_KEY_FIELDS,
    );
    if (Object.keys(appDirty).length > 0) payload.app = appDirty;

    for (const item of TTS_SECTIONS) {
      const dirty = buildDirtySectionPatch(
        sectionsDraft[item.section] ?? {},
        initialSections[item.section] ?? {},
      );
      if (Object.keys(dirty).length > 0) {
        payload[item.section] = dirty;
      }
    }

    if (Object.keys(payload).length === 0) return;
    setBusy(true);
    try {
      await patchSettings(payload);
      onSaved();
      toast.success("Đã lưu khóa giọng đọc và nguồn tư liệu");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình thất bại");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <AppCard title="Khóa nguồn tư liệu">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {MATERIAL_KEY_FIELDS.map((key) => {
            const meta = settings?.secrets.app?.[key];
            const raw = sectionsDraft.app?.[key];
            const displayVal = Array.isArray(raw)
              ? raw[0] === MASK_SENTINEL
                ? ""
                : raw.join(", ")
              : raw === MASK_SENTINEL
                ? ""
                : String(raw ?? "");
            return (
              <div key={key} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-medium text-foreground">
                    {MATERIAL_LABELS_VI[key]}
                  </span>
                  {meta?.configured && <AppBadge size="sm" variant="success" label={meta.masked} />}
                </div>
                <AppInput
                  type="password"
                  revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                  placeholder={
                    meta?.configured ? MASKED_PLACEHOLDER : "Nhập khóa, cách nhau dấu phẩy"
                  }
                  value={displayVal}
                  onChange={(next) => updateField("app", key, next)}
                />
              </div>
            );
          })}
        </div>
      </AppCard>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {TTS_SECTIONS.map((group) => (
          <AppCard key={group.section} title={group.label}>
            <div className="flex flex-col gap-3">
              {group.keys.map((key) => {
                const secretMeta = settings?.secrets[group.section]?.[key];
                const isSecret = Boolean(secretMeta);
                const rawVal = String(sectionsDraft[group.section]?.[key] ?? "");
                return (
                  <div key={key} className="flex flex-col gap-1.5">
                    {isSecret && secretMeta?.configured && (
                      <div className="flex justify-end">
                        <AppBadge size="sm" variant="success" label={secretMeta.masked} />
                      </div>
                    )}
                    <AppInput
                      type={isSecret ? "password" : "text"}
                      revealToggleLabel={
                        isSecret ? { show: VI.showSecret, hide: VI.hideSecret } : undefined
                      }
                      label={FIELD_LABELS_VI[key] ?? key}
                      placeholder={isSecret && secretMeta?.configured ? MASKED_PLACEHOLDER : ""}
                      value={rawVal === MASK_SENTINEL ? "" : rawVal}
                      onChange={(next) => updateField(group.section, key, next)}
                    />
                  </div>
                );
              })}
            </div>
          </AppCard>
        ))}
      </div>

      <div>
        <AppButton
          variant="primary"
          iconLeft={<Save className="size-3.5" />}
          loading={busy}
          onClick={handleSave}
        >
          {VI.saveSettingsBtn}
        </AppButton>
      </div>
    </div>
  );
}

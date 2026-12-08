import { Save } from "lucide-react";
import { useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { patchSettings, type SettingsResponse } from "../../shared/api";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { buildDirtySectionPatch, MASK_SENTINEL } from "./utils/settingsMask";

interface TtsProviderFormProps {
  locale: Locale;
  settings?: SettingsResponse;
  onSaved: () => void;
}

const MATERIAL_KEY_FIELDS = [
  "pexels_api_keys",
  "pixabay_api_keys",
  "coverr_api_keys",
  "wavespeed_api_keys",
] as const;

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

export function TtsProviderForm({ locale, settings, onSaved }: TtsProviderFormProps) {
  const t = MESSAGES[locale];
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
      toast.success(locale === "vi" ? "Đã lưu khóa TTS và nguồn video" : "Saved TTS & media keys");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <AppCard title={locale === "vi" ? "Khóa nguồn tư liệu" : "Stock & AI video keys"}>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
              <div key={key} className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold">{key}</span>
                  {meta?.configured && <AppBadge size="sm" variant="success" label={meta.masked} />}
                </div>
                <AppInput
                  type="password"
                  revealToggleLabel={{ show: t.showSecret, hide: t.hideSecret }}
                  placeholder={meta?.configured ? MASK_SENTINEL : "key1, key2"}
                  value={displayVal}
                  onChange={(next) => updateField("app", key, next)}
                />
              </div>
            );
          })}
        </div>
      </AppCard>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {TTS_SECTIONS.map((group) => (
          <AppCard key={group.section} title={group.label}>
            <div className="flex flex-col gap-2">
              {group.keys.map((key) => {
                const secretMeta = settings?.secrets[group.section]?.[key];
                const isSecret = Boolean(secretMeta);
                const rawVal = String(sectionsDraft[group.section]?.[key] ?? "");
                return (
                  <div key={key} className="flex flex-col gap-1">
                    {isSecret && secretMeta?.configured && (
                      <div className="flex justify-end">
                        <AppBadge size="sm" variant="success" label={secretMeta.masked} />
                      </div>
                    )}
                    <AppInput
                      type={isSecret ? "password" : "text"}
                      revealToggleLabel={
                        isSecret ? { show: t.showSecret, hide: t.hideSecret } : undefined
                      }
                      label={key}
                      placeholder={isSecret && secretMeta?.configured ? MASK_SENTINEL : ""}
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
          {t.saveSettingsBtn}
        </AppButton>
      </div>
    </div>
  );
}

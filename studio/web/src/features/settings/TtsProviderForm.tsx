import { RotateCcw, Save } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { patchSettings, type SettingsResponse } from "../../shared/api";
import { MASKED_PLACEHOLDER, VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { buildDirtySectionPatch, MASK_SENTINEL, parseKeyList } from "./utils/settingsMask";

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
  { section: "azure", label: "Azure Speech", keys: ["speech_key", "speech_region"], local: false },
  { section: "siliconflow", label: "SiliconFlow TTS", keys: ["api_key"], local: false },
  {
    section: "minimax_tts",
    label: "MiniMax TTS",
    keys: ["api_key", "base_url", "model_id", "voice_id"],
    local: false,
  },
  { section: "elevenlabs", label: "ElevenLabs", keys: ["api_key", "model_id"], local: false },
  { section: "fish_audio", label: "Fish Audio", keys: ["api_key", "model"], local: false },
  {
    section: "kokoro",
    label: "Kokoro TTS",
    keys: ["base_url", "api_key", "model_id"],
    local: true,
  },
  {
    section: "chatterbox",
    label: "Chatterbox",
    keys: ["base_url", "api_key", "model_id"],
    local: true,
  },
  {
    section: "voxcpm",
    label: "VoxCPM",
    keys: ["base_url", "api_key", "model_id", "voice_id"],
    local: true,
  },
] as const;

type TtsSectionId = (typeof TTS_SECTIONS)[number]["section"];

function buildTtsPayload(
  sectionsDraft: Record<string, Record<string, unknown>>,
  initialSections: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const payload: Record<string, Record<string, unknown>> = {};

  const appDraft = sectionsDraft.app ?? {};
  const initialApp = initialSections.app ?? {};
  const appDirty: Record<string, unknown> = {};
  for (const key of MATERIAL_KEY_FIELDS) {
    const val = appDraft[key];
    if (typeof val !== "string") continue;
    if (val.trim() === MASK_SENTINEL) continue;
    const parsed = parseKeyList(val);
    if (JSON.stringify(parsed) !== JSON.stringify(initialApp[key] ?? [])) {
      appDirty[key] = parsed;
    }
  }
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

  return payload;
}

export function TtsProviderForm({ settings, onSaved }: TtsProviderFormProps) {
  const [sectionsDraft, setSectionsDraft] = useState<Record<string, Record<string, unknown>>>({});
  const [selectedEngine, setSelectedEngine] = useState<TtsSectionId>("azure");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSectionsDraft(settings?.sections ?? {});
    const configuredSection = TTS_SECTIONS.find((group) => {
      const secSecrets = settings?.secrets[group.section] ?? {};
      const hasSecret = Object.values(secSecrets).some((meta) => meta?.configured);
      const baseUrl = String(settings?.sections[group.section]?.base_url ?? "").trim();
      return hasSecret || Boolean(baseUrl);
    });
    if (configuredSection) {
      setSelectedEngine(configuredSection.section);
    }
  }, [settings]);

  const dirtyPayload = useMemo(
    () => buildTtsPayload(sectionsDraft, settings?.sections ?? {}),
    [sectionsDraft, settings],
  );
  const isDirty = Object.keys(dirtyPayload).length > 0;

  const activeGroup =
    TTS_SECTIONS.find((item) => item.section === selectedEngine) ?? TTS_SECTIONS[0];

  function updateField(section: string, key: string, value: string) {
    setSectionsDraft((prev) => ({
      ...prev,
      [section]: {
        ...(prev[section] ?? {}),
        [key]: value,
      },
    }));
  }

  function handleReset() {
    setSectionsDraft(settings?.sections ?? {});
  }

  async function handleSave() {
    const payload = buildTtsPayload(sectionsDraft, settings?.sections ?? {});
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

  function isEngineConfigured(group: (typeof TTS_SECTIONS)[number]): boolean {
    const secSecrets = settings?.secrets[group.section] ?? {};
    const hasSecret = Object.values(secSecrets).some((meta) => meta?.configured);
    const secDraft = sectionsDraft[group.section] ?? {};
    const hasDraftInput = group.keys.some((key) => {
      const raw = String(secDraft[key] ?? "").trim();
      return (
        Boolean(raw) && raw !== MASK_SENTINEL && (key === "base_url" || Boolean(secSecrets[key]))
      );
    });
    return hasSecret || hasDraftInput;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2 sm:px-5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 text-section font-semibold tracking-[-0.01em] text-foreground">
            {VI.ttsTab}
          </h2>
          <AppBadge size="sm" variant="success" label="Edge TTS miễn phí sẵn sàng" />
          {isDirty && <AppBadge size="sm" variant="warning" label="Chưa lưu" />}
        </div>
        <div className="flex items-center gap-2">
          {isDirty && (
            <AppButton
              size="sm"
              variant="ghost"
              iconLeft={<RotateCcw className="size-3.5" />}
              onClick={handleReset}
            >
              Hoàn tác
            </AppButton>
          )}
          <AppButton
            size="sm"
            variant="primary"
            iconLeft={<Save className="size-3.5" />}
            loading={busy}
            onClick={() => void handleSave()}
          >
            {VI.saveSettingsBtn}
          </AppButton>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
        <AppCard title="Nguồn tư liệu video Stock">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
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
                <AppInput
                  key={key}
                  type="password"
                  label={MATERIAL_LABELS_VI[key]}
                  labelAction={
                    meta?.configured ? (
                      <AppBadge size="sm" variant="success" label={meta.masked} />
                    ) : undefined
                  }
                  revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                  placeholder={
                    meta?.configured ? MASKED_PLACEHOLDER : "Nhập khóa, cách nhau dấu phẩy"
                  }
                  value={displayVal}
                  onChange={(next) => updateField("app", key, next)}
                />
              );
            })}
          </div>
        </AppCard>

        <section
          aria-label="Cấu hình engine giọng đọc"
          className="grid grid-cols-1 overflow-hidden rounded-[12px] border border-border bg-card md:grid-cols-[224px_minmax(0,1fr)] lg:grid-cols-[260px_minmax(0,1fr)]"
        >
          <aside className="flex flex-col gap-1 border-b border-border bg-muted/30 p-2.5 md:border-r md:border-b-0">
            <h3 className="m-0 px-2 py-1 text-label font-semibold text-foreground">
              Engine giọng đọc
            </h3>
            <div className="flex flex-col gap-1">
              {TTS_SECTIONS.map((group) => {
                const selected = group.section === activeGroup.section;
                const configured = isEngineConfigured(group);
                return (
                  <button
                    key={group.section}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setSelectedEngine(group.section)}
                    className={[
                      "ui-transition flex min-h-9 w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px]",
                      selected
                        ? "bg-accent-soft font-semibold text-accent-fg"
                        : "font-medium text-foreground hover:bg-secondary",
                    ].join(" ")}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={[
                          "size-1.5 shrink-0 rounded-full",
                          configured ? "bg-emerald-500" : "bg-muted-foreground/40",
                        ].join(" ")}
                      />
                      <span className="truncate">{group.label}</span>
                    </span>
                    {configured ? (
                      <AppBadge size="sm" variant="success" label="Có khóa" className="shrink-0" />
                    ) : group.local ? (
                      <AppBadge size="sm" variant="neutral" label="Local" className="shrink-0" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </aside>

          <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <h3 className="m-0 text-section font-semibold text-foreground">
                {activeGroup.label}
              </h3>
              <AppBadge
                size="sm"
                variant={isEngineConfigured(activeGroup) ? "success" : "neutral"}
                label={isEngineConfigured(activeGroup) ? "Đã cấu hình" : "Chưa nhập khóa"}
              />
            </div>

            <div className="grid max-w-3xl grid-cols-1 gap-3.5 md:grid-cols-2">
              {activeGroup.keys.map((key) => {
                const secretMeta = settings?.secrets[activeGroup.section]?.[key];
                const isSecret = Boolean(secretMeta);
                const rawVal = String(sectionsDraft[activeGroup.section]?.[key] ?? "");
                return (
                  <AppInput
                    key={`${activeGroup.section}-${key}`}
                    type={isSecret ? "password" : "text"}
                    label={FIELD_LABELS_VI[key] ?? key}
                    labelAction={
                      isSecret && secretMeta?.configured ? (
                        <AppBadge size="sm" variant="success" label={secretMeta.masked} />
                      ) : undefined
                    }
                    revealToggleLabel={
                      isSecret ? { show: VI.showSecret, hide: VI.hideSecret } : undefined
                    }
                    placeholder={isSecret && secretMeta?.configured ? MASKED_PLACEHOLDER : ""}
                    value={rawVal === MASK_SENTINEL ? "" : rawVal}
                    onChange={(next) => updateField(activeGroup.section, key, next)}
                  />
                );
              })}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

import { Volume2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown, type DropdownOption } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  type CatalogsResponse,
  fetchVoicePreviewBlobUrl,
  type TaskVideoPayload,
} from "../../shared/api";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { AdvancedSchemaFields } from "./AdvancedSchemaFields";

interface MediaVoiceStylePanelProps {
  locale: Locale;
  catalogs?: CatalogsResponse;
  params: TaskVideoPayload;
  onChange: (patch: Partial<TaskVideoPayload>) => void;
  onOpenUpload: () => void;
}

const ASPECTS: Array<TaskVideoPayload["video_aspect"]> = ["9:16", "16:9", "1:1"];

export function MediaVoiceStylePanel({
  locale,
  catalogs,
  params,
  onChange,
  onOpenUpload,
}: MediaVoiceStylePanelProps) {
  const t = MESSAGES[locale];
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const voiceOptions = useMemo<DropdownOption<string>[]>(() => {
    const groups = catalogs?.voice_groups ?? [];
    const options: DropdownOption<string>[] = [];
    for (const group of groups) {
      for (const voice of group.voices) {
        options.push({
          value: voice,
          label: voice,
          description: group.label,
          searchText: `${group.provider} ${group.label} ${voice}`,
        });
      }
    }
    return options;
  }, [catalogs]);

  const selectedVoiceGroup = useMemo(() => {
    const groups = catalogs?.voice_groups ?? [];
    return groups.find((group) => group.voices.includes(params.voice_name));
  }, [catalogs, params.voice_name]);

  const supportsRate = selectedVoiceGroup?.supports_rate ?? true;

  const sourceOptions = useMemo<DropdownOption<string>[]>(() => {
    return (catalogs?.video_sources ?? []).map((src) => ({
      value: src.id,
      label: src.id,
      description: src.category,
    }));
  }, [catalogs]);

  const selectedSource = useMemo(
    () => (catalogs?.video_sources ?? []).find((s) => s.id === params.video_source),
    [catalogs, params.video_source],
  );

  const fontOptions = useMemo<DropdownOption<string>[]>(() => {
    return (catalogs?.fonts ?? []).map((font) => ({
      value: font.value,
      label: font.label,
      iconRight: font.vietnamese_ready ? (
        <AppBadge size="sm" variant="default" label="VI" />
      ) : undefined,
    }));
  }, [catalogs]);

  const bgmOptions = useMemo<DropdownOption<string>[]>(() => {
    const items: DropdownOption<string>[] = [
      { value: "random", label: locale === "vi" ? "Ngẫu nhiên" : "Random" },
      { value: "", label: locale === "vi" ? "Tắt nhạc nền" : "No BGM" },
    ];
    for (const bgm of catalogs?.bgm_files ?? []) {
      items.push({ value: bgm.file, label: bgm.name });
    }
    return items;
  }, [catalogs, locale]);

  async function handleVoicePreview() {
    if (!params.voice_name.trim()) return;
    setPreviewBusy(true);
    try {
      const nextUrl = await fetchVoicePreviewBlobUrl({
        voice_name: params.voice_name,
        voice_rate: supportsRate ? params.voice_rate : 1.0,
      });
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(nextUrl);
      setTimeout(() => {
        audioRef.current?.play().catch(() => {});
      }, 20);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Preview failed");
    } finally {
      setPreviewBusy(false);
    }
  }

  const paidConfirmField = selectedSource?.paid_confirm_field;

  return (
    <AppCard title={`2. ${t.colMediaTitle}`}>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-bold text-foreground">{t.aspectLabel}</span>
          <div className="grid grid-cols-3 gap-1.5">
            {ASPECTS.map((aspect) => {
              const active = params.video_aspect === aspect;
              return (
                <button
                  key={aspect}
                  type="button"
                  onClick={() => onChange({ video_aspect: aspect })}
                  className={[
                    "signage-snap h-8 rounded-[3px] border-[1.5px] text-xs font-bold tabular-nums",
                    active
                      ? "border-sign-ink bg-sign-yellow text-sign-ink"
                      : "border-border-strong bg-secondary text-secondary-foreground hover:bg-muted",
                  ].join(" ")}
                >
                  {aspect}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <AppDropdown
            label={t.fitModeLabel}
            searchable={false}
            options={[
              { label: "Cover", value: "cover" },
              { label: "Contain", value: "contain" },
            ]}
            value={params.video_fit_mode}
            onChange={(next) =>
              onChange({ video_fit_mode: (next as "cover" | "contain") ?? "cover" })
            }
          />
          <AppDropdown
            label={t.motionLabel}
            searchable={false}
            options={[
              { label: "Zoom", value: "zoom" },
              { label: "Static", value: "static" },
            ]}
            value={params.image_motion}
            onChange={(next) => onChange({ image_motion: (next as "zoom" | "static") ?? "zoom" })}
          />
        </div>

        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <AppDropdown
              label={t.sourceLabel}
              options={sourceOptions}
              value={params.video_source}
              onChange={(next) => onChange({ video_source: next ?? "pexels" })}
            />
          </div>
          <AppButton variant="outline" onClick={onOpenUpload}>
            {t.uploadMaterialBtn}
          </AppButton>
        </div>

        {paidConfirmField && (
          <AppToggle
            checked={Boolean(params[paidConfirmField])}
            onChange={(next) => onChange({ [paidConfirmField]: next })}
            label={locale === "vi" ? "Xác nhận phí nguồn AI" : "Confirm paid source"}
          />
        )}

        <div className="grid grid-cols-2 gap-2">
          <AppInput
            type="number"
            label={t.clipDurationLabel}
            min={1}
            max={15}
            value={String(params.video_clip_duration)}
            onChange={(next) => {
              const num = Number.parseInt(next, 10);
              onChange({
                video_clip_duration: Number.isFinite(num) ? Math.min(15, Math.max(1, num)) : 5,
              });
            }}
          />
          <AppInput
            type="number"
            label={t.videoCountLabel}
            min={1}
            max={5}
            value={String(params.video_count)}
            onChange={(next) => {
              const num = Number.parseInt(next, 10);
              onChange({ video_count: Number.isFinite(num) ? Math.min(5, Math.max(1, num)) : 1 });
            }}
          />
        </div>

        <div className="border-t border-border pt-2.5 flex flex-col gap-2">
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <AppDropdown
                label={t.voiceLabel}
                searchPlaceholder={t.voiceSearchPlaceholder}
                options={voiceOptions}
                value={params.voice_name}
                onChange={(next) => onChange({ voice_name: next ?? "" })}
              />
            </div>
            <AppButton
              variant="outline"
              iconLeft={<Volume2 className="size-3.5" />}
              loading={previewBusy}
              onClick={handleVoicePreview}
            >
              {t.previewVoiceBtn}
            </AppButton>
          </div>

          {previewUrl && (
            <audio ref={audioRef} controls src={previewUrl} className="h-8 w-full">
              <track kind="captions" />
            </audio>
          )}

          <div className="grid grid-cols-2 gap-2">
            <AppInput
              type="number"
              label={t.voiceRateLabel}
              min={0.5}
              max={2.0}
              step={0.1}
              disabled={!supportsRate}
              value={String(params.voice_rate)}
              onChange={(next) => {
                const num = Number.parseFloat(next);
                onChange({ voice_rate: Number.isFinite(num) ? num : 1.0 });
              }}
            />
            <AppInput
              type="number"
              label={t.voiceVolumeLabel}
              min={0}
              max={5}
              step={0.1}
              value={String(params.voice_volume)}
              onChange={(next) => {
                const num = Number.parseFloat(next);
                onChange({ voice_volume: Number.isFinite(num) ? num : 1.0 });
              }}
            />
          </div>
          {!supportsRate && (
            <p className="m-0 text-[11px] text-muted-foreground">{t.voiceRateDisabled}</p>
          )}

          <div className="grid grid-cols-[minmax(0,1fr)_96px] gap-2">
            <AppDropdown
              label={t.bgmLabel}
              options={bgmOptions}
              value={
                params.bgm_type === "none"
                  ? ""
                  : params.bgm_type === "custom"
                    ? params.bgm_file
                    : params.bgm_type
              }
              onChange={(next) => {
                if (!next) {
                  onChange({ bgm_type: "none", bgm_file: "" });
                } else if (next === "random") {
                  onChange({ bgm_type: "random", bgm_file: "" });
                } else {
                  onChange({ bgm_type: "custom", bgm_file: next });
                }
              }}
            />
            <AppInput
              type="number"
              label={t.bgmVolumeLabel}
              min={0}
              max={2}
              step={0.05}
              value={String(params.bgm_volume)}
              onChange={(next) => {
                const num = Number.parseFloat(next);
                onChange({ bgm_volume: Number.isFinite(num) ? num : 0.2 });
              }}
            />
          </div>
        </div>

        <div className="border-t border-border pt-2.5 flex flex-col gap-2">
          <AppToggle
            checked={params.subtitle_enabled}
            onChange={(next) => onChange({ subtitle_enabled: next })}
            label={t.subtitleToggle}
          />
          {params.subtitle_enabled && (
            <>
              <AppDropdown
                label={t.fontLabel}
                options={fontOptions}
                value={params.font_name}
                onChange={(next) => onChange({ font_name: next ?? "BeVietnamPro-Bold.ttf" })}
              />
              <div className="grid grid-cols-3 gap-2">
                <AppInput
                  type="number"
                  label={t.fontSizeLabel}
                  min={16}
                  max={140}
                  value={String(params.font_size)}
                  onChange={(next) => {
                    const num = Number.parseInt(next, 10);
                    onChange({ font_size: Number.isFinite(num) ? num : 60 });
                  }}
                />
                <AppInput
                  label={t.textColorLabel}
                  value={params.text_fore_color}
                  onChange={(next) => onChange({ text_fore_color: next })}
                />
                <AppInput
                  label={t.strokeColorLabel}
                  value={params.stroke_color}
                  onChange={(next) => onChange({ stroke_color: next })}
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <AppDropdown
                  label={t.subtitlePosLabel}
                  searchable={false}
                  options={[
                    { label: "Bottom", value: "bottom" },
                    { label: "Center", value: "center" },
                    { label: "Top", value: "top" },
                    { label: "2/3 Bottom", value: "two_thirds_bottom" },
                    { label: "Custom", value: "custom" },
                  ]}
                  value={params.subtitle_position}
                  onChange={(next) => onChange({ subtitle_position: next ?? "bottom" })}
                />
                <AppDropdown
                  label={t.subtitleModeLabel}
                  searchable={false}
                  options={[
                    { label: "Sentence", value: "sentence" },
                    { label: "Word", value: "word_by_word" },
                  ]}
                  value={params.subtitle_display_mode}
                  onChange={(next) =>
                    onChange({
                      subtitle_display_mode: (next as "sentence" | "word_by_word") ?? "sentence",
                    })
                  }
                />
                <AppDropdown
                  label={t.subtitleAnimLabel}
                  searchable={false}
                  options={[
                    { label: "None", value: "none" },
                    { label: "Pop", value: "pop_spring" },
                  ]}
                  value={params.subtitle_animation}
                  onChange={(next) =>
                    onChange({ subtitle_animation: (next as "none" | "pop_spring") ?? "none" })
                  }
                />
              </div>
            </>
          )}
        </div>

        <AdvancedSchemaFields
          title={t.advancedUpstreamTitle}
          schema={catalogs?.task_video_schema}
          params={params}
          onChange={onChange}
        />
      </div>
    </AppCard>
  );
}

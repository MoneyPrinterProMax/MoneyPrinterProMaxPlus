import { ChevronDown, SlidersHorizontal, Upload, Volume2 } from "lucide-react";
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
import { SOURCE_CATEGORY_VI, VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { AdvancedSchemaFields } from "./AdvancedSchemaFields";

interface MediaVoiceStylePanelProps {
  catalogs?: CatalogsResponse;
  params: TaskVideoPayload;
  maxThreads?: number;
  onChange: (patch: Partial<TaskVideoPayload>) => void;
  onOpenUpload: () => void;
}

const LANGUAGE_OPTIONS = [
  { label: "Tự động", value: "" },
  { label: "Tiếng Việt", value: "vi" },
  { label: "Tiếng Anh", value: "en" },
  { label: "Tiếng Trung", value: "zh-CN" },
  { label: "Tiếng Nhật", value: "ja" },
  { label: "Tiếng Hàn", value: "ko" },
];

export function MediaVoiceStylePanel({
  catalogs,
  params,
  maxThreads = 16,
  onChange,
  onOpenUpload,
}: MediaVoiceStylePanelProps) {
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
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
      description: SOURCE_CATEGORY_VI[src.category] ?? src.category,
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
      { value: "random", label: "Ngẫu nhiên" },
      { value: "", label: "Không dùng nhạc" },
    ];
    for (const bgm of catalogs?.bgm_files ?? []) {
      items.push({ value: bgm.file, label: bgm.name });
    }
    return items;
  }, [catalogs]);

  async function handleVoicePreview() {
    if (!params.voice_name.trim()) return;
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
    }
    setPreviewBusy(true);
    try {
      const nextUrl = await fetchVoicePreviewBlobUrl({
        voice_name: params.voice_name,
        voice_rate: supportsRate ? params.voice_rate : 1.0,
      });
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(nextUrl);
      if (audio) {
        audio.src = nextUrl;
        audio.load();
        try {
          await audio.play();
        } catch {
          toast.info("Âm thanh mẫu đã sẵn sàng, nhấn nút phát để nghe");
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể nghe thử giọng đọc");
    } finally {
      setPreviewBusy(false);
    }
  }

  const paidConfirmField = selectedSource?.paid_confirm_field;
  const localFileCount = params.video_materials?.length ?? 0;

  return (
    <AppCard title={VI.mediaTitle}>
      <div className="flex flex-col gap-4">
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <AppDropdown
              label={VI.voiceLabel}
              searchPlaceholder={VI.voiceSearchPlaceholder}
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
            {VI.previewVoiceBtn}
          </AppButton>
        </div>

        <audio
          ref={audioRef}
          controls
          src={previewUrl ?? undefined}
          className={previewUrl ? "h-9 w-full" : "hidden"}
        >
          <track kind="captions" />
        </audio>

        <div className="flex flex-col gap-2">
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <AppDropdown
                label={VI.sourceLabel}
                options={sourceOptions}
                value={params.video_source}
                onChange={(next) => onChange({ video_source: next ?? "pexels" })}
              />
            </div>
            <AppButton
              variant="outline"
              iconLeft={<Upload className="size-3.5" />}
              onClick={onOpenUpload}
            >
              {VI.uploadMaterialBtn}
            </AppButton>
          </div>
          {params.video_source === "local" && localFileCount > 0 && (
            <div className="flex items-center gap-2">
              <AppBadge size="sm" variant="default" label={`Đã chọn ${localFileCount} tệp`} />
            </div>
          )}
          {paidConfirmField && (
            <AppToggle
              checked={Boolean(params[paidConfirmField])}
              onChange={(next) => onChange({ [paidConfirmField]: next })}
              label={VI.paidConfirmLabel}
            />
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:items-end">
          <AppDropdown
            label={VI.bgmLabel}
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
          <div className="flex h-9 items-center justify-between rounded-[8px] border border-input bg-input-bg px-3">
            <span className="text-[13px] font-medium text-foreground">{VI.subtitleToggle}</span>
            <AppToggle
              aria-label={VI.subtitleToggle}
              checked={params.subtitle_enabled}
              onChange={(next) => onChange({ subtitle_enabled: next })}
            />
          </div>
        </div>

        <div className="border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className="flex w-full items-center justify-between text-left text-[13px] font-medium text-foreground hover:text-accent-fg"
          >
            <span className="inline-flex items-center gap-2">
              <SlidersHorizontal className="size-3.5 text-muted-foreground" />
              <span>{VI.advancedToggle}</span>
            </span>
            <ChevronDown
              className={`size-4 text-muted-foreground transition-transform ${advancedOpen ? "rotate-180" : ""}`}
            />
          </button>

          {advancedOpen && (
            <div className="mt-4 flex flex-col gap-4 border-t border-border pt-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <AppInput
                  type="number"
                  label={VI.paragraphsLabel}
                  min={1}
                  max={10}
                  value={String(params.paragraph_number)}
                  onChange={(next) => {
                    const num = Number.parseInt(next, 10);
                    onChange({
                      paragraph_number: Number.isFinite(num) ? Math.min(10, Math.max(1, num)) : 1,
                    });
                  }}
                />
                <AppDropdown
                  label={VI.languageLabel}
                  searchable={false}
                  options={LANGUAGE_OPTIONS}
                  value={params.video_language}
                  onChange={(next) => onChange({ video_language: next ?? "" })}
                />
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <AppDropdown
                  label={VI.fitModeLabel}
                  searchable={false}
                  options={[
                    { label: "Lấp đầy", value: "cover" },
                    { label: "Vừa khung", value: "contain" },
                  ]}
                  value={params.video_fit_mode}
                  onChange={(next) =>
                    onChange({ video_fit_mode: (next as "cover" | "contain") ?? "cover" })
                  }
                />
                <AppDropdown
                  label={VI.motionLabel}
                  searchable={false}
                  options={[
                    { label: "Phóng nhẹ", value: "zoom" },
                    { label: "Tĩnh", value: "static" },
                  ]}
                  value={params.image_motion}
                  onChange={(next) =>
                    onChange({ image_motion: (next as "zoom" | "static") ?? "zoom" })
                  }
                />
                <AppInput
                  type="number"
                  label={VI.clipDurationLabel}
                  min={1}
                  max={15}
                  value={String(params.video_clip_duration)}
                  onChange={(next) => {
                    const num = Number.parseInt(next, 10);
                    onChange({
                      video_clip_duration: Number.isFinite(num)
                        ? Math.min(15, Math.max(1, num))
                        : 5,
                    });
                  }}
                />
                <AppInput
                  type="number"
                  label={VI.videoCountLabel}
                  min={1}
                  max={5}
                  value={String(params.video_count)}
                  onChange={(next) => {
                    const num = Number.parseInt(next, 10);
                    onChange({
                      video_count: Number.isFinite(num) ? Math.min(5, Math.max(1, num)) : 1,
                    });
                  }}
                />
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <AppInput
                  type="number"
                  label={VI.voiceRateLabel}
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
                  label={VI.voiceVolumeLabel}
                  min={0}
                  max={5}
                  step={0.1}
                  value={String(params.voice_volume)}
                  onChange={(next) => {
                    const num = Number.parseFloat(next);
                    onChange({ voice_volume: Number.isFinite(num) ? num : 1.0 });
                  }}
                />
                <AppInput
                  type="number"
                  label={VI.bgmVolumeLabel}
                  min={0}
                  max={2}
                  step={0.05}
                  value={String(params.bgm_volume)}
                  onChange={(next) => {
                    const num = Number.parseFloat(next);
                    onChange({ bgm_volume: Number.isFinite(num) ? num : 0.2 });
                  }}
                />
                <AppInput
                  type="number"
                  label={VI.renderThreadsLabel}
                  min={1}
                  max={maxThreads}
                  value={String(params.n_threads)}
                  onChange={(next) => {
                    const num = Number.parseInt(next, 10);
                    onChange({
                      n_threads: Number.isFinite(num) ? Math.min(maxThreads, Math.max(1, num)) : 2,
                    });
                  }}
                />
              </div>
              {!supportsRate && (
                <p className="m-0 text-xs text-muted-foreground">{VI.voiceRateDisabled}</p>
              )}

              {params.subtitle_enabled && (
                <div className="flex flex-col gap-3 border-t border-border pt-3">
                  <AppDropdown
                    label={VI.fontLabel}
                    options={fontOptions}
                    value={params.font_name}
                    onChange={(next) => onChange({ font_name: next ?? "BeVietnamPro-Bold.ttf" })}
                  />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <AppInput
                      type="number"
                      label={VI.fontSizeLabel}
                      min={16}
                      max={140}
                      value={String(params.font_size)}
                      onChange={(next) => {
                        const num = Number.parseInt(next, 10);
                        onChange({ font_size: Number.isFinite(num) ? num : 60 });
                      }}
                    />
                    <AppInput
                      label={VI.textColorLabel}
                      value={params.text_fore_color}
                      onChange={(next) => onChange({ text_fore_color: next })}
                      iconRight={
                        <input
                          type="color"
                          aria-label={VI.textColorLabel}
                          value={
                            /^#[0-9a-f]{6}$/i.test(params.text_fore_color)
                              ? params.text_fore_color
                              : "#ffffff"
                          }
                          onChange={(e) => onChange({ text_fore_color: e.target.value })}
                          className="size-4 cursor-pointer rounded border-0 bg-transparent p-0"
                        />
                      }
                    />
                    <AppInput
                      label={VI.strokeColorLabel}
                      value={params.stroke_color}
                      onChange={(next) => onChange({ stroke_color: next })}
                      iconRight={
                        <input
                          type="color"
                          aria-label={VI.strokeColorLabel}
                          value={
                            /^#[0-9a-f]{6}$/i.test(params.stroke_color)
                              ? params.stroke_color
                              : "#000000"
                          }
                          onChange={(e) => onChange({ stroke_color: e.target.value })}
                          className="size-4 cursor-pointer rounded border-0 bg-transparent p-0"
                        />
                      }
                    />
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <AppDropdown
                      label={VI.subtitlePosLabel}
                      searchable={false}
                      options={[
                        { label: "Dưới", value: "bottom" },
                        { label: "Giữa", value: "center" },
                        { label: "Trên", value: "top" },
                        { label: "2/3 dưới", value: "two_thirds_bottom" },
                        { label: "Tùy chỉnh", value: "custom" },
                      ]}
                      value={params.subtitle_position}
                      onChange={(next) => onChange({ subtitle_position: next ?? "bottom" })}
                    />
                    <AppDropdown
                      label={VI.subtitleModeLabel}
                      searchable={false}
                      options={[
                        { label: "Theo câu", value: "sentence" },
                        { label: "Từng từ", value: "word_by_word" },
                      ]}
                      value={params.subtitle_display_mode}
                      onChange={(next) =>
                        onChange({
                          subtitle_display_mode:
                            (next as "sentence" | "word_by_word") ?? "sentence",
                        })
                      }
                    />
                    <AppDropdown
                      label={VI.subtitleAnimLabel}
                      searchable={false}
                      options={[
                        { label: "Không", value: "none" },
                        { label: "Bật nảy", value: "pop_spring" },
                      ]}
                      value={params.subtitle_animation}
                      onChange={(next) =>
                        onChange({
                          subtitle_animation: (next as "none" | "pop_spring") ?? "none",
                        })
                      }
                    />
                  </div>
                </div>
              )}

              <AdvancedSchemaFields
                title={VI.advancedUpstreamTitle}
                schema={catalogs?.task_video_schema}
                params={params}
                onChange={onChange}
              />
            </div>
          )}
        </div>
      </div>
    </AppCard>
  );
}

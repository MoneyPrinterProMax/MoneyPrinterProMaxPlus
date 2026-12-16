import { Check, Cloud, Copy, Download, HardDrive, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppTabs } from "../../components/ui/AppTabs";
import type { StudioIngredient, StudioProject, TimelineSequence } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { type BackendInfo, downloadMediaFile, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { ingredientDownloadFilename, ingredientDownloadUrl } from "./flowInstructions";

interface FlowManualDeckProps {
  timeline: TimelineSequence;
  project: StudioProject | null;
  ingredients: StudioIngredient[];
  backendInfo: BackendInfo | null;
  rendering: boolean;
  slotUploadProgress: Record<number, number>;
  batchUploadStatus: string;
  thumbnailSrc?: string;
  uploadingThumbnail?: boolean;
  onUploadThumbnail?: (file: File) => Promise<void> | void;
  onPreviewThumbnail?: (url: string) => void;
  onUploadSlotFile: (slotIndex: number, file: File) => Promise<void> | void;
  onBatchUploadFiles: (files: File[]) => Promise<void> | void;
  onSwapTake: (slotIndex: number, filename: string) => Promise<void> | void;
  onConcatCloud: () => Promise<void> | void;
  onRenderWorker: () => Promise<void> | void;
}

function padSlot(index: number): string {
  return `S${String(index).padStart(2, "0")}`;
}

export function FlowManualDeck({
  timeline,
  project,
  ingredients,
  backendInfo,
  rendering,
  slotUploadProgress,
  batchUploadStatus,
  thumbnailSrc = "",
  uploadingThumbnail = false,
  onUploadThumbnail,
  onPreviewThumbnail,
  onUploadSlotFile,
  onBatchUploadFiles,
  onSwapTake,
  onConcatCloud,
  onRenderWorker,
}: FlowManualDeckProps) {
  const [copiedSlots, setCopiedSlots] = useState<Record<number, boolean>>({});
  const [copiedGuide, setCopiedGuide] = useState(false);
  const batchInputRef = useRef<HTMLInputElement | null>(null);
  const thumbInputRef = useRef<HTMLInputElement | null>(null);
  const slotInputRefs = useRef<Record<number, HTMLInputElement | null>>({});

  const slots = [...(timeline.flow_slots ?? [])].sort((a, b) => a.slot_index - b.slot_index);
  const matchedCount = slots.filter(
    (s) => Boolean(s.selected_file) || (s.matched_files?.length ?? 0) > 0,
  ).length;

  const ingredientByTag = new Map<string, StudioIngredient>();
  const ingredientById = new Map<string, StudioIngredient>();
  for (const ing of ingredients) {
    ingredientById.set(ing.id, ing);
    if (ing.tag) {
      ingredientByTag.set(ing.tag.toLowerCase(), ing);
    }
  }

  const copyToClipboard = async (text: string, onSuccess: () => void) => {
    try {
      await navigator.clipboard.writeText(text);
      onSuccess();
    } catch {
      toast.error("Không thể sao chép");
    }
  };

  const safeDownload = async (url: string, filename: string) => {
    try {
      await downloadMediaFile(url, filename);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải xuống thất bại");
    }
  };

  const withDownloadParam = (url: string) => {
    if (!url) return "";
    return `${url}${url.includes("?") ? "&" : "?"}download=1`;
  };

  const handleCopyAllGuide = async () => {
    const lines: string[] = [];
    if (project?.flow_instructions) {
      lines.push(`=== HƯỚNG DẪN CHUNG (${timeline.aspect}) ===`);
      lines.push(project.flow_instructions.trim());
      lines.push("");
    }
    if (project?.visual_style_prompt) {
      lines.push("=== PHONG CÁCH ===");
      lines.push(project.visual_style_prompt.trim());
      lines.push("");
    }
    for (const s of slots) {
      const tags = (s.ingredient_tags ?? []).join(", ");
      lines.push(
        `[${padSlot(s.slot_index)} - ${s.recommended_flow_seconds}s${tags ? ` - ${tags}` : ""}] ${s.title_vi}`,
      );
      lines.push(s.veo_prompt_en || s.voiceover_vi || "");
      lines.push("");
    }
    await copyToClipboard(lines.join("\n").trim(), () => {
      setCopiedGuide(true);
      toast.success("Đã chép chỉ dẫn & prompt");
      window.setTimeout(() => setCopiedGuide(false), 1800);
    });
  };

  const resolveMediaUrl = (raw?: string) => {
    if (!raw || !backendInfo) return "";
    return resolveMediaSrc(raw, backendInfo);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-background">
      {/* Sticky Command Bar */}
      <div className="sticky top-0 z-10 border-b border-border bg-card px-3 py-1.5 sm:px-4">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AppBadge
              size="sm"
              variant={matchedCount === slots.length && slots.length > 0 ? "success" : "neutral"}
              label={`${matchedCount}/${slots.length} cảnh`}
            />
            {batchUploadStatus ? (
              <span className="text-xs font-medium text-accent-fg tabular-nums">
                Đang nạp {batchUploadStatus}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <AppButton
              size="sm"
              variant="secondary"
              disabled={slots.length === 0}
              iconLeft={
                copiedGuide ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
              }
              onClick={() => void handleCopyAllGuide()}
            >
              {VI.flowCopyAllGuideBtn}
            </AppButton>

            <input
              ref={batchInputRef}
              type="file"
              accept="video/*"
              multiple
              className="hidden"
              onChange={(e) => {
                const list = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = "";
                if (list.length > 0) void onBatchUploadFiles(list);
              }}
            />
            <AppButton
              size="sm"
              variant="secondary"
              disabled={slots.length === 0}
              iconLeft={<Upload className="size-3.5" />}
              onClick={() => batchInputRef.current?.click()}
            >
              {VI.flowBatchUploadBtn}
            </AppButton>

            {onUploadThumbnail && (
              <>
                <input
                  ref={thumbInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void onUploadThumbnail(file);
                  }}
                />
                <AppButton
                  size="sm"
                  variant="outline"
                  loading={uploadingThumbnail}
                  iconLeft={<Upload className="size-3.5" />}
                  onClick={() => thumbInputRef.current?.click()}
                >
                  {thumbnailSrc ? "Đổi ảnh" : "Ảnh bìa"}
                </AppButton>
              </>
            )}
            {thumbnailSrc && onPreviewThumbnail && (
              <button
                type="button"
                aria-label="Xem ảnh bìa"
                onClick={() => onPreviewThumbnail(thumbnailSrc)}
                className="overflow-hidden rounded-[6px] border border-border bg-stage p-0.5 hover:border-border-strong"
              >
                <img
                  src={thumbnailSrc}
                  alt="Ảnh bìa"
                  className="h-7 w-7 rounded-[4px] object-contain"
                />
              </button>
            )}

            <AppButton
              size="sm"
              variant="primary"
              loading={rendering}
              disabled={slots.length === 0}
              iconLeft={<Cloud className="size-3.5" />}
              onClick={() => void onConcatCloud()}
            >
              {VI.cloudFastConcatBtn}
            </AppButton>

            <AppButton
              size="sm"
              variant="secondary"
              loading={rendering}
              disabled={slots.length === 0}
              iconLeft={<HardDrive className="size-3.5" />}
              onClick={() => void onRenderWorker()}
            >
              {VI.workerRenderBtn}
            </AppButton>
          </div>
        </div>
      </div>

      {/* Sequential Scene Cards */}
      <div className="w-full space-y-2.5 p-3 sm:p-4">
        {slots.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-border bg-card px-4 py-8 text-center">
            <p className="m-0 text-xs text-muted-foreground">Chưa có phân cảnh</p>
          </div>
        ) : (
          slots.map((slot) => {
            const slotCode = padSlot(slot.slot_index);
            const uploadPct = slotUploadProgress[slot.slot_index];
            const hasClip = Boolean(slot.selected_file) || (slot.matched_files?.length ?? 0) > 0;
            const copied = Boolean(copiedSlots[slot.slot_index]);
            const videoSrc =
              resolveMediaUrl(slot.video_url) ||
              (slot.selected_file
                ? resolveMediaUrl(
                    `/api/studio/timelines/media/${encodeURIComponent(timeline.id)}/inbox/${encodeURIComponent(slot.selected_file)}`,
                  )
                : "");

            const slotIngredients = (slot.ingredient_tags ?? [])
              .map((tag) => ingredientByTag.get(tag.toLowerCase()))
              .filter((x): x is StudioIngredient => Boolean(x));
            if (slot.anchor_ingredient_id && slotIngredients.length === 0) {
              const anchor = ingredientById.get(slot.anchor_ingredient_id);
              if (anchor) slotIngredients.push(anchor);
            }

            const prevEndUrl = resolveMediaUrl(slot.prev_end_frame_url);
            const endFrameUrl = resolveMediaUrl(slot.end_frame_url);
            const matchedTakes = slot.matched_files ?? [];

            return (
              <AppCard
                key={slot.id}
                as="article"
                title={`${slotCode} · ${slot.title_vi || `Cảnh ${slot.slot_index}`}`}
                actions={
                  <>
                    <AppBadge
                      size="sm"
                      variant="neutral"
                      label={`${slot.recommended_flow_seconds}s · ${timeline.aspect} · ${(timeline.resolution ?? "1080p").toUpperCase()}`}
                    />
                    <AppBadge
                      size="sm"
                      variant={
                        hasClip
                          ? slot.status === "duration_short"
                            ? "warning"
                            : "success"
                          : "neutral"
                      }
                      label={
                        hasClip
                          ? slot.status === "duration_short"
                            ? "Ngắn hơn thoại"
                            : "Đã nạp"
                          : "Chờ clip"
                      }
                    />
                  </>
                }
              >
                <div className="space-y-2.5">
                  {/* @tag Reference Images & Keyframes */}
                  {slotIngredients.length > 0 || prevEndUrl || endFrameUrl ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {slotIngredients.map((ing) => {
                        const primaryAsset =
                          ing.reference_assets?.find((a) => a.is_primary) ??
                          ing.reference_assets?.[0];
                        const thumbUrl = resolveMediaUrl(
                          primaryAsset?.thumb_url || primaryAsset?.media_url,
                        );
                        const fullUrl = ingredientDownloadUrl(
                          primaryAsset?.media_url || primaryAsset?.thumb_url || "",
                          backendInfo,
                        );
                        const downloadName = ingredientDownloadFilename(ing, primaryAsset);
                        return (
                          <div
                            key={ing.id}
                            className="flex items-center gap-1.5 rounded-[7px] bg-muted p-1 pr-1.5"
                          >
                            {thumbUrl ? (
                              <img
                                src={thumbUrl}
                                alt={ing.name}
                                width={32}
                                height={32}
                                loading="lazy"
                                decoding="async"
                                className="size-8 rounded-[5px] object-cover outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
                              />
                            ) : null}
                            <div className="text-xs">
                              <div className="font-mono font-semibold text-foreground">
                                {ing.tag}
                              </div>
                              <div className="max-w-[110px] truncate text-[11px] text-muted-foreground">
                                {ing.name}
                              </div>
                            </div>
                            {fullUrl ? (
                              <AppButton
                                size="sm"
                                variant="ghost"
                                aria-label="Tải ảnh tham chiếu"
                                iconLeft={<Download className="size-3.5" />}
                                onClick={() => void safeDownload(fullUrl, downloadName)}
                              />
                            ) : null}
                          </div>
                        );
                      })}

                      {prevEndUrl ? (
                        <div className="inline-flex items-center gap-1.5 rounded-[7px] bg-muted p-1">
                          <img
                            src={prevEndUrl}
                            alt={`Khung đầu ${slotCode}`}
                            width={36}
                            height={36}
                            loading="lazy"
                            decoding="async"
                            className="size-9 rounded-[5px] object-cover"
                          />
                          <AppButton
                            size="sm"
                            iconLeft={<Download className="size-3.5" />}
                            onClick={() =>
                              void safeDownload(
                                withDownloadParam(prevEndUrl),
                                `${slotCode}_start.jpg`,
                              )
                            }
                          >
                            Khung đầu
                          </AppButton>
                        </div>
                      ) : null}
                      {endFrameUrl ? (
                        <div className="inline-flex items-center gap-1.5 rounded-[7px] bg-muted p-1">
                          <img
                            src={endFrameUrl}
                            alt={`Khung cuối ${slotCode}`}
                            width={36}
                            height={36}
                            loading="lazy"
                            decoding="async"
                            className="size-9 rounded-[5px] object-cover"
                          />
                          <AppButton
                            size="sm"
                            iconLeft={<Download className="size-3.5" />}
                            onClick={() =>
                              void safeDownload(
                                withDownloadParam(endFrameUrl),
                                `${slotCode}_end.jpg`,
                              )
                            }
                          >
                            Khung cuối
                          </AppButton>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Prompt & Primary Actions */}
                  <div className="space-y-2 rounded-[7px] bg-muted p-2.5">
                    <p className="m-0 whitespace-pre-wrap text-xs leading-relaxed text-foreground select-all">
                      {slot.veo_prompt_en || "Chưa có prompt cho cảnh này"}
                    </p>
                    {slot.voiceover_vi ? (
                      <p className="m-0 border-t border-border pt-1.5 text-[11px] text-muted-foreground">
                        Lời thoại: {slot.voiceover_vi}
                      </p>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-1.5">
                      <AppButton
                        size="sm"
                        variant={copied ? "secondary" : "primary"}
                        iconLeft={
                          copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
                        }
                        onClick={() =>
                          void copyToClipboard(slot.veo_prompt_en || "", () => {
                            setCopiedSlots((prev) => ({ ...prev, [slot.slot_index]: true }));
                            toast.success(`Đã chép Prompt ${slotCode}`);
                          })
                        }
                      >
                        {copied ? VI.flowCopiedPromptBtn : VI.flowCopyPromptBtn}
                      </AppButton>

                      <input
                        ref={(el) => {
                          slotInputRefs.current[slot.slot_index] = el;
                        }}
                        type="file"
                        accept="video/*"
                        className="hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = "";
                          if (file) void onUploadSlotFile(slot.slot_index, file);
                        }}
                      />
                      <AppButton
                        size="sm"
                        variant="outline"
                        iconLeft={<Upload className="size-3.5" />}
                        onClick={() => slotInputRefs.current[slot.slot_index]?.click()}
                      >
                        {hasClip ? "Thay clip" : "Tải clip lên"}
                      </AppButton>
                    </div>
                  </div>

                  {typeof uploadPct === "number" ? (
                    <div className="space-y-1">
                      <div className="flex justify-between text-xs text-muted-foreground tabular-nums">
                        <span>Đang tải tệp lên...</span>
                        <span>{uploadPct}%</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full bg-primary transition-all"
                          style={{ width: `${Math.min(100, Math.max(0, uploadPct))}%` }}
                        />
                      </div>
                    </div>
                  ) : null}

                  {/* Inline Video Preview & Alternate Takes */}
                  {videoSrc ? (
                    <div className="space-y-2.5">
                      <video
                        src={videoSrc}
                        controls
                        playsInline
                        preload="metadata"
                        className={[
                          "rounded-[8px] border border-border bg-black object-contain",
                          timeline.aspect === "16:9"
                            ? "aspect-video max-h-72 w-full"
                            : timeline.aspect === "1:1"
                              ? "mx-auto aspect-square max-h-72 w-full max-w-[288px]"
                              : "mx-auto aspect-[9/16] max-h-80 w-full max-w-[220px]",
                        ].join(" ")}
                      >
                        <track kind="captions" />
                      </video>
                      {matchedTakes.length > 1 ? (
                        <AppTabs
                          size="sm"
                          variant="segmented"
                          aria-label="Chọn bản quay"
                          value={slot.selected_file}
                          onChange={(fname) => void onSwapTake(slot.slot_index, fname)}
                          items={matchedTakes.map((fname) => ({ key: fname, label: fname }))}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </AppCard>
            );
          })
        )}
      </div>
    </div>
  );
}

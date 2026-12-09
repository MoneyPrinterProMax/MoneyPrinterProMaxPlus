import { CheckCircle2, Mic, ShieldAlert, Sparkles, Trash2 } from "lucide-react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDropdown, type DropdownOption } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppToggle } from "../../components/ui/AppToggle";
import type {
  CatalogsResponse,
  StudioIngredient,
  TimelineA1Clip,
  TimelineA2Clip,
  TimelineFitMode,
  TimelineMotion,
  TimelineSequence,
  TimelineSubtitleItem,
  TimelineTransition,
  TimelineV1Clip,
  TimelineV2Clip,
} from "../../shared/api";
import type { CanvasSelection } from "./timelineOps";

interface CanvasInspectorPanelProps {
  timeline: TimelineSequence;
  ingredients: StudioIngredient[];
  catalogs?: CatalogsResponse;
  selection: CanvasSelection;
  harmonizing: boolean;
  synthesizing: boolean;
  onUpdateSequenceMeta: (patch: Partial<TimelineSequence>) => void;
  onUpdateV1Clip: (clipId: string, patch: Partial<TimelineV1Clip>) => void;
  onUpdateV2Clip: (clipId: string, patch: Partial<TimelineV2Clip>) => void;
  onUpdateT1Item: (cueId: string, patch: Partial<TimelineSubtitleItem>) => void;
  onUpdateA1Clip: (clipId: string, patch: Partial<TimelineA1Clip>) => void;
  onUpdateA2Clip: (clipId: string, patch: Partial<TimelineA2Clip>) => void;
  onDeleteSelected: () => void;
  onSelectSeam: (seamId: string) => void;
  onHarmonizeAll: () => void;
  onSynthesizeBeat: (beatId: string) => void;
}

const FIT_OPTIONS: DropdownOption<TimelineFitMode>[] = [
  { value: "cover", label: "Lấp đầy (Cover)" },
  { value: "contain", label: "Giữ nguyên (Contain)" },
];

const MOTION_OPTIONS: DropdownOption<TimelineMotion>[] = [
  { value: "none", label: "Đứng yên" },
  { value: "zoom_in", label: "Phóng nhẹ vào" },
  { value: "zoom_out", label: "Thu nhẹ ra" },
  { value: "pan_up", label: "Trượt lên" },
  { value: "pan_down", label: "Trượt xuống" },
];

const TRANSITION_OPTIONS: DropdownOption<TimelineTransition>[] = [
  { value: "none", label: "Cắt thẳng" },
  { value: "xfade", label: "Hòa cảnh xfade" },
];

export function CanvasInspectorPanel({
  timeline,
  ingredients,
  catalogs,
  selection,
  harmonizing,
  synthesizing,
  onUpdateSequenceMeta,
  onUpdateV1Clip,
  onUpdateV2Clip,
  onUpdateT1Item,
  onUpdateA1Clip,
  onUpdateA2Clip,
  onDeleteSelected,
  onSelectSeam,
  onHarmonizeAll,
  onSynthesizeBeat,
}: CanvasInspectorPanelProps) {
  const anchorOptions: DropdownOption<string>[] = [
    { value: "", label: "Không khóa mốc" },
    ...ingredients
      .filter((i) => i.kind !== "audio")
      .map((i) => ({ value: i.id, label: `${i.name} (@${i.tag})` })),
  ];

  const voiceOptions: DropdownOption<string>[] = [
    { value: "", label: "Giọng mặc định" },
    ...(catalogs?.voice_groups ?? []).flatMap((g) =>
      g.voices.map((v) => ({ value: v, label: v, description: g.label })),
    ),
  ];

  const v1Clip =
    selection?.kind === "v1"
      ? (timeline.v1_clips.find((c) => c.id === selection.id) ?? null)
      : null;
  const v1Index = v1Clip ? timeline.v1_clips.findIndex((c) => c.id === v1Clip.id) : -1;
  const v2Clip =
    selection?.kind === "v2"
      ? (timeline.v2_clips.find((c) => c.id === selection.id) ?? null)
      : null;
  const t1Item =
    selection?.kind === "t1"
      ? (timeline.t1_items.find((c) => c.id === selection.id) ?? null)
      : null;
  const a1Clip =
    selection?.kind === "a1"
      ? (timeline.a1_clips.find((c) => c.id === selection.id) ?? null)
      : null;
  const a2Clip =
    selection?.kind === "a2"
      ? (timeline.a2_clips.find((c) => c.id === selection.id) ?? null)
      : null;

  const audit = timeline.continuity;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto rounded-[12px] border border-border bg-card p-3 text-xs">
      {v1Clip && (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <span className="truncate text-sm font-semibold text-foreground">{v1Clip.label}</span>
            <AppButton
              size="sm"
              variant="danger"
              aria-label="Xóa clip"
              iconLeft={<Trash2 className="size-3.5" />}
              onClick={onDeleteSelected}
            />
          </div>

          <AppInput
            label="Tên phân cảnh"
            value={v1Clip.label}
            onChange={(val) => onUpdateV1Clip(v1Clip.id, { label: val })}
          />

          <div className="grid grid-cols-2 gap-2">
            <AppInput
              label="Cắt đầu (s)"
              type="number"
              value={String(v1Clip.trim_start)}
              onChange={(val) => {
                const num = Math.max(0, Number(val) || 0);
                onUpdateV1Clip(v1Clip.id, {
                  trim_start: num,
                  trim_end: Math.max(num + 0.4, v1Clip.trim_end),
                });
              }}
            />
            <AppInput
              label="Cắt cuối (s)"
              type="number"
              value={String(v1Clip.trim_end)}
              onChange={(val) => {
                const num = Math.max(v1Clip.trim_start + 0.4, Number(val) || 1);
                onUpdateV1Clip(v1Clip.id, { trim_end: num });
              }}
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">Tốc độ phát</span>
              <span className="tabular-nums font-semibold text-accent-fg">
                {v1Clip.speed.toFixed(2)}x
              </span>
            </div>
            <input
              type="range"
              min={0.5}
              max={2}
              step={0.05}
              value={v1Clip.speed}
              onChange={(e) => onUpdateV1Clip(v1Clip.id, { speed: Number(e.target.value) })}
              className="accent-[var(--accent)]"
            />
          </div>

          <AppDropdown
            label="Khớp khung hình"
            searchable={false}
            options={FIT_OPTIONS}
            value={v1Clip.fit_mode}
            onChange={(next) => {
              if (next) onUpdateV1Clip(v1Clip.id, { fit_mode: next });
            }}
          />

          <AppDropdown
            label="Chuyển động ảnh"
            searchable={false}
            options={MOTION_OPTIONS}
            value={v1Clip.motion}
            onChange={(next) => {
              if (next) onUpdateV1Clip(v1Clip.id, { motion: next });
            }}
          />

          {v1Index > 0 && (
            <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-muted/60 p-2.5">
              <AppDropdown
                label="Chuyển cảnh vào"
                searchable={false}
                options={TRANSITION_OPTIONS}
                value={v1Clip.transition_in}
                onChange={(next) => {
                  if (next) onUpdateV1Clip(v1Clip.id, { transition_in: next });
                }}
              />
              {v1Clip.transition_in === "xfade" && (
                <div className="flex flex-col gap-1">
                  <div className="flex justify-between text-[11px]">
                    <span className="text-muted-foreground">Thời lượng hòa</span>
                    <span className="tabular-nums">{v1Clip.transition_duration.toFixed(2)}s</span>
                  </div>
                  <input
                    type="range"
                    min={0.15}
                    max={1.2}
                    step={0.05}
                    value={v1Clip.transition_duration}
                    onChange={(e) =>
                      onUpdateV1Clip(v1Clip.id, { transition_duration: Number(e.target.value) })
                    }
                    className="accent-[var(--accent)]"
                  />
                </div>
              )}
            </div>
          )}

          <AppDropdown
            label="Mốc đồng nhất (@anchor)"
            options={anchorOptions}
            value={v1Clip.anchor_ingredient_id}
            onChange={(next) => onUpdateV1Clip(v1Clip.id, { anchor_ingredient_id: next ?? "" })}
          />

          <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-muted/60 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-foreground">Tự cân màu clip trước</span>
              <AppToggle
                aria-label="Tự cân màu"
                checked={v1Clip.auto_color_match}
                onChange={(checked) => onUpdateV1Clip(v1Clip.id, { auto_color_match: checked })}
              />
            </div>
            {v1Index > 0 && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-foreground">Chuyển bối cảnh mới</span>
                <AppToggle
                  aria-label="Chuyển cảnh chủ đích"
                  checked={v1Clip.intentional_scene_break}
                  onChange={(checked) =>
                    onUpdateV1Clip(v1Clip.id, { intentional_scene_break: checked })
                  }
                />
              </div>
            )}
          </div>
        </>
      )}

      {v2Clip && (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <span className="truncate text-sm font-semibold text-foreground">{v2Clip.label}</span>
            <AppButton
              size="sm"
              variant="danger"
              iconLeft={<Trash2 className="size-3.5" />}
              onClick={onDeleteSelected}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <AppInput
              label="Bắt đầu (s)"
              type="number"
              value={String(v2Clip.start_sec)}
              onChange={(val) =>
                onUpdateV2Clip(v2Clip.id, { start_sec: Math.max(0, Number(val) || 0) })
              }
            />
            <AppInput
              label="Thời lượng (s)"
              type="number"
              value={String(v2Clip.duration)}
              onChange={(val) =>
                onUpdateV2Clip(v2Clip.id, { duration: Math.max(0.3, Number(val) || 1) })
              }
            />
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="font-medium text-foreground">Kích thước (%)</span>
              <span className="tabular-nums">{v2Clip.width_pct}%</span>
            </div>
            <input
              type="range"
              min={12}
              max={90}
              step={1}
              value={v2Clip.width_pct}
              onChange={(e) => onUpdateV2Clip(v2Clip.id, { width_pct: Number(e.target.value) })}
              className="accent-[var(--accent)]"
            />
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="font-medium text-foreground">Độ mờ</span>
              <span className="tabular-nums">{Math.round(v2Clip.opacity * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.1}
              max={1}
              step={0.05}
              value={v2Clip.opacity}
              onChange={(e) => onUpdateV2Clip(v2Clip.id, { opacity: Number(e.target.value) })}
              className="accent-[var(--accent)]"
            />
          </div>
        </>
      )}

      {t1Item && (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <span className="text-sm font-semibold text-foreground">Phụ đề phân cảnh</span>
            <AppButton
              size="sm"
              variant="danger"
              iconLeft={<Trash2 className="size-3.5" />}
              onClick={onDeleteSelected}
            />
          </div>
          <textarea
            rows={3}
            value={t1Item.text}
            onChange={(e) => onUpdateT1Item(t1Item.id, { text: e.target.value })}
            className="w-full rounded-[8px] border border-input bg-input-bg p-2 text-xs text-foreground focus:border-ring focus:outline-none"
          />
          <div className="grid grid-cols-2 gap-2">
            <AppInput
              label="Từ giây"
              type="number"
              value={String(t1Item.start_sec)}
              onChange={(val) =>
                onUpdateT1Item(t1Item.id, { start_sec: Math.max(0, Number(val) || 0) })
              }
            />
            <AppInput
              label="Đến giây"
              type="number"
              value={String(t1Item.end_sec)}
              onChange={(val) =>
                onUpdateT1Item(t1Item.id, {
                  end_sec: Math.max(t1Item.start_sec + 0.2, Number(val) || 1),
                })
              }
            />
          </div>
        </>
      )}

      {a1Clip && (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <span className="truncate text-sm font-semibold text-foreground">{a1Clip.label}</span>
            <AppButton
              size="sm"
              variant="danger"
              iconLeft={<Trash2 className="size-3.5" />}
              onClick={onDeleteSelected}
            />
          </div>
          <textarea
            rows={3}
            value={a1Clip.text}
            onChange={(e) => onUpdateA1Clip(a1Clip.id, { text: e.target.value })}
            className="w-full rounded-[8px] border border-input bg-input-bg p-2 text-xs text-foreground focus:border-ring focus:outline-none"
          />
          <AppDropdown
            label="Giọng đọc"
            options={voiceOptions}
            value={a1Clip.voice_name}
            onChange={(next) => onUpdateA1Clip(a1Clip.id, { voice_name: next ?? "" })}
          />
          <div className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="font-medium text-foreground">Tốc độ đọc</span>
              <span className="tabular-nums">{a1Clip.voice_rate.toFixed(2)}x</span>
            </div>
            <input
              type="range"
              min={0.5}
              max={2}
              step={0.05}
              value={a1Clip.voice_rate}
              onChange={(e) => onUpdateA1Clip(a1Clip.id, { voice_rate: Number(e.target.value) })}
              className="accent-[var(--accent)]"
            />
          </div>
          <AppButton
            size="sm"
            variant="primary"
            loading={synthesizing}
            disabled={!a1Clip.text.trim()}
            iconLeft={<Mic className="size-3.5" />}
            onClick={() => onSynthesizeBeat(a1Clip.id)}
          >
            Tạo giọng câu này
          </AppButton>
        </>
      )}

      {a2Clip && (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <span className="truncate text-sm font-semibold text-foreground">{a2Clip.label}</span>
            <AppButton
              size="sm"
              variant="danger"
              iconLeft={<Trash2 className="size-3.5" />}
              onClick={onDeleteSelected}
            />
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex justify-between">
              <span className="font-medium text-foreground">Âm lượng nhạc nền</span>
              <span className="tabular-nums">{Math.round(a2Clip.volume * 100)}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.02}
              value={a2Clip.volume}
              onChange={(e) => onUpdateA2Clip(a2Clip.id, { volume: Number(e.target.value) })}
              className="accent-[var(--accent)]"
            />
          </div>
          <div className="flex items-center justify-between gap-2 rounded-[8px] border border-border bg-muted/60 p-2.5">
            <span>Lặp tới hết video</span>
            <AppToggle
              aria-label="Lặp nhạc nền"
              checked={a2Clip.loop}
              onChange={(checked) => onUpdateA2Clip(a2Clip.id, { loop: checked })}
            />
          </div>
        </>
      )}

      {(!selection || selection.kind === "seam") && (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <span className="text-sm font-semibold text-foreground">Kiểm soát Liền mạch</span>
            {audit && (
              <AppBadge
                size="sm"
                variant={
                  audit.strict_gate_passed
                    ? audit.warning_seams_count > 0
                      ? "warning"
                      : "success"
                    : "danger"
                }
                iconLeft={
                  audit.strict_gate_passed ? (
                    <CheckCircle2 className="size-3" />
                  ) : (
                    <ShieldAlert className="size-3" />
                  )
                }
                label={`${audit.overall_score}/100`}
              />
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-muted/60 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">Cổng bắt buộc đồng nhất</span>
              <AppToggle
                aria-label="Cổng bắt buộc đồng nhất"
                checked={timeline.strict_continuity}
                onChange={(checked) => onUpdateSequenceMeta({ strict_continuity: checked })}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">Tự giảm nhạc khi thoại</span>
              <AppToggle
                aria-label="Auto duck nhạc nền"
                checked={timeline.auto_duck_bgm}
                onChange={(checked) => onUpdateSequenceMeta({ auto_duck_bgm: checked })}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">Hiển thị phụ đề</span>
              <AppToggle
                aria-label="Bật phụ đề"
                checked={timeline.subtitle_style.enabled}
                onChange={(checked) =>
                  onUpdateSequenceMeta({
                    subtitle_style: { ...timeline.subtitle_style, enabled: checked },
                  })
                }
              />
            </div>
          </div>

          {audit && audit.seams.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11px] font-semibold text-muted-foreground">
                Các điểm nối clip ({audit.seams.length})
              </span>
              {audit.seams.map((s) => (
                <button
                  key={s.seam_id}
                  type="button"
                  onClick={() => onSelectSeam(s.seam_id)}
                  className={[
                    "ui-transition flex items-center justify-between gap-2 rounded-[8px] border px-2.5 py-2 text-left",
                    selection?.kind === "seam" && selection.seamId === s.seam_id
                      ? "border-accent bg-accent-soft"
                      : "border-border bg-muted/40 hover:bg-secondary",
                  ].join(" ")}
                >
                  <span className="min-w-0 truncate text-[11px] font-medium text-foreground">
                    {s.from_label} → {s.to_label}
                  </span>
                  <AppBadge
                    size="sm"
                    variant={
                      s.status === "seamless"
                        ? "success"
                        : s.status === "warning"
                          ? "warning"
                          : s.status === "scene_break"
                            ? "soft"
                            : "danger"
                    }
                    label={`${s.score}`}
                  />
                </button>
              ))}
            </div>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">
              Thêm từ 2 clip vào Track V1 để kiểm tra liền mạch tự động
            </p>
          )}

          {audit && audit.seams.length > 0 && (
            <AppButton
              size="sm"
              variant="primary"
              loading={harmonizing}
              iconLeft={<Sparkles className="size-3.5" />}
              onClick={onHarmonizeAll}
            >
              Làm mượt mọi điểm nối
            </AppButton>
          )}
        </div>
      )}
    </div>
  );
}

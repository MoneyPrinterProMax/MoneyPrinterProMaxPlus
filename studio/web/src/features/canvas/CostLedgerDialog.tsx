import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import {
  type CostRunEntry,
  type CostSummary,
  fetchProjectCostLedger,
  formatUsd,
  type StudioProject,
  type TimelineSequence,
} from "../../shared/api";
import { formatDateTime } from "../../shared/dateTime";

type CostLedgerDialogProps =
  | {
      open: boolean;
      mode: "timeline";
      timeline: TimelineSequence;
      onClose: () => void;
    }
  | {
      open: boolean;
      mode: "project";
      project: StudioProject;
      serverId: string;
      onClose: () => void;
    };

const EMPTY_SUMMARY: CostSummary = {
  total_cost_usd: 0,
  active_cost_usd: 0,
  regen_cost_usd: 0,
  image_cost_usd: 0,
  video_cost_usd: 0,
  run_count: 0,
  regen_count: 0,
  image_count: 0,
  video_count: 0,
};

export function formatCostUsageLabel(entry: CostRunEntry): string {
  const parts: string[] = [];
  if (entry.model_id) parts.push(entry.model_id);
  if (entry.video_tokens > 0) {
    parts.push(`${entry.video_tokens.toLocaleString("en-US")} vid tok`);
  } else if (entry.output_tokens > 0 || entry.input_tokens > 0) {
    parts.push(`${(entry.input_tokens + entry.output_tokens).toLocaleString("en-US")} tok`);
  } else if (entry.duration_sec > 0) {
    parts.push(`${entry.duration_sec.toFixed(0)}s`);
  } else if (entry.media_kind === "image") {
    parts.push("1 ảnh");
  }
  if (entry.pricing_source === "rate_estimate") {
    parts.push("Ước tính");
  } else if (entry.pricing_source === "module_quota") {
    parts.push("Quota");
  }
  return parts.join(" · ");
}

export function CostLedgerDialog(props: CostLedgerDialogProps) {
  const { open, mode, onClose } = props;
  const projectId = mode === "project" ? props.project.id : "";
  const serverId = mode === "project" ? props.serverId : "";

  const projectQuery = useQuery({
    queryKey: ["project-cost-ledger", serverId, projectId],
    queryFn: () => fetchProjectCostLedger(projectId, 200),
    enabled: open && mode === "project" && Boolean(projectId),
  });

  const summary: CostSummary =
    mode === "timeline"
      ? (props.timeline.cost_summary ?? EMPTY_SUMMARY)
      : (projectQuery.data?.cost_summary ?? props.project.cost_summary ?? EMPTY_SUMMARY);
  const byTimeline = mode === "project" ? (projectQuery.data?.by_timeline ?? []) : [];
  const entries: CostRunEntry[] =
    mode === "timeline"
      ? (props.timeline.cost_summary?.entries ?? [])
      : (projectQuery.data?.entries ?? []);

  const title =
    mode === "timeline"
      ? `Chi phí AI · ${props.timeline.name}`
      : `Chi phí dự án · ${props.project.name}`;

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="lg"
      title={title}
      footer={
        <AppButton size="sm" variant="secondary" onClick={onClose}>
          Đóng
        </AppButton>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div className="rounded-[8px] border border-border bg-muted/50 p-2.5">
            <span className="block text-[11px] font-medium text-muted-foreground">Tổng chi</span>
            <span className="mt-0.5 block text-sm font-semibold text-foreground tabular-nums">
              {formatUsd(summary.total_cost_usd)}
            </span>
            <span className="block text-[11px] text-muted-foreground tabular-nums">
              {summary.run_count} lần chạy
            </span>
          </div>

          <div className="rounded-[8px] border border-border bg-muted/50 p-2.5">
            <span className="block text-[11px] font-medium text-muted-foreground">
              Đang dùng / Gen lại
            </span>
            <span className="mt-0.5 block text-sm font-semibold text-foreground tabular-nums">
              {formatUsd(summary.active_cost_usd)} / {formatUsd(summary.regen_cost_usd)}
            </span>
            <span className="block text-[11px] text-muted-foreground tabular-nums">
              {summary.regen_count} lần gen lại
            </span>
          </div>

          <div className="rounded-[8px] border border-border bg-muted/50 p-2.5">
            <span className="block text-[11px] font-medium text-muted-foreground">Ảnh</span>
            <span className="mt-0.5 block text-sm font-semibold text-foreground tabular-nums">
              {formatUsd(summary.image_cost_usd)}
            </span>
            <span className="block text-[11px] text-muted-foreground tabular-nums">
              {summary.image_count} ảnh
            </span>
          </div>

          <div className="rounded-[8px] border border-border bg-muted/50 p-2.5">
            <span className="block text-[11px] font-medium text-muted-foreground">Video</span>
            <span className="mt-0.5 block text-sm font-semibold text-foreground tabular-nums">
              {formatUsd(summary.video_cost_usd)}
            </span>
            <span className="block text-[11px] text-muted-foreground tabular-nums">
              {summary.video_count} video
            </span>
          </div>
        </div>

        {mode === "project" && projectQuery.isLoading && (
          <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            <span>Đang tải sổ chi phí…</span>
          </div>
        )}

        {mode === "project" && byTimeline.length > 0 && (
          <section className="flex flex-col gap-2">
            <h3 className="m-0 text-xs font-semibold text-foreground">Theo từng video</h3>
            <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border bg-card">
              {byTimeline.map((row) => (
                <div
                  key={row.timeline_id || row.timeline_name}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">
                        {row.timeline_name || "Video nháp"}
                      </span>
                      {row.is_deleted && <AppBadge size="sm" variant="warning" label="Đã xóa" />}
                    </div>
                    <span className="block text-[11px] text-muted-foreground tabular-nums">
                      {row.run_count} lần
                      {row.regen_count > 0 ? ` · ${row.regen_count} gen lại` : ""}
                      {" · "}
                      {formatUsd(row.image_cost_usd)} ảnh · {formatUsd(row.video_cost_usd)} video
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-xs font-semibold text-foreground tabular-nums">
                    {formatUsd(row.total_cost_usd)}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="flex flex-col gap-2">
          <h3 className="m-0 text-xs font-semibold text-foreground">Lịch sử chi tiết</h3>
          {entries.length === 0 && !(mode === "project" && projectQuery.isLoading) ? (
            <p className="m-0 rounded-[8px] border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
              Chưa có dữ liệu chi phí
            </p>
          ) : (
            <div className="max-h-72 divide-y divide-border overflow-y-auto rounded-[8px] border border-border bg-card">
              {entries.map((entry) => {
                const slotCode =
                  entry.slot_index > 0 ? `S${String(entry.slot_index).padStart(2, "0")}` : "Cảnh";
                const statusBadge = entry.slot_deleted ? (
                  <AppBadge size="sm" variant="warning" label="Đã xóa" />
                ) : entry.is_active_take ? (
                  <AppBadge size="sm" variant="success" label="Đang dùng" />
                ) : (
                  <AppBadge size="sm" variant="neutral" label="Gen lại" />
                );
                return (
                  <div
                    key={entry.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-[4px] bg-secondary px-1.5 py-0.5 text-[10px] font-semibold text-foreground tabular-nums">
                          {slotCode}
                        </span>
                        {mode === "project" && entry.timeline_name && (
                          <span className="truncate font-medium text-foreground">
                            {entry.timeline_name}
                          </span>
                        )}
                        {entry.filename && (
                          <span className="truncate font-mono text-[11px] text-muted-foreground">
                            {entry.filename}
                          </span>
                        )}
                        {statusBadge}
                      </div>
                      <span className="mt-0.5 block truncate text-[11px] text-muted-foreground tabular-nums">
                        {formatCostUsageLabel(entry)}
                        {entry.created_at > 0 ? ` · ${formatDateTime(entry.created_at)}` : ""}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-xs font-semibold text-foreground tabular-nums">
                      {formatUsd(entry.cost_usd)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </AppDialog>
  );
}

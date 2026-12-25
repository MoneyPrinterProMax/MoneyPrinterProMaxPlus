import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Ban, RefreshCw, Send, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppTabs } from "../../components/ui/AppTabs";
import { AppTextarea } from "../../components/ui/AppTextarea";
import {
  type AutoReplyMode,
  fetchSocialComments,
  ignoreSocialComment,
  redraftSocialComment,
  replyToSocialComment,
  type SocialCommentRecord,
  scanSocialComments,
  updateAutoReplyConfig,
} from "../../shared/api";
import { formatDateTime } from "../../shared/dateTime";
import { toast } from "../../shared/toastStore";

type CommentStatusFilter = "actionable" | "queued" | "replied" | "ignored" | "all";
type CommentPlatformFilter = "all" | "youtube" | "facebook";

interface SocialCommentsPanelProps {
  serverId?: string;
}

const CLASSIFICATION_LABEL: Record<string, string> = {
  praise: "Khen ngợi",
  poll_vote: "Bình chọn",
  question: "Câu hỏi",
  criticism: "Góp ý",
  spam: "Spam",
  already_replied: "Đã trả lời trước",
  other: "Khác",
};

function statusBadge(item: SocialCommentRecord) {
  if (item.status === "replied") return <AppBadge size="sm" variant="success" label="Đã trả lời" />;
  if (item.status === "queued") return <AppBadge size="sm" variant="default" label="Chờ tự gửi" />;
  if (item.status === "failed") return <AppBadge size="sm" variant="danger" label="Lỗi gửi" />;
  if (item.status === "ignored") return <AppBadge size="sm" variant="neutral" label="Đã bỏ qua" />;
  return <AppBadge size="sm" variant="warning" label="Chờ duyệt" />;
}

export function SocialCommentsPanel({ serverId = "local" }: SocialCommentsPanelProps) {
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<CommentStatusFilter>("actionable");
  const [platformFilter, setPlatformFilter] = useState<CommentPlatformFilter>("all");
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({});
  const [scanning, setScanning] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [busyRowId, setBusyRowId] = useState<string | null>(null);

  const queryKey = ["studio-social-comments", serverId, statusFilter, platformFilter] as const;
  const commentsQuery = useQuery({
    queryKey,
    queryFn: () =>
      fetchSocialComments({
        status: statusFilter,
        platform: platformFilter,
        limit: 50,
      }),
    staleTime: 30_000,
  });

  const comments = commentsQuery.data?.comments ?? [];
  const state = commentsQuery.data?.state;
  const currentMode: AutoReplyMode = state?.config.mode ?? "semi_auto";
  const fbWebhookActive = Boolean(state?.facebook_webhook?.active);
  const warnings = state?.last_scan_warnings ?? [];

  useEffect(() => {
    setDraftEdits((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const item of comments) {
        if (next[item.id] === undefined) {
          next[item.id] = item.reply_text ?? "";
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [comments]);

  async function invalidateComments() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["studio-social-comments"] }),
      queryClient.invalidateQueries({ queryKey: ["studio-auto-reply"] }),
    ]);
  }

  async function handleModeChange(nextMode: AutoReplyMode) {
    if (modeBusy || nextMode === currentMode) return;
    setModeBusy(true);
    try {
      await updateAutoReplyConfig({ mode: nextMode });
      await invalidateComments();
      toast.success("Đã cập nhật chế độ phản hồi");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Cập nhật chế độ thất bại");
    } finally {
      setModeBusy(false);
    }
  }

  async function handleScan() {
    if (scanning) return;
    setScanning(true);
    try {
      const res = await scanSocialComments();
      await invalidateComments();
      const s = res.scan;
      if (s.warnings.length > 0) {
        toast.info(`Đã quét ${s.scanned_videos} video (${s.warnings[0]})`);
      } else {
        toast.success(`Đã quét ${s.scanned_videos} video, thêm ${s.new_comments} bình luận`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Quét bình luận thất bại");
    } finally {
      setScanning(false);
    }
  }

  async function handleSendReply(item: SocialCommentRecord) {
    if (busyRowId) return;
    const text = (draftEdits[item.id] ?? item.reply_text ?? "").trim();
    if (!text) {
      toast.error("Vui lòng nhập nội dung phản hồi");
      return;
    }
    setBusyRowId(item.id);
    try {
      await replyToSocialComment(item.id, text);
      await invalidateComments();
      toast.success("Đã gửi phản hồi bình luận");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gửi phản hồi thất bại");
    } finally {
      setBusyRowId(null);
    }
  }

  async function handleRedraft(item: SocialCommentRecord) {
    if (busyRowId) return;
    setBusyRowId(item.id);
    try {
      const res = await redraftSocialComment(item.id);
      setDraftEdits((prev) => ({ ...prev, [item.id]: res.reply_text ?? "" }));
      await invalidateComments();
      toast.success("Đã tạo lại gợi ý AI");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tạo lại gợi ý thất bại");
    } finally {
      setBusyRowId(null);
    }
  }

  async function handleIgnore(item: SocialCommentRecord) {
    if (busyRowId) return;
    setBusyRowId(item.id);
    try {
      await ignoreSocialComment(item.id);
      await invalidateComments();
      toast.success("Đã bỏ qua bình luận");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Thao tác thất bại");
    } finally {
      setBusyRowId(null);
    }
  }

  const actionableCount =
    (state?.counts.draft_ready ?? 0) + (state?.counts.queued ?? 0) + (state?.counts.failed ?? 0);

  return (
    <AppCard
      title="Phản hồi bình luận"
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <AppBadge
            size="sm"
            variant={fbWebhookActive ? "success" : "neutral"}
            label={fbWebhookActive ? "FB: Webhook" : "FB: Quét 15p"}
          />
          <AppBadge size="sm" variant="neutral" label="YT: Quét 15p" />
          <AppTabs<AutoReplyMode>
            size="sm"
            aria-label="Chế độ phản hồi bình luận"
            value={currentMode}
            onChange={(next) => void handleModeChange(next)}
            items={[
              { key: "off", label: "Tắt" },
              { key: "semi_auto", label: "Bán tự động" },
              { key: "full_auto", label: "Tự động" },
            ]}
          />
          <AppButton
            size="sm"
            variant="primary"
            loading={scanning}
            iconLeft={<RefreshCw className="size-3.5" />}
            onClick={() => void handleScan()}
          >
            Quét bình luận
          </AppButton>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <AppTabs<CommentStatusFilter>
            size="sm"
            aria-label="Lọc trạng thái bình luận"
            value={statusFilter}
            onChange={setStatusFilter}
            items={[
              { key: "actionable", label: `Cần xử lý (${actionableCount})` },
              { key: "queued", label: `Hẹn gửi (${state?.counts.queued ?? 0})` },
              { key: "replied", label: `Đã trả lời (${state?.counts.replied ?? 0})` },
              { key: "ignored", label: `Đã bỏ qua (${state?.counts.ignored ?? 0})` },
              { key: "all", label: "Tất cả" },
            ]}
          />
          <AppTabs<CommentPlatformFilter>
            size="sm"
            aria-label="Lọc nền tảng bình luận"
            value={platformFilter}
            onChange={setPlatformFilter}
            items={[
              { key: "all", label: "Tất cả" },
              { key: "youtube", label: "YouTube" },
              { key: "facebook", label: "Facebook" },
            ]}
          />
        </div>

        {warnings.length > 0 && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-card border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-fg"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">{warnings[0]}</span>
          </div>
        )}

        {commentsQuery.isLoading ? (
          <div className="py-5 text-center text-sm text-muted-foreground">
            Đang tải bình luận...
          </div>
        ) : comments.length === 0 ? (
          <div className="py-5 text-center text-sm text-muted-foreground">
            Chưa có bình luận trong mục này
          </div>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
            {comments.map((item) => {
              const rowBusy = busyRowId === item.id;
              const isYoutube = item.platform === "youtube";
              const draftValue = draftEdits[item.id] ?? item.reply_text ?? "";
              const clsLabel = CLASSIFICATION_LABEL[item.classification] ?? item.classification;
              return (
                <li
                  key={item.id}
                  className="flex flex-col gap-2 rounded-ctrl-sm border border-border bg-muted/20 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <AppBadge
                        size="sm"
                        variant={isYoutube ? "danger" : "default"}
                        label={isYoutube ? "YT" : "FB"}
                      />
                      <span className="truncate text-xs font-medium text-foreground">
                        {item.author_name || "Người xem"}
                      </span>
                      {clsLabel && <AppBadge size="sm" variant="neutral" label={clsLabel} />}
                      {statusBadge(item)}
                      {item.episode_title && (
                        <span className="truncate text-meta text-muted-foreground">
                          · {item.episode_title}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground tabular-nums">
                      {item.due_at && item.status === "queued" && (
                        <span>Hẹn gửi: {formatDateTime(item.due_at)}</span>
                      )}
                      {item.comment_published_at && (
                        <span>{formatDateTime(item.comment_published_at)}</span>
                      )}
                    </div>
                  </div>

                  <p className="m-0 whitespace-pre-wrap text-[13px] leading-relaxed text-foreground">
                    {item.comment_text}
                  </p>

                  {item.last_error && (
                    <div className="text-xs text-destructive">{item.last_error}</div>
                  )}

                  {item.status === "replied" ? (
                    <div className="rounded-ctrl-sm border border-border bg-card px-2.5 py-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">Phản hồi đã gửi: </span>
                      {item.reply_text || "Đã trả lời trực tiếp trên kênh"}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <AppTextarea
                        label="Nội dung phản hồi"
                        rows={2}
                        disabled={rowBusy}
                        placeholder="Nhập nội dung trả lời hoặc bấm Tạo lại AI"
                        value={draftValue}
                        onChange={(next) => setDraftEdits((prev) => ({ ...prev, [item.id]: next }))}
                      />
                      <div className="flex flex-wrap items-center gap-1.5">
                        <AppButton
                          size="sm"
                          variant="primary"
                          loading={rowBusy}
                          disabled={Boolean(busyRowId && !rowBusy)}
                          iconLeft={<Send className="size-3.5" />}
                          onClick={() => void handleSendReply(item)}
                        >
                          Gửi trả lời
                        </AppButton>
                        <AppButton
                          size="sm"
                          variant="outline"
                          disabled={Boolean(busyRowId)}
                          iconLeft={<Sparkles className="size-3.5" />}
                          onClick={() => void handleRedraft(item)}
                        >
                          Tạo lại AI
                        </AppButton>
                        {item.status !== "ignored" && (
                          <AppButton
                            size="sm"
                            variant="ghost"
                            disabled={Boolean(busyRowId)}
                            iconLeft={<Ban className="size-3.5" />}
                            onClick={() => void handleIgnore(item)}
                          >
                            Bỏ qua
                          </AppButton>
                        )}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </AppCard>
  );
}

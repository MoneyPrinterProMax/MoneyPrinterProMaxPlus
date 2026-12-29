import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, RefreshCw, Share2 } from "lucide-react";
import { useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  type FacebookAnalyticsVideo,
  fetchSocialAnalytics,
  type StudioProject,
  type YoutubeAnalyticsVideo,
} from "../../shared/api";
import { formatDateTime } from "../../shared/dateTime";
import { VI } from "../../shared/i18n";
import { openExternalUrl } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { SocialCommentsPanel } from "./SocialCommentsPanel";
import { formatShortScheduleVi } from "./utils/publishPlatforms";
import { YoutubeViralRadarPanel } from "./YoutubeViralRadarPanel";

interface SocialAnalyticsPanelProps {
  serverId?: string;
  projects?: StudioProject[];
  activeProject?: StudioProject | null;
  onOpenTimeline?: (projectId: string, timelineId: string) => void;
  onOpenSocialSettings?: () => void;
}

type AnalyticsSubTab = "channels" | "radar";
type PlatformFilter = "all" | "youtube" | "facebook";
type WindowDays = 7 | 28 | 90;

interface UnifiedAnalyticsRow {
  key: string;
  platform: "youtube" | "facebook";
  videoId: string;
  title: string;
  url: string;
  publishedAtIso: string;
  scheduledAtIso: string;
  isScheduled: boolean;
  privacyStatus: string;
  durationSec: number;
  primaryMetricLabel: string;
  primaryMetricValue: number;
  secondaryMetricText: string;
  likes: number;
  comments: number;
  projectId: string;
  timelineId: string;
  sortMs: number;
}

const TRAFFIC_SOURCE_VI: Record<string, string> = {
  YT_SHORTS: "Shorts",
  SHORTS: "Shorts",
  SUBSCRIBER: "Đăng ký",
  YT_SEARCH: "Tìm kiếm",
  RELATED_VIDEO: "Đề xuất",
  YT_CHANNEL: "Trang kênh",
  EXT_URL: "Ngoài YT",
  NOTIFICATION: "Thông báo",
  PLAYLIST: "Danh sách",
  NO_LINK_OTHER: "Trực tiếp",
  BROWSE_FEATURES: "Trang chủ",
};

const NUMBER_FORMAT = new Intl.NumberFormat("vi-VN");

function formatInt(val?: number | null): string {
  if (val === undefined || val === null || Number.isNaN(val)) return "-";
  return NUMBER_FORMAT.format(Math.round(val));
}

function formatFloat(val?: number | null, suffix = ""): string {
  if (val === undefined || val === null || Number.isNaN(val)) return "-";
  const rounded = Math.round(val * 10) / 10;
  return `${NUMBER_FORMAT.format(rounded)}${suffix}`;
}

function parseTimestampMs(raw?: string): number {
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? 0 : ms;
}

function mapTrafficSource(source: string): string {
  const key = source.trim().toUpperCase();
  return TRAFFIC_SOURCE_VI[key] ?? (source.trim().slice(0, 16) || "Khác");
}

function normalizeYoutubeVideo(v: YoutubeAnalyticsVideo): UnifiedAnalyticsRow {
  const privacy = String(v.privacy_status || "").toLowerCase();
  const isScheduled = privacy === "private" && Boolean(v.publish_at);
  const scheduledAtIso = isScheduled ? String(v.publish_at || v.scheduled_at || "") : "";
  const publishedAtIso = String(v.published_at || "");
  const primaryViews = v.views_period ?? v.views_total ?? 0;
  const avgPct = v.average_view_percentage;
  const engagedRate = v.engaged_view_rate_pct ?? 0;
  const watchMin = v.estimated_minutes_watched;
  let secondaryMetricText = "-";
  if (avgPct !== undefined && avgPct > 0) {
    secondaryMetricText =
      engagedRate > 0
        ? `${formatFloat(avgPct, "%")} · giữ ${formatFloat(engagedRate, "%")}`
        : formatFloat(avgPct, "%");
  } else if (engagedRate > 0) {
    secondaryMetricText = `Giữ ${formatFloat(engagedRate, "%")}`;
  } else if (watchMin !== undefined && watchMin > 0) {
    secondaryMetricText = `${formatFloat(watchMin)}p`;
  }
  const effectiveIso = scheduledAtIso || publishedAtIso;
  return {
    key: `yt:${v.video_id}`,
    platform: "youtube",
    videoId: v.video_id,
    title: v.title || v.episode_title || v.video_id,
    url: v.url || "",
    publishedAtIso,
    scheduledAtIso,
    isScheduled,
    privacyStatus: privacy,
    durationSec: v.duration_sec ?? 0,
    primaryMetricLabel: "Xem",
    primaryMetricValue: primaryViews,
    secondaryMetricText,
    likes: v.likes_period ?? v.likes_total ?? 0,
    comments: v.comments_period ?? v.comments_total ?? 0,
    projectId: v.project_id || "",
    timelineId: v.timeline_id || "",
    sortMs: parseTimestampMs(effectiveIso),
  };
}

function normalizeFacebookVideo(v: FacebookAnalyticsVideo): UnifiedAnalyticsRow {
  const m = v.metrics ?? {};
  const schedMs = parseTimestampMs(v.scheduled_publish_time);
  const isScheduled = v.published === false || schedMs > Date.now();
  const scheduledAtIso = isScheduled
    ? String(v.scheduled_publish_time || v.scheduled_at || "")
    : "";
  const publishedAtIso = String(v.created_time || "");
  const plays = m.blue_reels_play_count ?? m.fb_reels_total_plays ?? v.views_count ?? 0;
  const replays = m.fb_reels_replay_count ?? 0;
  const avgWatchSec =
    (v.avg_watch_time_sec ?? 0) > 0
      ? (v.avg_watch_time_sec ?? 0)
      : (m.post_video_avg_time_watched ?? 0) > 0
        ? (m.post_video_avg_time_watched ?? 0) / 1000
        : 0;
  let secondaryMetricText = "-";
  if (avgWatchSec > 0) {
    const parts = [formatFloat(avgWatchSec, "s TB")];
    if ((v.hold_3s_pct ?? 0) > 0) {
      parts.push(`3s ${formatFloat(v.hold_3s_pct, "%")}`);
    } else if (replays > 0) {
      parts.push(`${formatInt(replays)} phát lại`);
    }
    secondaryMetricText = parts.join(" · ");
  } else if (replays > 0) {
    secondaryMetricText = `${formatInt(replays)} phát lại`;
  }
  const effectiveIso = scheduledAtIso || publishedAtIso;
  return {
    key: `fb:${v.video_id}`,
    platform: "facebook",
    videoId: v.video_id,
    title: v.title || v.episode_title || v.video_id,
    url: v.url || "",
    publishedAtIso,
    scheduledAtIso,
    isScheduled,
    privacyStatus: "",
    durationSec: v.length_sec ?? 0,
    primaryMetricLabel: "Phát",
    primaryMetricValue: plays,
    secondaryMetricText,
    likes: v.likes_count ?? 0,
    comments: v.comments_count ?? 0,
    projectId: v.project_id || "",
    timelineId: v.timeline_id || "",
    sortMs: parseTimestampMs(effectiveIso),
  };
}

export function SocialAnalyticsPanel({
  serverId = "local",
  projects = [],
  activeProject = null,
  onOpenTimeline,
  onOpenSocialSettings,
}: SocialAnalyticsPanelProps) {
  const queryClient = useQueryClient();
  const [subTab, setSubTab] = useState<AnalyticsSubTab>("channels");
  const [platform, setPlatform] = useState<PlatformFilter>("all");
  const [days, setDays] = useState<WindowDays>(28);
  const [projectScope, setProjectScope] = useState<"all" | "current">("all");
  const [refreshing, setRefreshing] = useState(false);

  const scopedProjectId =
    projectScope === "current" && activeProject ? activeProject.id : undefined;
  const queryKey = ["studio-social-analytics", serverId, days, scopedProjectId ?? "all"] as const;
  const analyticsQuery = useQuery({
    queryKey,
    queryFn: () =>
      fetchSocialAnalytics({
        days,
        limit: 30,
        ...(scopedProjectId ? { project_id: scopedProjectId } : {}),
      }),
    enabled: subTab === "channels",
    staleTime: 60_000,
  });

  const data = analyticsQuery.data;
  const yt = data?.youtube;
  const fb = data?.facebook;
  const ytConnected = Boolean(yt?.connected);
  const fbConnected = Boolean(fb?.connected);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const rows = useMemo(() => {
    const merged: UnifiedAnalyticsRow[] = [];
    if (platform === "all" || platform === "youtube") {
      for (const v of yt?.videos ?? []) {
        merged.push(normalizeYoutubeVideo(v));
      }
    }
    if (platform === "all" || platform === "facebook") {
      for (const v of fb?.videos ?? []) {
        merged.push(normalizeFacebookVideo(v));
      }
    }
    const scoped =
      projectScope === "current" && activeProject
        ? merged.filter((r) => r.projectId === activeProject.id)
        : merged;
    return scoped.sort((a, b) => {
      if (a.isScheduled !== b.isScheduled) return a.isScheduled ? -1 : 1;
      return b.sortMs - a.sortMs;
    });
  }, [platform, yt?.videos, fb?.videos, projectScope, activeProject]);

  async function handleForceRefresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const fresh = await fetchSocialAnalytics({
        days,
        limit: 30,
        refresh: true,
        ...(scopedProjectId ? { project_id: scopedProjectId } : {}),
      });
      queryClient.setQueryData(queryKey, fresh);
      toast.success("Đã làm mới số liệu kênh");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Làm mới số liệu thất bại");
    } finally {
      setRefreshing(false);
    }
  }

  const ytWarning = ytConnected && yt?.analytics_warning ? yt.analytics_warning : "";
  const fbWarning = fbConnected && fb?.analytics_warning ? fb.analytics_warning : "";
  const showYtCard = platform === "all" || platform === "youtube";
  const showFbCard = platform === "all" || platform === "facebook";
  const ytPeriod = yt?.period_metrics;
  const ytHasPeriod = Boolean(ytPeriod && Object.keys(ytPeriod).length > 0);
  const ytTotals = yt?.channel_totals;
  const fbTotals = fb?.page_totals;
  const fbSum = fb?.summary_totals;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="m-0 text-page font-semibold tracking-[-0.015em] text-foreground">
            {VI.tabAnalytics}
          </h1>
          <AppTabs<AnalyticsSubTab>
            size="sm"
            aria-label="Chế độ phân tích"
            value={subTab}
            onChange={setSubTab}
            items={[
              { key: "channels", label: "Kênh của tôi" },
              { key: "radar", label: "Radar Viral" },
            ]}
          />
        </div>
        {subTab === "channels" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <AppTabs<PlatformFilter>
              size="sm"
              aria-label="Lọc nền tảng phân tích"
              value={platform}
              onChange={setPlatform}
              items={[
                { key: "all", label: "Tất cả" },
                { key: "youtube", label: "YouTube" },
                { key: "facebook", label: "Facebook" },
              ]}
            />
            <AppTabs<`${WindowDays}`>
              size="sm"
              aria-label="Khoảng thời gian phân tích"
              value={`${days}`}
              onChange={(val) => setDays(Number(val) as WindowDays)}
              items={[
                { key: "7", label: "7 ngày" },
                { key: "28", label: "28 ngày" },
                { key: "90", label: "90 ngày" },
              ]}
            />
            {activeProject && (
              <AppTabs
                size="sm"
                aria-label="Phạm vi dự án phân tích"
                value={projectScope}
                onChange={setProjectScope}
                items={[
                  { key: "all", label: VI.allProjectsFilter },
                  { key: "current", label: VI.currentProjectFilter },
                ]}
              />
            )}
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={
                <RefreshCw
                  className={
                    refreshing || analyticsQuery.isFetching ? "size-3.5 animate-spin" : "size-3.5"
                  }
                />
              }
              loading={refreshing}
              onClick={() => void handleForceRefresh()}
            >
              {VI.refreshBtn}
            </AppButton>
          </div>
        )}
      </div>

      {subTab === "radar" ? (
        <YoutubeViralRadarPanel
          serverId={serverId}
          activeProject={activeProject}
          onOpenTimeline={onOpenTimeline}
          onOpenSocialSettings={onOpenSocialSettings}
        />
      ) : analyticsQuery.isLoading && !data ? (
        <AppCard>
          <p className="m-0 py-6 text-center text-xs text-muted-foreground">
            Đang tải số liệu kênh
          </p>
        </AppCard>
      ) : analyticsQuery.isError && !data ? (
        <AppCard>
          <div className="flex flex-col items-center justify-center gap-2.5 py-6 text-center">
            <p className="m-0 text-xs font-medium text-destructive-fg">
              Không tải được số liệu kênh
            </p>
            <AppButton size="sm" variant="outline" onClick={() => void analyticsQuery.refetch()}>
              Thử lại
            </AppButton>
          </div>
        </AppCard>
      ) : !ytConnected && !fbConnected ? (
        <AppCard>
          <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
            <Share2 className="size-4 text-muted-foreground" />
            <p className="m-0 text-xs font-medium text-muted-foreground">Chưa kết nối kênh nào</p>
            {onOpenSocialSettings && (
              <AppButton size="sm" variant="primary" onClick={onOpenSocialSettings}>
                Cài đặt đăng tải
              </AppButton>
            )}
          </div>
        </AppCard>
      ) : (
        <>
          {(ytWarning || fbWarning) && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-fg"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <div className="flex min-w-0 flex-col gap-0.5">
                  {ytWarning && (
                    <span className="truncate whitespace-normal">YouTube: {ytWarning}</span>
                  )}
                  {fbWarning && (
                    <span className="truncate whitespace-normal">Facebook: {fbWarning}</span>
                  )}
                </div>
              </div>
              {onOpenSocialSettings && (
                <AppButton size="sm" variant="outline" onClick={onOpenSocialSettings}>
                  Cài đặt đăng tải
                </AppButton>
              )}
            </div>
          )}

          <div
            className={["grid grid-cols-1 gap-3", showYtCard && showFbCard ? "lg:grid-cols-2" : ""]
              .filter(Boolean)
              .join(" ")}
          >
            {showYtCard && (
              <AppCard
                title={yt?.channel_title || "YouTube"}
                actions={
                  <AppBadge
                    size="sm"
                    variant={ytConnected ? "success" : "neutral"}
                    label={ytConnected ? "YouTube" : "Chưa nối"}
                  />
                }
                footer={
                  ytConnected ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-meta text-muted-foreground">
                      <span className="tabular-nums">
                        {ytHasPeriod
                          ? `Thích ${formatInt(ytPeriod?.likes)} · Bình luận ${formatInt(ytPeriod?.comments)} · Chia sẻ ${formatInt(ytPeriod?.shares)}`
                          : `Tổng video: ${formatInt(ytTotals?.videos)}`}
                      </span>
                      {(yt?.countries?.length ?? 0) > 0 && (
                        <span className="truncate tabular-nums">
                          {(yt?.countries ?? [])
                            .slice(0, 3)
                            .map((c) => `${c.country} ${formatFloat(c.views_share_pct, "%")}`)
                            .join(" · ")}
                          {(yt?.tier1_views_share_pct ?? 0) > 0
                            ? ` · Tier-1 ${formatFloat(yt?.tier1_views_share_pct, "%")}`
                            : ""}
                        </span>
                      )}
                      {(yt?.traffic_sources?.length ?? 0) > 0 && (
                        <span className="truncate">
                          {(yt?.traffic_sources ?? [])
                            .slice(0, 3)
                            .map((s) => `${mapTrafficSource(s.source)} ${formatInt(s.views)}`)
                            .join(" · ")}
                        </span>
                      )}
                    </div>
                  ) : undefined
                }
              >
                {!ytConnected ? (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <span className="text-xs text-muted-foreground">Chưa kết nối YouTube</span>
                    {onOpenSocialSettings && (
                      <AppButton size="sm" variant="outline" onClick={onOpenSocialSettings}>
                        Kết nối YouTube
                      </AppButton>
                    )}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2 tabular-nums sm:grid-cols-4">
                    <div className="rounded-ctrl-sm border border-border bg-muted/40 px-2.5 py-2">
                      <div className="text-meta text-muted-foreground">Người đăng ký</div>
                      <div className="mt-0.5 text-section font-semibold text-foreground">
                        {formatInt(ytTotals?.subscribers)}
                      </div>
                      <div className="text-meta text-muted-foreground">
                        {ytHasPeriod
                          ? `+${formatInt(ytPeriod?.subscribers_gained)} / -${formatInt(ytPeriod?.subscribers_lost)}`
                          : `${formatInt(ytTotals?.videos)} video`}
                      </div>
                    </div>
                    <div className="rounded-ctrl-sm border border-border bg-muted/40 px-2.5 py-2">
                      <div className="text-meta text-muted-foreground">Lượt xem ({days}N)</div>
                      <div className="mt-0.5 text-section font-semibold text-foreground">
                        {formatInt(ytHasPeriod ? ytPeriod?.views : ytTotals?.views)}
                      </div>
                      <div className="text-meta text-muted-foreground">
                        Tổng: {formatInt(ytTotals?.views)}
                      </div>
                    </div>
                    <div className="rounded-ctrl-sm border border-border bg-muted/40 px-2.5 py-2">
                      <div className="text-meta text-muted-foreground">Phút xem</div>
                      <div className="mt-0.5 text-section font-semibold text-foreground">
                        {ytHasPeriod ? formatFloat(ytPeriod?.estimated_minutes_watched) : "-"}
                      </div>
                      <div className="text-meta text-muted-foreground">{days} ngày</div>
                    </div>
                    <div className="rounded-ctrl-sm border border-border bg-muted/40 px-2.5 py-2">
                      <div className="text-meta text-muted-foreground">Giữ chân TB</div>
                      <div className="mt-0.5 text-section font-semibold text-foreground">
                        {ytHasPeriod ? formatFloat(ytPeriod?.average_view_percentage, "%") : "-"}
                      </div>
                      <div className="text-meta text-muted-foreground">
                        {ytHasPeriod
                          ? (ytPeriod?.engaged_view_rate_pct ?? 0) > 0
                            ? `${Math.round(ytPeriod?.average_view_duration_sec ?? 0)}s · giữ ${formatFloat(ytPeriod?.engaged_view_rate_pct, "%")}`
                            : `${Math.round(ytPeriod?.average_view_duration_sec ?? 0)}s`
                          : yt?.analytics_lag_pending
                            ? "Chờ 24-48h"
                            : "-"}
                      </div>
                    </div>
                  </div>
                )}
              </AppCard>
            )}

            {showFbCard && (
              <AppCard
                title={fb?.page_name || "Facebook"}
                actions={
                  <AppBadge
                    size="sm"
                    variant={fbConnected ? "success" : "neutral"}
                    label={fbConnected ? "Facebook" : "Chưa nối"}
                  />
                }
                footer={
                  fbConnected ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-meta text-muted-foreground tabular-nums">
                      <span>
                        Đã đăng {formatInt(fbSum?.published_count)} · Hẹn giờ{" "}
                        {formatInt(fbSum?.scheduled_count)}
                      </span>
                      <span>{fb?.videos?.length ?? 0} bài gần đây</span>
                    </div>
                  ) : undefined
                }
              >
                {!fbConnected ? (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <span className="text-xs text-muted-foreground">Chưa kết nối Facebook</span>
                    {onOpenSocialSettings && (
                      <AppButton size="sm" variant="outline" onClick={onOpenSocialSettings}>
                        Kết nối Facebook
                      </AppButton>
                    )}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2 tabular-nums sm:grid-cols-4">
                    <div className="rounded-ctrl-sm border border-border bg-muted/40 px-2.5 py-2">
                      <div className="text-meta text-muted-foreground">Người theo dõi</div>
                      <div className="mt-0.5 text-section font-semibold text-foreground">
                        {formatInt(fbTotals?.followers_count)}
                      </div>
                      <div className="text-meta text-muted-foreground">
                        Thích trang: {formatInt(fbTotals?.fan_count)}
                      </div>
                    </div>
                    <div className="rounded-ctrl-sm border border-border bg-muted/40 px-2.5 py-2">
                      <div className="text-meta text-muted-foreground">Lượt phát</div>
                      <div className="mt-0.5 text-section font-semibold text-foreground">
                        {formatInt(fbSum?.plays)}
                      </div>
                      <div className="text-meta text-muted-foreground">
                        Phát lại: {formatInt(fbSum?.replays)}
                      </div>
                    </div>
                    <div className="rounded-ctrl-sm border border-border bg-muted/40 px-2.5 py-2">
                      {(fbSum?.reach ?? 0) > 0 ? (
                        <>
                          <div className="text-meta text-muted-foreground">Tiếp cận</div>
                          <div className="mt-0.5 text-section font-semibold text-foreground">
                            {formatInt(fbSum?.reach)}
                          </div>
                          <div className="text-meta text-muted-foreground">
                            {(fbSum?.avg_watch_time_sec ?? 0) > 0
                              ? `Xem TB ${formatFloat(fbSum?.avg_watch_time_sec, "s")}`
                              : `${formatInt(fb?.videos?.length ?? 0)} bài`}
                          </div>
                        </>
                      ) : (fbSum?.avg_watch_time_sec ?? 0) > 0 ? (
                        <>
                          <div className="text-meta text-muted-foreground">Xem TB</div>
                          <div className="mt-0.5 text-section font-semibold text-foreground">
                            {formatFloat(fbSum?.avg_watch_time_sec, "s")}
                          </div>
                          <div className="text-meta text-muted-foreground">
                            {(fbSum?.views_3s ?? 0) > 0
                              ? `3s: ${formatInt(fbSum?.views_3s)}`
                              : `${formatInt(fb?.videos?.length ?? 0)} bài`}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="text-meta text-muted-foreground">Tiếp cận</div>
                          <div className="mt-0.5 text-section font-semibold text-foreground">
                            {formatInt(fbSum?.reach)}
                          </div>
                          <div className="text-meta text-muted-foreground">
                            {formatInt(fb?.videos?.length ?? 0)} bài
                          </div>
                        </>
                      )}
                    </div>
                    <div className="rounded-ctrl-sm border border-border bg-muted/40 px-2.5 py-2">
                      <div className="text-meta text-muted-foreground">Tương tác</div>
                      <div className="mt-0.5 text-section font-semibold text-foreground">
                        {formatInt((fbSum?.likes ?? 0) + (fbSum?.comments ?? 0))}
                      </div>
                      <div className="text-meta text-muted-foreground">
                        {formatInt(fbSum?.likes)} thích · {formatInt(fbSum?.comments)} BL
                      </div>
                    </div>
                  </div>
                )}
              </AppCard>
            )}
          </div>

          <AppCard noPadding title="Hiệu suất video">
            {rows.length === 0 ? (
              <p className="m-0 px-4 py-8 text-center text-xs text-muted-foreground">
                Chưa có bài đăng khớp bộ lọc
              </p>
            ) : (
              <ul className="m-0 list-none divide-y divide-border p-0">
                {rows.map((row) => {
                  const linkedProject = row.projectId ? projectMap.get(row.projectId) : undefined;
                  const canOpenEpisode = Boolean(row.projectId && row.timelineId && onOpenTimeline);
                  const canOpenExternal = row.url.startsWith("https://");
                  const dateEpoch = row.publishedAtIso
                    ? Math.floor(parseTimestampMs(row.publishedAtIso) / 1000)
                    : 0;
                  return (
                    <li
                      key={row.key}
                      className="ui-transition flex flex-col gap-2 px-3.5 py-2.5 hover:bg-muted/60 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex min-w-0 items-start gap-2">
                          <AppBadge
                            size="sm"
                            variant={row.platform === "youtube" ? "danger" : "default"}
                            label={row.platform === "youtube" ? "YT" : "FB"}
                            className="mt-0.5 shrink-0"
                          />
                          {canOpenEpisode ? (
                            <button
                              type="button"
                              onClick={() => onOpenTimeline?.(row.projectId, row.timelineId)}
                              className="line-clamp-2 min-w-0 cursor-pointer border-0 bg-transparent p-0 text-left text-ctrl font-medium text-foreground hover:text-accent-fg sm:line-clamp-1"
                            >
                              {row.title}
                            </button>
                          ) : (
                            <span className="line-clamp-2 min-w-0 text-ctrl font-medium text-foreground sm:line-clamp-1">
                              {row.title}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-meta text-muted-foreground tabular-nums">
                          {row.isScheduled ? (
                            <AppBadge
                              size="sm"
                              variant="warning"
                              label={
                                row.scheduledAtIso
                                  ? `Hẹn ${formatShortScheduleVi(row.scheduledAtIso)}`
                                  : "Đã hẹn giờ"
                              }
                            />
                          ) : (
                            row.platform === "youtube" &&
                            row.privacyStatus &&
                            row.privacyStatus !== "public" && (
                              <AppBadge
                                size="sm"
                                variant="neutral"
                                label={
                                  row.privacyStatus === "unlisted" ? "Không công khai" : "Riêng tư"
                                }
                              />
                            )
                          )}
                          {linkedProject && (
                            <AppBadge size="sm" variant="neutral" label={linkedProject.name} />
                          )}
                          {dateEpoch > 0 && <span>{formatDateTime(dateEpoch)}</span>}
                          {row.durationSec > 0 && <span>{Math.round(row.durationSec)}s</span>}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 sm:justify-end sm:gap-3">
                        <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums">
                          <span className="font-semibold text-foreground">
                            {formatInt(row.primaryMetricValue)}{" "}
                            <span className="font-normal text-muted-foreground">
                              {row.primaryMetricLabel}
                            </span>
                          </span>
                          <span className="text-muted-foreground">{row.secondaryMetricText}</span>
                          <span className="text-muted-foreground">
                            {formatInt(row.likes)} thích · {formatInt(row.comments)} BL
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {canOpenEpisode && (
                            <AppButton
                              size="sm"
                              variant="outline"
                              onClick={() => onOpenTimeline?.(row.projectId, row.timelineId)}
                            >
                              Mở tập
                            </AppButton>
                          )}
                          {canOpenExternal && (
                            <AppButton
                              size="sm"
                              variant="ghost"
                              iconLeft={<ExternalLink className="size-3.5" />}
                              onClick={() => void openExternalUrl(row.url)}
                            >
                              Mở bài
                            </AppButton>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </AppCard>
          <SocialCommentsPanel serverId={serverId} />
        </>
      )}
    </div>
  );
}

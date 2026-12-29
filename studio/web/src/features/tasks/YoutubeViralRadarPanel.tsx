import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookmarkCheck,
  BookmarkPlus,
  ExternalLink,
  Flame,
  PawPrint,
  Radar,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  createTimelineFromRadar,
  fetchYoutubeRadar,
  type StudioProject,
  scanYoutubeRadar,
  toggleYoutubeRadarChannelWatch,
  type YoutubeRadarFormat,
  type YoutubeRadarSort,
  type YoutubeRadarVideo,
} from "../../shared/api";
import { openExternalUrl } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";

interface YoutubeViralRadarPanelProps {
  serverId?: string;
  activeProject?: StudioProject | null;
  onOpenTimeline?: (projectId: string, timelineId: string) => void;
  onOpenSocialSettings?: () => void;
}

const REGION_FILTERS = [
  { key: "all", label: "Tất cả" },
  { key: "tier1", label: "Tier-1" },
  { key: "US", label: "US" },
  { key: "GB", label: "GB" },
  { key: "AU", label: "AU" },
  { key: "CA", label: "CA" },
  { key: "DE", label: "DE" },
  { key: "JP", label: "JP" },
  { key: "VN", label: "VN" },
] as const;

const DEFAULT_AI_TAG = { label: "AI thích nghi", variant: "neutral" } as const;

const AI_TAG_META: Record<
  string,
  { label: string; variant: "default" | "success" | "warning" | "neutral" }
> = {
  faceless_broll: { label: "Faceless AI", variant: "success" },
  ai_animation: { label: "Hoạt hình 2D", variant: "default" },
  ai_kol: { label: "AI KOL", variant: "warning" },
  animal_cover: { label: "Cover động vật", variant: "warning" },
  general: DEFAULT_AI_TAG,
  excluded: { label: "Người thật", variant: "neutral" },
};

const INT_FMT = new Intl.NumberFormat("vi-VN");

function fmtCompact(val: number): string {
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
  if (val >= 1_000) return `${(val / 1_000).toFixed(1)}K`;
  return INT_FMT.format(val);
}

function fmtDuration(sec: number): string {
  if (sec <= 65) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${mins}p${rem < 10 ? "0" : ""}${rem}` : `${mins}p`;
}

export function YoutubeViralRadarPanel({
  serverId = "local",
  activeProject = null,
  onOpenTimeline,
  onOpenSocialSettings,
}: YoutubeViralRadarPanelProps) {
  const queryClient = useQueryClient();
  const [regionFilter, setRegionFilter] = useState("all");
  const [formatFilter, setFormatFilter] = useState<YoutubeRadarFormat>("all");
  const [aiOnly, setAiOnly] = useState(true);
  const [animalCoverOnly, setAnimalCoverOnly] = useState(false);
  const [sortBy, setSortBy] = useState<YoutubeRadarSort>("viral_score");
  const [searchFilter, setSearchFilter] = useState("");
  const [scanKeywordsInput, setScanKeywordsInput] = useState("");
  const [scanning, setScanning] = useState(false);
  const [creatingId, setCreatingId] = useState<string | null>(null);
  const [togglingChId, setTogglingChId] = useState<string | null>(null);

  const radarQuery = useQuery({
    queryKey: [
      "studio-youtube-radar",
      serverId,
      regionFilter,
      formatFilter,
      aiOnly,
      animalCoverOnly,
      sortBy,
      searchFilter,
    ],
    queryFn: () =>
      fetchYoutubeRadar({
        region: regionFilter,
        format: formatFilter,
        ai_only: aiOnly,
        ai_tag: animalCoverOnly ? "animal_cover" : undefined,
        sort: sortBy,
        search: searchFilter.trim() || undefined,
        limit: 60,
      }),
    staleTime: 30_000,
  });

  const data = radarQuery.data;
  const quota = data?.quota;
  const authConfigured = data?.auth_status.configured ?? true;
  const keywords = data?.keywords ?? [];
  const videos = data?.videos ?? [];
  const trends = data?.trends ?? [];

  async function handleScan() {
    if (scanning) return;
    setScanning(true);
    try {
      const kws = scanKeywordsInput
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const scanRegions =
        regionFilter === "all"
          ? ["US", "GB", "AU", "CA", "DE", "JP", "VN"]
          : regionFilter === "tier1"
            ? ["US", "GB", "AU", "CA", "DE", "JP"]
            : [regionFilter];
      const res = await scanYoutubeRadar({
        regions: scanRegions,
        format:
          formatFilter === "short" || formatFilter === "long"
            ? formatFilter
            : animalCoverOnly
              ? "short"
              : "all",
        niche: animalCoverOnly ? "animal_cover" : undefined,
        keywords: kws,
        days: 14,
        max_search_calls: 4,
        use_llm: true,
      });
      await queryClient.invalidateQueries({ queryKey: ["studio-youtube-radar"] });
      const sum = res.scan_summary;
      toast.success(
        `Đã quét ${sum?.scanned_videos ?? res.videos.length} video (${sum?.ai_ready_count ?? 0} làm AI được · ${sum?.units_spent ?? 0} units)`,
      );
      if (sum?.warnings?.[0]) {
        toast.info(sum.warnings[0]);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Quét Radar YouTube thất bại");
    } finally {
      setScanning(false);
    }
  }

  async function handleToggleWatch(v: YoutubeRadarVideo) {
    if (togglingChId) return;
    setTogglingChId(v.channel_id);
    try {
      await toggleYoutubeRadarChannelWatch(v.channel_id, !v.channel_watched);
      await queryClient.invalidateQueries({ queryKey: ["studio-youtube-radar"] });
      toast.success(v.channel_watched ? "Đã bỏ theo dõi kênh" : "Đã thêm vào kênh theo dõi");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Cập nhật theo dõi thất bại");
    } finally {
      setTogglingChId(null);
    }
  }

  async function handleCreateVideo(v: YoutubeRadarVideo) {
    if (creatingId) return;
    setCreatingId(v.video_id);
    try {
      const res = await createTimelineFromRadar(v.video_id, {
        project_id: activeProject?.id,
        mode: v.suggested_mode,
      });
      await queryClient.invalidateQueries({ queryKey: ["studio-timelines"] });
      toast.success("Đã tạo Timeline từ Key Viral");
      onOpenTimeline?.(res.project_id, res.timeline.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không tạo được Timeline");
    } finally {
      setCreatingId(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {/* Control Panel */}
      <AppCard
        title="Radar Key Viral YouTube"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            {data?.auth_status && (
              <AppBadge
                size="sm"
                variant={authConfigured ? "success" : "warning"}
                label={
                  data.auth_status.mode === "oauth"
                    ? "YouTube OAuth"
                    : data.auth_status.mode === "api_key"
                      ? "API Key"
                      : "Chưa nối YT"
                }
              />
            )}
            {quota && (
              <AppBadge
                size="sm"
                variant="neutral"
                label={`Quota: ${INT_FMT.format(quota.units_used)}/${INT_FMT.format(quota.daily_limit)}`}
              />
            )}
            {!authConfigured && onOpenSocialSettings && (
              <AppButton size="sm" variant="outline" onClick={onOpenSocialSettings}>
                Cài đặt đăng tải
              </AppButton>
            )}
          </div>
        }
      >
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-48 flex-1">
              <AppInput
                aria-label="Từ khóa quét Radar"
                placeholder="Từ khóa gốc (để trống để tự quét ngách AI + Trends)"
                value={scanKeywordsInput}
                onChange={setScanKeywordsInput}
              />
            </div>
            <AppTabs<YoutubeRadarFormat>
              size="sm"
              aria-label="Định dạng video Radar"
              value={formatFilter}
              onChange={setFormatFilter}
              items={[
                { key: "all", label: "Tất cả" },
                { key: "short", label: "Shorts" },
                { key: "long", label: "Dài >= 8p" },
              ]}
            />
            <AppTabs<YoutubeRadarSort>
              size="sm"
              aria-label="Sắp xếp kết quả Radar"
              value={sortBy}
              onChange={setSortBy}
              items={[
                { key: "viral_score", label: "Điểm Viral" },
                { key: "breakout", label: "View/Sub" },
                { key: "velocity", label: "Tốc độ" },
              ]}
            />
            <AppButton
              size="sm"
              variant={aiOnly ? "secondary" : "outline"}
              iconLeft={<Sparkles className="size-3.5" />}
              onClick={() => setAiOnly((prev) => !prev)}
            >
              {aiOnly ? "Chỉ AI / AI KOL" : "Mọi kênh"}
            </AppButton>
            <AppButton
              size="sm"
              variant={animalCoverOnly ? "secondary" : "outline"}
              iconLeft={<PawPrint className="size-3.5" />}
              onClick={() =>
                setAnimalCoverOnly((prev) => {
                  const next = !prev;
                  if (next) setAiOnly(true);
                  return next;
                })
              }
            >
              Cover động vật
            </AppButton>
            <AppButton
              size="sm"
              variant="primary"
              loading={scanning}
              iconLeft={<Radar className="size-3.5" />}
              onClick={() => void handleScan()}
            >
              Quét Radar
            </AppButton>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <fieldset
              aria-label="Lọc quốc gia"
              className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
            >
              {REGION_FILTERS.map((rf) => (
                <button
                  key={rf.key}
                  type="button"
                  onClick={() => setRegionFilter(rf.key)}
                  className={[
                    "ui-transition h-7 rounded-[6px] px-2 text-xs font-medium",
                    regionFilter === rf.key
                      ? "bg-accent-soft text-accent-fg font-semibold"
                      : "bg-muted/50 text-muted-foreground hover:bg-secondary hover:text-foreground",
                  ].join(" ")}
                >
                  {rf.label}
                </button>
              ))}
            </fieldset>
            {searchFilter && (
              <div className="flex items-center gap-1.5">
                <AppBadge size="sm" variant="default" label={`Lọc: ${searchFilter}`} />
                <AppButton size="sm" variant="ghost" onClick={() => setSearchFilter("")}>
                  Xóa lọc
                </AppButton>
              </div>
            )}
          </div>

          {trends.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
              <span className="inline-flex items-center gap-1 text-meta font-medium text-muted-foreground">
                <Flame className="size-3 text-warning-fg" />
                Trends:
              </span>
              {trends.slice(0, 8).map((tr) => (
                <button
                  key={`${tr.region}-${tr.keyword}`}
                  type="button"
                  onClick={() => setScanKeywordsInput(tr.keyword)}
                  className="ui-transition rounded-[5px] border border-border bg-muted/40 px-2 py-0.5 text-[11px] text-foreground hover:border-primary/50 hover:bg-accent-soft"
                >
                  {tr.region} · {tr.keyword}
                </button>
              ))}
            </div>
          )}
        </div>
      </AppCard>

      {/* Viral Keywords Cluster Card */}
      <AppCard title={`Cụm Key đang Viral (${keywords.length})`}>
        {keywords.length === 0 ? (
          <p className="m-0 py-4 text-center text-xs text-muted-foreground">
            Bấm Quét Radar để tổng hợp cụm từ khóa đang bật view tại các thị trường RPM cao và Việt
            Nam
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {keywords.slice(0, 12).map((kw) => {
              const tagMeta = AI_TAG_META[kw.best_ai_format_tag] ?? DEFAULT_AI_TAG;
              const isSelected = searchFilter.toLowerCase() === kw.keyword.toLowerCase();
              return (
                <button
                  key={kw.keyword}
                  type="button"
                  onClick={() => setSearchFilter(isSelected ? "" : kw.keyword)}
                  className={[
                    "ui-transition flex flex-col gap-1.5 rounded-ctrl-sm border p-2.5 text-left",
                    isSelected
                      ? "border-primary bg-accent-soft/60"
                      : "border-border bg-muted/20 hover:border-border-strong hover:bg-muted/40",
                  ].join(" ")}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="line-clamp-1 text-xs font-semibold text-foreground">
                      {kw.keyword}
                    </span>
                    <AppBadge size="sm" variant={tagMeta.variant} label={tagMeta.label} />
                  </div>
                  {kw.keyword_vi && kw.keyword_vi.toLowerCase() !== kw.keyword.toLowerCase() && (
                    <span className="line-clamp-1 text-[11px] text-muted-foreground">
                      {kw.keyword_vi}
                    </span>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
                    <span>{kw.regions.join("/")}</span>
                    <span>·</span>
                    <span>{kw.avg_breakout_ratio}x sub</span>
                    <span>·</span>
                    <span>Đỉnh {fmtCompact(kw.max_views)}</span>
                    <span>·</span>
                    <span>{kw.video_count} video</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </AppCard>

      {/* Breakout Videos List */}
      <AppCard title={`Video Breakout (${videos.length})`}>
        {radarQuery.isLoading && !data ? (
          <p className="m-0 py-6 text-center text-xs text-muted-foreground">
            Đang tải dữ liệu Radar...
          </p>
        ) : videos.length === 0 ? (
          <p className="m-0 py-6 text-center text-xs text-muted-foreground">
            Chưa có video phù hợp bộ lọc hiện tại
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
            {videos.map((v) => {
              const tagMeta = AI_TAG_META[v.ai_format_tag] ?? DEFAULT_AI_TAG;
              const isBusyCreate = creatingId === v.video_id;
              return (
                <li
                  key={v.video_id}
                  className="flex flex-col justify-between gap-3 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    {v.thumbnail_url && (
                      <img
                        src={v.thumbnail_url}
                        alt=""
                        loading="lazy"
                        className="aspect-video w-28 shrink-0 rounded-[6px] border border-border object-cover bg-muted"
                      />
                    )}
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <AppBadge size="sm" variant="neutral" label={v.region} />
                        <AppBadge
                          size="sm"
                          variant={v.format === "short" ? "default" : "neutral"}
                          label={v.format === "short" ? "Shorts" : fmtDuration(v.duration_sec)}
                        />
                        <AppBadge size="sm" variant={tagMeta.variant} label={tagMeta.label} />
                        <span className="truncate text-xs font-medium text-foreground">
                          {v.title}
                        </span>
                      </div>
                      {v.title_vi && v.title_vi !== v.title && (
                        <div className="truncate text-[11px] text-accent-fg">{v.title_vi}</div>
                      )}
                      {v.hook_angle_vi && (
                        <div className="line-clamp-1 text-[11px] text-muted-foreground">
                          Gợi ý AI: {v.hook_angle_vi}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground tabular-nums">
                        <span className="truncate font-medium text-foreground/90">
                          {v.channel_title}
                        </span>
                        <span>{fmtCompact(v.channel_subs)} sub</span>
                        <span>· {v.channel_age_days} ngày</span>
                        {v.key_phrase && (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground">
                            {v.key_phrase}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 sm:justify-end">
                    <div className="flex items-center gap-3 text-xs tabular-nums">
                      <span className="font-semibold text-foreground">
                        {fmtCompact(v.views)}{" "}
                        <span className="font-normal text-muted-foreground">view</span>
                      </span>
                      <span className="text-muted-foreground">
                        {fmtCompact(v.views_per_hour)}/h
                      </span>
                      <span className="font-medium text-success-fg">{v.breakout_ratio}x sub</span>
                      {v.delta_views_24h > 0 && (
                        <span className="text-accent-fg">+{fmtCompact(v.delta_views_24h)}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <AppButton
                        size="sm"
                        variant="primary"
                        loading={isBusyCreate}
                        onClick={() => void handleCreateVideo(v)}
                      >
                        Tạo Video
                      </AppButton>
                      <AppButton
                        size="sm"
                        variant={v.channel_watched ? "secondary" : "outline"}
                        disabled={togglingChId === v.channel_id}
                        aria-label={
                          v.channel_watched
                            ? `Bỏ theo dõi ${v.channel_title}`
                            : `Theo dõi ${v.channel_title}`
                        }
                        iconLeft={
                          v.channel_watched ? (
                            <BookmarkCheck className="size-3.5" />
                          ) : (
                            <BookmarkPlus className="size-3.5" />
                          )
                        }
                        onClick={() => void handleToggleWatch(v)}
                      >
                        {v.channel_watched ? "Đang theo" : "Theo dõi"}
                      </AppButton>
                      <AppButton
                        size="sm"
                        variant="ghost"
                        aria-label={`Mở ${v.title}`}
                        iconLeft={<ExternalLink className="size-3.5" />}
                        onClick={() => void openExternalUrl(v.url)}
                      />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </AppCard>
    </div>
  );
}

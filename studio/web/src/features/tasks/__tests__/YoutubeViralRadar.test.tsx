import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SocialAnalyticsPanel } from "../SocialAnalyticsPanel";

const apiMocks = vi.hoisted(() => ({
  fetchSocialAnalytics: vi.fn(),
  fetchSocialComments: vi.fn(),
  fetchYoutubeRadar: vi.fn(),
  scanYoutubeRadar: vi.fn(),
  toggleYoutubeRadarChannelWatch: vi.fn(),
  createTimelineFromRadar: vi.fn(),
}));

vi.mock("../../../shared/api", async () => {
  const actual = await vi.importActual<typeof import("../../../shared/api")>("../../../shared/api");
  return {
    ...actual,
    ...apiMocks,
  };
});

describe("YoutubeViralRadarPanel inside SocialAnalyticsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.fetchSocialAnalytics.mockResolvedValue({
      window_days: 28,
      generated_at: "2026-12-29T10:00:00Z",
      cached: false,
      youtube: { connected: false },
      facebook: { connected: false },
    });
    apiMocks.fetchSocialComments.mockResolvedValue({
      comments: [],
      state: {
        config: {
          mode: "semi_auto",
          platforms: ["youtube", "facebook"],
          lookback_days: 14,
          min_delay_sec: 300,
          max_delay_sec: 900,
          max_replies_per_hour: 8,
          tone_instructions: "",
        },
        counts: { draft_ready: 0, queued: 0, replied: 0, failed: 0, ignored: 0 },
        replied_last_hour: 0,
        last_scan_at: 0,
        last_scan_warnings: [],
      },
    });
    apiMocks.fetchYoutubeRadar.mockResolvedValue({
      keywords: [
        {
          keyword: "ancient sumerian mystery",
          keyword_vi: "Bí ẩn Sumer cổ đại",
          regions: ["US"],
          formats: ["long"],
          video_count: 1,
          avg_breakout_ratio: 22.5,
          avg_views_per_hour: 3750,
          max_views: 180000,
          best_ai_format_tag: "faceless_broll",
          suggested_mode: "flow",
          sample_video_ids: ["VID_LONG_AI"],
          viral_score: 91.4,
        },
      ],
      videos: [
        {
          video_id: "VID_LONG_AI",
          url: "https://www.youtube.com/watch?v=VID_LONG_AI",
          channel_id: "UC_SMALL_AI",
          channel_title: "Mystery Lore AI",
          channel_subs: 8000,
          channel_age_days: 30,
          channel_watched: true,
          region: "US",
          format: "long",
          title: "Ancient Sumerian Mystery Facts Explained",
          title_vi: "Bí ẩn văn minh Sumer cổ đại",
          thumbnail_url: "https://i.ytimg.com/vi/VID_LONG_AI/mqdefault.jpg",
          published_at: "2026-12-27T10:00:00Z",
          duration_sec: 680,
          views: 180000,
          likes: 9500,
          comments: 410,
          views_per_hour: 3750,
          delta_views_24h: 42000,
          breakout_ratio: 22.5,
          outlier_score: 9.0,
          viral_score: 91.4,
          ai_replicable_score: 90,
          ai_format_tag: "faceless_broll",
          ai_exclude_reason: "",
          suggested_mode: "flow",
          key_phrase: "ancient sumerian mystery",
          hook_angle_vi: "Mở đầu bằng câu hỏi gây tò mò",
          tags: ["history"],
          source_kind: "ai_discovery",
          last_seen_at: 1798500000,
        },
      ],
      trends: [{ region: "US", keyword: "Sumerian", traffic: "100K+" }],
      watched_channels: [],
      quota: { date: "2026-12-29", units_used: 105, search_calls: 1, daily_limit: 10000 },
      auth_status: { configured: true, mode: "oauth", channel_count: 1, has_api_key: false },
      last_scan_at: 1798500000,
      regions_available: ["US", "GB", "AU", "CA", "DE", "JP", "VN"],
    });
    apiMocks.scanYoutubeRadar.mockResolvedValue({
      keywords: [],
      videos: [],
      trends: [],
      watched_channels: [],
      quota: { date: "2026-12-29", units_used: 205, search_calls: 2, daily_limit: 10000 },
      auth_status: { configured: true, mode: "oauth", channel_count: 1, has_api_key: false },
      last_scan_at: 1798500100,
      regions_available: ["US", "GB", "AU", "CA", "DE", "JP", "VN"],
      scan_summary: {
        scanned_videos: 12,
        ai_ready_count: 8,
        new_watched_channels: 2,
        units_spent: 100,
        search_calls_spent: 1,
        trends_count: 5,
        auth_mode: "oauth",
        warnings: [],
      },
    });
    apiMocks.createTimelineFromRadar.mockResolvedValue({
      project_id: "proj_1",
      timeline: { id: "tl_radar_1" },
    });
  });

  it("switches to Radar Viral sub-tab, scans, and creates timeline in 1 click", async () => {
    const onOpenTimeline = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={client}>
        <SocialAnalyticsPanel
          serverId="local"
          activeProject={{ id: "proj_1", name: "AI Mystery" } as never}
          onOpenTimeline={onOpenTimeline}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Radar Viral" }));

    await waitFor(() => {
      expect(screen.getAllByText("ancient sumerian mystery").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("Ancient Sumerian Mystery Facts Explained")).toBeInTheDocument();
      expect(screen.getAllByText("Faceless AI").length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getByRole("button", { name: "Quét Radar" }));
    await waitFor(() => {
      expect(apiMocks.scanYoutubeRadar).toHaveBeenCalledWith(
        expect.objectContaining({
          regions: ["US", "GB", "AU", "CA", "DE", "JP", "VN"],
          format: "all",
          max_search_calls: 4,
          use_llm: true,
        }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Tạo Video" }));
    await waitFor(() => {
      expect(apiMocks.createTimelineFromRadar).toHaveBeenCalledWith("VID_LONG_AI", {
        project_id: "proj_1",
        mode: "flow",
      });
      expect(onOpenTimeline).toHaveBeenCalledWith("proj_1", "tl_radar_1");
    });
  });

  it("filters by animal_cover and scans with niche animal_cover when toggled", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={client}>
        <SocialAnalyticsPanel
          serverId="local"
          activeProject={{ id: "proj_1", name: "Animal Cover" } as never}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Radar Viral" }));
    await waitFor(() => {
      expect(apiMocks.fetchYoutubeRadar).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Cover động vật" }));
    await waitFor(() => {
      expect(apiMocks.fetchYoutubeRadar).toHaveBeenCalledWith(
        expect.objectContaining({
          ai_tag: "animal_cover",
          ai_only: true,
        }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Quét Radar" }));
    await waitFor(() => {
      expect(apiMocks.scanYoutubeRadar).toHaveBeenCalledWith(
        expect.objectContaining({
          format: "short",
          niche: "animal_cover",
        }),
      );
    });
  });
});

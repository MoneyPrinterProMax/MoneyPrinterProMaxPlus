import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatDateTime } from "../../../shared/dateTime";
import * as tauri from "../../../shared/tauri";
import { SocialAnalyticsPanel } from "../SocialAnalyticsPanel";
import { TasksPage } from "../TasksPage";

const apiMocks = vi.hoisted(() => ({
  fetchTasks: vi.fn(),
  fetchTaskLinks: vi.fn(),
  fetchSocialAnalytics: vi.fn(),
  syncSocialPublishStatus: vi.fn(),
  deleteTask: vi.fn(),
  fetchSocialComments: vi.fn(),
  scanSocialComments: vi.fn(),
  replyToSocialComment: vi.fn(),
  redraftSocialComment: vi.fn(),
  ignoreSocialComment: vi.fn(),
  updateAutoReplyConfig: vi.fn(),
}));

vi.mock("../../../shared/api", async () => {
  const actual = await vi.importActual<typeof import("../../../shared/api")>("../../../shared/api");
  return {
    ...actual,
    ...apiMocks,
  };
});

describe("TasksPage publication timestamps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
          tone_instructions: "Friendly tone",
        },
        counts: { draft_ready: 0, queued: 0, replied: 0, failed: 0, ignored: 0 },
        replied_last_hour: 0,
        last_scan_at: 0,
        last_scan_warnings: [],
      },
    });
  });

  it("replaces raw task IDs with formatted timestamps in table and delete dialog", async () => {
    const publishedEpoch = 1797415200; // 2026-12-16T10:00:00Z
    const updatedEpoch = 1797411600; // 2026-12-16T09:00:00Z

    apiMocks.fetchTasks.mockResolvedValue({
      tasks: [
        {
          task_id: "2ad98fcb-2f40-4444-8888-111111111111",
          state: 1,
          progress: 100,
          cross_post_published_at: publishedEpoch,
          updated_at: updatedEpoch,
          videos: ["/tasks/2ad98fcb-2f40-4444-8888-111111111111/final-1.mp4"],
          params: { video_subject: "Tập 1 - Hiên Gỗ" },
        },
        {
          task_id: "7f7e65e7-e650-4444-8888-222222222222",
          state: 1,
          progress: 100,
          updated_at: updatedEpoch,
          videos: ["/tasks/2ad98fcb-2f40-4444-8888-111111111111/final-1.mp4"],
          params: { video_subject: "Tập 1 - Hiên Gỗ" },
        },
      ],
      total: 2,
      page: 1,
      page_size: 50,
    });
    apiMocks.fetchTaskLinks.mockResolvedValue({ links: {} });

    const zipSpy = vi.spyOn(tauri, "downloadTaskExportZip").mockResolvedValue(undefined);
    const getBackendSpy = vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <TasksPage serverId="local" projects={[]} activeProject={null} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText("Tập 1 - Hiên Gỗ")).toHaveLength(2);
    });

    const downloadBtns = screen.getAllByRole("button", { name: "Tải xuống" });
    if (!downloadBtns[0]) throw new Error("Expected download button");
    fireEvent.click(downloadBtns[0]);
    await waitFor(() => {
      expect(getBackendSpy).toHaveBeenCalled();
      expect(zipSpy).toHaveBeenCalledWith(
        "2ad98fcb-2f40-4444-8888-111111111111",
        "Tập 1 - Hiên Gỗ",
        expect.objectContaining({ baseUrl: "http://127.0.0.1:23262" }),
      );
    });

    expect(screen.getByRole("columnheader", { name: "Thời gian xuất bản" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Mã" })).not.toBeInTheDocument();
    expect(screen.getByText(formatDateTime(publishedEpoch))).toBeInTheDocument();
    expect(screen.getByText(formatDateTime(updatedEpoch))).toBeInTheDocument();
    expect(screen.queryByText(/2ad98fcb-2f4/)).not.toBeInTheDocument();
    expect(screen.queryByText(/7f7e65e7-e65/)).not.toBeInTheDocument();

    const deleteButtons = screen.getAllByRole("button", { name: "Xóa" });
    const firstDeleteBtn = deleteButtons[0];
    if (!firstDeleteBtn) throw new Error("Expected delete button");
    fireEvent.click(firstDeleteBtn);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Xóa tác vụ" })).toBeInTheDocument();
    expect(within(dialog).queryByText(/2ad98fcb-2f4/)).not.toBeInTheDocument();
    expect(
      within(dialog).getByText(new RegExp(formatDateTime(publishedEpoch).replace(/\//g, "\\/"))),
    ).toBeInTheDocument();
  });

  it("switches to channel analytics view, refreshes, changes window, and opens episode", async () => {
    const onOpenTimeline = vi.fn();
    apiMocks.fetchTasks.mockResolvedValue({ tasks: [], total: 0, page: 1, page_size: 50 });
    apiMocks.fetchTaskLinks.mockResolvedValue({ links: {} });
    apiMocks.fetchSocialAnalytics.mockResolvedValue({
      window_days: 28,
      generated_at: "2026-12-17T10:00:00Z",
      cached: false,
      youtube: {
        connected: true,
        channel_title: "Dr Cleaner ASMR",
        channel_totals: { subscribers: 120, views: 5400, videos: 2 },
        period_metrics: {
          views: 1800,
          estimated_minutes_watched: 92.5,
          average_view_duration_sec: 28,
          average_view_percentage: 86.4,
          likes: 90,
          comments: 7,
          shares: 5,
          subscribers_gained: 12,
          subscribers_lost: 1,
        },
        traffic_sources: [{ source: "YT_SHORTS", views: 1500, estimated_minutes_watched: 70 }],
        analytics_warning: "Thiếu quyền yt-analytics.readonly",
        videos: [
          {
            video_id: "yt_1",
            url: "https://youtu.be/yt_1",
            title: "Tập 2 Hồ Cá Koi",
            privacy_status: "private",
            publish_at: "2026-12-17T16:30:00Z",
            duration_sec: 32,
            views_total: 10,
            likes_total: 1,
            comments_total: 0,
            project_id: "proj_1",
            timeline_id: "tl_123",
          },
        ],
      },
      facebook: {
        connected: true,
        page_name: "Dr Cleaner Page",
        page_totals: { followers_count: 80, fan_count: 75 },
        summary_totals: {
          plays: 2500,
          replays: 400,
          reach: 2100,
          likes: 110,
          comments: 14,
          published_count: 1,
          scheduled_count: 1,
        },
        videos: [
          {
            video_id: "fb_1",
            url: "https://www.facebook.com/reel/fb_1",
            title: "Reel 1 Hiên Gỗ",
            created_time: "2026-12-16T10:00:00Z",
            length_sec: 29,
            published: true,
            likes_count: 110,
            comments_count: 14,
            metrics: { blue_reels_play_count: 2500, fb_reels_replay_count: 400 },
          },
        ],
      },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <SocialAnalyticsPanel
          serverId="local"
          projects={[{ id: "proj_1", name: "Dr Cleaner" } as never]}
          activeProject={null}
          onOpenTimeline={onOpenTimeline}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("heading", { name: "Phân tích" })).toBeInTheDocument();

    await waitFor(() => {
      expect(apiMocks.fetchSocialAnalytics).toHaveBeenCalledWith({ days: 28, limit: 30 });
      expect(screen.getByText("Dr Cleaner ASMR")).toBeInTheDocument();
      expect(screen.getByText("Dr Cleaner Page")).toBeInTheDocument();
    });

    expect(screen.getByRole("alert")).toHaveTextContent("Thiếu quyền yt-analytics.readonly");
    expect(screen.getByText("Tập 2 Hồ Cá Koi")).toBeInTheDocument();
    expect(screen.getByText(/^Hẹn \d{2}\/\d{2}/)).toBeInTheDocument();
    expect(screen.getByText("Reel 1 Hiên Gỗ")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Mở tập" }));
    expect(onOpenTimeline).toHaveBeenCalledWith("proj_1", "tl_123");

    fireEvent.click(screen.getByRole("tab", { name: "7 ngày" }));
    await waitFor(() => {
      expect(apiMocks.fetchSocialAnalytics).toHaveBeenCalledWith({ days: 7, limit: 30 });
    });

    fireEvent.click(screen.getByRole("button", { name: "Làm mới" }));
    await waitFor(() => {
      expect(apiMocks.fetchSocialAnalytics).toHaveBeenCalledWith({
        days: 7,
        limit: 30,
        refresh: true,
      });
    });
  });

  it("renders sub-second Facebook watch time, YouTube Tier-1 countries, and lag notice", async () => {
    apiMocks.fetchSocialAnalytics.mockResolvedValue({
      window_days: 28,
      generated_at: "2026-12-18T02:00:00Z",
      cached: false,
      youtube: {
        connected: true,
        channel_title: "Dr Cleaner ASMR",
        channel_totals: { subscribers: 5, views: 116, videos: 2 },
        period_metrics: {},
        analytics_lag_pending: true,
        countries: [
          {
            country: "US",
            views: 80,
            estimated_minutes_watched: 4,
            average_view_duration_sec: 12,
            average_view_percentage: 50,
            views_share_pct: 69,
          },
          {
            country: "GB",
            views: 20,
            estimated_minutes_watched: 1,
            average_view_duration_sec: 10,
            average_view_percentage: 42,
            views_share_pct: 17.2,
          },
        ],
        tier1_views_share_pct: 86.2,
        videos: [],
      },
      facebook: {
        connected: true,
        page_name: "Dr Cleaner Page",
        page_totals: { followers_count: 2, fan_count: 2 },
        summary_totals: {
          plays: 200,
          replays: 20,
          reach: 0,
          avg_watch_time_sec: 0.85,
          views_3s: 90,
          likes: 3,
          comments: 0,
          published_count: 1,
          scheduled_count: 0,
        },
        videos: [
          {
            video_id: "fb_fast",
            url: "https://www.facebook.com/reel/fb_fast",
            title: "Reel Fast",
            length_sec: 24,
            published: true,
            likes_count: 3,
            comments_count: 0,
            hold_3s_pct: 45,
            metrics: {
              blue_reels_play_count: 200,
              fb_reels_replay_count: 20,
              post_video_avg_time_watched: 850,
            },
          },
        ],
      },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <SocialAnalyticsPanel serverId="local" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Reel Fast")).toBeInTheDocument();
    });

    expect(screen.getByText("0,9s TB · 3s 45%")).toBeInTheDocument();
    expect(screen.queryByText(/850s TB/)).not.toBeInTheDocument();
    expect(screen.getByText("Chờ 24-48h")).toBeInTheDocument();
    expect(screen.getByText("US 69% · GB 17,2% · Tier-1 86,2%")).toBeInTheDocument();
    expect(screen.getByText("Xem TB")).toBeInTheDocument();
    expect(screen.getByText("0,9s")).toBeInTheDocument();
    expect(screen.getByText("3s: 90")).toBeInTheDocument();
  });

  it("auto-syncs overdue scheduled task and promotes badge from Đã hẹn giờ to Đã đăng", async () => {
    const overdueIso = "2026-12-17T00:00:00Z";
    const taskBefore = {
      task_id: "task-overdue-1",
      state: 1,
      progress: 100,
      cross_post_state: "complete",
      cross_post_scheduled_at: overdueIso,
      cross_post_results: [
        {
          platform: "youtube",
          success: true,
          video_id: "yt_ep2",
          url: "https://youtu.be/yt_ep2",
          scheduled_at: overdueIso,
        },
      ],
      videos: ["/tasks/task-overdue-1/final-1.mp4"],
      params: { video_subject: "Tập 2 Hồ Cá Koi" },
    };
    const taskAfter = {
      ...taskBefore,
      cross_post_scheduled_at: null,
      cross_post_synced_at: Math.floor(Date.now() / 1000),
      cross_post_results: [
        {
          platform: "youtube",
          success: true,
          video_id: "yt_ep2",
          url: "https://youtu.be/yt_ep2",
          remote_status: "published",
          privacy_status: "public",
        },
      ],
    };

    let synced = false;
    apiMocks.fetchTasks.mockImplementation(async () => ({
      tasks: [synced ? taskAfter : taskBefore],
      total: 1,
      page: 1,
      page_size: 50,
    }));
    apiMocks.fetchTaskLinks.mockResolvedValue({
      links: {
        "task-overdue-1": {
          task_id: "task-overdue-1",
          project_id: "proj_1",
          ingredient_ids: [],
          params_snapshot: { video_subject: "Tập 2 Hồ Cá Koi" },
          publish_draft: {
            platforms: ["youtube"],
            title: "Tập 2 Hồ Cá Koi",
            description: "Desc",
            tags: [],
            youtube_privacy: "private",
            youtube_made_for_kids: false,
            facebook_page_id: "",
            facebook_mode: "auto",
            video_file: "final-1.mp4",
            staged_by: "ui",
            staged_at: 1,
            approval_state: synced ? "published" : "scheduled",
          },
          created_at: 1,
        },
      },
    });
    apiMocks.syncSocialPublishStatus.mockImplementation(async () => {
      synced = true;
      return {
        checked_count: 1,
        updated_count: 1,
        updated_task_ids: ["task-overdue-1"],
        throttled_count: 0,
        warnings: [],
        synced_at: Math.floor(Date.now() / 1000),
      };
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <TasksPage serverId="local" projects={[]} activeProject={null} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(apiMocks.syncSocialPublishStatus).toHaveBeenCalledWith({
        task_ids: ["task-overdue-1"],
        force: false,
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Đã đăng")).toBeInTheDocument();
      expect(screen.queryByText("Đã hẹn giờ")).not.toBeInTheDocument();
    });
  });

  it("scopes social analytics API requests by activeProject.id when Dự án này is selected", async () => {
    apiMocks.fetchSocialAnalytics.mockResolvedValue({
      window_days: 28,
      generated_at: "2026-12-19T10:00:00Z",
      cached: false,
      youtube: { connected: true, channel_title: "Dr Cleaner", videos: [] },
      facebook: { connected: true, page_name: "Dr Cleaner FB", videos: [] },
    });
    apiMocks.fetchSocialComments.mockResolvedValue({
      comments: [
        {
          id: "rec_yt_1",
          platform: "youtube",
          task_id: "task_1",
          timeline_id: "tl_1",
          project_id: "proj_1",
          episode_title: "Day 2/9 Walkway",
          video_id: "jWbOP1RWcrg",
          target_channel_id: "UC1",
          comment_id: "cmt_1",
          author_name: "Alex",
          comment_text: "Bronze statue next!",
          comment_published_at: "2026-12-25T02:10:00Z",
          status: "draft_ready",
          classification: "poll_vote",
          reply_text: "Bronze statue is next!",
          reply_comment_id: "",
          due_at: null,
          replied_at: null,
          attempts: 0,
          last_error: "",
          created_at: 1,
          updated_at: 1,
        },
      ],
      state: {
        config: {
          mode: "semi_auto",
          platforms: ["youtube", "facebook"],
          lookback_days: 14,
          min_delay_sec: 300,
          max_delay_sec: 900,
          max_replies_per_hour: 8,
          tone_instructions: "Friendly tone",
        },
        counts: { draft_ready: 1, queued: 0, replied: 0, failed: 0, ignored: 0 },
        replied_last_hour: 0,
        last_scan_at: 0,
        last_scan_warnings: [],
      },
    });
    apiMocks.replyToSocialComment.mockResolvedValue({
      ok: true,
      id: "rec_yt_1",
      status: "replied",
      reply_comment_id: "rep_1",
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <SocialAnalyticsPanel
          serverId="local"
          projects={[{ id: "proj_1", name: "Dr Cleaner" } as never]}
          activeProject={{ id: "proj_1", name: "Dr Cleaner" } as never}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(apiMocks.fetchSocialAnalytics).toHaveBeenCalledWith({ days: 28, limit: 30 });
    });

    await waitFor(() => {
      expect(screen.getByText("Bronze statue next!")).toBeInTheDocument();
    });

    const replyBox = screen.getByLabelText("Nội dung phản hồi");
    fireEvent.change(replyBox, { target: { value: "Bronze statue wins Day 3!" } });
    fireEvent.click(screen.getByRole("button", { name: "Gửi trả lời" }));
    await waitFor(() => {
      expect(apiMocks.replyToSocialComment).toHaveBeenCalledWith(
        "rec_yt_1",
        "Bronze statue wins Day 3!",
      );
    });

    fireEvent.click(screen.getByRole("tab", { name: "Dự án này" }));
    await waitFor(() => {
      expect(apiMocks.fetchSocialAnalytics).toHaveBeenCalledWith({
        days: 28,
        limit: 30,
        project_id: "proj_1",
      });
    });
  });
});

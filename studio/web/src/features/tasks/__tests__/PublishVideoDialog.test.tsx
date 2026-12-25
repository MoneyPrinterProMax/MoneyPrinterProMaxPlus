import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../../../shared/api";
import * as tauri from "../../../shared/tauri";
import { PublishVideoDialog } from "../dialog/PublishVideoDialog";
import {
  evaluatePublishPreflight,
  formatPlatformShortLabel,
  parseTagsInput,
  sanitizeFacebookDescription,
  sanitizeFacebookHashtags,
  sanitizeFacebookTitle,
  sanitizeYoutubeTags,
} from "../utils/publishPlatforms";

function renderWithQuery(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("publishPlatforms utilities", () => {
  it("maps platform badges without falling back unknown platforms to FB", () => {
    expect(formatPlatformShortLabel("youtube")).toBe("YT");
    expect(formatPlatformShortLabel("facebook")).toBe("FB");
    expect(formatPlatformShortLabel("tiktok")).toBe("TT");
    expect(formatPlatformShortLabel("instagram_reels")).toBe("IG");
  });

  it("validates aspect ratio and duration preflight rules for Reels and Shorts", () => {
    const mismatch = evaluatePublishPreflight({
      aspect: "16:9",
      durationSec: 120,
      useYoutube: true,
      useFacebook: true,
      facebookMode: "reels",
      title: "Video ngang #shorts",
      description: "",
    });
    expect(mismatch.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Facebook Reels yêu cầu khung dọc 9:16"),
        expect.stringContaining("Facebook Reels giới hạn tối đa 90s"),
        expect.stringContaining("đang gắn #shorts"),
      ]),
    );
    expect(parseTagsInput("#shorts, timelapse, #Shorts, dondep")).toEqual([
      "shorts",
      "timelapse",
      "dondep",
    ]);
    expect(sanitizeFacebookTitle("Abandoned Koi Pond #shorts #asmr")).toBe(
      "Abandoned Koi Pond #asmr",
    );
    expect(sanitizeFacebookTitle("#shorts")).toBe("#shorts");
    expect(sanitizeFacebookDescription("Restore pond #shorts #reels #asmr")).toBe(
      "Restore pond #reels #asmr",
    );
    expect(sanitizeYoutubeTags(["cleaning asmr", "reels", "shorts", "fb reels"])).toEqual([
      "cleaning asmr",
      "shorts",
    ]);
    expect(
      sanitizeFacebookHashtags(["cleaning asmr", "#shorts", "YouTubeShorts", "reels"]),
    ).toEqual(["cleaning asmr", "reels"]);
  });
});

describe("PublishVideoDialog multi-platform & MCP draft integrity", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves MCP publish_draft platforms and privacy when both YT and FB are connected", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Kênh YT",
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app1",
        has_app_secret: false,
        default_page_id: "pg_default",
        default_mode: "auto",
        pages: [{ id: "pg_default", name: "Fanpage Chính" }],
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_mcp_1",
      task: {
        task_id: "task_mcp_1",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_mcp_1/final-1.mp4"],
      },
      task_dir: "/tasks/task_mcp_1",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });
    const publishSpy = vi.spyOn(api, "publishTaskVideo").mockResolvedValue({
      task_id: "task_mcp_1",
      platforms: ["facebook"],
      video_file: "final-1.mp4",
      cross_post_state: "pending",
    });

    renderWithQuery(
      <PublishVideoDialog
        open
        serverId="local"
        taskId="task_mcp_1"
        paramsSnapshot={{ video_aspect: "9:16", video_subject: "Dọn hiên gỗ" }}
        publishDraft={{
          platforms: ["facebook"],
          title: "Nháp chỉ đăng Facebook",
          description: "Caption nháp MCP #reels",
          tags: ["dondep", "asmr"],
          youtube_privacy: "unlisted",
          youtube_made_for_kids: null,
          facebook_page_id: "",
          facebook_mode: "reels",
          video_file: "/tasks/task_mcp_1/final-1.mp4",
          staged_by: "mcp",
          staged_at: 100,
        }}
        projectSocialDefaults={{
          youtube_privacy: "private",
          facebook_page_id: "pg_default",
          facebook_mode: "auto",
          default_hashtags: ["defaulttag"],
        }}
        onClose={vi.fn()}
      />,
    );

    const ytSwitch = await screen.findByRole("switch", { name: "YouTube" });
    const fbSwitch = await screen.findByRole("switch", { name: "Facebook Fanpage" });
    expect(ytSwitch).toHaveAttribute("aria-checked", "false");
    expect(fbSwitch).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: /Đăng ngay/ }));

    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });
    expect(publishSpy).toHaveBeenCalledWith(
      "task_mcp_1",
      expect.objectContaining({
        platforms: ["facebook"],
        title: "Nháp chỉ đăng Facebook",
        youtube_privacy: "unlisted",
        facebook_mode: "reels",
        facebook_page_id: "pg_default",
        tags: ["dondep", "asmr"],
      }),
    );
  });

  it("supports custom Facebook caption override and single-platform retry on partial failure", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Kênh YT",
        default_privacy: "public",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app1",
        has_app_secret: false,
        default_page_id: "pg1",
        default_mode: "reels",
        pages: [{ id: "pg1", name: "Page 1" }],
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_partial_2",
      task: {
        task_id: "task_partial_2",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_partial_2/final-1.mp4"],
        cross_post_state: "failed",
        cross_post_results: [
          { platform: "youtube", success: true, url: "https://youtu.be/ok1" },
          { platform: "facebook", success: false, error: "Token hết hạn" },
        ],
      },
      task_dir: "/tasks/task_partial_2",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });
    const publishSpy = vi.spyOn(api, "publishTaskVideo").mockResolvedValue({
      task_id: "task_partial_2",
      platforms: ["facebook"],
      video_file: "final-1.mp4",
      cross_post_state: "pending",
    });

    renderWithQuery(
      <PublishVideoDialog
        open
        serverId="local"
        taskId="task_partial_2"
        paramsSnapshot={{ video_aspect: "16:9", video_subject: "Kiến thức 16:9" }}
        onClose={vi.fn()}
      />,
    );

    // Preflight warning appears because facebook default_mode is reels on a 16:9 video
    expect(await screen.findByText(/Facebook Reels yêu cầu khung dọc 9:16/)).toBeInTheDocument();

    const zipSpy = vi.spyOn(tauri, "downloadTaskExportZip").mockResolvedValue(undefined);
    const saveDraftSpy = vi.spyOn(api, "saveTaskPublishDraft").mockResolvedValue({
      link: {
        task_id: "task_partial_2",
        project_id: "proj_1",
        ingredient_ids: [],
        params_snapshot: {},
        created_at: 1,
      },
      publish_draft: null,
    });

    // Enable per-platform Facebook caption override
    fireEvent.click(screen.getByRole("switch", { name: "Caption riêng cho Facebook" }));
    fireEvent.change(screen.getByPlaceholderText("Caption ngắn riêng cho Facebook Reels..."), {
      target: { value: "Caption riêng gửi cho Fanpage" },
    });

    // Save draft persists YT + FB platform_copy and Tải xuống downloads ZIP bundle
    fireEvent.click(screen.getByRole("button", { name: "Lưu nháp" }));
    await waitFor(() => {
      expect(saveDraftSpy).toHaveBeenCalledWith(
        "task_partial_2",
        expect.objectContaining({
          platform_copy: expect.objectContaining({
            facebook: expect.objectContaining({
              description: "Caption riêng gửi cho Fanpage",
            }),
          }),
        }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Tải xuống" }));
    await waitFor(() => {
      expect(zipSpy).toHaveBeenCalledWith(
        "task_partial_2",
        "Kiến thức 16:9",
        expect.objectContaining({ baseUrl: "http://127.0.0.1:23262" }),
      );
    });

    // Click "Thử lại" on the failed Facebook channel only
    fireEvent.click(screen.getByRole("button", { name: /Thử lại/ }));

    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledWith(
        "task_partial_2",
        expect.objectContaining({
          platforms: ["facebook"],
          platform_overrides: {
            facebook: { description: "Caption riêng gửi cho Fanpage" },
          },
        }),
      );
    });
  });

  it("supports human approval for Agent scheduling and manual scheduled_at ISO submission", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Kênh YT",
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: false,
        app_id: "",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [],
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_sched_1",
      task: {
        task_id: "task_sched_1",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_sched_1/final-1.mp4"],
      },
      task_dir: "/tasks/task_sched_1",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });
    vi.spyOn(api, "saveTaskPublishDraft").mockResolvedValue({
      link: {
        task_id: "task_sched_1",
        project_id: "default",
        ingredient_ids: [],
        params_snapshot: {},
        created_at: 1,
      },
      publish_draft: null,
    });
    const approveSpy = vi.spyOn(api, "approveTaskPublishDraft").mockResolvedValue({
      link: {
        task_id: "task_sched_1",
        project_id: "default",
        ingredient_ids: [],
        params_snapshot: {},
        created_at: 1,
      },
      publish_draft: null,
    });
    const publishSpy = vi.spyOn(api, "publishTaskVideo").mockResolvedValue({
      task_id: "task_sched_1",
      platforms: ["youtube"],
      video_file: "final-1.mp4",
      cross_post_state: "pending",
    });

    renderWithQuery(
      <PublishVideoDialog
        open
        serverId="local"
        taskId="task_sched_1"
        paramsSnapshot={{ video_aspect: "9:16", video_subject: "Tập hẹn giờ" }}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "YouTube" }).getAttribute("aria-checked")).toBe(
        "true",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Duyệt cho Agent" }));
    await waitFor(() => {
      expect(approveSpy).toHaveBeenCalledWith(
        "task_sched_1",
        expect.objectContaining({ platforms: ["youtube"] }),
      );
    });

    const schedInput = screen.getByLabelText("Hẹn giờ đăng");
    fireEvent.change(schedInput, { target: { value: "2027-01-10T08:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Hẹn giờ đăng" }));
    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledWith(
        "task_sched_1",
        expect.objectContaining({
          platforms: ["youtube"],
          scheduled_at: expect.stringMatching(/Z$/),
        }),
      );
    });
  });

  it("pre-fills scheduled_at from MCP publish_draft for 1-click Duyệt & Hẹn giờ", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Dr. Cleaner ASMR",
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: false,
        app_id: "",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [],
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_pre_1",
      task: {
        task_id: "task_pre_1",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_pre_1/final-1.mp4"],
      },
      task_dir: "/tasks/task_pre_1",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });
    vi.spyOn(api, "saveTaskPublishDraft").mockResolvedValue({
      link: {
        task_id: "task_pre_1",
        project_id: "default",
        ingredient_ids: [],
        params_snapshot: {},
        created_at: 1,
      },
      publish_draft: null,
    });
    const publishSpy = vi.spyOn(api, "publishTaskVideo").mockResolvedValue({
      task_id: "task_pre_1",
      platforms: ["youtube"],
      video_file: "final-1.mp4",
      cross_post_state: "pending",
    });

    const presetIso = "2027-02-15T16:30:00Z";
    renderWithQuery(
      <PublishVideoDialog
        open
        serverId="local"
        taskId="task_pre_1"
        publishDraft={{
          platforms: ["youtube"],
          title: "Ep 2 Ready",
          description: "Desc #shorts",
          tags: ["shorts"],
          youtube_privacy: "private",
          youtube_made_for_kids: false,
          facebook_page_id: "",
          facebook_mode: "reels",
          video_file: "/tasks/task_pre_1/final-1.mp4",
          staged_by: "mcp",
          staged_at: 1,
          scheduled_at: presetIso,
        }}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Duyệt & Hẹn giờ" })).toBeTruthy();
    });
    const input = screen.getByLabelText("Hẹn giờ đăng") as HTMLInputElement;
    expect(input.value).toMatch(/^2027-02-15T\d{2}:\d{2}$|^2027-02-16T\d{2}:\d{2}$/);

    fireEvent.click(screen.getByRole("button", { name: "Duyệt & Hẹn giờ" }));
    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledWith(
        "task_pre_1",
        expect.objectContaining({
          platforms: ["youtube"],
          scheduled_at: "2027-02-15T16:30:00.000Z",
        }),
      );
    });
  });

  it("strips #shorts from Facebook copy and renders scheduled badges on completed tasks", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Dr. Cleaner ASMR",
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app1",
        has_app_secret: false,
        default_page_id: "pg1",
        default_mode: "reels",
        pages: [{ id: "pg1", name: "Dr. Cleaner ASMR" }],
      },
    });
    const schedIso = "2027-03-01T16:30:00Z";
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_san_1",
      task: {
        task_id: "task_san_1",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_san_1/final-1.mp4"],
        cross_post_state: "complete",
        cross_post_scheduled_at: schedIso,
        cross_post_results: [
          {
            platform: "youtube",
            success: true,
            url: "https://youtu.be/yt1",
            scheduled_at: schedIso,
          },
          {
            platform: "facebook",
            success: true,
            mode: "reels",
            url: "https://www.facebook.com/reel/fb1",
            scheduled_at: schedIso,
          },
        ],
      },
      task_dir: "/tasks/task_san_1",
      local_files: ["final-1.mp4"],
      thumbnail_url: "/tasks/task_san_1/thumbnail-1.jpg?v=12345",
      next_seq: 0,
      lines: [],
    });
    const saveDraftSpy = vi.spyOn(api, "saveTaskPublishDraft").mockResolvedValue({
      link: {
        task_id: "task_san_1",
        project_id: "default",
        ingredient_ids: [],
        params_snapshot: {},
        created_at: 1,
      },
      publish_draft: null,
    });
    const publishSpy = vi.spyOn(api, "publishTaskVideo").mockResolvedValue({
      task_id: "task_san_1",
      platforms: ["youtube", "facebook"],
      video_file: "final-1.mp4",
      cross_post_state: "pending",
    });

    renderWithQuery(
      <PublishVideoDialog
        open
        serverId="local"
        taskId="task_san_1"
        publishDraft={{
          platforms: ["youtube", "facebook"],
          title: "Koi Pond Restoration #shorts #asmr",
          description: "Cleaning mossy pond #shorts #asmr",
          tags: ["cleaning asmr", "shorts", "reels"],
          youtube_privacy: "private",
          youtube_made_for_kids: false,
          facebook_page_id: "pg1",
          facebook_mode: "reels",
          video_file: "/tasks/task_san_1/final-1.mp4",
          staged_by: "mcp",
          staged_at: 1,
          scheduled_at: schedIso,
        }}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByText(/^Đã hẹn \d{2}\/\d{2} \d{2}:\d{2}$/)).toBeInTheDocument();
    expect(screen.getAllByText("Đã hẹn giờ")).toHaveLength(2);
    const coverImg = await screen.findByAltText("Ảnh bìa");
    expect(coverImg.getAttribute("src")).toContain("/tasks/task_san_1/thumbnail-1.jpg?v=12345");

    fireEvent.click(screen.getByRole("button", { name: "Lưu nháp" }));
    await waitFor(() => {
      expect(saveDraftSpy).toHaveBeenCalledWith(
        "task_san_1",
        expect.objectContaining({
          tags: ["cleaning asmr", "shorts"],
          platform_copy: {
            youtube: {
              title: "Koi Pond Restoration #shorts #asmr",
              description: "Cleaning mossy pond #shorts #asmr",
              hashtags: ["cleaning asmr", "shorts"],
            },
            facebook: {
              title: "Koi Pond Restoration #asmr",
              description: "Cleaning mossy pond #reels #asmr",
              hashtags: ["cleaning asmr", "reels"],
            },
          },
        }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Duyệt & Hẹn giờ" }));
    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledWith(
        "task_san_1",
        expect.objectContaining({
          tags: ["cleaning asmr", "shorts"],
          platform_overrides: {
            facebook: {
              title: "Koi Pond Restoration #asmr",
              description: "Cleaning mossy pond #reels #asmr",
            },
          },
        }),
      );
    });
  });

  it("seeds project default_description and re-seeds when publishDraft.staged_at changes", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Dr. Cleaner ASMR",
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app1",
        has_app_secret: false,
        default_page_id: "pg1",
        default_mode: "reels",
        pages: [{ id: "pg1", name: "Dr. Cleaner ASMR" }],
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_seed_1",
      task: {
        task_id: "task_seed_1",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_seed_1/final-1.mp4"],
      },
      task_dir: "/tasks/task_seed_1",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });

    const schedIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <PublishVideoDialog
          open
          serverId="local"
          taskId="task_seed_1"
          publishDraft={null}
          projectSocialDefaults={{
            youtube_privacy: "private",
            facebook_page_id: "pg1",
            facebook_mode: "reels",
            default_description: "Pure raw cleaning ASMR - no talking.",
            default_hashtags: ["asmr", "satisfying"],
          }}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    const descBox = (await screen.findByLabelText(/Mô tả/i)) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(descBox.value).toBe("Pure raw cleaning ASMR - no talking.");
    });

    rerender(
      <QueryClientProvider client={client}>
        <PublishVideoDialog
          open
          serverId="local"
          taskId="task_seed_1"
          publishDraft={{
            platforms: ["youtube", "facebook"],
            title: "Fireplace Clean #shorts",
            description: "First draft desc",
            tags: ["asmr"],
            youtube_privacy: "public",
            youtube_made_for_kids: false,
            facebook_page_id: "pg1",
            facebook_mode: "reels",
            video_file: "",
            staged_by: "mcp",
            staged_at: 100,
            scheduled_at: schedIso,
          }}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(descBox.value).toBe("First draft desc");
    });

    rerender(
      <QueryClientProvider client={client}>
        <PublishVideoDialog
          open
          serverId="local"
          taskId="task_seed_1"
          publishDraft={{
            platforms: ["youtube", "facebook"],
            title: "Fireplace Clean #shorts",
            description: "Updated draft desc",
            tags: ["asmr"],
            youtube_privacy: "public",
            youtube_made_for_kids: false,
            facebook_page_id: "pg1",
            facebook_mode: "reels",
            video_file: "",
            staged_by: "mcp",
            staged_at: 200,
            scheduled_at: schedIso,
          }}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(descBox.value).toBe("Updated draft desc");
    });
  });

  it("shows read-only project targets, hides video-level dropdowns, and prompts when unbound", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Kênh A",
        channels: [
          { id: "ch1", title: "Kênh A" },
          { id: "ch2", title: "Kênh B" },
        ],
        default_privacy: "private",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app1",
        has_app_secret: false,
        default_page_id: "",
        default_mode: "auto",
        pages: [
          { id: "pg1", name: "Page A" },
          { id: "pg2", name: "Page B" },
        ],
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_ro_1",
      task: {
        task_id: "task_ro_1",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_ro_1/final-1.mp4"],
      },
      task_dir: "/tasks/task_ro_1",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });
    vi.spyOn(api, "saveTaskPublishDraft").mockResolvedValue({
      link: {
        task_id: "task_ro_1",
        project_id: "p1",
        ingredient_ids: [],
        params_snapshot: {},
        created_at: 1,
      },
      publish_draft: null,
    });
    const publishSpy = vi.spyOn(api, "publishTaskVideo").mockResolvedValue({
      task_id: "task_ro_1",
      platforms: ["youtube", "facebook"],
      video_file: "final-1.mp4",
      cross_post_state: "pending",
    });
    const onOpenProject = vi.fn();

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <PublishVideoDialog
          open
          serverId="local"
          taskId="task_ro_1"
          projectSocialDefaults={{
            youtube_channel_id: "",
            facebook_page_id: "",
            youtube_privacy: "public",
            facebook_mode: "reels",
            default_hashtags: [],
          }}
          onOpenProjectSettings={onOpenProject}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Chưa gán kênh ở Dự án")).toBeInTheDocument();
    expect(screen.getByText("Chưa gán Fanpage ở Dự án")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Quyền hiển thị" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Fanpage nhận bài" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Định dạng" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "YouTube" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Facebook Fanpage" })).toBeDisabled();

    const bindButtons = screen.getAllByRole("button", { name: "Gán kênh" });
    fireEvent.click(bindButtons[0] as HTMLElement);
    expect(onOpenProject).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={client}>
        <PublishVideoDialog
          open
          serverId="local"
          taskId="task_ro_1"
          projectSocialDefaults={{
            youtube_channel_id: "ch2",
            facebook_page_id: "pg2",
            youtube_privacy: "public",
            facebook_mode: "reels",
            default_hashtags: [],
          }}
          onOpenProjectSettings={onOpenProject}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Kênh B")).toBeInTheDocument();
    expect(screen.getByText("Page B")).toBeInTheDocument();
    expect(screen.getByText("Công khai")).toBeInTheDocument();
    expect(screen.getByText("Facebook Reels (9:16)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Đăng ngay/ }));
    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledWith(
        "task_ro_1",
        expect.objectContaining({
          youtube_channel_id: "ch2",
          facebook_page_id: "pg2",
          youtube_privacy: "public",
          facebook_mode: "reels",
        }),
      );
    });
  });

  it("loads first_comment from draft, shows status badges, and retries failed first comment", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Kênh YT",
        default_privacy: "public",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app1",
        has_app_secret: false,
        default_page_id: "pg1",
        default_mode: "reels",
        pages: [{ id: "pg1", name: "Page 1" }],
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_fc_ui_1",
      task: {
        task_id: "task_fc_ui_1",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_fc_ui_1/final-1.mp4"],
        cross_post_state: "complete",
        cross_post_first_comment: "Which Day 2 spot next?",
        cross_post_results: [
          {
            platform: "youtube",
            success: true,
            video_id: "yt1",
            url: "https://youtu.be/yt1",
            remote_status: "published",
            first_comment_status: "posted",
            first_comment_id: "cmt1",
          },
          {
            platform: "facebook",
            success: true,
            video_id: "fb1",
            url: "https://www.facebook.com/reel/fb1",
            remote_status: "published",
            first_comment_status: "failed",
            first_comment_error: "Thiếu quyền pages_manage_engagement",
          },
        ],
      },
      task_dir: "/tasks/task_fc_ui_1",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });
    const saveDraftSpy = vi.spyOn(api, "saveTaskPublishDraft").mockResolvedValue({
      link: {
        task_id: "task_fc_ui_1",
        project_id: "default",
        ingredient_ids: [],
        params_snapshot: {},
        created_at: 1,
      },
      publish_draft: null,
    });
    const postCommentSpy = vi.spyOn(api, "postTaskFirstComment").mockResolvedValue({
      task_id: "task_fc_ui_1",
      first_comment: "Which Day 2 spot next?",
      results: [
        { platform: "facebook", status: "posted", comment_id: "fb_c1", error: "", updated: true },
      ],
    });

    renderWithQuery(
      <PublishVideoDialog
        open
        serverId="local"
        taskId="task_fc_ui_1"
        publishDraft={{
          platforms: ["youtube", "facebook"],
          title: "Day 1 Gate",
          description: "Desc",
          tags: ["shorts"],
          youtube_privacy: "public",
          youtube_made_for_kids: false,
          facebook_page_id: "pg1",
          facebook_mode: "reels",
          video_file: "final-1.mp4",
          first_comment: "Which Day 2 spot next?",
          staged_by: "mcp",
          staged_at: 200,
        }}
        onClose={vi.fn()}
      />,
    );

    const input = await screen.findByLabelText("Bình luận đầu tiên");
    expect(input).toHaveValue("Which Day 2 spot next?");
    expect(screen.getByText("Đã bình luận")).toBeInTheDocument();
    expect(screen.getByText("Lỗi bình luận")).toBeInTheDocument();
    expect(screen.getByText("Thiếu quyền pages_manage_engagement")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Lưu nháp" }));
    await waitFor(() => {
      expect(saveDraftSpy).toHaveBeenCalledWith(
        "task_fc_ui_1",
        expect.objectContaining({
          first_comment: "Which Day 2 spot next?",
        }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Thử lại bình luận" }));
    await waitFor(() => {
      expect(postCommentSpy).toHaveBeenCalledWith("task_fc_ui_1", {
        platforms: ["facebook"],
        first_comment: "Which Day 2 spot next?",
      });
    });
  });

  it("supports split per-platform scheduling with the 00:00 / 05:45 golden preset", async () => {
    vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });
    vi.spyOn(api, "fetchSocialAccounts").mockResolvedValue({
      youtube: {
        connected: true,
        client_id: "cid",
        has_client_secret: true,
        channel_id: "ch1",
        channel_title: "Kênh YT",
        default_privacy: "public",
        made_for_kids: false,
      },
      facebook: {
        connected: true,
        app_id: "app1",
        has_app_secret: false,
        default_page_id: "pg1",
        default_mode: "reels",
        pages: [{ id: "pg1", name: "Page 1" }],
      },
    });
    vi.spyOn(api, "fetchTaskLive").mockResolvedValue({
      task_id: "task_split_ui",
      task: {
        task_id: "task_split_ui",
        state: 1,
        progress: 100,
        videos: ["/tasks/task_split_ui/final-1.mp4"],
      },
      task_dir: "/tasks/task_split_ui",
      local_files: ["final-1.mp4"],
      next_seq: 0,
      lines: [],
    });
    const saveDraftSpy = vi.spyOn(api, "saveTaskPublishDraft").mockResolvedValue({
      link: {
        task_id: "task_split_ui",
        project_id: "default",
        ingredient_ids: [],
        params_snapshot: {},
        created_at: 1,
      },
      publish_draft: null,
    });
    const publishSpy = vi.spyOn(api, "publishTaskVideo").mockResolvedValue({
      task_id: "task_split_ui",
      platforms: ["youtube", "facebook"],
      video_file: "final-1.mp4",
      cross_post_state: "pending",
    });

    renderWithQuery(
      <PublishVideoDialog
        open
        serverId="local"
        taskId="task_split_ui"
        paramsSnapshot={{ video_aspect: "9:16", video_subject: "Day 3 Planters" }}
        onClose={vi.fn()}
      />,
    );

    const splitToggle = await screen.findByRole("switch", { name: "Tách giờ từng kênh" });
    fireEvent.click(splitToggle);

    const presetBtn = screen.getByRole("button", { name: "Khung vàng 00:00/05:45" });
    fireEvent.click(presetBtn);

    const fbInput = screen.getByLabelText("Giờ Facebook") as HTMLInputElement;
    const ytInput = screen.getByLabelText("Giờ YouTube") as HTMLInputElement;
    expect(fbInput.value).toMatch(/T00:00$/);
    expect(ytInput.value).toMatch(/T05:45$/);

    const expectedFbIso = new Date(fbInput.value).toISOString();
    const expectedYtIso = new Date(ytInput.value).toISOString();

    fireEvent.click(screen.getByRole("button", { name: "Hẹn giờ đăng" }));
    await waitFor(() => {
      expect(saveDraftSpy).toHaveBeenCalledWith(
        "task_split_ui",
        expect.objectContaining({
          scheduled_at: expectedFbIso,
          platform_copy: expect.objectContaining({
            facebook: expect.objectContaining({ scheduled_at: expectedFbIso }),
            youtube: expect.objectContaining({ scheduled_at: expectedYtIso }),
          }),
        }),
      );
      expect(publishSpy).toHaveBeenCalledWith(
        "task_split_ui",
        expect.objectContaining({
          scheduled_at: expectedFbIso,
          platform_overrides: expect.objectContaining({
            facebook: expect.objectContaining({ scheduled_at: expectedFbIso }),
            youtube: expect.objectContaining({ scheduled_at: expectedYtIso }),
          }),
        }),
      );
    });
  });
});

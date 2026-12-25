import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  Save,
  Share2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppBadge } from "../../../components/ui/AppBadge";
import { AppButton } from "../../../components/ui/AppButton";
import { AppDialog } from "../../../components/ui/AppDialog";
import { AppDropdown } from "../../../components/ui/AppDropdown";
import { AppInput } from "../../../components/ui/AppInput";
import { AppTabs } from "../../../components/ui/AppTabs";
import { AppTextarea } from "../../../components/ui/AppTextarea";
import { AppToggle } from "../../../components/ui/AppToggle";
import {
  approveTaskPublishDraft,
  fetchSocialAccounts,
  fetchTaskLive,
  type ProjectSocialDefaults,
  type PublishDraft,
  postTaskFirstComment,
  publishTaskVideo,
  revokeTaskPublishApproval,
  saveTaskPublishDraft,
  syncSocialPublishStatus,
  type TaskStatusRecord,
  type TaskVideoPayload,
} from "../../../shared/api";
import { CROSS_POST_STATE_VI, VI } from "../../../shared/i18n";
import {
  type BackendInfo,
  downloadTaskExportZip,
  getBackendInfo,
  openExternalUrl,
  resolveDownloadUrl,
  resolveMediaSrc,
} from "../../../shared/tauri";
import { toast } from "../../../shared/toastStore";
import {
  type DirectPublishPlatform,
  evaluatePublishPreflight,
  formatPlatformFullLabel,
  formatShortScheduleVi,
  formatTagsInput,
  isoToDatetimeLocalValue,
  parseTagsInput,
  type QuickSharePlatform,
  sanitizeFacebookDescription,
  sanitizeFacebookHashtags,
  sanitizeFacebookTitle,
  sanitizeYoutubeTags,
} from "../utils/publishPlatforms";
import { isTaskStillScheduled, resolvePlatformEntryBadge } from "../utils/taskStatus";

interface PublishVideoDialogProps {
  open: boolean;
  serverId: string;
  taskId: string | null;
  task?: TaskStatusRecord | null;
  paramsSnapshot?: Partial<TaskVideoPayload> | null;
  publishDraft?: PublishDraft | null;
  projectSocialDefaults?: ProjectSocialDefaults | null;
  onClose: () => void;
  onOpenProjectSettings?: () => void;
  onOpenSocialSettings?: () => void;
  onPublished?: () => void;
}

const YT_PRIVACY_VI: Record<string, string> = {
  private: "Riêng tư",
  unlisted: "Không công khai",
  public: "Công khai",
};

const FB_MODE_VI: Record<string, string> = {
  auto: "Tự động (Reels / Video)",
  reels: "Facebook Reels (9:16)",
  video: "Video Fanpage",
};

function extractFileName(raw: string): string {
  const withoutQuery = raw.split("?")[0] ?? raw;
  const parts = withoutQuery.split(/[/\\]/);
  return parts[parts.length - 1] || withoutQuery;
}

export function PublishVideoDialog({
  open,
  serverId,
  taskId,
  task,
  paramsSnapshot,
  publishDraft = null,
  projectSocialDefaults,
  onClose,
  onOpenProjectSettings,
  onOpenSocialSettings,
  onPublished,
}: PublishVideoDialogProps) {
  const queryClient = useQueryClient();
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [submittedPoll, setSubmittedPoll] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [approvingDraft, setApprovingDraft] = useState(false);
  const [scheduledLocal, setScheduledLocal] = useState("");
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [copiedQuick, setCopiedQuick] = useState(false);
  const [syncingStatus, setSyncingStatus] = useState(false);
  const [postingCommentPlatform, setPostingCommentPlatform] = useState<string | null>(null);

  const [useYoutube, setUseYoutube] = useState(false);
  const [useFacebook, setUseFacebook] = useState(false);
  const [videoFile, setVideoFile] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [firstComment, setFirstComment] = useState("");
  const [useCustomFbCopy, setUseCustomFbCopy] = useState(false);
  const [fbDescriptionOverride, setFbDescriptionOverride] = useState("");
  const [useSplitSchedule, setUseSplitSchedule] = useState(false);
  const [fbScheduledLocal, setFbScheduledLocal] = useState("");
  const [ytScheduledLocal, setYtScheduledLocal] = useState("");
  const [quickPlatform, setQuickPlatform] = useState<QuickSharePlatform>("tiktok");
  const [quickCaption, setQuickCaption] = useState("");
  const [probedDurationSec, setProbedDurationSec] = useState(0);
  const [probedAspect, setProbedAspect] = useState<string>("");
  const [failedThumbSrc, setFailedThumbSrc] = useState("");

  const defaultsSeededRef = useRef<string | null>(null);
  const socialSeededRef = useRef<string | null>(null);
  const terminalNotifiedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let mounted = true;
    void getBackendInfo().then((info) => {
      if (mounted) setBackendInfo(info);
    });
    return () => {
      mounted = false;
    };
  }, [open]);

  const socialQuery = useQuery({
    queryKey: ["social-accounts", serverId],
    queryFn: fetchSocialAccounts,
    enabled: open,
  });

  const liveQuery = useQuery({
    queryKey: ["publish-task-live", serverId, taskId ?? ""],
    queryFn: () => fetchTaskLive(taskId ?? "", 0),
    enabled: open && Boolean(taskId),
    refetchInterval: (query) => {
      const st = query.state.data?.task?.cross_post_state;
      if (st === "pending" || st === "processing") return 1_500;
      if (submittedPoll && st !== "complete" && st !== "failed") return 1_500;
      return false;
    },
  });

  const activeTask = liveQuery.data?.task ?? task ?? null;
  const activeDraft =
    ((liveQuery.data as { publish_draft?: PublishDraft | null } | undefined)?.publish_draft ??
      publishDraft) ||
    null;
  const crossState = activeTask?.cross_post_state;
  const crossResults = activeTask?.cross_post_results ?? [];
  const crossError = activeTask?.cross_post_error;
  const approvalState = activeDraft?.approval_state ?? "pending";

  const activeSchedIso = isTaskStillScheduled(activeTask, activeDraft);
  const hasSyncableResult = crossResults.some((item) => item.success && Boolean(item.video_id));

  async function handleSyncRemoteStatus() {
    if (!taskId || syncingStatus) return;
    setSyncingStatus(true);
    try {
      const res = await syncSocialPublishStatus({ task_ids: [taskId], force: true });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["studio-task-live"] }),
        queryClient.invalidateQueries({ queryKey: ["tasks-list"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-task-links"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-social-analytics"] }),
        liveQuery.refetch(),
      ]);
      toast.success(
        res.updated_count > 0
          ? "Đã cập nhật trạng thái kênh mới nhất"
          : "Trạng thái kênh vẫn giữ nguyên",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kiểm tra trạng thái thất bại");
    } finally {
      setSyncingStatus(false);
    }
  }

  const videoOptions = useMemo(() => {
    const rawList = [...(activeTask?.videos ?? []), ...(activeTask?.combined_videos ?? [])].filter(
      (item): item is string => typeof item === "string" && Boolean(item.trim()),
    );
    const dedup = Array.from(new Set(rawList));
    return dedup.map((item) => ({
      label: extractFileName(item),
      value: item,
    }));
  }, [activeTask]);

  useEffect(() => {
    if (!open || !taskId) {
      defaultsSeededRef.current = null;
      socialSeededRef.current = null;
      terminalNotifiedRef.current = null;
      setSubmittedPoll(false);
      setScheduledLocal("");
      setUseSplitSchedule(false);
      setFbScheduledLocal("");
      setYtScheduledLocal("");
      setFirstComment("");
      setPostingCommentPlatform(null);
      setProbedDurationSec(0);
      setProbedAspect("");
      return;
    }
    const effectiveSchedIso =
      activeDraft?.scheduled_at || activeTask?.cross_post_scheduled_at || "";
    const draftStamp = activeDraft?.staged_at ?? "";
    const seedKey = `${serverId}:${taskId}:${activeDraft ? `draft:${effectiveSchedIso}:${draftStamp}` : `base:${effectiveSchedIso}`}`;
    if (defaultsSeededRef.current !== seedKey) {
      defaultsSeededRef.current = seedKey;
      const initialSubject = String(
        paramsSnapshot?.video_subject ?? task?.params?.video_subject ?? "",
      ).trim();
      setUseCustomFbCopy(false);
      setFbDescriptionOverride("");
      setQuickCaption("");
      setFirstComment(activeDraft?.first_comment ?? activeTask?.cross_post_first_comment ?? "");
      if (activeDraft) {
        const draftTags = activeDraft.tags ?? projectSocialDefaults?.default_hashtags ?? [];
        const hasYt = activeDraft.platforms.includes("youtube");
        const hasFb = activeDraft.platforms.includes("facebook");
        const fbCopyDesc = activeDraft.platform_copy?.facebook?.description?.trim() ?? "";
        const ytDraftSched = activeDraft.platform_copy?.youtube?.scheduled_at?.trim() ?? "";
        const fbDraftSched = activeDraft.platform_copy?.facebook?.scheduled_at?.trim() ?? "";
        const hasSplitDraftSched = Boolean(
          (ytDraftSched || fbDraftSched) && ytDraftSched !== fbDraftSched,
        );
        setTitle((activeDraft.title || initialSubject).slice(0, 100));
        setDescription(activeDraft.description || projectSocialDefaults?.default_description || "");
        setTagsText(formatTagsInput(draftTags));
        setUseYoutube(hasYt);
        setUseFacebook(hasFb);
        setVideoFile(activeDraft.video_file || videoOptions[0]?.value || "");
        setScheduledLocal(isoToDatetimeLocalValue(effectiveSchedIso));
        setUseSplitSchedule(hasSplitDraftSched);
        setFbScheduledLocal(hasSplitDraftSched ? isoToDatetimeLocalValue(fbDraftSched) : "");
        setYtScheduledLocal(hasSplitDraftSched ? isoToDatetimeLocalValue(ytDraftSched) : "");
        if (fbCopyDesc && fbCopyDesc !== (activeDraft.description || "").trim()) {
          setUseCustomFbCopy(true);
          setFbDescriptionOverride(fbCopyDesc);
        }
      } else {
        const defaultTags = projectSocialDefaults?.default_hashtags ?? [];
        setTitle(initialSubject.slice(0, 100));
        setDescription(projectSocialDefaults?.default_description ?? "");
        setTagsText(formatTagsInput(defaultTags));
        setVideoFile(videoOptions[0]?.value ?? "");
        setScheduledLocal(isoToDatetimeLocalValue(effectiveSchedIso));
        setUseSplitSchedule(false);
        setFbScheduledLocal("");
        setYtScheduledLocal("");
      }
    }
  }, [
    open,
    serverId,
    taskId,
    task,
    activeTask,
    paramsSnapshot,
    activeDraft,
    projectSocialDefaults,
    videoOptions,
  ]);

  const ytChannels = useMemo(() => {
    const list = socialQuery.data?.youtube.channels;
    if (list && list.length > 0) return list;
    const yt = socialQuery.data?.youtube;
    if (yt?.connected && yt.channel_id) {
      return [{ id: yt.channel_id, title: yt.channel_title || yt.channel_id }];
    }
    return [];
  }, [socialQuery.data]);
  const fbPages = useMemo(() => socialQuery.data?.facebook.pages ?? [], [socialQuery.data]);

  const ytConnected = Boolean(socialQuery.data?.youtube.connected) || ytChannels.length > 0;
  const fbConnected = Boolean(socialQuery.data?.facebook.connected) || fbPages.length > 0;

  const assignedYtChannelId = (projectSocialDefaults?.youtube_channel_id ?? "").trim();
  const assignedFbPageId = (projectSocialDefaults?.facebook_page_id ?? "").trim();

  const boundYtChannel = useMemo(() => {
    if (assignedYtChannelId) {
      return ytChannels.find((c) => c.id === assignedYtChannelId) ?? null;
    }
    if (ytChannels.length === 1) return ytChannels[0];
    if (ytChannels.length === 0 && socialQuery.data?.youtube.connected) {
      return {
        id: socialQuery.data.youtube.channel_id || "",
        title: socialQuery.data.youtube.channel_title || "Đã kết nối",
      };
    }
    return null;
  }, [assignedYtChannelId, ytChannels, socialQuery.data]);

  const boundFbPage = useMemo(() => {
    if (assignedFbPageId) {
      return fbPages.find((p) => p.id === assignedFbPageId) ?? null;
    }
    if (fbPages.length === 1) return fbPages[0];
    if (fbPages.length === 0 && socialQuery.data?.facebook.connected) {
      return {
        id: socialQuery.data.facebook.default_page_id || "",
        name: "Đã kết nối",
      };
    }
    return null;
  }, [assignedFbPageId, fbPages, socialQuery.data]);

  const ytReady = ytConnected && Boolean(boundYtChannel);
  const fbReady = fbConnected && Boolean(boundFbPage);
  const ytChannelId = boundYtChannel?.id ?? "";
  const fbPageId = boundFbPage?.id ?? "";
  const ytPrivacy = (activeDraft?.youtube_privacy ||
    projectSocialDefaults?.youtube_privacy ||
    socialQuery.data?.youtube.default_privacy ||
    "private") as "private" | "unlisted" | "public";
  const fbMode = (activeDraft?.facebook_mode ||
    projectSocialDefaults?.facebook_mode ||
    socialQuery.data?.facebook.default_mode ||
    "auto") as "auto" | "reels" | "video";

  useEffect(() => {
    if (!open || !taskId || !socialQuery.data) return;
    const effectiveSchedIso =
      activeDraft?.scheduled_at || activeTask?.cross_post_scheduled_at || "";
    const draftStamp = activeDraft?.staged_at ?? "";
    const seedKey = `${serverId}:${taskId}:${activeDraft ? `draft:${effectiveSchedIso}:${draftStamp}` : `base:${effectiveSchedIso}`}:${ytReady}:${fbReady}`;
    if (socialSeededRef.current === seedKey) return;
    socialSeededRef.current = seedKey;

    if (activeDraft) {
      return;
    }

    setUseYoutube(ytReady);
    setUseFacebook(fbReady);
  }, [open, taskId, serverId, socialQuery.data, activeDraft, activeTask, ytReady, fbReady]);

  useEffect(() => {
    if (!open || !taskId) return;
    if (crossState === "complete" || crossState === "failed") {
      setSubmittedPoll(false);
      const notifyKey = `${taskId}:${crossState}:${crossError ?? ""}`;
      if (terminalNotifiedRef.current !== notifyKey) {
        terminalNotifiedRef.current = notifyKey;
        void queryClient.invalidateQueries({ queryKey: ["tasks-list", serverId] });
        onPublished?.();
      }
    }
  }, [open, taskId, serverId, crossState, crossError, queryClient, onPublished]);

  const neitherConnected = Boolean(socialQuery.data && !ytConnected && !fbConnected);
  const busyPublish =
    submitting || submittedPoll || crossState === "pending" || crossState === "processing";

  const selectedRawVideo = videoFile || videoOptions[0]?.value || "";
  const previewSrc =
    selectedRawVideo && backendInfo ? resolveMediaSrc(selectedRawVideo, backendInfo) : "";
  const rawThumbUrl = liveQuery.data?.thumbnail_url ?? "";
  const thumbnailSrc = rawThumbUrl && backendInfo ? resolveMediaSrc(rawThumbUrl, backendInfo) : "";
  const showCoverImg = Boolean(thumbnailSrc) && failedThumbSrc !== thumbnailSrc;
  const downloadHref =
    selectedRawVideo && backendInfo ? resolveDownloadUrl(selectedRawVideo, backendInfo) : "";

  const effectiveAspect = String(
    probedAspect || paramsSnapshot?.video_aspect || activeTask?.params?.video_aspect || "9:16",
  );
  const parsedTags = useMemo(() => parseTagsInput(tagsText), [tagsText]);
  const preflight = useMemo(
    () =>
      evaluatePublishPreflight({
        aspect: effectiveAspect,
        durationSec: probedDurationSec,
        useYoutube: useYoutube && ytReady,
        useFacebook: useFacebook && fbReady,
        facebookMode: fbMode,
        title,
        description:
          useCustomFbCopy && fbDescriptionOverride.trim() ? fbDescriptionOverride : description,
      }),
    [
      effectiveAspect,
      probedDurationSec,
      useYoutube,
      ytReady,
      useFacebook,
      fbReady,
      fbMode,
      title,
      description,
      useCustomFbCopy,
      fbDescriptionOverride,
    ],
  );

  async function handleCopyQuickShare() {
    const fallbackText = [
      title.trim(),
      description.trim(),
      parsedTags.map((t) => `#${t}`).join(" "),
    ]
      .filter(Boolean)
      .join("\n\n");
    const textToCopy = (quickCaption.trim() || fallbackText).trim();
    if (!textToCopy) {
      toast.error("Chưa có nội dung để sao chép");
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedQuick(true);
      toast.success(`Đã chép nội dung ${formatPlatformFullLabel(quickPlatform)}`);
      window.setTimeout(() => setCopiedQuick(false), 1800);
    } catch {
      toast.error("Không thể sao chép vào bộ nhớ tạm");
    }
  }

  async function handleMobileShare() {
    const shareText = (quickCaption.trim() || description.trim() || title.trim()).trim();
    const shareUrl = downloadHref ? new URL(downloadHref, window.location.origin).toString() : "";
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        await navigator.share({
          title: title.trim() || "Video MPPMP",
          text: shareText,
          url: shareUrl || undefined,
        });
        return;
      } catch {
        // User cancelled or browser rejected share payload.
      }
    }
    await handleCopyQuickShare();
    if (shareUrl) {
      void openExternalUrl(shareUrl);
    }
  }

  function resolvePlatformCopyFields() {
    const cleanTitle = title.trim().slice(0, 100);
    const cleanDesc = description.trim();
    const baseDraftTitle = (activeDraft?.title || "").trim().slice(0, 100);
    const titleUnchanged = Boolean(activeDraft) && cleanTitle === baseDraftTitle;

    const ytDraftTitle = activeDraft?.platform_copy?.youtube?.title?.trim() ?? "";
    const ytCleanTitle = (titleUnchanged && ytDraftTitle ? ytDraftTitle : cleanTitle).slice(0, 100);

    const fbDraftTitle = activeDraft?.platform_copy?.facebook?.title?.trim() ?? "";
    const rawFbTitle = titleUnchanged && fbDraftTitle ? fbDraftTitle : cleanTitle;
    const fbCleanTitle = sanitizeFacebookTitle(rawFbTitle).slice(0, 255);

    const rawFbDesc =
      useCustomFbCopy && fbDescriptionOverride.trim() ? fbDescriptionOverride.trim() : cleanDesc;
    const fbCleanDesc = sanitizeFacebookDescription(rawFbDesc);

    const ytTags = sanitizeYoutubeTags(parsedTags);
    const fbDraftTags = activeDraft?.platform_copy?.facebook?.hashtags ?? [];
    const fbTags = sanitizeFacebookHashtags(fbDraftTags.length > 0 ? fbDraftTags : parsedTags);

    return { cleanTitle, cleanDesc, ytCleanTitle, fbCleanTitle, fbCleanDesc, ytTags, fbTags };
  }

  const splitScheduleActive =
    useSplitSchedule && useYoutube && ytConnected && useFacebook && fbConnected;
  const hasAnyScheduleInput = splitScheduleActive
    ? Boolean(fbScheduledLocal.trim() || ytScheduledLocal.trim())
    : Boolean(scheduledLocal.trim());

  function parseLocalScheduleIso(rawLocal: string): string | null {
    const clean = rawLocal.trim();
    if (!clean) return "";
    const parsedMs = new Date(clean).getTime();
    return Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null;
  }

  function applyGoldenSplitPreset() {
    const minValidMs = Date.now() + 20 * 60_000;
    const fbTarget = new Date();
    fbTarget.setHours(0, 0, 0, 0);
    if (fbTarget.getTime() <= minValidMs) {
      fbTarget.setDate(fbTarget.getDate() + 1);
    }
    const ytTarget = new Date(fbTarget.getTime());
    ytTarget.setHours(5, 45, 0, 0);
    setFbScheduledLocal(isoToDatetimeLocalValue(fbTarget.toISOString()));
    setYtScheduledLocal(isoToDatetimeLocalValue(ytTarget.toISOString()));
  }

  function buildDraftPayload() {
    const selectedPlatforms: Array<"youtube" | "facebook"> = [];
    if (useYoutube) selectedPlatforms.push("youtube");
    if (useFacebook) selectedPlatforms.push("facebook");
    if (selectedPlatforms.length === 0) {
      selectedPlatforms.push("youtube", "facebook");
    }
    const { cleanTitle, cleanDesc, ytCleanTitle, fbCleanTitle, fbCleanDesc, ytTags, fbTags } =
      resolvePlatformCopyFields();
    const fbSchedIso = splitScheduleActive ? (parseLocalScheduleIso(fbScheduledLocal) ?? "") : "";
    const ytSchedIso = splitScheduleActive ? (parseLocalScheduleIso(ytScheduledLocal) ?? "") : "";
    const topSchedIso = splitScheduleActive
      ? ([fbSchedIso, ytSchedIso].filter(Boolean).sort()[0] ?? "")
      : (parseLocalScheduleIso(scheduledLocal) ?? "");
    return {
      platforms: selectedPlatforms,
      title: cleanTitle,
      description: cleanDesc,
      tags: ytTags,
      youtube_privacy: ytPrivacy as "private" | "unlisted" | "public",
      youtube_made_for_kids:
        socialQuery.data?.youtube.made_for_kids ?? activeDraft?.youtube_made_for_kids ?? null,
      facebook_page_id: fbPageId,
      facebook_mode: fbMode as "auto" | "reels" | "video",
      video_file: videoFile,
      scheduled_at: topSchedIso,
      first_comment: firstComment.trim(),
      platform_copy: {
        youtube: {
          title: ytCleanTitle,
          description: cleanDesc,
          hashtags: ytTags,
          ...(ytSchedIso ? { scheduled_at: ytSchedIso } : {}),
        },
        facebook: {
          title: fbCleanTitle,
          description: fbCleanDesc,
          hashtags: fbTags,
          ...(fbSchedIso ? { scheduled_at: fbSchedIso } : {}),
        },
      },
      staged_by: "ui",
    };
  }

  async function handleSaveDraft() {
    if (!taskId || savingDraft) return;
    setSavingDraft(true);
    try {
      await saveTaskPublishDraft(taskId, buildDraftPayload());
      void queryClient.invalidateQueries({ queryKey: ["studio-task-links", serverId] });
      void queryClient.invalidateQueries({ queryKey: ["publish-task-live", serverId, taskId] });
      toast.success("Đã lưu nháp nội dung đăng");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể lưu nháp");
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleApproveDraft() {
    if (!taskId || approvingDraft) return;
    setApprovingDraft(true);
    try {
      await approveTaskPublishDraft(taskId, buildDraftPayload());
      await queryClient.invalidateQueries({ queryKey: ["studio-task-links", serverId] });
      await queryClient.invalidateQueries({ queryKey: ["publish-task-live", serverId, taskId] });
      toast.success("Đã duyệt cho Agent hẹn giờ");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể duyệt bản nháp");
    } finally {
      setApprovingDraft(false);
    }
  }

  async function handleRevokeApproval() {
    if (!taskId || approvingDraft) return;
    setApprovingDraft(true);
    try {
      await revokeTaskPublishApproval(taskId);
      await queryClient.invalidateQueries({ queryKey: ["studio-task-links", serverId] });
      await queryClient.invalidateQueries({ queryKey: ["publish-task-live", serverId, taskId] });
      toast.success("Đã hủy duyệt hẹn giờ");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể hủy duyệt");
    } finally {
      setApprovingDraft(false);
    }
  }

  async function handleDownloadExportZip() {
    if (!taskId || downloadingZip) return;
    setDownloadingZip(true);
    try {
      const info = backendInfo ?? (await getBackendInfo());
      setBackendInfo(info);
      await downloadTaskExportZip(taskId, title.trim() || "video", info);
      toast.success("Đã tải xuống gói ZIP");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải xuống gói ZIP thất bại");
    } finally {
      setDownloadingZip(false);
    }
  }

  async function handleSubmit(onlyPlatforms?: DirectPublishPlatform[]) {
    if (!taskId) return;
    const platforms: DirectPublishPlatform[] = [];
    if (onlyPlatforms && onlyPlatforms.length > 0) {
      for (const p of onlyPlatforms) {
        if (p === "youtube" && ytReady) platforms.push("youtube");
        if (p === "facebook" && fbReady) platforms.push("facebook");
      }
    } else {
      if (useYoutube && ytReady) platforms.push("youtube");
      if (useFacebook && fbReady) platforms.push("facebook");
    }
    if (platforms.length === 0) {
      toast.error("Vui lòng chọn ít nhất một kênh đã kết nối");
      return;
    }

    const { cleanTitle, cleanDesc, ytCleanTitle, fbCleanTitle, fbCleanDesc, ytTags } =
      resolvePlatformCopyFields();
    const overrideMap: Partial<
      Record<
        "youtube" | "facebook",
        { title?: string; description?: string; scheduled_at?: string }
      >
    > = {};
    if (ytCleanTitle !== cleanTitle) {
      overrideMap.youtube = { title: ytCleanTitle };
    }
    const fbOverride: { title?: string; description?: string; scheduled_at?: string } = {};
    if (fbCleanTitle !== cleanTitle) {
      fbOverride.title = fbCleanTitle;
    }
    if ((useCustomFbCopy && fbDescriptionOverride.trim()) || fbCleanDesc !== cleanDesc) {
      fbOverride.description = fbCleanDesc;
    }
    if (Object.keys(fbOverride).length > 0) {
      overrideMap.facebook = fbOverride;
    }

    let scheduledAtIso: string | undefined;
    if (splitScheduleActive) {
      const fbIso = parseLocalScheduleIso(fbScheduledLocal);
      const ytIso = parseLocalScheduleIso(ytScheduledLocal);
      if (fbIso === null || ytIso === null) {
        toast.error("Thời gian hẹn giờ không hợp lệ");
        return;
      }
      if (fbIso || ytIso) {
        scheduledAtIso = [fbIso, ytIso].filter(Boolean).sort()[0] || undefined;
        overrideMap.facebook = { ...overrideMap.facebook, scheduled_at: fbIso };
        overrideMap.youtube = { ...overrideMap.youtube, scheduled_at: ytIso };
      }
    } else if (scheduledLocal.trim()) {
      const parsedIso = parseLocalScheduleIso(scheduledLocal);
      if (parsedIso === null) {
        toast.error("Thời gian hẹn giờ không hợp lệ");
        return;
      }
      scheduledAtIso = parsedIso || undefined;
    }
    const platformOverrides = Object.keys(overrideMap).length > 0 ? overrideMap : undefined;

    const trimmedComment = firstComment.trim();
    setSubmitting(true);
    try {
      terminalNotifiedRef.current = null;
      await saveTaskPublishDraft(taskId, buildDraftPayload()).catch(() => undefined);
      await publishTaskVideo(taskId, {
        platforms,
        title: cleanTitle,
        description: cleanDesc,
        tags: ytTags,
        youtube_channel_id: ytChannelId || undefined,
        youtube_privacy: ytPrivacy,
        youtube_made_for_kids: socialQuery.data?.youtube.made_for_kids,
        facebook_page_id: fbPageId,
        facebook_mode: fbMode,
        video_file: videoFile,
        scheduled_at: scheduledAtIso,
        ...(trimmedComment ? { first_comment: trimmedComment } : {}),
        platform_overrides: platformOverrides,
      });
      setSubmittedPoll(true);
      await liveQuery.refetch();
      onPublished?.();
      toast.info(scheduledAtIso ? "Đã gửi lệnh hẹn giờ lên kênh" : "Đã bắt đầu tải video lên kênh");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đăng video");
    } finally {
      setSubmitting(false);
    }
  }

  async function handlePostFirstComment(platform: DirectPublishPlatform) {
    if (!taskId || postingCommentPlatform) return;
    const text = (
      firstComment ||
      activeTask?.cross_post_first_comment ||
      activeDraft?.first_comment ||
      ""
    ).trim();
    if (!text) {
      toast.error("Vui lòng nhập nội dung bình luận đầu tiên");
      return;
    }
    setPostingCommentPlatform(platform);
    try {
      const res = await postTaskFirstComment(taskId, {
        platforms: [platform],
        first_comment: text,
      });
      await Promise.all([
        liveQuery.refetch(),
        queryClient.invalidateQueries({ queryKey: ["tasks-list"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-task-links"] }),
      ]);
      const entry = res.results.find((item) => item.platform === platform);
      if (entry?.status === "posted") {
        toast.success(`Đã đăng bình luận đầu lên ${formatPlatformFullLabel(platform)}`);
      } else {
        toast.error(entry?.error || "Không thể đăng bình luận đầu");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Đăng bình luận đầu thất bại");
    } finally {
      setPostingCommentPlatform(null);
    }
  }

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="md"
      title={VI.publishDialogTitle}
      footer={
        <>
          <AppButton variant="secondary" onClick={onClose}>
            {VI.closeLabel}
          </AppButton>
          {taskId && (
            <AppButton
              variant="outline"
              loading={savingDraft}
              iconLeft={<Save className="size-3.5" />}
              onClick={() => void handleSaveDraft()}
            >
              Lưu nháp
            </AppButton>
          )}
          {!neitherConnected && (
            <AppButton
              variant="primary"
              loading={busyPublish}
              iconLeft={<Share2 className="size-3.5" />}
              onClick={() => void handleSubmit()}
            >
              {hasAnyScheduleInput
                ? activeDraft
                  ? "Duyệt & Hẹn giờ"
                  : "Hẹn giờ đăng"
                : VI.publishNowBtn}
            </AppButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {activeDraft && !crossState && (
          <div className="flex items-center justify-between gap-2 rounded-[8px] border border-accent bg-accent-soft px-3 py-2 text-xs font-medium text-accent-fg">
            <span>
              {activeDraft.scheduled_at
                ? `Nháp MCP hẹn sẵn ${formatShortScheduleVi(activeDraft.scheduled_at)} - bấm Duyệt & Hẹn giờ để lên lịch`
                : "Bản nháp do MCP chuẩn bị - kiểm tra trước khi đăng"}
            </span>
          </div>
        )}

        {taskId && crossState !== "complete" && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-muted/50 px-3 py-2">
            <div className="flex items-center gap-2 text-xs">
              <AppBadge
                size="sm"
                variant={
                  approvalState === "approved"
                    ? "success"
                    : approvalState === "scheduled"
                      ? "default"
                      : "neutral"
                }
                label={
                  approvalState === "approved"
                    ? "Đã duyệt chờ hẹn"
                    : approvalState === "scheduled"
                      ? "Đã hẹn giờ"
                      : "Chưa duyệt hẹn"
                }
              />
            </div>
            {approvalState === "approved" ? (
              <AppButton
                size="sm"
                variant="outline"
                loading={approvingDraft}
                onClick={() => void handleRevokeApproval()}
              >
                Hủy duyệt
              </AppButton>
            ) : (
              <AppButton
                size="sm"
                variant="secondary"
                loading={approvingDraft}
                onClick={() => void handleApproveDraft()}
              >
                Duyệt cho Agent
              </AppButton>
            )}
          </div>
        )}

        {/* Video Preflight Summary */}
        {(selectedRawVideo || effectiveAspect || showCoverImg) && (
          <div className="flex items-center gap-3 rounded-[10px] border border-border bg-muted/60 p-2.5">
            {showCoverImg && (
              <img
                src={thumbnailSrc}
                alt="Ảnh bìa"
                onError={() => setFailedThumbSrc(thumbnailSrc)}
                className={[
                  "shrink-0 rounded-[6px] border border-border bg-black object-cover",
                  effectiveAspect === "16:9" ? "h-12 w-20" : "h-16 w-10",
                ].join(" ")}
              />
            )}
            {previewSrc && (
              <video
                src={previewSrc}
                muted
                playsInline
                preload="metadata"
                onLoadedMetadata={(e) => {
                  const vid = e.currentTarget;
                  if (Number.isFinite(vid.duration) && vid.duration > 0) {
                    setProbedDurationSec(vid.duration);
                  }
                  if (vid.videoWidth > 0 && vid.videoHeight > 0) {
                    const ratio = vid.videoWidth / vid.videoHeight;
                    setProbedAspect(ratio > 1.2 ? "16:9" : ratio > 0.85 ? "1:1" : "9:16");
                  }
                }}
                className={
                  showCoverImg
                    ? "hidden"
                    : [
                        "shrink-0 rounded-[6px] border border-border bg-black object-cover",
                        effectiveAspect === "16:9" ? "h-12 w-20" : "h-16 w-10",
                      ].join(" ")
                }
              >
                <track kind="captions" />
              </video>
            )}
            <div className="min-w-0 flex-1 space-y-1">
              <div className="truncate text-xs font-semibold text-foreground">
                {selectedRawVideo ? extractFileName(selectedRawVideo) : "Video xuất bản"}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <AppBadge size="sm" variant="outline" label={effectiveAspect} />
                {probedDurationSec > 0 && (
                  <AppBadge
                    size="sm"
                    variant="neutral"
                    label={`${Math.round(probedDurationSec)}s`}
                  />
                )}
                {useFacebook && fbConnected && (
                  <AppBadge
                    size="sm"
                    variant="soft"
                    label={
                      preflight.effectiveFacebookMode === "reels"
                        ? "FB: Đăng Reels"
                        : "FB: Video Fanpage"
                    }
                  />
                )}
              </div>
            </div>
          </div>
        )}

        {preflight.warnings.length > 0 && (
          <div
            role="alert"
            className="flex flex-col gap-1 rounded-[8px] border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
          >
            {preflight.warnings.map((warn) => (
              <div key={warn} className="flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
                <span>{warn}</span>
              </div>
            ))}
          </div>
        )}

        {neitherConnected && (
          <div className="flex flex-col items-start gap-3 rounded-[10px] border border-border bg-muted p-3.5">
            <p className="m-0 text-xs text-muted-foreground">
              Chưa kết nối API YouTube hoặc Facebook Fanpage (vẫn có thể chép caption & tải video
              đăng TikTok / Reels bên dưới)
            </p>
            {onOpenSocialSettings && (
              <AppButton
                size="sm"
                variant="primary"
                onClick={() => {
                  onClose();
                  onOpenSocialSettings();
                }}
              >
                {VI.publishOpenSettingsBtn}
              </AppButton>
            )}
          </div>
        )}

        {(!neitherConnected || Boolean(activeDraft)) && (
          <>
            {!neitherConnected && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-2 rounded-[10px] border border-border bg-muted p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-section font-semibold text-foreground">
                      YouTube
                    </span>
                    <AppToggle
                      aria-label="YouTube"
                      disabled={!ytReady || busyPublish}
                      checked={useYoutube && ytReady}
                      onChange={setUseYoutube}
                    />
                  </div>
                  {!ytConnected ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">Chưa kết nối YouTube</span>
                      {onOpenSocialSettings && (
                        <AppButton
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            onClose();
                            onOpenSocialSettings();
                          }}
                        >
                          Mở cài đặt
                        </AppButton>
                      )}
                    </div>
                  ) : !boundYtChannel ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">Chưa gán kênh ở Dự án</span>
                      {onOpenProjectSettings && (
                        <AppButton
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            onClose();
                            onOpenProjectSettings();
                          }}
                        >
                          Gán kênh
                        </AppButton>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {boundYtChannel.title || boundYtChannel.id}
                      </span>
                      <AppBadge
                        size="sm"
                        variant="neutral"
                        label={YT_PRIVACY_VI[ytPrivacy] ?? ytPrivacy}
                      />
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-2 rounded-[10px] border border-border bg-muted p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-section font-semibold text-foreground">
                      Facebook Fanpage
                    </span>
                    <AppToggle
                      aria-label="Facebook Fanpage"
                      disabled={!fbReady || busyPublish}
                      checked={useFacebook && fbReady}
                      onChange={setUseFacebook}
                    />
                  </div>
                  {!fbConnected ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">Chưa kết nối Fanpage</span>
                      {onOpenSocialSettings && (
                        <AppButton
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            onClose();
                            onOpenSocialSettings();
                          }}
                        >
                          Mở cài đặt
                        </AppButton>
                      )}
                    </div>
                  ) : !boundFbPage ? (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">
                        Chưa gán Fanpage ở Dự án
                      </span>
                      {onOpenProjectSettings && (
                        <AppButton
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            onClose();
                            onOpenProjectSettings();
                          }}
                        >
                          Gán kênh
                        </AppButton>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {boundFbPage.name || boundFbPage.id}
                      </span>
                      <AppBadge size="sm" variant="neutral" label={FB_MODE_VI[fbMode] ?? fbMode} />
                    </div>
                  )}
                </div>
              </div>
            )}

            {videoOptions.length > 1 && (
              <AppDropdown
                label={VI.publishFileLabel}
                searchable={false}
                disabled={busyPublish}
                options={videoOptions}
                value={videoFile}
                onChange={(next) => setVideoFile(next ?? "")}
              />
            )}

            <div className="flex flex-col gap-3">
              <AppInput
                label={VI.publishTitleLabel}
                labelAction={
                  <span
                    className={[
                      "tabular-nums text-meta",
                      title.length > 100
                        ? "font-semibold text-destructive"
                        : "text-muted-foreground",
                    ].join(" ")}
                  >
                    {title.length}/100
                  </span>
                }
                placeholder="Nhập tiêu đề video..."
                disabled={busyPublish}
                value={title}
                onChange={(val) => setTitle(val.slice(0, 100))}
              />

              <AppTextarea
                id="mppm-publish-desc"
                label={VI.publishDescLabel}
                rows={3}
                disabled={busyPublish}
                placeholder="Mô tả nội dung và #hashtag..."
                value={description}
                onChange={setDescription}
              />

              <AppInput
                label="Thẻ tag YouTube"
                placeholder="shorts, timelapse, dondep"
                disabled={busyPublish}
                value={tagsText}
                onChange={setTagsText}
              />

              <div className="flex flex-col gap-[var(--sp-label)]">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor={
                      splitScheduleActive ? "mppm-publish-schedule-fb" : "mppm-publish-schedule"
                    }
                    className="text-label font-medium leading-tight text-muted-foreground"
                  >
                    Hẹn giờ đăng
                  </label>
                  {useYoutube && ytConnected && useFacebook && fbConnected && (
                    <div className="flex items-center gap-2">
                      <span className="text-meta text-muted-foreground">Tách giờ từng kênh</span>
                      <AppToggle
                        size="sm"
                        aria-label="Tách giờ từng kênh"
                        disabled={busyPublish}
                        checked={useSplitSchedule}
                        onChange={(next) => {
                          setUseSplitSchedule(next);
                          if (
                            next &&
                            scheduledLocal.trim() &&
                            !fbScheduledLocal &&
                            !ytScheduledLocal
                          ) {
                            setFbScheduledLocal(scheduledLocal);
                            setYtScheduledLocal(scheduledLocal);
                          }
                        }}
                      />
                    </div>
                  )}
                </div>
                {!splitScheduleActive ? (
                  <div className="flex items-center gap-2">
                    <input
                      id="mppm-publish-schedule"
                      type="datetime-local"
                      disabled={busyPublish}
                      value={scheduledLocal}
                      onChange={(event) => setScheduledLocal(event.target.value)}
                      className="ui-transition h-[var(--ctrl-md-h)] flex-1 rounded-ctrl border border-input bg-input-bg px-3 text-field text-foreground hover:border-input-hover focus:border-ring focus:outline-none disabled:opacity-50"
                    />
                    {scheduledLocal && (
                      <AppButton
                        size="sm"
                        variant="ghost"
                        disabled={busyPublish}
                        onClick={() => setScheduledLocal("")}
                      >
                        Xóa
                      </AppButton>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-muted/50 p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <AppButton
                        size="sm"
                        variant="secondary"
                        disabled={busyPublish}
                        onClick={applyGoldenSplitPreset}
                      >
                        Khung vàng 00:00/05:45
                      </AppButton>
                      {(fbScheduledLocal || ytScheduledLocal) && (
                        <AppButton
                          size="sm"
                          variant="ghost"
                          disabled={busyPublish}
                          onClick={() => {
                            setFbScheduledLocal("");
                            setYtScheduledLocal("");
                          }}
                        >
                          Xóa
                        </AppButton>
                      )}
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="flex flex-col gap-[var(--sp-label)]">
                        <label
                          htmlFor="mppm-publish-schedule-fb"
                          className="text-label font-medium leading-tight text-muted-foreground"
                        >
                          Giờ Facebook
                        </label>
                        <input
                          id="mppm-publish-schedule-fb"
                          type="datetime-local"
                          disabled={busyPublish}
                          value={fbScheduledLocal}
                          onChange={(event) => setFbScheduledLocal(event.target.value)}
                          className="ui-transition h-[var(--ctrl-md-h)] w-full rounded-ctrl border border-input bg-input-bg px-3 text-field text-foreground hover:border-input-hover focus:border-ring focus:outline-none disabled:opacity-50"
                        />
                      </div>
                      <div className="flex flex-col gap-[var(--sp-label)]">
                        <label
                          htmlFor="mppm-publish-schedule-yt"
                          className="text-label font-medium leading-tight text-muted-foreground"
                        >
                          Giờ YouTube
                        </label>
                        <input
                          id="mppm-publish-schedule-yt"
                          type="datetime-local"
                          disabled={busyPublish}
                          value={ytScheduledLocal}
                          onChange={(event) => setYtScheduledLocal(event.target.value)}
                          className="ui-transition h-[var(--ctrl-md-h)] w-full rounded-ctrl border border-input bg-input-bg px-3 text-field text-foreground hover:border-input-hover focus:border-ring focus:outline-none disabled:opacity-50"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <AppTextarea
                id="mppm-publish-first-comment"
                label="Bình luận đầu tiên"
                rows={2}
                disabled={busyPublish}
                placeholder="Câu hỏi kéo bình luận..."
                value={firstComment}
                onChange={(val) => setFirstComment(val.slice(0, 1000))}
              />

              {useYoutube && ytConnected && useFacebook && fbConnected && (
                <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-muted/50 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ctrl font-medium text-foreground">
                      Caption riêng cho Facebook
                    </span>
                    <AppToggle
                      aria-label="Caption riêng cho Facebook"
                      disabled={busyPublish}
                      checked={useCustomFbCopy}
                      onChange={setUseCustomFbCopy}
                    />
                  </div>
                  {useCustomFbCopy && (
                    <AppTextarea
                      id="mppm-publish-fb-desc"
                      label="Nội dung đăng Facebook Reels / Fanpage"
                      rows={3}
                      disabled={busyPublish}
                      placeholder="Caption ngắn riêng cho Facebook Reels..."
                      value={fbDescriptionOverride}
                      onChange={setFbDescriptionOverride}
                    />
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {/* Mobile & Cross-Platform Quick Share Pack (TikTok / Instagram Reels) */}
        <div className="flex flex-col gap-2.5 rounded-[10px] border border-border bg-muted/40 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-section font-semibold text-foreground">
              Chia sẻ nhanh TikTok · IG Reels
            </span>
            <AppTabs<QuickSharePlatform>
              size="sm"
              aria-label="Kênh chia sẻ nhanh"
              value={quickPlatform}
              onChange={(next) => {
                setQuickPlatform(next);
              }}
              items={[
                { key: "tiktok", label: "TikTok" },
                { key: "instagram_reels", label: "IG Reels" },
              ]}
            />
          </div>
          {quickCaption && (
            <AppTextarea
              rows={2}
              aria-label="Caption chia sẻ nhanh"
              value={quickCaption}
              onChange={setQuickCaption}
            />
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <AppButton
              size="sm"
              variant="secondary"
              iconLeft={
                copiedQuick ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
              }
              onClick={() => void handleCopyQuickShare()}
            >
              {copiedQuick ? "Đã chép" : "Chép nội dung"}
            </AppButton>
            {taskId && (
              <AppButton
                size="sm"
                variant="outline"
                loading={downloadingZip}
                iconLeft={<Download className="size-3.5" />}
                onClick={() => void handleDownloadExportZip()}
              >
                Tải xuống
              </AppButton>
            )}
            {typeof navigator !== "undefined" && typeof navigator.share === "function" && (
              <AppButton
                size="sm"
                variant="primary"
                iconLeft={<Share2 className="size-3.5" />}
                onClick={() => void handleMobileShare()}
              >
                Chia sẻ App
              </AppButton>
            )}
          </div>
        </div>

        {(crossState || crossResults.length > 0) && (
          <div className="flex flex-col gap-2 rounded-[10px] border border-border bg-muted p-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">{VI.statusLabel}</span>
              <div className="flex items-center gap-1.5">
                {taskId && hasSyncableResult && !busyPublish && (
                  <AppButton
                    size="sm"
                    variant="ghost"
                    loading={syncingStatus}
                    iconLeft={<RefreshCw className="size-3" />}
                    onClick={() => void handleSyncRemoteStatus()}
                  >
                    Kiểm tra kênh
                  </AppButton>
                )}
                <AppBadge
                  size="sm"
                  variant={
                    crossState === "complete"
                      ? "success"
                      : crossState === "failed"
                        ? "danger"
                        : "warning"
                  }
                  label={
                    crossState === "complete" && activeSchedIso
                      ? activeSchedIso !== "scheduled"
                        ? `Đã hẹn ${formatShortScheduleVi(activeSchedIso)}`
                        : "Đã hẹn giờ"
                      : (CROSS_POST_STATE_VI[crossState ?? ""] ?? crossState ?? "-")
                  }
                />
              </div>
            </div>
            {crossResults.map((item) => {
              const entryBadge = resolvePlatformEntryBadge(item);
              const commentBadge =
                item.first_comment_status === "posted"
                  ? { label: "Đã bình luận", variant: "success" as const }
                  : item.first_comment_status === "pending"
                    ? { label: "Chờ bình luận", variant: "neutral" as const }
                    : item.first_comment_status === "failed"
                      ? { label: "Lỗi bình luận", variant: "warning" as const }
                      : null;
              const effectiveCommentText = (
                firstComment ||
                activeTask?.cross_post_first_comment ||
                activeDraft?.first_comment ||
                ""
              ).trim();
              const canRetryPlatform =
                !item.success &&
                !busyPublish &&
                (item.platform === "youtube" || item.platform === "facebook");
              const canPostComment =
                item.success &&
                Boolean(item.video_id) &&
                !busyPublish &&
                (item.platform === "youtube" || item.platform === "facebook") &&
                item.remote_status !== "scheduled" &&
                item.remote_status !== "removed" &&
                !(item.platform === "youtube" && item.remote_status === "private") &&
                item.first_comment_status !== "posted" &&
                Boolean(effectiveCommentText);
              return (
                <div key={item.platform} className="flex flex-col gap-1 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-foreground">
                        {formatPlatformFullLabel(item.platform)}
                      </span>
                      <AppBadge size="sm" variant={entryBadge.variant} label={entryBadge.label} />
                      {commentBadge && (
                        <AppBadge
                          size="sm"
                          variant={commentBadge.variant}
                          label={commentBadge.label}
                        />
                      )}
                      {item.mode && <span className="text-muted-foreground">({item.mode})</span>}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.url ? (
                        <AppButton
                          size="sm"
                          variant="outline"
                          iconLeft={<ExternalLink className="size-3.5" />}
                          onClick={() => void openExternalUrl(item.url ?? "")}
                        >
                          {VI.publishPostLink}
                        </AppButton>
                      ) : item.error ? (
                        <span className="text-destructive">{item.error}</span>
                      ) : null}
                      {canRetryPlatform && (
                        <AppButton
                          size="sm"
                          variant="secondary"
                          iconLeft={<RefreshCw className="size-3" />}
                          onClick={() =>
                            void handleSubmit([item.platform as DirectPublishPlatform])
                          }
                        >
                          Thử lại
                        </AppButton>
                      )}
                      {canPostComment && (
                        <AppButton
                          size="sm"
                          variant="secondary"
                          loading={postingCommentPlatform === item.platform}
                          disabled={Boolean(postingCommentPlatform)}
                          onClick={() =>
                            void handlePostFirstComment(item.platform as DirectPublishPlatform)
                          }
                        >
                          {item.first_comment_status === "failed"
                            ? "Thử lại bình luận"
                            : "Đăng bình luận"}
                        </AppButton>
                      )}
                    </div>
                  </div>
                  {item.first_comment_error && (
                    <span className="text-meta text-destructive">{item.first_comment_error}</span>
                  )}
                </div>
              );
            })}
            {crossError && !crossResults.some((item) => Boolean(item.error)) && (
              <p role="alert" className="m-0 text-xs font-medium text-destructive">
                {crossError}
              </p>
            )}
          </div>
        )}
      </div>
    </AppDialog>
  );
}

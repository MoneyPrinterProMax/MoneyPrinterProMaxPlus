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
  Sparkles,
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
  generateSocialMetadata,
  type ProjectSocialDefaults,
  type PublishDraft,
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
  type AiCopyPlatform,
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
  onOpenSocialSettings?: () => void;
  onPublished?: () => void;
}

const PRIVACY_OPTIONS = [
  { label: "Riêng tư", value: "private" },
  { label: "Không công khai", value: "unlisted" },
  { label: "Công khai", value: "public" },
];

const FACEBOOK_MODE_OPTIONS = [
  { label: "Tự động (Reels / Video)", value: "auto" },
  { label: "Facebook Reels (9:16)", value: "reels" },
  { label: "Video Fanpage", value: "video" },
];

const AI_COPY_PLATFORM_OPTIONS: Array<{ label: string; value: AiCopyPlatform }> = [
  { label: "YouTube Shorts", value: "youtube_shorts" },
  { label: "Facebook Reels", value: "facebook_reels" },
  { label: "TikTok", value: "tiktok" },
  { label: "Instagram Reels", value: "instagram_reels" },
];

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
  onOpenSocialSettings,
  onPublished,
}: PublishVideoDialogProps) {
  const queryClient = useQueryClient();
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [submittedPoll, setSubmittedPoll] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [approvingDraft, setApprovingDraft] = useState(false);
  const [scheduledLocal, setScheduledLocal] = useState("");
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [copiedQuick, setCopiedQuick] = useState(false);
  const [syncingStatus, setSyncingStatus] = useState(false);

  const [useYoutube, setUseYoutube] = useState(false);
  const [useFacebook, setUseFacebook] = useState(false);
  const [ytPrivacy, setYtPrivacy] = useState("private");
  const [fbPageId, setFbPageId] = useState("");
  const [fbMode, setFbMode] = useState("auto");
  const [videoFile, setVideoFile] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [aiPlatform, setAiPlatform] = useState<AiCopyPlatform>("youtube_shorts");
  const [useCustomFbCopy, setUseCustomFbCopy] = useState(false);
  const [fbDescriptionOverride, setFbDescriptionOverride] = useState("");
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
      ]);
      if (res.warnings?.length) {
        toast.info(res.warnings[0] ?? "Không thể kiểm tra trạng thái kênh");
      } else if (res.updated_count > 0) {
        toast.success("Đã cập nhật trạng thái từ kênh");
      } else {
        toast.success("Trạng thái kênh không đổi");
      }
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
      if (activeDraft) {
        const draftTags = activeDraft.tags ?? projectSocialDefaults?.default_hashtags ?? [];
        const hasYt = activeDraft.platforms.includes("youtube");
        const hasFb = activeDraft.platforms.includes("facebook");
        const fbCopyDesc = activeDraft.platform_copy?.facebook?.description?.trim() ?? "";
        setTitle((activeDraft.title || initialSubject).slice(0, 100));
        setDescription(activeDraft.description || projectSocialDefaults?.default_description || "");
        setTagsText(formatTagsInput(draftTags));
        setUseYoutube(hasYt);
        setUseFacebook(hasFb);
        setYtPrivacy(activeDraft.youtube_privacy ?? "private");
        setFbPageId(activeDraft.facebook_page_id ?? "");
        setFbMode(activeDraft.facebook_mode ?? "auto");
        setVideoFile(activeDraft.video_file || videoOptions[0]?.value || "");
        setScheduledLocal(isoToDatetimeLocalValue(effectiveSchedIso));
        setAiPlatform(hasFb && !hasYt ? "facebook_reels" : "youtube_shorts");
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

  useEffect(() => {
    if (!open || !taskId || !socialQuery.data) return;
    const yt = socialQuery.data.youtube;
    const fb = socialQuery.data.facebook;
    const effectiveSchedIso =
      activeDraft?.scheduled_at || activeTask?.cross_post_scheduled_at || "";
    const draftStamp = activeDraft?.staged_at ?? "";
    const seedKey = `${serverId}:${taskId}:${activeDraft ? `draft:${effectiveSchedIso}:${draftStamp}` : `base:${effectiveSchedIso}`}`;
    if (socialSeededRef.current === seedKey) return;
    socialSeededRef.current = seedKey;

    if (activeDraft) {
      // Preserve MCP publish_draft platform choices & privacy; only fill fallback Fanpage ID if blank.
      if (!activeDraft.facebook_page_id) {
        setFbPageId(projectSocialDefaults?.facebook_page_id || fb.default_page_id || "");
      }
      return;
    }

    setUseYoutube(yt.connected);
    setUseFacebook(fb.connected);
    setYtPrivacy(projectSocialDefaults?.youtube_privacy ?? yt.default_privacy);
    setFbPageId((prev) => prev || projectSocialDefaults?.facebook_page_id || fb.default_page_id);
    setFbMode(projectSocialDefaults?.facebook_mode ?? fb.default_mode);
    setAiPlatform(fb.connected && !yt.connected ? "facebook_reels" : "youtube_shorts");
  }, [open, taskId, serverId, socialQuery.data, projectSocialDefaults, activeDraft, activeTask]);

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

  const ytConnected = Boolean(socialQuery.data?.youtube.connected);
  const fbConnected = Boolean(socialQuery.data?.facebook.connected);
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
        useYoutube: useYoutube && ytConnected,
        useFacebook: useFacebook && fbConnected,
        facebookMode: fbMode,
        title,
        description:
          useCustomFbCopy && fbDescriptionOverride.trim() ? fbDescriptionOverride : description,
      }),
    [
      effectiveAspect,
      probedDurationSec,
      useYoutube,
      ytConnected,
      useFacebook,
      fbConnected,
      fbMode,
      title,
      description,
      useCustomFbCopy,
      fbDescriptionOverride,
    ],
  );

  function readSubjectAndScript() {
    const subject =
      String(activeTask?.params?.video_subject ?? paramsSnapshot?.video_subject ?? title).trim() ||
      "Video ngắn";
    const script = String(
      activeTask?.params?.video_script ?? paramsSnapshot?.video_script ?? activeTask?.script ?? "",
    ).trim();
    const language =
      String(activeTask?.params?.video_language ?? paramsSnapshot?.video_language ?? "").trim() ||
      "auto";
    return { subject, script, language };
  }

  async function handleGenerateAiCopy(targetOverride?: "facebook_only") {
    const { subject, script, language } = readSubjectAndScript();
    const targetPlatform: AiCopyPlatform =
      targetOverride === "facebook_only" ? "facebook_reels" : aiPlatform;

    setAiBusy(true);
    try {
      const meta = await generateSocialMetadata({
        video_subject: subject,
        video_script: script,
        language,
        platform: targetPlatform,
      });
      const combined = [meta.caption.trim(), meta.hashtags.join(" ").trim()]
        .filter(Boolean)
        .join("\n\n");
      if (targetOverride === "facebook_only") {
        setFbDescriptionOverride(combined);
      } else {
        setTitle(meta.title.slice(0, 100));
        setTagsText(formatTagsInput(meta.hashtags));
        setDescription(combined);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo mô tả AI");
    } finally {
      setAiBusy(false);
    }
  }

  async function handleGenerateQuickShareCopy(target: QuickSharePlatform = quickPlatform) {
    const { subject, script, language } = readSubjectAndScript();
    setQuickBusy(true);
    try {
      const meta = await generateSocialMetadata({
        video_subject: subject,
        video_script: script,
        language,
        platform: target,
      });
      const combined = [meta.title.trim(), meta.caption.trim(), meta.hashtags.join(" ").trim()]
        .filter(Boolean)
        .join("\n\n");
      setQuickCaption(combined);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo caption");
    } finally {
      setQuickBusy(false);
    }
  }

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

  function buildDraftPayload() {
    const selectedPlatforms: Array<"youtube" | "facebook"> = [];
    if (useYoutube) selectedPlatforms.push("youtube");
    if (useFacebook) selectedPlatforms.push("facebook");
    if (selectedPlatforms.length === 0) {
      selectedPlatforms.push("youtube", "facebook");
    }
    const { cleanTitle, cleanDesc, ytCleanTitle, fbCleanTitle, fbCleanDesc, ytTags, fbTags } =
      resolvePlatformCopyFields();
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
      scheduled_at:
        scheduledLocal.trim() && Number.isFinite(new Date(scheduledLocal).getTime())
          ? new Date(scheduledLocal).toISOString()
          : "",
      platform_copy: {
        youtube: { title: ytCleanTitle, description: cleanDesc, hashtags: ytTags },
        facebook: { title: fbCleanTitle, description: fbCleanDesc, hashtags: fbTags },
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
        if (p === "youtube" && ytConnected) platforms.push("youtube");
        if (p === "facebook" && fbConnected) platforms.push("facebook");
      }
    } else {
      if (useYoutube && ytConnected) platforms.push("youtube");
      if (useFacebook && fbConnected) platforms.push("facebook");
    }
    if (platforms.length === 0) {
      toast.error("Vui lòng chọn ít nhất một kênh đã kết nối");
      return;
    }

    const { cleanTitle, cleanDesc, ytCleanTitle, fbCleanTitle, fbCleanDesc, ytTags } =
      resolvePlatformCopyFields();
    const overrideMap: Partial<
      Record<"youtube" | "facebook", { title?: string; description?: string }>
    > = {};
    if (ytCleanTitle !== cleanTitle) {
      overrideMap.youtube = { title: ytCleanTitle };
    }
    const fbOverride: { title?: string; description?: string } = {};
    if (fbCleanTitle !== cleanTitle) {
      fbOverride.title = fbCleanTitle;
    }
    if ((useCustomFbCopy && fbDescriptionOverride.trim()) || fbCleanDesc !== cleanDesc) {
      fbOverride.description = fbCleanDesc;
    }
    if (Object.keys(fbOverride).length > 0) {
      overrideMap.facebook = fbOverride;
    }
    const platformOverrides = Object.keys(overrideMap).length > 0 ? overrideMap : undefined;

    let scheduledAtIso: string | undefined;
    if (scheduledLocal.trim()) {
      const parsedMs = new Date(scheduledLocal).getTime();
      if (!Number.isFinite(parsedMs)) {
        toast.error("Thời gian hẹn giờ không hợp lệ");
        return;
      }
      scheduledAtIso = new Date(parsedMs).toISOString();
    }

    setSubmitting(true);
    try {
      terminalNotifiedRef.current = null;
      await saveTaskPublishDraft(taskId, buildDraftPayload()).catch(() => undefined);
      await publishTaskVideo(taskId, {
        platforms,
        title: cleanTitle,
        description: cleanDesc,
        tags: ytTags,
        youtube_privacy: ytPrivacy,
        youtube_made_for_kids: socialQuery.data?.youtube.made_for_kids,
        facebook_page_id: fbPageId,
        facebook_mode: fbMode,
        video_file: videoFile,
        scheduled_at: scheduledAtIso,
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

  const fbPageOptions = (socialQuery.data?.facebook.pages ?? []).map((p) => ({
    label: p.name,
    value: p.id,
  }));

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
              {scheduledLocal.trim()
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
                <div className="flex flex-col gap-2.5 rounded-[10px] border border-border bg-muted p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-section font-semibold text-foreground">
                      YouTube{" "}
                      {socialQuery.data?.youtube.channel_title
                        ? `· ${socialQuery.data.youtube.channel_title}`
                        : ""}
                    </span>
                    <AppToggle
                      aria-label="YouTube"
                      disabled={!ytConnected || busyPublish}
                      checked={useYoutube && ytConnected}
                      onChange={setUseYoutube}
                    />
                  </div>
                  {ytConnected ? (
                    <AppDropdown
                      label={VI.youtubePrivacyLabel}
                      searchable={false}
                      disabled={!useYoutube || busyPublish}
                      options={PRIVACY_OPTIONS}
                      value={ytPrivacy}
                      onChange={(next) => setYtPrivacy(next ?? "private")}
                    />
                  ) : (
                    <span className="text-xs text-muted-foreground">Chưa kết nối YouTube</span>
                  )}
                </div>

                <div className="flex flex-col gap-2.5 rounded-[10px] border border-border bg-muted p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-section font-semibold text-foreground">
                      Facebook Fanpage
                    </span>
                    <AppToggle
                      aria-label="Facebook Fanpage"
                      disabled={!fbConnected || busyPublish}
                      checked={useFacebook && fbConnected}
                      onChange={setUseFacebook}
                    />
                  </div>
                  {fbConnected ? (
                    <div className="flex flex-col gap-2">
                      <AppDropdown
                        label={VI.facebookPageLabel}
                        searchable={false}
                        disabled={!useFacebook || busyPublish}
                        options={fbPageOptions}
                        value={fbPageId}
                        onChange={(next) => setFbPageId(next ?? "")}
                      />
                      <AppDropdown
                        label={VI.facebookModeLabel}
                        searchable={false}
                        disabled={!useFacebook || busyPublish}
                        options={FACEBOOK_MODE_OPTIONS}
                        value={fbMode}
                        onChange={(next) => setFbMode(next ?? "auto")}
                      />
                    </div>
                  ) : (
                    <span className="text-xs text-muted-foreground">Chưa kết nối Fanpage</span>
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
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1">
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
                </div>
                <div className="flex items-center gap-1.5">
                  <AppDropdown<AiCopyPlatform>
                    aria-label="Chuẩn gợi ý AI"
                    fullWidth={false}
                    searchable={false}
                    disabled={busyPublish || aiBusy}
                    options={AI_COPY_PLATFORM_OPTIONS}
                    value={aiPlatform}
                    onChange={(next) => {
                      if (next) setAiPlatform(next);
                    }}
                  />
                  <AppButton
                    variant="outline"
                    loading={aiBusy}
                    disabled={busyPublish}
                    iconLeft={<Sparkles className="size-3.5 text-accent-fg" />}
                    onClick={() => void handleGenerateAiCopy()}
                  >
                    {VI.publishAiMetaBtn}
                  </AppButton>
                </div>
              </div>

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
                <label
                  htmlFor="mppm-publish-schedule"
                  className="text-label font-medium leading-tight text-muted-foreground"
                >
                  Hẹn giờ đăng
                </label>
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
              </div>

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
                      labelAction={
                        <AppButton
                          size="sm"
                          variant="ghost"
                          loading={aiBusy}
                          disabled={busyPublish}
                          iconLeft={<Sparkles className="size-3 text-accent-fg" />}
                          onClick={() => void handleGenerateAiCopy("facebook_only")}
                        >
                          Gợi ý FB
                        </AppButton>
                      }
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
              variant="outline"
              loading={quickBusy}
              iconLeft={<Sparkles className="size-3.5 text-accent-fg" />}
              onClick={() => void handleGenerateQuickShareCopy(quickPlatform)}
            >
              Tạo caption
            </AppButton>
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
              const canRetryPlatform =
                !item.success &&
                !busyPublish &&
                (item.platform === "youtube" || item.platform === "facebook");
              return (
                <div
                  key={item.platform}
                  className="flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-foreground">
                      {formatPlatformFullLabel(item.platform)}
                    </span>
                    <AppBadge size="sm" variant={entryBadge.variant} label={entryBadge.label} />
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
                        onClick={() => void handleSubmit([item.platform as DirectPublishPlatform])}
                      >
                        Thử lại
                      </AppButton>
                    )}
                  </div>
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

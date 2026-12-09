import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Share2, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppBadge } from "../../../components/ui/AppBadge";
import { AppButton } from "../../../components/ui/AppButton";
import { AppDialog } from "../../../components/ui/AppDialog";
import { AppDropdown } from "../../../components/ui/AppDropdown";
import { AppInput } from "../../../components/ui/AppInput";
import { AppToggle } from "../../../components/ui/AppToggle";
import {
  fetchSocialAccounts,
  fetchTaskLive,
  generateSocialMetadata,
  type ProjectSocialDefaults,
  type PublishDraft,
  publishTaskVideo,
  type TaskStatusRecord,
  type TaskVideoPayload,
} from "../../../shared/api";
import { CROSS_POST_STATE_VI, VI } from "../../../shared/i18n";
import { openExternalUrl } from "../../../shared/tauri";
import { toast } from "../../../shared/toastStore";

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
  const [submittedPoll, setSubmittedPoll] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);

  const [useYoutube, setUseYoutube] = useState(false);
  const [useFacebook, setUseFacebook] = useState(false);
  const [ytPrivacy, setYtPrivacy] = useState("private");
  const [fbPageId, setFbPageId] = useState("");
  const [fbMode, setFbMode] = useState("auto");
  const [videoFile, setVideoFile] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState<string[]>([]);

  const defaultsSeededRef = useRef<string | null>(null);
  const terminalNotifiedRef = useRef<string | null>(null);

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
      terminalNotifiedRef.current = null;
      setSubmittedPoll(false);
      return;
    }
    const seedKey = `${serverId}:${taskId}:${activeDraft ? "draft" : "base"}`;
    if (defaultsSeededRef.current !== seedKey) {
      defaultsSeededRef.current = seedKey;
      const initialSubject = String(
        paramsSnapshot?.video_subject ?? task?.params?.video_subject ?? "",
      ).trim();
      if (activeDraft) {
        setTitle((activeDraft.title || initialSubject).slice(0, 100));
        setDescription(activeDraft.description || "");
        setTags(activeDraft.tags ?? projectSocialDefaults?.default_hashtags ?? []);
        setUseYoutube(activeDraft.platforms.includes("youtube"));
        setUseFacebook(activeDraft.platforms.includes("facebook"));
        setYtPrivacy(activeDraft.youtube_privacy ?? "private");
        setFbPageId(activeDraft.facebook_page_id ?? "");
        setFbMode(activeDraft.facebook_mode ?? "auto");
        setVideoFile(activeDraft.video_file || videoOptions[0]?.value || "");
      } else {
        setTitle(initialSubject.slice(0, 100));
        setDescription("");
        setTags(projectSocialDefaults?.default_hashtags ?? []);
        setVideoFile(videoOptions[0]?.value ?? "");
      }
    }
  }, [
    open,
    serverId,
    taskId,
    task,
    paramsSnapshot,
    activeDraft,
    projectSocialDefaults,
    videoOptions,
  ]);

  useEffect(() => {
    if (!open || !socialQuery.data) return;
    const yt = socialQuery.data.youtube;
    const fb = socialQuery.data.facebook;
    setUseYoutube((prev) => prev || yt.connected);
    setUseFacebook((prev) => prev || fb.connected);
    setYtPrivacy(projectSocialDefaults?.youtube_privacy ?? yt.default_privacy);
    setFbPageId((prev) => prev || projectSocialDefaults?.facebook_page_id || fb.default_page_id);
    setFbMode(projectSocialDefaults?.facebook_mode ?? fb.default_mode);
  }, [open, socialQuery.data, projectSocialDefaults]);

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

  async function handleGenerateAiCopy() {
    const subject =
      String(activeTask?.params?.video_subject ?? paramsSnapshot?.video_subject ?? title).trim() ||
      "Video ngắn";
    const script = String(
      activeTask?.params?.video_script ?? paramsSnapshot?.video_script ?? activeTask?.script ?? "",
    ).trim();
    const language =
      String(activeTask?.params?.video_language ?? paramsSnapshot?.video_language ?? "").trim() ||
      "auto";
    const platform = useFacebook && !useYoutube ? "facebook_reels" : "youtube_shorts";

    setAiBusy(true);
    try {
      const meta = await generateSocialMetadata({
        video_subject: subject,
        video_script: script,
        language,
        platform,
      });
      setTitle(meta.title.slice(0, 100));
      setTags(meta.hashtags);
      const combined = [meta.caption.trim(), meta.hashtags.join(" ").trim()]
        .filter(Boolean)
        .join("\n\n");
      setDescription(combined);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo mô tả AI");
    } finally {
      setAiBusy(false);
    }
  }

  async function handleSubmit() {
    if (!taskId) return;
    const platforms: Array<"youtube" | "facebook"> = [];
    if (useYoutube && ytConnected) platforms.push("youtube");
    if (useFacebook && fbConnected) platforms.push("facebook");
    if (platforms.length === 0) {
      toast.error("Vui lòng chọn ít nhất một kênh đã kết nối");
      return;
    }

    setSubmitting(true);
    try {
      terminalNotifiedRef.current = null;
      await publishTaskVideo(taskId, {
        platforms,
        title: title.trim(),
        description: description.trim(),
        tags,
        youtube_privacy: ytPrivacy,
        youtube_made_for_kids: socialQuery.data?.youtube.made_for_kids,
        facebook_page_id: fbPageId,
        facebook_mode: fbMode,
        video_file: videoFile,
      });
      setSubmittedPoll(true);
      await liveQuery.refetch();
      onPublished?.();
      toast.info("Đã bắt đầu tải video lên kênh");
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
          {!neitherConnected && (
            <AppButton
              variant="primary"
              loading={busyPublish}
              iconLeft={<Share2 className="size-3.5" />}
              onClick={() => void handleSubmit()}
            >
              {VI.publishNowBtn}
            </AppButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {activeDraft && !crossState && (
          <div className="flex items-center justify-between gap-2 rounded-[8px] border border-accent bg-accent-soft px-3 py-2 text-xs font-medium text-accent-fg">
            <span>Bản nháp do MCP chuẩn bị - kiểm tra trước khi đăng</span>
          </div>
        )}
        {neitherConnected && (
          <div className="flex flex-col items-start gap-3 rounded-[10px] border border-border bg-muted p-4">
            <p className="m-0 text-xs text-muted-foreground">
              Chưa kết nối tài khoản YouTube hoặc Facebook Fanpage nào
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
                    <span className="truncate text-[13px] font-semibold text-foreground">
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
                    <span className="truncate text-[13px] font-semibold text-foreground">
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
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <AppInput
                    label={VI.publishTitleLabel}
                    placeholder="Nhập tiêu đề video..."
                    disabled={busyPublish}
                    value={title}
                    onChange={setTitle}
                  />
                </div>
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

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="mppm-publish-desc"
                  className="text-[13px] font-medium text-foreground"
                >
                  {VI.publishDescLabel}
                </label>
                <textarea
                  id="mppm-publish-desc"
                  rows={4}
                  disabled={busyPublish}
                  placeholder="Mô tả nội dung và #hashtag..."
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  className="ui-transition w-full resize-y rounded-[8px] border border-input bg-input-bg p-3 text-[13px] leading-relaxed text-foreground placeholder:text-muted-foreground hover:border-input-hover focus:border-ring focus:outline-none disabled:opacity-50"
                />
              </div>
            </div>
          </>
        )}

        {(crossState || crossResults.length > 0) && (
          <div className="flex flex-col gap-2 rounded-[10px] border border-border bg-muted p-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">{VI.statusLabel}</span>
              <AppBadge
                size="sm"
                variant={
                  crossState === "complete"
                    ? "success"
                    : crossState === "failed"
                      ? "danger"
                      : "warning"
                }
                label={CROSS_POST_STATE_VI[crossState ?? ""] ?? crossState ?? "-"}
              />
            </div>
            {crossResults.map((item) => (
              <div
                key={item.platform}
                className="flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="flex items-center gap-2">
                  <span className="font-semibold uppercase text-foreground">{item.platform}</span>
                  <AppBadge
                    size="sm"
                    variant={item.success ? "success" : "danger"}
                    label={item.success ? "Hoàn tất" : "Thất bại"}
                  />
                  {item.mode && <span className="text-muted-foreground">({item.mode})</span>}
                </div>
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
              </div>
            ))}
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

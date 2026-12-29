import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Check,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Unplug,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppInput } from "../../components/ui/AppInput";
import { AppTabs } from "../../components/ui/AppTabs";
import { AppTextarea } from "../../components/ui/AppTextarea";
import {
  type AutoReplyMode,
  connectFacebookSocial,
  disconnectFacebookSocial,
  disconnectYoutubeSocial,
  exchangeYoutubeSocialCallback,
  fetchAutoReplyState,
  fetchFacebookWebhookConfig,
  fetchSocialAccounts,
  removeFacebookSocialPage,
  removeYoutubeSocialChannel,
  saveYoutubeSocialConfig,
  startYoutubeSocialOAuth,
  subscribeFacebookWebhook,
  updateAutoReplyConfig,
} from "../../shared/api";
import { MASKED_PLACEHOLDER, VI } from "../../shared/i18n";
import { type BackendInfo, openExternalUrl } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { MASK_SENTINEL } from "./utils/settingsMask";

interface SocialAccountsFormProps {
  serverId: string;
  backendInfo?: BackendInfo;
  onOpenAnalytics?: () => void;
}

export function SocialAccountsForm({
  serverId,
  backendInfo,
  onOpenAnalytics,
}: SocialAccountsFormProps) {
  const queryClient = useQueryClient();
  const [ytPending, setYtPending] = useState(false);
  const ytCountAtStartRef = useRef(0);

  const accountsQuery = useQuery({
    queryKey: ["social-accounts", serverId],
    queryFn: fetchSocialAccounts,
    refetchInterval: ytPending ? 2_000 : false,
  });

  const data = accountsQuery.data;

  const [ytClientId, setYtClientId] = useState("");
  const [ytClientSecret, setYtClientSecret] = useState("");
  const [ytApiKey, setYtApiKey] = useState("");
  const [ytCallbackUrl, setYtCallbackUrl] = useState("");
  const [ytBusy, setYtBusy] = useState(false);
  const [copiedRedirect, setCopiedRedirect] = useState(false);

  const [fbToken, setFbToken] = useState("");
  const [fbAppId, setFbAppId] = useState("");
  const [fbAppSecret, setFbAppSecret] = useState("");
  const [fbBusy, setFbBusy] = useState(false);
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [copiedWebhookUrl, setCopiedWebhookUrl] = useState(false);

  const ytChannels =
    data?.youtube.channels && data.youtube.channels.length > 0
      ? data.youtube.channels
      : data?.youtube.connected && data.youtube.channel_id
        ? [
            {
              id: data.youtube.channel_id,
              title: data.youtube.channel_title || data.youtube.channel_id,
            },
          ]
        : [];
  const fbPages = data?.facebook.pages ?? [];
  const ytConnected = Boolean(data?.youtube.connected) || ytChannels.length > 0;
  const fbConnected = Boolean(data?.facebook.connected) || fbPages.length > 0;

  const fbWebhookQuery = useQuery({
    queryKey: ["studio-fb-webhook", serverId],
    queryFn: fetchFacebookWebhookConfig,
    enabled: fbConnected,
  });

  const autoReplyQuery = useQuery({
    queryKey: ["studio-auto-reply", serverId],
    queryFn: fetchAutoReplyState,
  });
  const [replyMode, setReplyMode] = useState<AutoReplyMode>("semi_auto");
  const [minDelayMin, setMinDelayMin] = useState("5");
  const [maxDelayMin, setMaxDelayMin] = useState("15");
  const [maxPerHour, setMaxPerHour] = useState("8");
  const [lookbackDays, setLookbackDays] = useState("14");
  const [toneInstructions, setToneInstructions] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);

  useEffect(() => {
    const cfg = autoReplyQuery.data?.config;
    if (!cfg) return;
    setReplyMode(cfg.mode);
    setMinDelayMin(String(Math.max(1, Math.round(cfg.min_delay_sec / 60))));
    setMaxDelayMin(String(Math.max(1, Math.round(cfg.max_delay_sec / 60))));
    setMaxPerHour(String(cfg.max_replies_per_hour));
    setLookbackDays(String(cfg.lookback_days));
    setToneInstructions(cfg.tone_instructions);
  }, [autoReplyQuery.data]);

  useEffect(() => {
    if (!data) return;
    setYtClientId(data.youtube.client_id);
    const currentCount =
      data.youtube.channels?.length ?? (data.youtube.connected && data.youtube.channel_id ? 1 : 0);
    if (ytPending && currentCount > ytCountAtStartRef.current) {
      setYtPending(false);
      setYtCallbackUrl("");
    }
    setFbAppId(data.facebook.app_id);
  }, [data, ytPending]);

  const baseOrigin =
    (backendInfo?.baseUrl ? backendInfo.baseUrl.replace(/\/+$/, "") : "") ||
    (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:23262");
  const youtubeRedirectUri = `${baseOrigin}/api/studio/social/youtube/oauth/callback`;

  async function refreshAccounts() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["social-accounts"] }),
      queryClient.invalidateQueries({ queryKey: ["social-accounts-project-dialog"] }),
      queryClient.invalidateQueries({ queryKey: ["studio-youtube-radar"] }),
    ]);
  }

  async function saveYoutubeConfigInternal(requireOAuth = false): Promise<boolean> {
    const hasApiKey = Boolean(ytApiKey.trim() || data?.youtube.has_api_key);
    const needsOAuth = requireOAuth || Boolean(ytClientId.trim()) || !hasApiKey;
    if (needsOAuth && !ytClientId.trim()) {
      toast.error("Vui lòng nhập Client ID");
      return false;
    }
    if (needsOAuth && !ytClientSecret.trim() && !data?.youtube.has_client_secret) {
      toast.error("Vui lòng nhập Client Secret");
      return false;
    }
    await saveYoutubeSocialConfig({
      client_id: ytClientId.trim(),
      client_secret: ytClientSecret.trim()
        ? ytClientSecret.trim()
        : data?.youtube.has_client_secret
          ? MASK_SENTINEL
          : "",
      api_key: ytApiKey.trim() ? ytApiKey.trim() : data?.youtube.has_api_key ? MASK_SENTINEL : "",
      default_privacy: data?.youtube.default_privacy ?? "private",
      made_for_kids: data?.youtube.made_for_kids ?? false,
    });
    setYtClientSecret("");
    setYtApiKey("");
    await refreshAccounts();
    return true;
  }

  async function handleSaveYoutubeConfig() {
    setYtBusy(true);
    try {
      const ok = await saveYoutubeConfigInternal();
      if (ok) toast.success("Đã lưu cấu hình YouTube");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình YouTube thất bại");
    } finally {
      setYtBusy(false);
    }
  }

  async function handleStartYoutubeOAuth() {
    setYtBusy(true);
    try {
      const ok = await saveYoutubeConfigInternal(true);
      if (!ok) return;
      ytCountAtStartRef.current = ytChannels.length;
      const started = await startYoutubeSocialOAuth(youtubeRedirectUri);
      setYtPending(true);
      await openExternalUrl(started.authorize_url);
      toast.info("Hoàn tất cấp quyền trên trình duyệt để thêm kênh YouTube");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể mở đăng nhập YouTube");
    } finally {
      setYtBusy(false);
    }
  }

  async function handleExchangeCallback() {
    if (!ytCallbackUrl.trim()) return;
    setYtBusy(true);
    try {
      await exchangeYoutubeSocialCallback(ytCallbackUrl.trim());
      setYtPending(false);
      setYtCallbackUrl("");
      await refreshAccounts();
      toast.success("Đã thêm kênh YouTube");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Mã callback không hợp lệ");
    } finally {
      setYtBusy(false);
    }
  }

  async function handleRemoveYoutubeChannel(channelId: string) {
    setYtBusy(true);
    try {
      await removeYoutubeSocialChannel(channelId);
      await refreshAccounts();
      toast.success("Đã gỡ kênh YouTube");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gỡ kênh thất bại");
    } finally {
      setYtBusy(false);
    }
  }

  async function handleDisconnectYoutube() {
    setYtBusy(true);
    try {
      await disconnectYoutubeSocial();
      setYtPending(false);
      await refreshAccounts();
      toast.success("Đã ngắt kết nối YouTube");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Ngắt kết nối thất bại");
    } finally {
      setYtBusy(false);
    }
  }

  async function handleConnectFacebook() {
    if (!fbToken.trim()) {
      toast.error("Vui lòng dán Facebook Access Token");
      return;
    }
    setFbBusy(true);
    try {
      await connectFacebookSocial({
        access_token: fbToken.trim(),
        app_id: fbAppId.trim(),
        app_secret: fbAppSecret.trim()
          ? fbAppSecret.trim()
          : data?.facebook.has_app_secret
            ? MASK_SENTINEL
            : "",
        default_page_id: data?.facebook.default_page_id ?? "",
        default_mode: data?.facebook.default_mode ?? "auto",
      });
      setFbToken("");
      setFbAppSecret("");
      await refreshAccounts();
      toast.success("Đã thêm Fanpage Facebook");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kết nối Facebook thất bại");
    } finally {
      setFbBusy(false);
    }
  }

  async function handleRemoveFacebookPage(pageId: string) {
    setFbBusy(true);
    try {
      await removeFacebookSocialPage(pageId);
      await refreshAccounts();
      toast.success("Đã gỡ Fanpage");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gỡ Fanpage thất bại");
    } finally {
      setFbBusy(false);
    }
  }

  async function handleDisconnectFacebook() {
    setFbBusy(true);
    try {
      await disconnectFacebookSocial();
      await refreshAccounts();
      toast.success("Đã ngắt kết nối Facebook");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Ngắt kết nối thất bại");
    } finally {
      setFbBusy(false);
    }
  }

  async function handleSubscribeWebhook() {
    if (webhookBusy) return;
    setWebhookBusy(true);
    try {
      const origin =
        baseOrigin.startsWith("https://") && !baseOrigin.includes("tauri.localhost")
          ? baseOrigin
          : "";
      const res = await subscribeFacebookWebhook(origin);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["studio-fb-webhook"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-auto-reply"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-social-comments"] }),
      ]);
      if (res.last_error) {
        toast.info(`Đã cập nhật Fanpage Webhook (${res.last_error})`);
      } else {
        toast.success("Đã kích hoạt Webhook bình luận Facebook");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kích hoạt Webhook thất bại");
    } finally {
      setWebhookBusy(false);
    }
  }

  async function handleSaveAutoReply() {
    if (replyBusy) return;
    const clampInt = (raw: string, fallback: number, min: number, max: number) => {
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.round(parsed))) : fallback;
    };
    const minSec = clampInt(minDelayMin, 5, 1, 60) * 60;
    const maxSec = Math.max(minSec, clampInt(maxDelayMin, 15, 1, 120) * 60);
    const hourly = clampInt(maxPerHour, 8, 1, 30);
    const days = clampInt(lookbackDays, 14, 1, 30);
    setReplyBusy(true);
    try {
      await updateAutoReplyConfig({
        mode: replyMode,
        min_delay_sec: minSec,
        max_delay_sec: maxSec,
        max_replies_per_hour: hourly,
        lookback_days: days,
        tone_instructions: toneInstructions.trim(),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["studio-auto-reply"] }),
        queryClient.invalidateQueries({ queryKey: ["studio-social-comments"] }),
      ]);
      toast.success("Đã lưu cấu hình phản hồi bình luận");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình thất bại");
    } finally {
      setReplyBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2 sm:px-5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 text-section font-semibold tracking-[-0.01em] text-foreground">
            {VI.socialTab}
          </h2>
          <AppBadge
            size="sm"
            variant={ytConnected ? "success" : "neutral"}
            label={ytConnected ? `YouTube: ${ytChannels.length} kênh` : "YouTube: Chưa nối"}
          />
          <AppBadge
            size="sm"
            variant={fbConnected ? "success" : "neutral"}
            label={fbConnected ? `Facebook: ${fbPages.length} Trang` : "Facebook: Chưa nối"}
          />
        </div>
        <div className="flex items-center gap-1.5">
          {(ytConnected || fbConnected) && onOpenAnalytics && (
            <AppButton
              size="sm"
              variant="outline"
              iconLeft={<BarChart3 className="size-3.5" />}
              onClick={onOpenAnalytics}
            >
              Phân tích
            </AppButton>
          )}
          <AppButton
            size="sm"
            variant="ghost"
            iconLeft={
              <RefreshCw
                className={accountsQuery.isFetching ? "size-3.5 animate-spin" : "size-3.5"}
              />
            }
            onClick={() => void refreshAccounts()}
          >
            {VI.refreshBtn}
          </AppButton>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
          <AppCard
            title="YouTube Data API v3"
            actions={
              ytConnected ? (
                <AppBadge size="sm" variant="success" label={`${ytChannels.length} kênh`} />
              ) : (
                <AppBadge size="sm" variant="neutral" label="Chưa kết nối" />
              )
            }
          >
            <div className="flex flex-col gap-3.5">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <AppInput
                  label="Client ID"
                  placeholder="123456-abc.apps.googleusercontent.com"
                  value={ytClientId}
                  onChange={setYtClientId}
                />
                <AppInput
                  type="password"
                  label="Client Secret"
                  placeholder={data?.youtube.has_client_secret ? MASKED_PLACEHOLDER : "GOCSPX-..."}
                  revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                  value={ytClientSecret}
                  onChange={setYtClientSecret}
                />
                <AppInput
                  type="password"
                  label="YouTube API Key (tùy chọn)"
                  placeholder={
                    data?.youtube.has_api_key ? MASKED_PLACEHOLDER : "AIza... (cho Radar)"
                  }
                  revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                  value={ytApiKey}
                  onChange={setYtApiKey}
                />
              </div>

              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1">
                  <AppInput
                    label="Redirect URI"
                    value={youtubeRedirectUri}
                    disabled
                    onChange={() => {}}
                  />
                </div>
                <AppButton
                  variant="outline"
                  iconLeft={
                    copiedRedirect ? <Check className="size-3.5" /> : <Copy className="size-3.5" />
                  }
                  onClick={() => {
                    void navigator.clipboard?.writeText(youtubeRedirectUri);
                    setCopiedRedirect(true);
                    window.setTimeout(() => setCopiedRedirect(false), 1500);
                  }}
                >
                  Sao chép
                </AppButton>
              </div>

              {ytChannels.length > 0 && (
                <div className="flex flex-col gap-1.5 rounded-[8px] border border-border bg-muted/30 p-2.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    Kênh YouTube đã nối
                  </span>
                  <div className="flex flex-col gap-1.5">
                    {ytChannels.map((ch) => (
                      <div
                        key={ch.id}
                        className="flex items-center justify-between gap-2 rounded-[6px] border border-border bg-card px-2.5 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-medium text-foreground">
                            {ch.title || ch.id}
                          </div>
                          <div className="truncate text-xs text-muted-foreground">{ch.id}</div>
                        </div>
                        <AppButton
                          size="sm"
                          variant="ghost"
                          disabled={ytBusy}
                          aria-label={`Gỡ ${ch.title || ch.id}`}
                          iconLeft={<Trash2 className="size-3.5 text-destructive" />}
                          onClick={() => void handleRemoveYoutubeChannel(ch.id)}
                        >
                          Gỡ
                        </AppButton>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <AppButton
                  variant="outline"
                  loading={ytBusy}
                  iconLeft={<Save className="size-3.5" />}
                  onClick={() => void handleSaveYoutubeConfig()}
                >
                  {VI.saveSettingsBtn}
                </AppButton>
                <AppButton
                  variant="primary"
                  loading={ytBusy}
                  iconLeft={<Plus className="size-3.5" />}
                  onClick={() => void handleStartYoutubeOAuth()}
                >
                  Thêm kênh YouTube
                </AppButton>
                {ytConnected && (
                  <AppButton
                    variant="danger"
                    loading={ytBusy}
                    iconLeft={<Unplug className="size-3.5" />}
                    onClick={() => void handleDisconnectYoutube()}
                  >
                    {VI.remoteDisconnectBtn}
                  </AppButton>
                )}
              </div>

              {ytPending && (
                <div className="flex flex-col gap-2 border-t border-border pt-3 sm:flex-row sm:items-end">
                  <div className="min-w-0 flex-1">
                    <AppInput
                      label="URL callback dự phòng"
                      placeholder="Dán URL nếu trình duyệt không tự quay về"
                      value={ytCallbackUrl}
                      onChange={setYtCallbackUrl}
                    />
                  </div>
                  <AppButton
                    variant="secondary"
                    loading={ytBusy}
                    onClick={() => void handleExchangeCallback()}
                  >
                    Xác nhận
                  </AppButton>
                </div>
              )}

              <p className="m-0 text-xs text-muted-foreground">
                App chưa qua Google Audit chỉ tải lên ở chế độ riêng tư trước khi mở công khai
              </p>
            </div>
          </AppCard>

          <AppCard
            title="Facebook Fanpage (Graph v26.0)"
            actions={
              fbConnected ? (
                <AppBadge
                  size="sm"
                  variant="success"
                  label={`${data?.facebook.pages.length ?? 0} Fanpage`}
                />
              ) : (
                <AppBadge size="sm" variant="neutral" label="Chưa kết nối" />
              )
            }
          >
            <div className="flex flex-col gap-3.5">
              <AppInput
                type="password"
                label="Access Token"
                placeholder={
                  fbConnected
                    ? "Đã lưu token Fanpage (dán mới để cập nhật)"
                    : "Dán User / System / Page Access Token"
                }
                revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                value={fbToken}
                onChange={setFbToken}
              />

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <AppInput
                  label="App ID (tùy chọn)"
                  placeholder="Đổi sang Page Token vĩnh viễn"
                  value={fbAppId}
                  onChange={setFbAppId}
                />
                <AppInput
                  type="password"
                  label="App Secret (tùy chọn)"
                  placeholder={data?.facebook.has_app_secret ? MASKED_PLACEHOLDER : "Tùy chọn"}
                  revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                  value={fbAppSecret}
                  onChange={setFbAppSecret}
                />
              </div>

              {fbPages.length > 0 && (
                <div className="flex flex-col gap-1.5 rounded-[8px] border border-border bg-muted/30 p-2.5">
                  <span className="text-xs font-medium text-muted-foreground">Fanpage đã nối</span>
                  <div className="flex flex-col gap-1.5">
                    {fbPages.map((page) => (
                      <div
                        key={page.id}
                        className="flex items-center justify-between gap-2 rounded-[6px] border border-border bg-card px-2.5 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-medium text-foreground">
                            {page.name || page.id}
                          </div>
                          <div className="truncate text-xs text-muted-foreground">{page.id}</div>
                        </div>
                        <AppButton
                          size="sm"
                          variant="ghost"
                          disabled={fbBusy}
                          aria-label={`Gỡ ${page.name || page.id}`}
                          iconLeft={<Trash2 className="size-3.5 text-destructive" />}
                          onClick={() => void handleRemoveFacebookPage(page.id)}
                        >
                          Gỡ
                        </AppButton>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <AppButton
                  variant="primary"
                  loading={fbBusy}
                  iconLeft={<KeyRound className="size-3.5" />}
                  onClick={() => void handleConnectFacebook()}
                >
                  Thêm Fanpage
                </AppButton>
                {fbConnected && (
                  <AppButton
                    variant="danger"
                    loading={fbBusy}
                    iconLeft={<Unplug className="size-3.5" />}
                    onClick={() => void handleDisconnectFacebook()}
                  >
                    {VI.remoteDisconnectBtn}
                  </AppButton>
                )}
              </div>

              <p className="m-0 text-xs text-muted-foreground">
                Cần quyền pages_show_list, pages_read_engagement, read_insights,
                pages_read_user_content, pages_manage_posts, pages_manage_engagement và
                pages_manage_metadata trên Fanpage
              </p>

              {fbConnected && (
                <div className="flex flex-col gap-2.5 rounded-[8px] border border-border bg-muted/30 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        Webhook bình luận
                      </span>
                      <AppBadge
                        size="sm"
                        variant={fbWebhookQuery.data?.active ? "success" : "warning"}
                        label={fbWebhookQuery.data?.active ? "Đã kích hoạt" : "Chưa kích hoạt"}
                      />
                    </div>
                    <AppButton
                      size="sm"
                      variant="outline"
                      loading={webhookBusy}
                      iconLeft={<RefreshCw className="size-3.5" />}
                      onClick={() => void handleSubscribeWebhook()}
                    >
                      Kích hoạt Webhook
                    </AppButton>
                  </div>

                  <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="min-w-0 flex-1">
                      <AppInput
                        label="Callback URL"
                        readOnly
                        value={
                          fbWebhookQuery.data?.callback_url ||
                          `${baseOrigin}/api/studio/social/facebook/webhook`
                        }
                      />
                    </div>
                    <AppButton
                      size="md"
                      variant="outline"
                      aria-label="Sao chép Callback URL"
                      iconLeft={
                        copiedWebhookUrl ? (
                          <Check className="size-3.5 text-success-fg" />
                        ) : (
                          <Copy className="size-3.5" />
                        )
                      }
                      onClick={() => {
                        const targetUrl =
                          fbWebhookQuery.data?.callback_url ||
                          `${baseOrigin}/api/studio/social/facebook/webhook`;
                        void navigator.clipboard?.writeText(targetUrl);
                        setCopiedWebhookUrl(true);
                        window.setTimeout(() => setCopiedWebhookUrl(false), 1500);
                      }}
                    >
                      {copiedWebhookUrl ? "Đã chép" : "Sao chép"}
                    </AppButton>
                  </div>

                  <AppInput
                    type="password"
                    label="Verify Token"
                    readOnly
                    revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                    value={fbWebhookQuery.data?.verify_token ?? ""}
                  />

                  {fbWebhookQuery.data?.last_error && (
                    <p className="m-0 text-xs text-warning-fg">{fbWebhookQuery.data.last_error}</p>
                  )}
                  {(fbWebhookQuery.data?.events_received ?? 0) > 0 && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      Đã nhận {fbWebhookQuery.data?.events_received} sự kiện Webhook
                    </span>
                  )}
                </div>
              )}
            </div>
          </AppCard>
        </div>

        <div className="mt-4">
          <AppCard
            title="Tự động trả lời bình luận"
            actions={
              <AppBadge
                size="sm"
                variant={
                  replyMode === "full_auto"
                    ? "success"
                    : replyMode === "semi_auto"
                      ? "warning"
                      : "neutral"
                }
                label={
                  replyMode === "full_auto"
                    ? "Tự động"
                    : replyMode === "semi_auto"
                      ? "Bán tự động"
                      : "Đang tắt"
                }
              />
            }
          >
            <div className="flex flex-col gap-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <AppTabs<AutoReplyMode>
                  size="sm"
                  aria-label="Chế độ tự động trả lời"
                  value={replyMode}
                  onChange={setReplyMode}
                  items={[
                    { key: "off", label: "Tắt" },
                    { key: "semi_auto", label: "Bán tự động" },
                    { key: "full_auto", label: "Tự động" },
                  ]}
                />
                {autoReplyQuery.data && (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    Đã gửi giờ qua: {autoReplyQuery.data.replied_last_hour} · Chờ duyệt:{" "}
                    {autoReplyQuery.data.counts.draft_ready ?? 0}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <AppInput
                  type="number"
                  min={1}
                  max={60}
                  label="Trễ tối thiểu (phút)"
                  value={minDelayMin}
                  onChange={setMinDelayMin}
                />
                <AppInput
                  type="number"
                  min={1}
                  max={120}
                  label="Trễ tối đa (phút)"
                  value={maxDelayMin}
                  onChange={setMaxDelayMin}
                />
                <AppInput
                  type="number"
                  min={1}
                  max={30}
                  label="Tối đa mỗi giờ"
                  value={maxPerHour}
                  onChange={setMaxPerHour}
                />
                <AppInput
                  type="number"
                  min={1}
                  max={30}
                  label="Quét video (ngày)"
                  value={lookbackDays}
                  onChange={setLookbackDays}
                />
              </div>

              <AppTextarea
                label="Hướng dẫn giọng điệu"
                rows={2}
                value={toneInstructions}
                onChange={setToneInstructions}
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="m-0 text-xs text-muted-foreground">
                  Hệ thống bỏ qua liên kết spam và nội dung nhạy cảm để bạn duyệt thủ công
                </p>
                <AppButton
                  variant="primary"
                  loading={replyBusy}
                  iconLeft={<Save className="size-3.5" />}
                  onClick={() => void handleSaveAutoReply()}
                >
                  Lưu phản hồi
                </AppButton>
              </div>
            </div>
          </AppCard>
        </div>
      </div>
    </div>
  );
}

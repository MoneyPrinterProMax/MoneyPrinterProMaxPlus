import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  Save,
  Unplug,
} from "lucide-react";
import { useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  connectFacebookSocial,
  disconnectFacebookSocial,
  disconnectYoutubeSocial,
  exchangeYoutubeSocialCallback,
  fetchSocialAccounts,
  patchFacebookSocialDefaults,
  saveYoutubeSocialConfig,
  startYoutubeSocialOAuth,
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

export function SocialAccountsForm({
  serverId,
  backendInfo,
  onOpenAnalytics,
}: SocialAccountsFormProps) {
  const queryClient = useQueryClient();
  const [ytPending, setYtPending] = useState(false);

  const accountsQuery = useQuery({
    queryKey: ["social-accounts", serverId],
    queryFn: fetchSocialAccounts,
    refetchInterval: ytPending ? 2_000 : false,
  });

  const data = accountsQuery.data;

  const [ytClientId, setYtClientId] = useState("");
  const [ytClientSecret, setYtClientSecret] = useState("");
  const [ytPrivacy, setYtPrivacy] = useState("private");
  const [ytMadeForKids, setYtMadeForKids] = useState(false);
  const [ytCallbackUrl, setYtCallbackUrl] = useState("");
  const [ytBusy, setYtBusy] = useState(false);
  const [copiedRedirect, setCopiedRedirect] = useState(false);

  const [fbToken, setFbToken] = useState("");
  const [fbAppId, setFbAppId] = useState("");
  const [fbAppSecret, setFbAppSecret] = useState("");
  const [fbPageId, setFbPageId] = useState("");
  const [fbMode, setFbMode] = useState("auto");
  const [fbBusy, setFbBusy] = useState(false);

  useEffect(() => {
    if (!data) return;
    setYtClientId(data.youtube.client_id);
    setYtPrivacy(data.youtube.default_privacy);
    setYtMadeForKids(data.youtube.made_for_kids);
    if (data.youtube.connected) {
      setYtPending(false);
      setYtCallbackUrl("");
    }
    setFbAppId(data.facebook.app_id);
    setFbPageId(data.facebook.default_page_id);
    setFbMode(data.facebook.default_mode);
  }, [data]);

  const baseOrigin =
    (backendInfo?.baseUrl ? backendInfo.baseUrl.replace(/\/+$/, "") : "") ||
    (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:23262");
  const youtubeRedirectUri = `${baseOrigin}/api/studio/social/youtube/oauth/callback`;

  async function refreshAccounts() {
    await queryClient.invalidateQueries({ queryKey: ["social-accounts", serverId] });
  }

  async function saveYoutubeConfigInternal(): Promise<boolean> {
    if (!ytClientId.trim()) {
      toast.error("Vui lòng nhập Client ID");
      return false;
    }
    if (!ytClientSecret.trim() && !data?.youtube.has_client_secret) {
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
      default_privacy: ytPrivacy,
      made_for_kids: ytMadeForKids,
    });
    setYtClientSecret("");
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
      const ok = await saveYoutubeConfigInternal();
      if (!ok) return;
      const started = await startYoutubeSocialOAuth(youtubeRedirectUri);
      setYtPending(true);
      await openExternalUrl(started.authorize_url);
      toast.info("Hoàn tất cấp quyền trên trình duyệt để nối kênh YouTube");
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
      toast.success("Đã kết nối kênh YouTube");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Mã callback không hợp lệ");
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
        default_page_id: fbPageId,
        default_mode: fbMode,
      });
      setFbToken("");
      setFbAppSecret("");
      await refreshAccounts();
      toast.success("Đã kết nối Fanpage Facebook");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kết nối Facebook thất bại");
    } finally {
      setFbBusy(false);
    }
  }

  async function handleSaveFacebookDefaults(nextPageId: string, nextMode: string) {
    setFbBusy(true);
    try {
      await patchFacebookSocialDefaults({
        default_page_id: nextPageId,
        default_mode: nextMode,
      });
      await refreshAccounts();
      toast.success("Đã cập nhật tùy chọn Fanpage");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu tùy chọn Facebook thất bại");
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

  const ytConnected = Boolean(data?.youtube.connected);
  const fbConnected = Boolean(data?.facebook.connected);
  const fbPageOptions = (data?.facebook.pages ?? []).map((page) => ({
    label: page.name,
    value: page.id,
  }));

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
            label={
              ytConnected
                ? `YouTube: ${data?.youtube.channel_title || "Đã nối"}`
                : "YouTube: Chưa nối"
            }
          />
          <AppBadge
            size="sm"
            variant={fbConnected ? "success" : "neutral"}
            label={
              fbConnected
                ? `Facebook: ${data?.facebook.pages.length ?? 0} Trang`
                : "Facebook: Chưa nối"
            }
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
                <AppBadge
                  size="sm"
                  variant="success"
                  label={data?.youtube.channel_title || "Đã kết nối"}
                />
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

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:items-end">
                <AppDropdown
                  label={VI.youtubePrivacyLabel}
                  searchable={false}
                  options={PRIVACY_OPTIONS}
                  value={ytPrivacy}
                  onChange={(next) => setYtPrivacy(next ?? "private")}
                />
                <div className="flex h-9 items-center justify-between rounded-[8px] border border-input bg-input-bg px-3">
                  <span className="text-[13px] font-medium text-foreground">Nội dung trẻ em</span>
                  <AppToggle
                    aria-label="Nội dung trẻ em"
                    checked={ytMadeForKids}
                    onChange={setYtMadeForKids}
                  />
                </div>
              </div>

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
                  iconLeft={<ExternalLink className="size-3.5" />}
                  onClick={() => void handleStartYoutubeOAuth()}
                >
                  {ytConnected ? "Kết nối lại YouTube" : "Kết nối YouTube"}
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

              {fbConnected && (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <AppDropdown
                    label={VI.facebookPageLabel}
                    searchable={false}
                    options={fbPageOptions}
                    value={fbPageId}
                    onChange={(next) => {
                      const chosen = next ?? "";
                      setFbPageId(chosen);
                      if (chosen) void handleSaveFacebookDefaults(chosen, fbMode);
                    }}
                  />
                  <AppDropdown
                    label={VI.facebookModeLabel}
                    searchable={false}
                    options={FACEBOOK_MODE_OPTIONS}
                    value={fbMode}
                    onChange={(next) => {
                      const chosen = next ?? "auto";
                      setFbMode(chosen);
                      void handleSaveFacebookDefaults(fbPageId, chosen);
                    }}
                  />
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <AppButton
                  variant="primary"
                  loading={fbBusy}
                  iconLeft={<KeyRound className="size-3.5" />}
                  onClick={() => void handleConnectFacebook()}
                >
                  Lưu và lấy Fanpage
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
                Cần quyền pages_show_list, pages_read_engagement và pages_manage_posts trên Fanpage
              </p>
            </div>
          </AppCard>
        </div>
      </div>
    </div>
  );
}

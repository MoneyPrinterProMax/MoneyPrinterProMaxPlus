import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, BellOff, Send, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  deleteWebPushDevice,
  fetchNotificationsConfig,
  patchNotificationPreferences,
  sendTestWebPush,
} from "../../shared/api";
import { invokeTauri, isTauriRuntime } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import {
  getPushSupportState,
  type PushSupportState,
  subscribeCurrentBrowserToPush,
  unsubscribeCurrentBrowserFromPush,
} from "../../shared/webPush";

interface PushNotificationsFormProps {
  serverKey?: string;
}

const DEFAULT_SUPPORT: PushSupportState = {
  supported: false,
  permission: "unsupported",
  subscribed: false,
  endpoint: "",
  isIosNonStandalone: false,
};

export function PushNotificationsForm({ serverKey = "local" }: PushNotificationsFormProps) {
  const isDesktop = isTauriRuntime();
  const queryClient = useQueryClient();
  const [support, setSupport] = useState<PushSupportState>(DEFAULT_SUPPORT);
  const [desktopEnabled, setDesktopEnabled] = useState(true);
  const [desktopReady, setDesktopReady] = useState(false);
  const [busySub, setBusySub] = useState(false);
  const [busyTest, setBusyTest] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [savingCat, setSavingCat] = useState<string | null>(null);

  const configQuery = useQuery({
    queryKey: ["studio-notifications-config", serverKey],
    queryFn: fetchNotificationsConfig,
  });

  const refreshSupport = useCallback(async () => {
    if (isDesktop) {
      try {
        const res = await invokeTauri<{ enabled: boolean }>("get_desktop_notification_state");
        setDesktopEnabled(Boolean(res?.enabled));
      } catch {
        setDesktopEnabled(true);
      } finally {
        setDesktopReady(true);
      }
      return;
    }
    setSupport(await getPushSupportState());
  }, [isDesktop]);

  useEffect(() => {
    void refreshSupport();
  }, [refreshSupport]);

  const categories = configQuery.data?.categories ?? [];
  const preferences = configQuery.data?.preferences ?? {};
  const subCount = configQuery.data?.subscription_count ?? 0;
  const devices = configQuery.data?.devices ?? [];

  async function handleEnablePush() {
    if (isDesktop) {
      setBusySub(true);
      try {
        const res = await invokeTauri<{ enabled: boolean }>("set_desktop_notifications_enabled", {
          enabled: true,
        });
        setDesktopEnabled(Boolean(res?.enabled ?? true));
        toast.success("Đã bật thông báo Windows trên ứng dụng");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Không thể bật thông báo ứng dụng");
      } finally {
        setBusySub(false);
      }
      return;
    }
    const vapidKey = configQuery.data?.vapid_public_key ?? "";
    setBusySub(true);
    try {
      await subscribeCurrentBrowserToPush(vapidKey);
      await Promise.all([refreshSupport(), configQuery.refetch()]);
      toast.success("Đã bật thông báo đẩy trên thiết bị này");
    } catch (err) {
      await refreshSupport();
      toast.error(err instanceof Error ? err.message : "Không thể bật thông báo đẩy");
    } finally {
      setBusySub(false);
    }
  }

  async function handleDisablePush() {
    if (isDesktop) {
      setBusySub(true);
      try {
        const res = await invokeTauri<{ enabled: boolean }>("set_desktop_notifications_enabled", {
          enabled: false,
        });
        setDesktopEnabled(Boolean(res?.enabled ?? false));
        toast.success("Đã tắt thông báo Windows trên ứng dụng");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Không thể tắt thông báo ứng dụng");
      } finally {
        setBusySub(false);
      }
      return;
    }
    setBusySub(true);
    try {
      await unsubscribeCurrentBrowserFromPush();
      await Promise.all([refreshSupport(), configQuery.refetch()]);
      toast.success("Đã tắt thông báo trên thiết bị này");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tắt thông báo");
    } finally {
      setBusySub(false);
    }
  }

  async function handleSendTest() {
    setBusyTest(true);
    try {
      if (isDesktop) {
        const res = await sendTestWebPush("", "desktop").catch(() => ({
          sent: 0,
          failed: 0,
          pruned: 0,
        }));
        const shown =
          res.sent > 0
            ? true
            : await invokeTauri<boolean>("dispatch_desktop_notification", {
                title: "MPPMP",
                body: "Thông báo hệ thống Windows đã hoạt động",
                tag: `local-test-${Date.now()}`,
                force: true,
              }).catch(() => false);
        if (shown) {
          toast.success("Đã gửi thông báo thử lên hệ thống Windows");
        } else {
          toast.error("Không hiển thị được thông báo Windows trên máy này");
        }
        return;
      }
      const res = await sendTestWebPush(support.endpoint, "web");
      if (res.sent > 0) {
        toast.success(`Đã gửi thử tới ${res.sent} thiết bị`);
      } else {
        toast.error("Chưa có thiết bị nào nhận được thông báo thử");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gửi thông báo thử thất bại");
    } finally {
      setBusyTest(false);
    }
  }

  async function handleRemoveDevice(subId: string) {
    setRemovingId(subId);
    try {
      await deleteWebPushDevice(subId);
      await configQuery.refetch();
      if (!isDesktop) {
        await refreshSupport();
      }
      toast.success("Đã gỡ thiết bị thông báo Web");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể gỡ thiết bị thông báo Web");
    } finally {
      setRemovingId(null);
    }
  }

  async function handleToggleCategory(categoryId: string, enabled: boolean) {
    setSavingCat(categoryId);
    const prev = configQuery.data;
    if (prev) {
      queryClient.setQueryData(["studio-notifications-config", serverKey], {
        ...prev,
        preferences: { ...prev.preferences, [categoryId]: enabled },
      });
    }
    try {
      const res = await patchNotificationPreferences({ [categoryId]: enabled });
      if (prev) {
        queryClient.setQueryData(["studio-notifications-config", serverKey], {
          ...prev,
          preferences: res.preferences,
        });
      }
    } catch (err) {
      if (prev) {
        queryClient.setQueryData(["studio-notifications-config", serverKey], prev);
      }
      toast.error(err instanceof Error ? err.message : "Không thể lưu cài đặt thông báo");
    } finally {
      setSavingCat(null);
    }
  }

  const badgeLabel = isDesktop
    ? desktopReady
      ? desktopEnabled
        ? "Đã bật"
        : "Đã tắt"
      : "Đang kiểm tra"
    : !support.supported
      ? "Không hỗ trợ"
      : support.subscribed
        ? "Đã bật"
        : support.permission === "denied"
          ? "Bị chặn"
          : "Chưa bật";
  const badgeVariant = isDesktop
    ? desktopEnabled
      ? "success"
      : "neutral"
    : support.subscribed
      ? "success"
      : support.permission === "denied"
        ? "danger"
        : "neutral";

  return (
    <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-3.5 sm:p-4">
      <AppCard
        title={isDesktop ? "Thông báo ứng dụng" : "Thông báo trên thiết bị"}
        actions={<AppBadge size="sm" variant={badgeVariant} label={badgeLabel} />}
      >
        <div className="flex flex-col gap-3">
          {!isDesktop && support.isIosNonStandalone && (
            <p className="m-0 text-xs text-muted-foreground">
              Cài ra màn hình chính để nhận thông báo trên iOS
            </p>
          )}
          {!isDesktop && support.permission === "denied" && (
            <p className="m-0 text-xs text-destructive-fg">
              Trình duyệt đang chặn quyền thông báo cho trang này
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {(isDesktop
              ? !desktopEnabled
              : support.supported && !support.subscribed && support.permission !== "denied") && (
              <AppButton
                size="sm"
                variant="primary"
                loading={busySub}
                disabled={!isDesktop && !configQuery.data?.vapid_public_key}
                iconLeft={<Bell className="size-3.5" />}
                onClick={() => void handleEnablePush()}
              >
                Bật thông báo
              </AppButton>
            )}
            {(isDesktop ? desktopEnabled : support.subscribed) && (
              <AppButton
                size="sm"
                variant="outline"
                loading={busySub}
                iconLeft={<BellOff className="size-3.5" />}
                onClick={() => void handleDisablePush()}
              >
                {isDesktop ? "Tắt thông báo" : "Tắt thiết bị này"}
              </AppButton>
            )}
            <AppButton
              size="sm"
              variant="secondary"
              loading={busyTest}
              disabled={isDesktop ? !desktopEnabled : subCount === 0}
              iconLeft={<Send className="size-3.5" />}
              onClick={() => void handleSendTest()}
            >
              Gửi thử
            </AppButton>
            <span className="text-xs text-muted-foreground tabular-nums">
              {isDesktop
                ? subCount > 0
                  ? `Windows App · ${subCount} web`
                  : "Thông báo hệ thống Windows"
                : `${subCount} thiết bị`}
            </span>
          </div>
          {isDesktop && devices.length > 0 && (
            <div className="divide-y divide-border overflow-hidden rounded-[8px] border border-border">
              {devices.map((dev) => (
                <div
                  key={dev.id}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <span className="font-medium text-foreground">{dev.label}</span>
                  <AppButton
                    size="sm"
                    variant="ghost"
                    loading={removingId === dev.id}
                    disabled={removingId !== null}
                    iconLeft={<Trash2 className="size-3.5 text-destructive-fg" />}
                    onClick={() => void handleRemoveDevice(dev.id)}
                  >
                    Gỡ
                  </AppButton>
                </div>
              ))}
            </div>
          )}
        </div>
      </AppCard>

      <AppCard title="Tác vụ nhận thông báo" noPadding>
        {categories.length === 0 ? (
          <p className="m-0 px-3.5 py-4 text-xs text-muted-foreground">Đang tải cấu hình...</p>
        ) : (
          <div className="divide-y divide-border">
            {categories.map((cat) => {
              const checked = preferences[cat.id] ?? true;
              return (
                <div
                  key={cat.id}
                  className="flex items-center justify-between gap-3 px-3.5 py-3 text-xs"
                >
                  <span className="font-medium text-foreground">{cat.label}</span>
                  <AppToggle
                    aria-label={cat.label}
                    checked={checked}
                    disabled={savingCat === cat.id}
                    onChange={(next) => void handleToggleCategory(cat.id, next)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </AppCard>
    </div>
  );
}

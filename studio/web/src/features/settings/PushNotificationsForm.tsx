import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, BellOff, Send } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  fetchNotificationsConfig,
  patchNotificationPreferences,
  sendTestWebPush,
} from "../../shared/api";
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
  const queryClient = useQueryClient();
  const [support, setSupport] = useState<PushSupportState>(DEFAULT_SUPPORT);
  const [busySub, setBusySub] = useState(false);
  const [busyTest, setBusyTest] = useState(false);
  const [savingCat, setSavingCat] = useState<string | null>(null);

  const configQuery = useQuery({
    queryKey: ["studio-notifications-config", serverKey],
    queryFn: fetchNotificationsConfig,
  });

  const refreshSupport = useCallback(async () => {
    setSupport(await getPushSupportState());
  }, []);

  useEffect(() => {
    void refreshSupport();
  }, [refreshSupport]);

  const categories = configQuery.data?.categories ?? [];
  const preferences = configQuery.data?.preferences ?? {};
  const subCount = configQuery.data?.subscription_count ?? 0;

  async function handleEnablePush() {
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
      const res = await sendTestWebPush(support.endpoint);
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

  const badgeLabel = !support.supported
    ? "Không hỗ trợ"
    : support.subscribed
      ? "Đã bật"
      : support.permission === "denied"
        ? "Bị chặn"
        : "Chưa bật";
  const badgeVariant = support.subscribed
    ? "success"
    : support.permission === "denied"
      ? "danger"
      : "neutral";

  return (
    <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-3.5 sm:p-4">
      <AppCard
        title="Thông báo trên thiết bị"
        actions={<AppBadge size="sm" variant={badgeVariant} label={badgeLabel} />}
      >
        <div className="flex flex-col gap-3">
          {support.isIosNonStandalone && (
            <p className="m-0 text-xs text-muted-foreground">
              Cài ra màn hình chính để nhận thông báo trên iOS
            </p>
          )}
          {support.permission === "denied" && (
            <p className="m-0 text-xs text-destructive-fg">
              Trình duyệt đang chặn quyền thông báo cho trang này
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {support.supported && !support.subscribed && support.permission !== "denied" && (
              <AppButton
                size="sm"
                variant="primary"
                loading={busySub}
                disabled={!configQuery.data?.vapid_public_key}
                iconLeft={<Bell className="size-3.5" />}
                onClick={() => void handleEnablePush()}
              >
                Bật thông báo
              </AppButton>
            )}
            {support.subscribed && (
              <AppButton
                size="sm"
                variant="outline"
                loading={busySub}
                iconLeft={<BellOff className="size-3.5" />}
                onClick={() => void handleDisablePush()}
              >
                Tắt thiết bị này
              </AppButton>
            )}
            <AppButton
              size="sm"
              variant="secondary"
              loading={busyTest}
              disabled={subCount === 0}
              iconLeft={<Send className="size-3.5" />}
              onClick={() => void handleSendTest()}
            >
              Gửi thử
            </AppButton>
            <span className="text-xs text-muted-foreground tabular-nums">{subCount} thiết bị</span>
          </div>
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

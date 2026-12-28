import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../../../shared/api";
import { PushNotificationsForm } from "../PushNotificationsForm";

const SAMPLE_CONFIG: api.NotificationsConfigResponse = {
  vapid_public_key:
    "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
  preferences: {
    timeline_render: true,
    flow_scene_generate: true,
    social_publish: true,
    flow_storyboard_tts: true,
    mcp_video_task: true,
  },
  categories: [
    { id: "timeline_render", label: "Xuất video hoàn chỉnh" },
    { id: "flow_scene_generate", label: "Sinh video cảnh AI" },
    { id: "social_publish", label: "Đăng & hẹn giờ kênh" },
    { id: "flow_storyboard_tts", label: "Đồng bộ & lồng tiếng" },
    { id: "mcp_video_task", label: "Tác vụ dựng từ Agent" },
  ],
  subscription_count: 0,
};

describe("PushNotificationsForm", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requests notification permission, subscribes, and toggles action categories", async () => {
    const requestPermission = vi.fn().mockResolvedValue("granted");
    const fakeKeyBytes = (fill: number) => new Uint8Array(fill).buffer;
    const fakeSub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/mock-device",
      getKey: (name: "p256dh" | "auth") =>
        name === "p256dh" ? fakeKeyBytes(65) : fakeKeyBytes(16),
      unsubscribe: vi.fn().mockResolvedValue(true),
    };
    const pushManager = {
      getSubscription: vi.fn().mockResolvedValue(null),
      subscribe: vi.fn().mockResolvedValue(fakeSub),
    };
    const fakeReg = { pushManager };

    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: { permission: "default", requestPermission },
    });
    Object.defineProperty(window, "PushManager", {
      configurable: true,
      value: function PushManager() {},
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: vi.fn().mockResolvedValue(fakeReg),
        register: vi.fn().mockResolvedValue(fakeReg),
        ready: Promise.resolve(fakeReg),
      },
    });

    vi.spyOn(api, "fetchNotificationsConfig").mockResolvedValue(SAMPLE_CONFIG);
    const subSpy = vi.spyOn(api, "subscribeWebPush").mockResolvedValue({
      subscription: { id: "psub_1", endpoint: fakeSub.endpoint },
      subscription_count: 1,
    });
    const prefSpy = vi.spyOn(api, "patchNotificationPreferences").mockResolvedValue({
      preferences: { ...SAMPLE_CONFIG.preferences, timeline_render: false },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <PushNotificationsForm serverKey="local" />
      </QueryClientProvider>,
    );

    const enableBtn = await screen.findByRole("button", { name: "Bật thông báo" });
    await waitFor(() => expect(enableBtn).not.toBeDisabled());
    fireEvent.click(enableBtn);

    await waitFor(() => {
      expect(requestPermission).toHaveBeenCalledTimes(1);
      expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: fakeSub.endpoint,
          keys: expect.objectContaining({
            p256dh: expect.any(String),
            auth: expect.any(String),
          }),
        }),
      );
    });

    const renderToggle = await screen.findByRole("switch", { name: "Xuất video hoàn chỉnh" });
    fireEvent.click(renderToggle);
    await waitFor(() => {
      expect(prefSpy).toHaveBeenCalledWith({ timeline_render: false });
    });
  });

  it("uses native Windows desktop notifications in Tauri runtime and lets user remove web subscriptions", async () => {
    vi.spyOn(api, "fetchNotificationsConfig").mockResolvedValue({
      ...SAMPLE_CONFIG,
      subscription_count: 1,
      devices: [{ id: "psub_edge", label: "Windows · Edge", updated_at: 1766360000 }],
    });
    const testSpy = vi.spyOn(api, "sendTestWebPush").mockResolvedValue({
      sent: 0,
      failed: 0,
      pruned: 0,
    });
    const delSpy = vi
      .spyOn(api, "deleteWebPushDevice")
      .mockResolvedValue({ deleted: true, subscription_count: 0 });
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_desktop_notification_state") return { enabled: true };
      if (cmd === "set_desktop_notifications_enabled") {
        return { enabled: Boolean(args?.enabled) };
      }
      if (cmd === "dispatch_desktop_notification") return true;
      return null;
    });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: { invoke },
    });

    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <PushNotificationsForm serverKey="local" />
        </QueryClientProvider>,
      );

      expect(await screen.findByText("Thông báo ứng dụng")).toBeInTheDocument();
      expect(await screen.findByText("Windows · Edge")).toBeInTheDocument();

      const testBtn = await screen.findByRole("button", { name: "Gửi thử" });
      await waitFor(() => expect(testBtn).not.toBeDisabled());
      fireEvent.click(testBtn);

      await waitFor(() => {
        expect(testSpy).toHaveBeenCalledWith("", "desktop");
        expect(invoke).toHaveBeenCalledWith(
          "dispatch_desktop_notification",
          expect.objectContaining({ title: "MPPMP", force: true }),
        );
      });

      const removeBtn = await screen.findByRole("button", { name: "Gỡ" });
      fireEvent.click(removeBtn);
      await waitFor(() => expect(delSpy).toHaveBeenCalledWith("psub_edge"));

      const offBtn = await screen.findByRole("button", { name: "Tắt thông báo" });
      fireEvent.click(offBtn);
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("set_desktop_notifications_enabled", {
          enabled: false,
        });
      });
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    }
  });
});

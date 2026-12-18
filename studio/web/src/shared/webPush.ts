import { subscribeWebPush, unsubscribeWebPush } from "./api";

export interface PushSupportState {
  supported: boolean;
  permission: NotificationPermission | "unsupported";
  subscribed: boolean;
  endpoint: string;
  isIosNonStandalone: boolean;
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const output = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; i += 1) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return window.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function detectIosNonStandalone(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isIos = /iPad|iPhone|iPod/i.test(ua);
  const nav = navigator as Navigator & { standalone?: boolean };
  const isStandalone =
    Boolean(nav.standalone) ||
    (typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches);
  return isIos && !isStandalone;
}

export async function getPushSupportState(): Promise<PushSupportState> {
  const isIosNonStandalone = detectIosNonStandalone();
  if (
    typeof window === "undefined" ||
    !("Notification" in window) ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window)
  ) {
    return {
      supported: false,
      permission: "unsupported",
      subscribed: false,
      endpoint: "",
      isIosNonStandalone,
    };
  }
  const permission = Notification.permission;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    return {
      supported: true,
      permission,
      subscribed: Boolean(sub),
      endpoint: sub?.endpoint ?? "",
      isIosNonStandalone,
    };
  } catch {
    return {
      supported: true,
      permission,
      subscribed: false,
      endpoint: "",
      isIosNonStandalone,
    };
  }
}

export async function subscribeCurrentBrowserToPush(
  vapidPublicKey: string,
): Promise<{ endpoint: string; subscriptionCount: number }> {
  if (
    typeof window === "undefined" ||
    !("Notification" in window) ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window)
  ) {
    throw new Error("Trình duyệt này chưa hỗ trợ thông báo đẩy");
  }
  if (!vapidPublicKey.trim()) {
    throw new Error("Máy chủ chưa sẵn sàng khóa Web Push");
  }

  let permission = Notification.permission;
  if (permission === "default") {
    permission = await Notification.requestPermission();
  }
  if (permission !== "granted") {
    throw new Error("Bạn chưa cấp quyền thông báo cho trang này");
  }

  let reg = await navigator.serviceWorker.getRegistration();
  if (!reg) {
    reg = await navigator.serviceWorker.register("/sw.js");
  }
  const readyReg = await navigator.serviceWorker.ready;
  const targetReg = readyReg || reg;

  let sub = await targetReg.pushManager.getSubscription();
  if (!sub) {
    sub = await targetReg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  }
  const p256dh = arrayBufferToBase64Url(sub.getKey("p256dh"));
  const auth = arrayBufferToBase64Url(sub.getKey("auth"));
  if (!p256dh || !auth) {
    throw new Error("Không đọc được khóa đăng ký thông báo đẩy");
  }

  const res = await subscribeWebPush({
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
    user_agent: navigator.userAgent.slice(0, 240),
  });
  return { endpoint: sub.endpoint, subscriptionCount: res.subscription_count };
}

export async function unsubscribeCurrentBrowserFromPush(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (!sub) return;
  const endpoint = sub.endpoint;
  await sub.unsubscribe().catch(() => undefined);
  await unsubscribeWebPush(endpoint).catch(() => undefined);
}

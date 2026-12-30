'use client';

const NOTIFICATIONS_ENABLED_KEY = 'lumimuse_proactive_notifications_enabled';

export type NotificationPermissionState = 'default' | 'granted' | 'denied' | 'unsupported';

export interface NotificationStatus {
  supported: boolean;
  permission: NotificationPermissionState;
  enabled: boolean;
  pushSupported: boolean;
  pushSubscribed: boolean;
  pushConfigured: boolean;
}

export function isNotificationApiSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function isPushApiSupported(): boolean {
  return typeof window !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window;
}

export function getNotificationPermission(): NotificationPermissionState {
  if (!isNotificationApiSupported()) return 'unsupported';
  return Notification.permission as NotificationPermissionState;
}

export function isProactiveNotificationsEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return localStorage.getItem(NOTIFICATIONS_ENABLED_KEY) === '1'
      && getNotificationPermission() === 'granted';
  } catch {
    return false;
  }
}

function setNotificationsEnabledStorage(enabled: boolean): void {
  try {
    if (enabled) {
      localStorage.setItem(NOTIFICATIONS_ENABLED_KEY, '1');
    } else {
      localStorage.removeItem(NOTIFICATIONS_ENABLED_KEY);
    }
  } catch {
    /* ignore storage errors */
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

async function fetchPushServerConfig(): Promise<{
  push_configured: boolean;
  vapid_public_key: string | null;
}> {
  try {
    const res = await fetch('/api/push/subscriptions');
    if (!res.ok) return { push_configured: false, vapid_public_key: null };
    return (await res.json()) as { push_configured: boolean; vapid_public_key: string | null };
  } catch {
    return { push_configured: false, vapid_public_key: null };
  }
}

/** 静默读取当前通知与 PWA Push 状态（绝不弹出浏览器权限请求）。 */
export async function readNotificationStatus(): Promise<NotificationStatus> {
  const supported = isNotificationApiSupported();
  const permission = getNotificationPermission();
  const enabled = isProactiveNotificationsEnabled();
  const pushSupported = isPushApiSupported();

  let pushSubscribed = false;
  let pushConfigured = false;

  if (pushSupported) {
    try {
      const [config, registration] = await Promise.all([
        fetchPushServerConfig(),
        navigator.serviceWorker.getRegistration('/sw.js'),
      ]);
      pushConfigured = Boolean(config.push_configured);
      if (registration?.pushManager) {
        const sub = await registration.pushManager.getSubscription();
        pushSubscribed = Boolean(sub);
      }
    } catch {
      /* ignore */
    }
  }

  return {
    supported,
    permission,
    enabled,
    pushSupported,
    pushSubscribed,
    pushConfigured,
  };
}

/**
 * 仅由用户显式点击开关时调用：请求浏览器通知权限，并在服务端支持 VAPID 时注册 PWA Web Push。
 */
export async function enableProactiveNotifications(): Promise<NotificationStatus> {
  if (!isNotificationApiSupported()) {
    return readNotificationStatus();
  }

  let permission = Notification.permission;
  if (permission === 'default') {
    permission = await Notification.requestPermission();
  }

  if (permission !== 'granted') {
    setNotificationsEnabledStorage(false);
    return readNotificationStatus();
  }

  setNotificationsEnabledStorage(true);

  if (isPushApiSupported()) {
    try {
      const registration = await navigator.serviceWorker.register('/sw.js');
      const config = await fetchPushServerConfig();
      if (config.push_configured && config.vapid_public_key && registration.pushManager) {
        let subscription = await registration.pushManager.getSubscription();
        if (!subscription) {
          subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(config.vapid_public_key),
          });
        }
        const json = subscription.toJSON();
        if (json.endpoint && json.keys?.p256dh && json.keys?.auth) {
          await fetch('/api/push/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              endpoint: json.endpoint,
              keys: {
                p256dh: json.keys.p256dh,
                auth: json.keys.auth,
              },
            }),
          });
        }
      }
    } catch {
      // 浏览器通知已开启；PWA Push 失败时静默降级为前台/后台标签页 Notification API
    }
  }

  return readNotificationStatus();
}

/** 关闭主动通知并取消当前浏览器的 Web Push 订阅。 */
export async function disableProactiveNotifications(): Promise<NotificationStatus> {
  setNotificationsEnabledStorage(false);

  if (isPushApiSupported()) {
    try {
      const registration = await navigator.serviceWorker.getRegistration('/sw.js');
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        const endpoint = subscription.endpoint;
        await subscription.unsubscribe();
        await fetch('/api/push/subscriptions', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint }),
        });
      }
    } catch {
      /* ignore */
    }
  }

  return readNotificationStatus();
}

export function showBrowserProactiveNotification(params: {
  title: string;
  body: string;
  icon?: string | null;
  tag?: string;
  onClick?: () => void;
}): boolean {
  if (!isProactiveNotificationsEnabled()) return false;
  try {
    const notification = new Notification(params.title, {
      body: params.body,
      icon: params.icon || '/icons/icon-192x192.png',
      tag: params.tag,
    });
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        /* ignore */
      }
      params.onClick?.();
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}

import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { structuredLog } from '@/lib/structured-log';

export interface StoredPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string;
  created_at: string;
  updated_at: string;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  icon?: string;
  tag?: string;
  data?: {
    characterId: string;
    conversationId: string;
    messageId: string;
    url: string;
  };
}

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export function getVapidConfig(): VapidConfig | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim() || '';
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim() || '';
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:lumimuse@localhost';
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject };
}

export function isValidPushEndpoint(endpoint: string): boolean {
  try {
    const parsed = new URL(endpoint);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function upsertPushSubscription(
  db: Database.Database,
  input: { endpoint: string; p256dh: string; auth: string; userAgent?: string },
): void {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET
      p256dh = excluded.p256dh,
      auth = excluded.auth,
      user_agent = excluded.user_agent,
      updated_at = excluded.updated_at
  `).run(input.endpoint, input.p256dh, input.auth, input.userAgent ?? '', now, now);
}

export function removePushSubscription(db: Database.Database, endpoint: string): boolean {
  const result = db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  return result.changes > 0;
}

export function listPushSubscriptions(db: Database.Database): StoredPushSubscription[] {
  return db.prepare('SELECT * FROM push_subscriptions ORDER BY updated_at DESC').all() as StoredPushSubscription[];
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function buildVapidJwt(audience: string, vapid: VapidConfig): string {
  const header = base64UrlEncode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
  const payload = base64UrlEncode(JSON.stringify({ aud: audience, exp, sub: vapid.subject }));
  const signingInput = `${header}.${payload}`;

  // 支持 PEM 或 raw base64url JWK 私钥
  const key = vapid.privateKey.includes('BEGIN')
    ? crypto.createPrivateKey(vapid.privateKey)
    : crypto.createPrivateKey({
        key: {
          kty: 'EC',
          crv: 'P-256',
          d: vapid.privateKey,
          x: base64UrlEncode(Buffer.from(vapid.publicKey, 'base64url').subarray(1, 33)),
          y: base64UrlEncode(Buffer.from(vapid.publicKey, 'base64url').subarray(33, 65)),
        },
        format: 'jwk',
      });

  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * 向已注册的 PWA Web Push 订阅发送静默唤醒信号（不依赖外部 npm 包）。
 * 仅在服务端配置了 VAPID_PUBLIC_KEY 与 VAPID_PRIVATE_KEY 时发出网络请求；
 * 404/410 视为订阅已失效并自动清理。
 */
export async function dispatchWebPushNotifications(
  db: Database.Database,
  payload: PushNotificationPayload,
  fetcher: typeof fetch = fetch,
): Promise<{ sent: number; failed: number; removed: number }> {
  const vapid = getVapidConfig();
  if (!vapid) return { sent: 0, failed: 0, removed: 0 };

  const subscriptions = listPushSubscriptions(db);
  if (subscriptions.length === 0) return { sent: 0, failed: 0, removed: 0 };

  let sent = 0;
  let failed = 0;
  let removed = 0;

  for (const sub of subscriptions) {
    if (!isValidPushEndpoint(sub.endpoint)) {
      removePushSubscription(db, sub.endpoint);
      removed += 1;
      continue;
    }

    try {
      const url = new URL(sub.endpoint);
      const jwt = buildVapidJwt(url.origin, vapid);
      const response = await fetcher(sub.endpoint, {
        method: 'POST',
        headers: {
          TTL: '3600',
          Urgency: 'normal',
          Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
        },
        signal: AbortSignal.timeout(8000),
      });

      if (response.status === 404 || response.status === 410) {
        removePushSubscription(db, sub.endpoint);
        removed += 1;
        continue;
      }

      if (response.ok) {
        sent += 1;
      } else {
        failed += 1;
        structuredLog('warn', 'proactive.web_push.rejected', {
          operation: 'dispatch_web_push',
          status: 'failed',
          http_status: response.status,
          character_id: payload.data?.characterId,
          conversation_id: payload.data?.conversationId,
        });
      }
    } catch (error) {
      failed += 1;
      structuredLog('warn', 'proactive.web_push.failed', {
        operation: 'dispatch_web_push',
        status: 'failed',
        character_id: payload.data?.characterId,
        conversation_id: payload.data?.conversationId,
      }, error);
    }
  }

  return { sent, failed, removed };
}

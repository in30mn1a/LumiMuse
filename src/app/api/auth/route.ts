import { NextRequest, NextResponse } from 'next/server';
import net from 'net';
import {
  AUTH_COOKIE_NAME,
  getAuthMode,
  issueAuthToken,
  PRODUCTION_AUTH_MISCONFIGURED_ERROR,
  timingSafeEqualString,
  TOKEN_TTL_MS,
  verifyAuthToken,
} from '@/lib/auth-token';
import { readJsonObject } from '@/lib/request-json';
import { bumpAuthMinIat, getAuthMinIat } from '@/lib/settings';
import { structuredLog } from '@/lib/structured-log';

// 登录请求体上限：4 KiB，防止未认证客户端发送超大 JSON 消耗内存。
const MAX_AUTH_BODY_BYTES = 4 * 1024;

// ====== 进程内内存级速率限制 ======
// 同一 IP 在 RATE_LIMIT_WINDOW_MS 时间窗内最多允许 RATE_LIMIT_MAX 次失败
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // 5 分钟
const RATE_LIMIT_MAX = 10;
// 共享兜底桶（直连 / 未信任转发头）采用渐进式指数退避，避免单客户端误操作导致全局 5 分钟锁定
const SHARED_BACKOFF_BASE_MS = 5 * 1000; // 首次触发退避 5 秒
const SHARED_BACKOFF_MAX_MS = 60 * 1000; // 退避上限 60 秒（5s -> 10s -> 20s -> 40s -> 60s）
// 跟踪的 IP 上限，防止大量不同 IP 的失败尝试导致 Map 无界增长而 OOM
const MAX_TRACKED_IPS = 10000;
const DIRECT_RATE_LIMIT_BUCKET = '__direct__';
/** 未启用 TRUST_PROXY 却携带转发头时，所有此类请求共享同一限流桶（防止逐请求伪造 IP 绕过限流） */
const FORWARDED_UNTRUSTED_BUCKET = '__forwarded_untrusted__';

interface LoginAttemptRecord {
  count: number;
  resetAt: number;
  blockedUntil: number;
  backoffStep: number;
}

const loginAttempts = new Map<string, LoginAttemptRecord>();

function isSharedFallbackBucket(bucket: string): boolean {
  return bucket === DIRECT_RATE_LIMIT_BUCKET || bucket === FORWARDED_UNTRUSTED_BUCKET;
}

function isTrustProxyEnabled(): boolean {
  const value = process.env.TRUST_PROXY?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function resolveTrustedProxyHops(): number | null {
  if (!isTrustProxyEnabled()) return 0;

  const rawHops = process.env.TRUST_PROXY_HOPS?.trim();
  if (rawHops === undefined || rawHops === '') return 1;
  if (!/^[1-9]\d*$/.test(rawHops)) return null;

  const hops = Number(rawHops);
  return Number.isSafeInteger(hops) ? hops : null;
}

function normalizeIp(ip: string): string {
  if (net.isIPv4(ip)) {
    return ip;
  }
  if (net.isIPv6(ip)) {
    try {
      const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
      const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
      if (mapped) {
        const high = parseInt(mapped[1], 16);
        const low = parseInt(mapped[2], 16);
        return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
      }
      return canonical;
    } catch {
      return ip.toLowerCase();
    }
  }
  return ip;
}

function parseForwardedClientIp(forwarded: string | null, trustedHops: number): string | null {
  if (!forwarded) return null;
  const chain = forwarded.split(',').map(value => value.trim());
  if (chain.length < trustedHops) return null;
  // 仅校验最右侧 trustedHops 个由可信代理追加的条目，忽略客户端可伪造的左侧前缀
  const trustedSlice = chain.slice(chain.length - trustedHops);
  if (trustedSlice.some(value => !value || net.isIP(value) === 0)) return null;
  const clientIp = trustedSlice[0];
  return clientIp ? normalizeIp(clientIp) : null;
}

function hasUntrustedForwardingHeaders(request: NextRequest): boolean {
  return (
    request.headers.has('x-forwarded-for') ||
    request.headers.has('x-real-ip') ||
    request.headers.has('forwarded')
  );
}

function getClientIp(request: NextRequest): string | null {
  const trustedHops = resolveTrustedProxyHops();
  if (trustedHops === null) {
    return FORWARDED_UNTRUSTED_BUCKET;
  }
  if (trustedHops > 0) {
    return parseForwardedClientIp(request.headers.get('x-forwarded-for'), trustedHops)
      ?? FORWARDED_UNTRUSTED_BUCKET;
  }
  // NextRequest 在当前部署目标中没有稳定的直连 IP 字段。没有转发头时使用
  // direct bucket；出现未信任转发头时使用共享桶，避免攻击者每请求换一个伪造 IP 绕过限流。
  return hasUntrustedForwardingHeaders(request)
    ? FORWARDED_UNTRUSTED_BUCKET
    : DIRECT_RATE_LIMIT_BUCKET;
}

function touchAttempt(ip: string, entry: LoginAttemptRecord): void {
  loginAttempts.delete(ip);
  loginAttempts.set(ip, entry);
}

function sweepExpiredAttempts(now: number): void {
  for (const [key, value] of loginAttempts) {
    if (value.resetAt <= now && value.blockedUntil <= now) {
      loginAttempts.delete(key);
    }
  }
}

function evictOldestAttempt(): void {
  const oldestKey = loginAttempts.keys().next().value;
  if (oldestKey !== undefined) {
    loginAttempts.delete(oldestKey);
  }
}

// 检查是否被限流；被限流时返回应等待的整秒数（用于 Retry-After），否则返回 null
function getRateLimitRetryAfterSeconds(ip: string): number | null {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry) {
    return null;
  }
  if (entry.resetAt <= now && entry.blockedUntil <= now) {
    loginAttempts.delete(ip);
    return null;
  }
  touchAttempt(ip, entry);
  if (entry.blockedUntil > now) {
    return Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000));
  }
  return null;
}

// 记录一次失败尝试
function recordFailure(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || (entry.resetAt <= now && entry.blockedUntil <= now)) {
    if (entry) {
      loginAttempts.delete(ip);
    }
    // 写入新条目前顺手清扫所有已过期条目（resetAt <= now），物理释放内存
    sweepExpiredAttempts(now);
    // 清扫后仍达到容量上限，说明同时存在大量未过期的活跃失败 IP。
    // 只淘汰最久未使用的桶，避免攻击者靠制造新 IP 直接清空所有计数。
    while (loginAttempts.size >= MAX_TRACKED_IPS) {
      evictOldestAttempt();
    }
    loginAttempts.set(ip, {
      count: 1,
      resetAt: now + RATE_LIMIT_WINDOW_MS,
      blockedUntil: 0,
      backoffStep: 0,
    });
  } else {
    entry.count += 1;
    if (entry.count >= RATE_LIMIT_MAX) {
      if (isSharedFallbackBucket(ip)) {
        entry.backoffStep += 1;
        const delayMs = Math.min(
          SHARED_BACKOFF_BASE_MS * (2 ** (entry.backoffStep - 1)),
          SHARED_BACKOFF_MAX_MS,
        );
        entry.blockedUntil = now + delayMs;
        entry.resetAt = Math.max(entry.resetAt, entry.blockedUntil);
      } else {
        entry.blockedUntil = entry.resetAt;
      }
    }
    touchAttempt(ip, entry);
  }
}

// 成功登录后清零该 IP 的计数
function clearAttempts(ip: string): void {
  loginAttempts.delete(ip);
}

// POST /api/auth — 验证访问密码，写入认证 cookie
export async function POST(request: NextRequest) {
  const authMode = getAuthMode();
  if (authMode === 'misconfigured') {
    return NextResponse.json({ error: PRODUCTION_AUTH_MISCONFIGURED_ERROR }, { status: 503 });
  }
  // 本地开发模式或显式 ALLOW_UNAUTHENTICATED_PRODUCTION=1 时直接返回成功（无需限流）
  if (authMode === 'unauthenticated') {
    return NextResponse.json({ ok: true });
  }

  const password = process.env.ACCESS_PASSWORD!;

  const ip = getClientIp(request);

  // 限流检查：超过阈值直接 429 并返回 Retry-After（秒）
  const retryAfterSeconds = ip ? getRateLimitRetryAfterSeconds(ip) : null;
  if (retryAfterSeconds !== null) {
    return NextResponse.json(
      { error: '尝试次数过多，请稍后再试' },
      {
        status: 429,
        headers: { 'Retry-After': String(retryAfterSeconds) },
      }
    );
  }

  // 仅接受不超过 4 KiB 的 JSON 对象；超大/非法/非对象请求也计入限流失败，
  // 防止未认证客户端通过畸形或超大请求绕过限流并消耗内存。
  const parsed = await readJsonObject(request, MAX_AUTH_BODY_BYTES);
  if (!parsed.ok) {
    if (ip) {
      recordFailure(ip);
    }
    if (parsed.response.status === 413) {
      return NextResponse.json({ error: '请求体过大' }, { status: 413 });
    }
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }
  const body = parsed.data;

  // 常量时间比较，避免通过响应耗时差推测密码
  const submitted = typeof (body as { password?: unknown }).password === 'string'
    ? (body as { password: string }).password
    : '';
  if (!timingSafeEqualString(submitted, password)) {
    if (ip) {
      recordFailure(ip);
    }
    return NextResponse.json({ error: '密码不正确' }, { status: 401 });
  }

  // 验证通过，清零失败计数，签发签名 token 并写入 httpOnly cookie
  if (ip) {
    clearAttempts(ip);
  }
  let token: string;
  try {
    token = await issueAuthToken();
  } catch (error) {
    structuredLog('error', 'auth.signing_secret_unavailable', { status: 'failed' }, error);
    return NextResponse.json(
      { error: '登录签名密钥不可用，请检查 AUTH_SECRET 或 data/.auth-secret' },
      { status: 500 },
    );
  }
  const response = NextResponse.json({ ok: true });
  response.cookies.set(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    // 生产环境下建议开启 secure，本地 http 开发时不强制
    // 注意：`__Host-` 前缀要求 secure=true + path=/ + 不设 domain，三者必须同时满足
    secure: process.env.NODE_ENV === 'production',
    maxAge: Math.floor(TOKEN_TTL_MS / 1000),
    path: '/',
  });

  return response;
}

// DELETE /api/auth — 退出登录，清除 cookie；只有有效会话才能推进全局撤销点
export async function DELETE(request: NextRequest) {
  const authMode = getAuthMode();
  if (authMode === 'misconfigured') {
    return NextResponse.json({ error: PRODUCTION_AUTH_MISCONFIGURED_ERROR }, { status: 503 });
  }

  const response = NextResponse.json({ ok: true });
  // 清除 cookie 时也需要带上写入时的属性（secure / path），否则浏览器视作不同 cookie 而无法删除
  response.cookies.set(AUTH_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 0,
    path: '/',
  });

  if (authMode === 'unauthenticated') {
    return response;
  }

  let minIat = 0;
  try {
    minIat = getAuthMinIat();
  } catch (err) {
    console.error('[auth] getAuthMinIat failed during logout, skipping revocation check:', err);
  }

  const token = request.cookies.get(AUTH_COOKIE_NAME)?.value;
  const valid = await verifyAuthToken(token, { minIat });
  if (valid) {
    try {
      bumpAuthMinIat();
    } catch (err) {
      // 撤销写入失败不应阻塞登出响应（cookie 清除依然有效），但要可见
      console.error('[auth] bumpAuthMinIat failed during logout:', err);
    }
  }

  return response;
}

// GET /api/auth — 返回当前认证状态（是否启用了密码保护）
export async function GET() {
  const authMode = getAuthMode();
  if (authMode === 'misconfigured') {
    return NextResponse.json(
      { authEnabled: true, misconfigured: true, error: PRODUCTION_AUTH_MISCONFIGURED_ERROR },
      { status: 503 },
    );
  }
  return NextResponse.json({ authEnabled: authMode === 'protected' });
}

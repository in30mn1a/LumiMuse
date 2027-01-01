import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 认证 token 工具：使用 HMAC-SHA256 签名生成无状态会话令牌
 *
 * 运行在 Node Runtime（Next.js 16 Proxy / API 路由），
 * 使用 Web Crypto API（globalThis.crypto.subtle）签发/验证令牌，
 * 并在未显式设置 AUTH_SECRET 时于数据目录持久化随机 32 字节签名密钥。
 *
 * Token 格式：base64url(payload).base64url(signature)
 * payload = JSON.stringify({ v: 1, iat: <ms>, nonce: <random> })
 *
 * 设计要点：
 * - 签名密钥与 ACCESS_PASSWORD 彻底解耦，泄漏 cookie 无法用于离线猜解密码
 * - 未设置 AUTH_SECRET 时首次启动自动生成 32 字节随机密钥并持久化为 0600 文件
 * - 显式设置 AUTH_SECRET 会覆盖本地密钥文件，支持独立轮换与多实例共享
 * - 服务端无需维护 session 表，重启不丢失会话（除非更换密钥）
 * - 验证使用常量时间比较，避免时序攻击
 */

const TOKEN_VERSION = 1;
// Token 有效期，需与 cookie maxAge 同步
export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天

const SECRET_FILE_NAME = '.auth-secret';
const PLACEHOLDER_AUTH_SECRETS = new Set([
  'your_secret_here',
  'your_auth_secret_here',
  'your-secret-here',
  'your-auth-secret-here',
  'changeme',
  'change_me',
  'change-me',
  'secret',
  'auth_secret',
  'password',
  'your_password_here',
  'replace_me',
  'replace-me',
  'placeholder',
]);

export type AuthMode = 'protected' | 'unauthenticated' | 'misconfigured';

export const PRODUCTION_AUTH_MISCONFIGURED_ERROR =
  '服务端未配置 ACCESS_PASSWORD，生产环境已拒绝访问（如需在隔离环境禁用鉴权，请显式设置 ALLOW_UNAUTHENTICATED_PRODUCTION=1）';

/**
 * 生产环境是否显式允许无密码访问。
 * 仅当 ALLOW_UNAUTHENTICATED_PRODUCTION 为 1 或 true 时返回 true。
 */
export function isUnauthenticatedProductionAllowed(): boolean {
  const value = process.env.ALLOW_UNAUTHENTICATED_PRODUCTION?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

/**
 * 解析当前认证模式：
 * - protected: 已配置 ACCESS_PASSWORD，启用鉴权与 CSRF 防护
 * - unauthenticated: 未配置 ACCESS_PASSWORD，且处于非生产环境或显式开启 ALLOW_UNAUTHENTICATED_PRODUCTION=1
 * - misconfigured: 生产环境未配置 ACCESS_PASSWORD 且未显式开启放行，必须 fail-closed 拒绝请求
 */
export function getAuthMode(): AuthMode {
  if (process.env.ACCESS_PASSWORD) {
    return 'protected';
  }
  if (process.env.NODE_ENV === 'production' && !isUnauthenticatedProductionAllowed()) {
    return 'misconfigured';
  }
  return 'unauthenticated';
}

export function isPlaceholderAuthSecret(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized.length === 0 || PLACEHOLDER_AUTH_SECRETS.has(normalized);
}

/**
 * 鉴权 cookie 名称。
 * 生产环境（HTTPS + secure cookie）使用 `__Host-` 前缀，强制浏览器要求：
 *   - 必须 Secure（HTTPS 设置）
 *   - 必须 path=/
 *   - 禁止 domain 属性
 * 显著降低 cookie 注入 / fixation 攻击面。
 * 本地开发走 http，浏览器会拒绝 `__Host-` 前缀 cookie，因此 fallback 到不带前缀的名称。
 */
export const AUTH_COOKIE_NAME =
  process.env.NODE_ENV === 'production' ? '__Host-lumimuse_auth' : 'lumimuse_auth';

interface TokenPayload {
  v: number;
  iat: number;
  nonce: string;
}

// ---- 编码工具 ----

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  // btoa 在 Edge/Node 18+ 均可用
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---- 密钥管理 ----

let cachedKey: CryptoKey | null = null;
let cachedKeySource: string | null = null;
let cachedPersistedSecret: { path: string; value: string } | null = null;

function getSecretFilePath(): string {
  const dataDir = path.join(/* turbopackIgnore: true */ process.cwd(), 'data');
  return path.join(/* turbopackIgnore: true */ dataDir, SECRET_FILE_NAME);
}

function readExistingSecretFile(secretPath: string): string | null {
  try {
    const raw = fs.readFileSync(secretPath, 'utf8').trim();
    if (!raw || isPlaceholderAuthSecret(raw)) {
      throw new Error('Persisted auth signing secret file is empty or invalid');
    }
    return raw;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function writeSecretFileAtomically(secretPath: string, generatedSecret: string): string {
  const dataDir = path.dirname(secretPath);
  fs.mkdirSync(dataDir, { recursive: true });

  const tmpPath = path.join(
    dataDir,
    `${SECRET_FILE_NAME}.${process.pid}.${nodeCrypto.randomBytes(8).toString('hex')}.tmp`,
  );

  try {
    fs.writeFileSync(tmpPath, `${generatedSecret}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o600);
    }

    try {
      fs.linkSync(tmpPath, secretPath);
      return generatedSecret;
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException | null)?.code;
      if (code === 'EEXIST') {
        const winner = readExistingSecretFile(secretPath);
        if (winner) return winner;
        throw new Error('Failed to read existing auth signing secret after concurrent creation');
      }
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'ENOSYS') {
        try {
          fs.writeFileSync(secretPath, `${generatedSecret}\n`, {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
          });
          if (process.platform !== 'win32') {
            fs.chmodSync(secretPath, 0o600);
          }
          return generatedSecret;
        } catch (writeErr) {
          if ((writeErr as NodeJS.ErrnoException | null)?.code === 'EEXIST') {
            const winner = readExistingSecretFile(secretPath);
            if (winner) return winner;
          }
          throw writeErr;
        }
      }
      throw linkErr;
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error if already removed
    }
  }
}

function resolvePersistedSecret(): string {
  const secretPath = getSecretFilePath();
  if (cachedPersistedSecret && cachedPersistedSecret.path === secretPath) {
    return cachedPersistedSecret.value;
  }

  const existing = readExistingSecretFile(secretPath);
  if (existing) {
    cachedPersistedSecret = { path: secretPath, value: existing };
    return existing;
  }

  const generated = nodeCrypto.randomBytes(32).toString('hex');
  const persisted = writeSecretFileAtomically(secretPath, generated);
  cachedPersistedSecret = { path: secretPath, value: persisted };
  return persisted;
}

function resolveSigningSecret(): string {
  const envSecret = process.env.AUTH_SECRET;
  if (envSecret !== undefined && envSecret !== '') {
    if (isPlaceholderAuthSecret(envSecret)) {
      throw new Error('AUTH_SECRET is invalid: provide a non-empty random value');
    }
    return envSecret;
  }
  return resolvePersistedSecret();
}

/** 测试专用：清空内存中的密钥缓存。 */
export function __resetAuthSecretCacheForTests(): void {
  cachedKey = null;
  cachedKeySource = null;
  cachedPersistedSecret = null;
}

/**
 * 获取 HMAC 密钥。
 * 优先使用显式设置的 AUTH_SECRET（校验非空且非占位值）；
 * 未设置时在持久化数据目录（./data/.auth-secret）首次生成并复用 32 字节随机密钥，
 * 不再回退到 ACCESS_PASSWORD。
 */
async function getHmacKey(): Promise<CryptoKey> {
  const secret = resolveSigningSecret();
  if (cachedKey && cachedKeySource === secret) {
    return cachedKey;
  }
  const keyMaterial = textEncoder.encode(secret);
  // 派生 32 字节用作 HMAC key
  const digest = await crypto.subtle.digest('SHA-256', keyMaterial);
  cachedKey = await crypto.subtle.importKey(
    'raw',
    digest,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  cachedKeySource = secret;
  return cachedKey;
}

// ---- 常量时间字符串比较（用于密码 / token 比较） ----

/**
 * 常量时间比较两个字符串（Web Crypto 友好实现）。
 * 长度不一致时仍执行完整循环，避免长度泄漏。
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const aBytes = textEncoder.encode(a);
  const bBytes = textEncoder.encode(b);
  // 用较长的一方作为循环长度，结果通过长度差异强制为不等
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i += 1) {
    const ai = i < aBytes.length ? aBytes[i] : 0;
    const bi = i < bBytes.length ? bBytes[i] : 0;
    diff |= ai ^ bi;
  }
  return diff === 0;
}

// ---- 签发与验证 ----

/**
 * 签发一个新的认证 token。
 */
export async function issueAuthToken(): Promise<string> {
  const payload: TokenPayload = {
    v: TOKEN_VERSION,
    iat: Date.now(),
    nonce: base64UrlEncode(crypto.getRandomValues(new Uint8Array(12))),
  };
  const payloadJson = JSON.stringify(payload);
  const payloadB64 = base64UrlEncode(textEncoder.encode(payloadJson));

  const key = await getHmacKey();
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(payloadB64));
  const sigB64 = base64UrlEncode(new Uint8Array(sig));

  return `${payloadB64}.${sigB64}`;
}

/**
 * 验证一个 token 是否有效（签名正确且未过期）。
 * 出现任何异常一律返回 false，调用方不应区分失败原因（避免信息泄漏）。
 *
 * @param token   待验证的 token（来自 cookie）
 * @param options.minIat  服务端记录的「最小签发时间」，payload.iat 必须 ≥ minIat。
 *                        登出 / 改密时会推进该值，从而让所有旧 token 立即失效。
 *                        缺省值 0 表示不做撤销检查（向后兼容）。
 */
export async function verifyAuthToken(
  token: string | undefined | null,
  options: { minIat?: number } = {},
): Promise<boolean> {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;

  try {
    const key = await getHmacKey();
    const sigBytes = base64UrlDecode(sigB64);
    // 复制到独立的 ArrayBuffer，避免 SharedArrayBuffer 与 BufferSource 类型不兼容
    const sigBuffer = sigBytes.slice().buffer;
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBuffer,
      textEncoder.encode(payloadB64),
    );
    if (!ok) return false;

    const payloadBytes = base64UrlDecode(payloadB64);
    const payload = JSON.parse(textDecoder.decode(payloadBytes)) as TokenPayload;
    if (payload.v !== TOKEN_VERSION) return false;
    if (typeof payload.iat !== 'number') return false;

    const age = Date.now() - payload.iat;
    if (age < 0 || age > TOKEN_TTL_MS) return false;

    // 服务端撤销检查：token 签发时间必须不早于 min_iat。
    // bumpAuthMinIat 写入 Date.now() + 1，因此与撤销操作同毫秒签发的旧 token
    // 也会被 `< min_iat` 拒绝；保留 `<` 可让显式 min_iat 本身作为允许边界。
    const minIat = options.minIat ?? 0;
    if (minIat > 0 && payload.iat < minIat) return false;

    return true;
  } catch {
    // 故意不打印 token 内容 / 异常详情，避免日志泄漏敏感信息
    return false;
  }
}

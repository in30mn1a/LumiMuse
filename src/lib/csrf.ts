import { NextRequest, NextResponse } from 'next/server';
import { AUTH_COOKIE_NAME } from './auth-token';

export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const ALLOWED_SEC_FETCH_SITES = new Set(['same-origin', 'none']);

export function isTrustProxyEnabled(): boolean {
  const value = process.env.TRUST_PROXY?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function firstForwardedValue(raw: string | null): string {
  if (!raw) return '';
  return raw.split(',', 1)[0].trim();
}

function normalizeScheme(raw: string): 'http' | 'https' | null {
  const normalized = raw.trim().toLowerCase().replace(/:$/, '');
  if (normalized === 'http' || normalized === 'https') {
    return normalized;
  }
  return null;
}

function buildOrigin(scheme: 'http' | 'https', host: string): string | null {
  const trimmedHost = host.trim();
  if (!trimmedHost || /[\s/\\@?#]/.test(trimmedHost)) {
    return null;
  }
  try {
    const parsed = new URL(`${scheme}://${trimmedHost}`);
    if (
      parsed.protocol !== `${scheme}:` ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      !parsed.origin ||
      parsed.origin === 'null'
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveExpectedOrigin(request: NextRequest): string | null {
  const trustProxy = isTrustProxyEnabled();
  const fallbackScheme = normalizeScheme(request.nextUrl?.protocol || '');
  const forwardedProto = trustProxy
    ? normalizeScheme(firstForwardedValue(request.headers?.get('x-forwarded-proto')))
    : null;
  const scheme = forwardedProto ?? fallbackScheme;
  if (!scheme) return null;

  const forwardedHost = trustProxy
    ? firstForwardedValue(request.headers?.get('x-forwarded-host'))
    : '';
  const hostHeader = request.headers?.get('host')?.trim() || '';
  const host = forwardedHost || hostHeader || request.nextUrl?.host || '';

  return buildOrigin(scheme, host);
}

function parseOriginHeader(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith('/')) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      !parsed.origin ||
      parsed.origin === 'null'
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseRefererOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.origin ||
      parsed.origin === 'null'
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function hasAuthCookie(request: NextRequest): boolean {
  if (request.cookies?.get(AUTH_COOKIE_NAME)?.value) {
    return true;
  }
  const cookieHeader = request.headers?.get('cookie');
  if (!cookieHeader) return false;
  return cookieHeader
    .split(';')
    .some(part => {
      const idx = part.indexOf('=');
      if (idx === -1) return false;
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      return name === AUTH_COOKIE_NAME && value.length > 0;
    });
}

function forbiddenResponse(): NextResponse {
  return NextResponse.json(
    { error: '跨站请求被拒绝' },
    { status: 403 },
  );
}

/**
 * 校验写请求（POST/PUT/PATCH/DELETE）是否来自同源：
 * 1. 未设置 ACCESS_PASSWORD 时直接放行（保持本地开发模式体验）。
 * 2. 若携带 Sec-Fetch-Site，仅允许 same-origin 或 none，拦截 same-site（同站子域）与 cross-site。
 * 3. 若携带 Origin，必须与预期应用源完全一致；未携带 Origin 时回落校验 Referer 的源。
 * 4. 若同时缺失 Origin/Referer 与 Sec-Fetch-Site 且携带认证 cookie，则拒绝请求，
 *    防止剥离头部的跨站表单绕过。
 */
export function validateSameOrigin(request: NextRequest): NextResponse | null {
  if (!process.env.ACCESS_PASSWORD) {
    return null;
  }

  const headers = request.headers;
  const hasSecFetchSite = headers?.has('sec-fetch-site') ?? false;
  if (hasSecFetchSite) {
    const secFetchSite = (headers.get('sec-fetch-site') || '').trim().toLowerCase();
    if (!ALLOWED_SEC_FETCH_SITES.has(secFetchSite)) {
      return forbiddenResponse();
    }
  }

  const hasOrigin = headers?.has('origin') ?? false;
  const hasReferer = headers?.has('referer') ?? false;

  if (hasOrigin) {
    const expectedOrigin = resolveExpectedOrigin(request);
    const requestOrigin = parseOriginHeader(headers.get('origin') || '');
    if (!expectedOrigin || !requestOrigin || requestOrigin !== expectedOrigin) {
      return forbiddenResponse();
    }
    return null;
  }

  if (hasReferer) {
    const expectedOrigin = resolveExpectedOrigin(request);
    const refererOrigin = parseRefererOrigin(headers.get('referer') || '');
    if (!expectedOrigin || !refererOrigin || refererOrigin !== expectedOrigin) {
      return forbiddenResponse();
    }
    return null;
  }

  if (!hasSecFetchSite && hasAuthCookie(request)) {
    return forbiddenResponse();
  }

  return null;
}

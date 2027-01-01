import { NextRequest, NextResponse } from 'next/server';
import {
  AUTH_COOKIE_NAME,
  getAuthMode,
  PRODUCTION_AUTH_MISCONFIGURED_ERROR,
  verifyAuthToken,
} from '@/lib/auth-token';
import { getAuthMinIat } from '@/lib/settings';

/**
 * Route-level authentication is a defense-in-depth check, not a replacement for proxy.ts.
 * Use it for credential/configuration APIs, destructive maintenance, and bulk import paths
 * where a future proxy matcher mistake would expose unusually broad or destructive writes.
 * Ordinary authenticated routes continue to rely on the shared proxy boundary.
 */
export async function requireAuth(request: NextRequest): Promise<NextResponse | null> {
  const authMode = getAuthMode();
  if (authMode === 'unauthenticated') return null;
  if (authMode === 'misconfigured') {
    return NextResponse.json({ error: PRODUCTION_AUTH_MISCONFIGURED_ERROR }, { status: 503 });
  }

  const token = request.cookies.get(AUTH_COOKIE_NAME)?.value;
  const valid = await verifyAuthToken(token, { minIat: getAuthMinIat() });
  if (!valid) {
    return NextResponse.json({ error: '未授权' }, { status: 401 });
  }
  return null;
}

import { NextRequest, NextResponse } from 'next/server';

export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * 来源页面的主机和端口是否就是本应用。
 * 不比较协议：HTTPS 常在反向代理终止，应用看到的协议不可靠。
 * 不依赖 TRUST_PROXY：跨站网页无法替受害者的浏览器设置 Host 或 X-Forwarded-Host，任一匹配即可。
 */
function isOwnHost(request: NextRequest, sourceUrl: string): boolean {
  try {
    const source = new URL(sourceUrl);
    const host = request.headers.get('host') ?? request.nextUrl.host;
    const forwardedHost = request.headers.get('x-forwarded-host')?.split(',', 1)[0].trim();
    return [host, forwardedHost].some(candidate => (
      // 按来源的协议解析，让 example.com 与 example.com:443 视为相同
      Boolean(candidate) && new URL(`${source.protocol}//${candidate}`).host === source.host
    ));
  } catch {
    // Origin: null 或格式非法
    return false;
  }
}

/**
 * 校验写请求是否来自本应用的页面，返回 null 表示放行。未设置 ACCESS_PASSWORD 时不校验。
 */
export function validateSameOrigin(request: NextRequest): NextResponse | null {
  if (!process.env.ACCESS_PASSWORD) return null;

  let allowed: boolean;
  // Sec-Fetch-Site 由浏览器填写，网页无法伪造，也不受代理改写 Host 或协议影响。
  // 浏览器只在 HTTPS 和 localhost 下发送它，局域网 HTTP 访问要靠 Origin / Referer 判断。
  const fetchSite = request.headers.get('sec-fetch-site');
  const source = request.headers.get('origin') ?? request.headers.get('referer');
  if (fetchSite !== null) {
    allowed = fetchSite === 'same-origin' || fetchSite === 'none';
  } else {
    // 两者都没有的是原生应用或脚本：浏览器的写请求会带 Origin。它们仍需通过登录校验。
    allowed = source === null || isOwnHost(request, source);
  }

  return allowed ? null : NextResponse.json({ error: '跨站请求被拒绝' }, { status: 403 });
}

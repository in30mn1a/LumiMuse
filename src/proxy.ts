import { NextRequest, NextResponse } from 'next/server';
import {
  AUTH_COOKIE_NAME,
  getAuthMode,
  PRODUCTION_AUTH_MISCONFIGURED_ERROR,
  verifyAuthToken,
} from './lib/auth-token';
import { getAuthMinIat } from './lib/settings';

const REQUEST_ID_HEADER = 'x-request-id';

function resolveRequestId(request: NextRequest): string {
  const incoming = request.headers.get(REQUEST_ID_HEADER)?.trim();
  return incoming && /^[A-Za-z0-9._-]{1,128}$/.test(incoming) ? incoming : crypto.randomUUID();
}

function attachRequestId(response: NextResponse, requestId: string): NextResponse {
  response.headers.set(REQUEST_ID_HEADER, requestId);
  return response;
}

// ⚠️ Next.js 16 约定：中间件入口文件名为 `proxy.ts`，导出函数名为 `proxy`。
// 这是 Next.js 16 官方重命名（从旧版的 `middleware.ts` / `middleware` 改来），
// 目的是与后端语境中的 "middleware" 概念区分。
// 请勿基于旧版经验改回 `middleware.ts` —— 那样会导致鉴权链完全失效，
// 所有 /api/* 接口（含 maintenance / settings / import 等高危路由）将对外裸奔。
// 官方文档：https://nextjs.org/docs (Next.js 16+ Proxy 章节)
//
// 运行时：Next.js 16 的 Proxy 总是运行在 Node.js 运行时（这是与旧版 Edge middleware
// 的主要区别之一），因此可以直接 import better-sqlite3 / fs 等原生 Node 模块。
// 注意：不允许在 config 中显式设置 `runtime`，否则 build 会报错
// "Route segment config is not allowed in Proxy file"。

// 不需要验证的路径
const PUBLIC_PATHS = ['/login', '/api/auth', '/api/health', '/manifest.json'];

// ── M3 CSRF 防御 ──────────────────────────────────────────────
// 对所有写方法（POST/PUT/PATCH/DELETE）强制要求 application/json，
// HTML form 提交无法设置该 Content-Type，从而天然挡住跨站 form 攻击。
//
// 上传接口例外：multipart/form-data 是文件上传必须的，需要白名单放行。
// 注意：跨站 form 也能发 multipart，所以白名单路径自身必须有其他防御
// （/api/upload 已做：MIME + 扩展名 + 魔术字节三重校验）。
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MULTIPART_ALLOWED_PATHS = new Set(['/api/upload']);
// PNG 角色卡直传只允许 image/png；HTML form 无法发送 image/png，天然免疫跨站 form CSRF。
const PNG_ALLOWED_PATHS = new Set(['/api/import']);

function isWriteRequestBlockedByCsrf(request: NextRequest, pathname: string): NextResponse | null {
  if (!pathname.startsWith('/api/')) return null;
  if (!MUTATING_METHODS.has(request.method)) return null;

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  // Content-Type 可能带 charset / boundary 参数，比对前缀即可
  const isJson = contentType.startsWith('application/json');
  const isMultipart = contentType.startsWith('multipart/form-data');
  const isPng = contentType.startsWith('image/png');

  if (isJson) return null;
  if (isMultipart && MULTIPART_ALLOWED_PATHS.has(pathname)) return null;
  if (isPng && PNG_ALLOWED_PATHS.has(pathname)) return null;

  return NextResponse.json(
    { error: '请求 Content-Type 不被允许' },
    { status: 415 },
  );
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const requestId = resolveRequestId(request);
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.set(REQUEST_ID_HEADER, requestId);
  const nextWithRequestId = () => attachRequestId(
    NextResponse.next({ request: { headers: forwardedHeaders } }),
    requestId,
  );

  // 非生产模式未设置密码，或生产模式显式开启 ALLOW_UNAUTHENTICATED_PRODUCTION=1 时直接放行。
  // 生产模式未设置 ACCESS_PASSWORD 且未显式 opt-out 时进入 fail-closed 分支：
  // 依然先执行 CSRF 校验，随后对所有受保护路由和 API 返回 HTTP 503。
  const authMode = getAuthMode();
  if (authMode === 'unauthenticated') {
    return nextWithRequestId();
  }

  // 公开路径只做精确匹配，避免 `/api/health/*`、`/api/auth/*` 这类子命名空间被误放行。
  // 但对公开 API 的写请求仍然要做 CSRF 校验（登录接口若被 form 跨站提交也是问题）。
  const isPublic = PUBLIC_PATHS.includes(pathname);

  // ── M3 CSRF 拦截（先于鉴权，避免 401/503 错误把请求性质暴露） ──
  const csrfBlock = isWriteRequestBlockedByCsrf(request, pathname);
  if (csrfBlock) return attachRequestId(csrfBlock, requestId);

  if (authMode === 'misconfigured') {
    // 健康探针与 /api/auth（由自身返回 fail-closed 503）放行，其余受保护路径一律 503。
    if (pathname === '/api/health' || pathname === '/api/auth') {
      return nextWithRequestId();
    }
    if (pathname.startsWith('/api/')) {
      return attachRequestId(
        NextResponse.json({ error: PRODUCTION_AUTH_MISCONFIGURED_ERROR }, { status: 503 }),
        requestId,
      );
    }
    return attachRequestId(
      new NextResponse(
        'Service Unavailable: ACCESS_PASSWORD must be configured in production (or set ALLOW_UNAUTHENTICATED_PRODUCTION=1 explicitly in an isolated environment).',
        { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } },
      ),
      requestId,
    );
  }

  if (isPublic) {
    return nextWithRequestId();
  }

  // 静态资源直接放行（只放行明确的固定路径前缀，不再按扩展名通配，
  // 否则未认证用户可通过 `/avatars/xxx.png` 等路径绕过鉴权读 public 目录）。
  // 注意：这里只放行 `/_next/static/`，不能放宽到整个 `/_next/` 前缀——
  // `/_next/image`（图片优化端点）可通过 `?url=` 参数读取 public 下的用户文件
  // （如 /generated/xxx.png），必须经过下方鉴权才能访问。
  if (
    pathname.startsWith('/_next/static/') ||
    pathname === '/favicon.ico' ||
    pathname.startsWith('/favicon') ||
    pathname.startsWith('/icons/') ||
    pathname === '/manifest.json' ||
    pathname === '/sw.js' ||
    pathname === '/robots.txt'
  ) {
    return nextWithRequestId();
  }

  // 读取服务端撤销点。getAuthMinIat 失败时回落到 0 = 不做撤销检查，
  // 避免 SQLite IO 异常导致所有用户被踢下线。
  let minIat = 0;
  try {
    minIat = getAuthMinIat();
  } catch (err) {
    console.error('[proxy] getAuthMinIat failed, skipping revocation check:', err);
  }

  // 验证 cookie 中的签名 token（HMAC，常量时间比较，不再存放密码原文）
  const token = request.cookies.get(AUTH_COOKIE_NAME)?.value;
  const valid = await verifyAuthToken(token, { minIat });
  if (valid) {
    // 兼容旧数据：/avatars/xxx、/generated/xxx 和 /attachments/xxx 重写到 /api/files/...
    // 该兼容入口必须在认证通过后执行，避免旧静态资源路径绕过访问密码。
    if (pathname.startsWith('/avatars/') || pathname.startsWith('/generated/') || pathname.startsWith('/attachments/')) {
      const rewriteUrl = new URL(`/api/files${pathname}`, request.url);
      return attachRequestId(NextResponse.rewrite(rewriteUrl, { request: { headers: forwardedHeaders } }), requestId);
    }

    return nextWithRequestId();
  }

  // API 请求未认证时返回 401，而不是重定向
  if (pathname.startsWith('/api/')) {
    return attachRequestId(NextResponse.json({ error: '未授权，请先登录' }, { status: 401 }), requestId);
  }

  // 页面请求重定向到登录页
  const loginUrl = new URL('/login', request.url);
  loginUrl.searchParams.set('from', pathname);
  return attachRequestId(NextResponse.redirect(loginUrl), requestId);
}

export const config = {
  // 注意：Next.js 16 Proxy 始终运行在 Node.js 运行时，不能（也不需要）显式设置 `runtime`。
  // 这里之所以可以直接 import better-sqlite3（getAuthMinIat → getDb）就是因为 Node runtime。
  matcher: [
    /*
     * 匹配所有路径，除了：
     * - _next/static（静态文件）
     * - favicon.ico
     * - api/import（最高 200MB 的大体积备份导入；排除在 proxy 外以避免 11MB proxy body 缓冲截断，
     *   由 src/app/api/import/route.ts 自行执行鉴权、CSRF Content-Type 校验与 x-request-id 处理）
     * 注意：_next/image（图片优化端点）必须留在 matcher 内——
     * 它可经 `?url=` 读取 public 下的用户文件，若排除在 matcher 外会绕过鉴权。
     */
    '/((?!_next/static|favicon.ico|api/import(?:/|$)).*)',
  ],
};

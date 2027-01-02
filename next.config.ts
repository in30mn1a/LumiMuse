import type { NextConfig } from "next";

// 仅在开发模式下需要允许 'unsafe-eval' 以支持 React Refresh / Next.js HMR
const isDev = process.env.NODE_ENV !== "production";

/**
 * 全站默认 CSP（Content-Security-Policy）策略。
 *
 * 关键决策：
 * - script-src：开发模式开 'unsafe-eval'（HMR 需要），生产模式收紧
 * - script/style 都开 'unsafe-inline'：Next.js 仍会注入内联脚本与 styled-jsx；
 *   未来若全面切换到 nonce，可在此移除
 * - img-src：仅允许同源（本地上传、头像、生图、附件）以及 data:/blob:（客户端预览与 base64），
 *   移除裸 https: 以阻止 Markdown 图片等途径触发第三方外传请求；
 *   注意：收紧后，旧版导入角色卡中的远程 HTTPS 头像 URL 将不再自动加载，需改为本地保存的头像资源
 * - connect-src：浏览器端不出站——所有 LLM / SD WebUI 上游调用都在服务端
 *   API route 完成（前端 fetch 全部指向同源 /api/*），生产环境仅允许 'self'，
 *   移除裸 https: / wss:（防止页面被注入脚本后把本地数据外传到任意域）；
 *   仅开发模式允许 ws: 供 Next.js HMR 使用
 * - font-src：允许同源（自托管霞鹜文楷 /fonts/lxgw）+ data: + Google Fonts（Quicksand）
 * - style-src：除同源外允许 Google Fonts（Quicksand，layout.tsx 通过 <link> 引入）
 * - frame-ancestors 'none'：禁止被 iframe 嵌入
 */
const cspDirectives: Array<[string, string]> = [
  ["default-src", "'self'"],
  [
    "script-src",
    isDev
      ? "'self' 'unsafe-inline' 'unsafe-eval'"
      : "'self' 'unsafe-inline'",
  ],
  ["style-src", "'self' 'unsafe-inline' https://fonts.googleapis.com"],
  ["img-src", "'self' data: blob:"],
  ["font-src", "'self' data: https://fonts.gstatic.com"],
  // connect-src 收窄为数据外传防护：上游调用全在服务端，浏览器端只需同源。
  // 开发模式额外放开 ws:（Next.js HMR websocket，端口运行时分配无法穷举）。
  ["connect-src", isDev ? "'self' ws:" : "'self'"],
  ["frame-ancestors", "'none'"],
  ["base-uri", "'self'"],
  ["form-action", "'self'"],
  ["object-src", "'none'"],
];

const contentSecurityPolicy = cspDirectives
  .map(([k, v]) => `${k} ${v}`)
  .join("; ");

const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: contentSecurityPolicy,
  },
  {
    key: "X-Frame-Options",
    value: "DENY",
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  },
  ...(isDev
    ? []
    : [
        {
          key: "Strict-Transport-Security",
          // 不含 includeSubDomains：同域名下的其他自托管服务可能只有 HTTP。
          value: "max-age=31536000",
        },
      ]),
];

const nextConfig: NextConfig = {
  // 隐藏 X-Powered-By: Next.js 响应头
  poweredByHeader: false,
  // Docker 部署时使用 standalone 模式，生成最小化的独立运行包
  output: "standalone",
  // 数据库和用户媒体由运行时创建或挂载，不随服务端代码打包。
  outputFileTracingExcludes: {
    "/*": ["./data/**/*", "./public/generated/**/*", "./public/avatars/**/*", "./public/attachments/**/*"],
  },
  // sharp 在运行时动态链接 libvips，文件追踪只会带上 .node，漏掉 .dll / .so，需显式包含。
  outputFileTracingIncludes: {
    "/api/files/**": ["./node_modules/@img/sharp-*/**/*"],
  },
  // 本地使用时隐藏 Next.js 开发工具悬浮按钮
  devIndicators: false,
  experimental: {
    // 不让 next dev 往 AGENTS.md 写入升级提醒
    agentUpgrade: false,
    // Next.js 16 的 proxy（中间件）会自动缓冲请求 body 以支持多次读取，
    // 默认上限 10MB。这里设为 11MB，以容纳 /api/upload 的 10MB 文件加上 multipart 表单开销；
    // /api/import（最高 200MB）已从 src/proxy.ts 的 matcher 排除，不经 proxy 缓冲，
    // 由路由自身直接完成鉴权、CSRF 校验与体积限制。
    proxyClientMaxBodySize: '11mb',
  },
  async headers() {
    return [
      {
        // 全站默认头
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;

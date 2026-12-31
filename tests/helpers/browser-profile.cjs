const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');

function resolveBrowserProfile(tmpRoot, env = process.env, platform = process.platform) {
  const shared = platform === 'win32' && env.GITHUB_ACTIONS !== 'true';
  // 本机 Windows 固定使用独立共享目录；CI 的浏览器配置持续写盘，放到测试目录避免触发源码监听。
  const profile = shared ? 'E:\\AI-Browser\\Shared' : path.join(tmpRoot, '.next', 'test-chromium');
  return { shared, profile };
}

async function withBrowser(tmpRoot, baseUrl, run) {
  const { shared, profile } = resolveBrowserProfile(tmpRoot);
  if (!shared) fs.mkdirSync(profile, { recursive: true });
  for (let dir = profile; ; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir);
    assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Invalid browser profile directory: ' + dir);
    assert.equal(fs.realpathSync.native(dir), dir, 'Redirected browser profile: ' + dir);
    if (path.dirname(dir) === dir) break;
  }
  if (shared && process.platform === 'win32') {
    const escapedProfile = profile.replace(/'/g, "''");
    // 只返回独立配置是否被占用，不读取其他窗口内容或连接调试端口。
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      `$filter = "Name = 'chrome.exe' OR Name = 'chromium.exe' OR Name = 'msedge.exe'"`,
      `$busy = Get-CimInstance Win32_Process -Filter $filter | Where-Object {`,
      `  ($_.CommandLine -replace '/', '\\') -like '*${escapedProfile}*'`,
      '}',
      'if ($busy) { throw "The shared Chromium profile is in use" }',
    ].join('\n')], { windowsHide: true });
  }

  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport: { width: 1366, height: 850 },
    hasTouch: true, locale: 'zh-CN', serviceWorkers: 'block',
  });
  try {
    context.setDefaultTimeout(30_000);
    const page = context.pages()[0];
    await page.goto('chrome://version/');
    const actual = await page.locator('#profile_path').innerText();
    assert.equal(path.dirname(actual.trim()), profile, 'Chromium used an unexpected profile');
    await context.route('**/*', route => new URL(route.request().url()).origin === baseUrl
      ? route.continue() : route.abort());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await run(page);
    assert.deepEqual(errors, [], 'Uncaught errors in the chat page');
  } finally {
    await context.close();
  }
}

module.exports = { resolveBrowserProfile, withBrowser };

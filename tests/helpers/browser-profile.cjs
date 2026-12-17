const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');

async function withBrowser(tmpRoot, baseUrl, run) {
  const shared = process.platform === 'win32' && process.env.GITHUB_ACTIONS !== 'true';
  // CI 的浏览器配置持续写盘，放到构建目录避免触发源码监听。
  const profile = shared ? 'E:\\AI-Browser\\Shared' : path.join(tmpRoot, '.next', 'test-chromium');
  if (!shared) fs.mkdirSync(profile);
  for (let dir = profile; ; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir);
    assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Invalid browser profile directory: ' + dir);
    assert.equal(fs.realpathSync.native(dir), dir, 'Redirected browser profile: ' + dir);
    if (path.dirname(dir) === dir) break;
  }
  if (shared) {
    // 只返回独立配置是否被占用，不读取其他窗口内容或连接调试端口。
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      `$filter = "Name = 'chrome.exe' OR Name = 'chromium.exe' OR Name = 'msedge.exe'"`,
      `$busy = Get-CimInstance Win32_Process -Filter $filter | Where-Object {`,
      `  ($_.CommandLine -replace '/', '\\') -like '*${profile}*'`,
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

module.exports = { withBrowser };

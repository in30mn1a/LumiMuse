const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { expect: playwrightExpect } = require('@playwright/test');
const { requestJson, withIsolatedNext } = require('./helpers/isolated-next.cjs');
const { withBrowser } = require('./helpers/browser-profile.cjs');

// Next 开发服务首次访问路由时要编译，尤其在全量测试并行运行时。
const expect = playwrightExpect.configure({ timeout: 30_000 });
const button = (scope, name) => scope.getByRole('button', { name, exact: typeof name === 'string' });
const row = (page, text) => page.locator('[data-virtual-index]').filter({ hasText: text });

function imageVersion(width, height) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="teal"/></svg>`;
  return { id: 'v' + width, prompt: 'fixture', url: 'data:image/svg+xml,' + encodeURIComponent(svg) };
}

async function seed(baseUrl, modelUrl) {
  const settings = await requestJson(baseUrl, '/api/settings', {
    method: 'PUT',
    body: {
      api_base: modelUrl, api_key: 'test-only', model: 'local-fixture',
      memory_trigger_interval_enabled: false, memory_trigger_keyword_enabled: false,
    },
  });
  assert.equal(settings.status, 200, settings.raw);
  const history = Array.from({ length: 62 }, (_, i) => ({
    id: 'm' + i, seq: i + 1, role: i < 60 ? 'assistant' : 'user', content: '分页记录 ' + (i + 1),
    created_at: new Date(2021, 5, 10, 12, 0, i).toISOString(),
  }));
  const picture = {
    role: 'assistant', content: '图片记录',
    metadata: { generatedImages: [{
      id: 'gallery', status: 'ready', prompt: 'fixture', activeVersion: 0,
      versions: [imageVersion(240, 180), imageVersion(180, 240)],
    }] },
  };
  const result = await requestJson(baseUrl, '/api/import', {
    method: 'POST',
    body: {
      version: 4, character: { id: 'fiction', name: '浏览器测试角色', reply_suggestions_enabled: true },
      conversations: [
        { id: 'history', character_id: 'fiction', title: '长对话', sort_order: 0, messages: history },
        { id: 'photos', character_id: 'fiction', title: '相册对话', sort_order: 1, messages: [picture] },
      ],
    },
  });
  assert.equal(result.json?.messagesImported, 63, result.raw);
}

async function checkHistory(page) {
  await expect(page.getByText('分页记录 62', { exact: true })).toBeInViewport();
  await expect(page.getByText('分页记录 1', { exact: true })).toHaveCount(0);
  const scroller = page.locator('section div.overflow-y-auto.overscroll-contain');
  // 用真实滚轮中断首次进入会话的自动滚底，直接写 scrollTop 不会产生用户操作。
  await scroller.hover();
  const [older] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).searchParams.get('before_seq') === '3'),
    page.mouse.wheel(0, -10000),
  ]);
  expect(older.ok()).toBe(true);
  await expect(page.getByText('分页记录 1', { exact: true })).toBeAttached();
  await expect(page.getByText('分页记录 3', { exact: true })).toBeInViewport();
  await page.mouse.wheel(0, -10000);
  await expect(page.getByText('分页记录 1', { exact: true })).toBeInViewport();
}

async function checkCounts(page) {
  for (const [before, action, after] of [[2, '标记已提取 (1)', 1], [1, '重置选中 (1)', 2]]) {
    await button(page, before + ' 条待提取').click();
    await page.getByRole('checkbox', { name: /分页记录 62/ }).click();
    await button(page, action).click();
    await expect(button(page, after + ' 条待提取')).toBeVisible();
  }
}

async function checkReplyLayout(page, turn) {
  const group = page.getByRole('group', { name: '快捷回复' });
  const insertButtons = group.locator('button[title="填入输入框编辑"]');
  await expect(insertButtons).toHaveText([`好呀 ${turn}`, `继续说说 ${turn}`, `换个话题吧，我想聊聊周末要不要一起去海边看日落 ${turn}`]);
  const chips = group.locator('> div');
  const boxes = await chips.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
  for (const [i, box] of boxes.entries()) {
    if (i) assert.ok(box.top > boxes[i - 1].bottom);
    assert.ok(Math.abs(box.right - boxes[0].right) < 1);
    assert.ok(box.left >= 0 && box.right <= page.viewportSize().width);
  }
}

async function checkChat(page) {
  const input = page.locator('textarea.textarea-rich:visible');
  await input.fill('测试提问');
  await button(page, '发送').click();
  const original = row(page, '模拟回复 1');
  await expect(original).toBeVisible();
  await checkReplyLayout(page, 1);
  // 回复刚出现时页面还在滚底。Playwright 点击重试会自行滚动页面，等同于用户上翻，会让跟随停止，因此直接派发点击。
  await button(original, '重新生成').evaluate(node => node.click());
  const updated = row(page, '模拟回复 2');
  await expect(updated).toBeVisible();
  await expect(button(page, '继续说说 2')).toBeInViewport({ timeout: 5000 });
  await expect(original).toHaveCount(0);
  await button(updated, '编辑消息').click();
  const editing = page.locator('[data-virtual-index]').filter({ has: page.locator('textarea') });
  await editing.locator('textarea').fill('手动修改的回复');
  await button(editing, '保存').click();
  const edited = row(page, '手动修改的回复');
  await expect(button(page, '继续说说 2')).toHaveCount(0);
  // 第一次只删编辑后的版本，恢复原回复。再删一次才应移除整条消息。
  const dialog = page.getByRole('dialog');
  for (const reply of [edited, original]) {
    await expect(reply).toBeVisible();
    await button(reply, '删除消息').click();
    await button(dialog, '删除').click();
    await expect(dialog).toHaveCount(0);
    await expect(reply).toHaveCount(0);
  }
  await expect(row(page, '模拟回复')).toHaveCount(0);
  await expect(row(page, '测试提问')).toHaveCount(1);
}

async function checkQuickReplies(page) {
  const input = page.locator('textarea.textarea-rich:visible');
  await input.fill('接下来呢？');
  await button(page, '发送').tap();
  const replies = page.getByRole('group', { name: '快捷回复' });
  await checkReplyLayout(page, 3);
  // 点击建议正文填入输入框但不直接发送
  await button(replies, '好呀 3').tap();
  await expect(input).toHaveValue('好呀 3');
  await expect(row(page, '好呀 3')).toHaveCount(0);
  // 改写草稿后点击另一条的直接发送图标，发送该建议且保留输入框草稿
  await input.fill('还没写完的草稿');
  await button(replies, '直接发送：继续说说 3').tap();
  await expect(row(page, '继续说说 3')).toHaveCount(1);
  await expect(input).toHaveValue('还没写完的草稿');
  await expect(button(replies, '继续说说 4')).toBeInViewport();
  await expect(button(replies, '好呀 3')).toHaveCount(0);
  await expect(row(page, 'REPLIES')).toHaveCount(0);
}

async function checkDateJump(page) {
  await button(page, '搜索').tap();
  const dialog = page.getByRole('dialog');
  await button(dialog, '按日期跳转').tap();
  await dialog.getByLabel('年份').fill('2021');
  await dialog.getByLabel('月份').selectOption('6');
  await expect(dialog.getByRole('radio', { name: '2021年6月10日' })).toBeEnabled();
  await expect(dialog.getByRole('radio', { name: '2021年6月9日' })).toBeDisabled();
  await expect(dialog.getByText('9', { exact: true })).toHaveCSS('opacity', '0.5');
  await expect(button(dialog, '跳转')).toBeDisabled();
  await dialog.getByText('10', { exact: true }).tap();
  await button(dialog, '跳转').tap();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('分页记录 1', { exact: true })).toBeInViewport();
  await expect(page.getByRole('group', { name: '快捷回复' })).toHaveCount(0);
}

async function checkMobile(page) {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => matchMedia('(hover: none) and (pointer: coarse)').matches)).toBe(true);
  const input = page.locator('textarea.textarea-rich:visible');
  const send = button(page, '发送');
  await expect(send).toBeInViewport();
  expect(await input.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
  await input.fill('第一行');
  await input.press('Enter');
  await expect(input).toHaveValue('第一行\n');
  await input.fill('');
  await expect(send).toBeDisabled();
  await page.locator('input[type=file][accept*=".txt"]').setInputFiles({
    name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('test'),
  });
  await expect(send).toBeEnabled();
  await button(page, '移除 note.txt').tap();
  await expect(send).toBeDisabled();
}

async function checkGallery(page) {
  await button(page, /^打开大图/).tap();
  const modal = page.getByRole('dialog', { name: '图片预览' });
  const image = modal.locator('img');
  await expect(image).toHaveJSProperty('naturalWidth', 240);
  await expect(modal.locator('.touch-pinch-zoom')).toHaveCSS('touch-action', /pinch-zoom/);
  await button(modal, '下一张图片').click();
  await expect(image).toHaveJSProperty('naturalWidth', 180);
  await button(modal, '上一张图片').click();
  await expect(image).toHaveJSProperty('naturalWidth', 240);
  const box = await image.boundingBox();
  const position = { x: box.width * 0.6, y: box.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.25 });
    await expect.poll(() => page.evaluate(() => visualViewport.scale)).toBeGreaterThan(1);
    await image.click({ position });
    await expect(image).toHaveAttribute('alt', /第 1 张/);
    await expect(image).toHaveJSProperty('naturalWidth', 240);
  } finally {
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await cdp.detach();
  }
  await expect.poll(() => page.evaluate(() => visualViewport.scale)).toBe(1);
  await image.click({ position });
  await expect(image).toHaveJSProperty('naturalWidth', 180);
  await button(modal, '关闭').click();
  await expect(modal).toHaveCount(0);
}

test('Playwright · 真实聊天页面', async t => {
  // 只替换上游模型，保留真实的 /api/chat、流式解析、SQLite 和刷新链路。
  let replies = 0;
  const model = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const delta = { content: '模拟回复 ' + (++replies) };
    if (replies === 2) delta.content += '\n' + '重新生成的回复比原来更长。\n'.repeat(32);
    if (body.includes('[REPLIES]')) {
      delta.content += `\n[REPLIES]\n继续说说 ${replies}\n换个话题吧，我想聊聊周末要不要一起去海边看日落 ${replies}\n好呀 ${replies}\n[/REPLIES]`;
    }
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\ndata: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  await withIsolatedNext('browser-chat', async (baseUrl, tmpRoot) => {
    // 与数据准备并行编译首页，数据就绪后再让浏览器加载，避免读到空会话。
    const [home] = await Promise.all([
      fetch(baseUrl, { method: 'HEAD', signal: AbortSignal.timeout(120_000) }),
      seed(baseUrl, 'http://127.0.0.1:' + model.address().port + '/v1'),
    ]);
    assert.equal(home.status, 200);
    await withBrowser(tmpRoot, baseUrl, async page => {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 120_000 });
      await page.getByText('浏览器测试角色', { exact: true }).click();
      await t.test('上拉历史并显示最早消息', () => checkHistory(page));
      await t.test('标记与重置提取状态后同步计数', () => checkCounts(page));
      await button(page, /展开对话列表/).click();
      await button(page, /相册对话/).click();
      await expect(row(page, '图片记录')).toBeVisible();
      await expect(row(page, '分页记录')).toHaveCount(0);
      await t.test('发送、重新生成、编辑和删除消息', () => checkChat(page));
      await t.test('触屏输入换行和附件移除', () => checkMobile(page));
      await t.test('灯箱切换图片，放大后点击不翻页', () => checkGallery(page));
      await t.test('点选快捷回复只发送选中项并保留草稿', () => checkQuickReplies(page));
      await t.test('从搜索日历跨对话跳转到当日首条消息', () => checkDateJump(page));
    });
  }, { env: { ALLOW_LOCAL_NETWORK: '1' } });
});

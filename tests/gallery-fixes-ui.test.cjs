const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { resolveObjectURL } = require('node:buffer');
const React = require('react');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;

Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });

const { act, cleanup, fireEvent, render, waitFor, within } = require('@testing-library/react');
const userEvent = require('@testing-library/user-event').default;

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

function loadTypeScript(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
}

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

const zh = require('../src/lib/i18n.ts').default.zh;
const translate = key => zh[key] ?? key;

function format(template, params = {}) {
  return String(template).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''));
}

const mocks = {
  'next/link': {
    __esModule: true,
    default: ({ href, children, ...rest }) => React.createElement('a', { href, ...rest }, children),
  },
  'react-markdown': { __esModule: true, default: ({ children }) => React.createElement('div', null, children) },
  'remark-gfm': { __esModule: true, default: () => {} },
};

let routerPush = () => {};
let showToastImpl = () => {};
let copyImpl = async () => {};

mocks['next/navigation'] = { useRouter: () => ({ push: href => routerPush(href) }) };
mocks['@/lib/i18n-context'] = { useTranslation: () => ({ t: translate }) };
mocks['@/lib/i18n'] = { formatTemplate: format, default: require('../src/lib/i18n.ts').default };
mocks['@/components/ui/Toast'] = { useToast: () => ({ showToast: (msg, type) => showToastImpl(msg, type) }) };
mocks['@/lib/clipboard'] = { copyTextToClipboard: text => copyImpl(text) };

function loadWithMocks(request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, parent, isMain);
}
Module._load = loadWithMocks;

function clearModules(relativePaths) {
  for (const rel of relativePaths) {
    const resolved = require.resolve(path.join(root, rel));
    delete require.cache[resolved];
  }
}

const LIGHTBOX_MODULE = 'src/components/chat/ImageLightbox.tsx';
const GALLERY_MODULE = 'src/components/gallery/GalleryView.tsx';
const INPUT_MODULE = 'src/components/chat/ChatInput.tsx';
const CHATVIEW_MODULE = 'src/components/chat/ChatView.tsx';

function clearUiModules() {
  clearModules([
    LIGHTBOX_MODULE,
    GALLERY_MODULE,
    'src/lib/image-zip-download.ts',
    INPUT_MODULE,
    CHATVIEW_MODULE,
    'src/components/chat/ImageGenCard.tsx',
  ]);
}

test.afterEach(async () => {
  cleanup();
  await act(async () => {});
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
});

function loadGalleryView(deps = {}) {
  clearUiModules();
  const localMocks = {
    '@/lib/image-blob-cache': {
      peekImageBlob: () => undefined,
      peekImageBlobUrl: url => url,
      warmImageBlob: async url => url,
      warmImageBlobs: () => {},
      forgetImageBlobs: async () => {},
      isInMemoryImageSrc: () => false,
      ...(deps.imageBlobCache ?? {}),
    },
    '@/lib/character-image-list-cache': {
      resetCharacterImageListCache: () => {},
      ...(deps.characterImageCache ?? {}),
    },
  };
  Object.assign(mocks, localMocks);
  try {
    return require(path.join(root, GALLERY_MODULE)).default;
  } finally {
    for (const key of Object.keys(localMocks)) delete mocks[key];
  }
}

function loadImageLightbox() {
  clearModules([LIGHTBOX_MODULE, 'src/components/chat/ReservedChatImage.tsx']);
  return require(path.join(root, LIGHTBOX_MODULE)).default;
}

function makeItem(n) {
  return {
    url: `/api/files/generated/gallery-img-${n}.png`,
    prompt: `prompt number ${n}`,
    characterId: 'char-1',
    characterName: 'Alice',
    conversationId: n <= 24 ? 'conv-1' : 'conv-2',
    conversationTitle: 'Gallery chat',
    messageId: `msg-${n}`,
    imageId: `img-${n}`,
    versionId: `ver-${n}`,
    createdAt: '2026-03-05T12:00:00.000Z',
    referenceCount: 1,
    references: [],
  };
}

test('1. Lightbox delete requires confirmation via ConfirmModal, explains removing references from all conversations, and keeps lightbox intact on cancel', async () => {
  const user = userEvent.setup({ document });
  const deleted = [];
  let closed = 0;
  const ImageLightbox = loadImageLightbox();

  const images = [makeItem(1)];
  render(React.createElement(ImageLightbox, {
    images: images.map(i => ({ ...i, id: i.versionId })),
    initialIndex: 0,
    onClose: () => { closed += 1; },
    onDelete: idx => deleted.push(idx),
    onNotify: (msg, type) => showToastImpl(msg, type),
  }));

  const lightboxDialog = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imagePreviewTitle') }));
  await user.click(within(lightboxDialog).getByRole('button', { name: translate('message.imageDeleteTitle') }));

  // 必须出现确认弹窗，且大图不能立即删除或关闭
  const confirmDialog = await waitFor(() => {
    const d = within(document.body).queryByRole('dialog', { name: translate('message.imageDeleteTitle') });
    assert.ok(d, 'expected single-image delete ConfirmModal to open');
    return d;
  });
  assert.equal(deleted.length, 0, 'clicking delete must not delete before confirming');
  assert.equal(closed, 0, 'lightbox must stay open while confirmation is pending');

  // 确认弹窗文案明确说明会移除所有对话中的引用
  assert.ok(confirmDialog.textContent.includes('所有对话'), `confirm message must mention all conversations: ${confirmDialog.textContent}`);
  // 确认弹窗叠在大图之上，且大图处于 suspended（aria-hidden=true），Esc 只关确认弹窗
  const confirmPortal = confirmDialog.closest('[data-modal-portal]');
  assert.ok(confirmPortal, 'confirm modal renders via Modal portal');
  const lightboxPortal = lightboxDialog.closest('[data-modal-portal]');
  assert.ok(lightboxDialog.getAttribute('aria-hidden') === 'true', 'underlying lightbox must be suspended');

  // 取消确认：不删除，确认弹窗关闭，大图恢复焦点且未关闭
  await user.click(within(confirmDialog).getByRole('button', { name: translate('common.cancel') }));
  await waitFor(() => {
    assert.ok(within(document.body).queryByRole('dialog', { name: translate('message.imageDeleteTitle') }) === null);
  });
  assert.equal(deleted.length, 0);
  assert.equal(closed, 0);

  // 再次点删除并确认：触发 onDelete，大图正常关闭
  await user.click(within(lightboxDialog).getByRole('button', { name: translate('message.imageDeleteTitle') }));
  const confirmAgain = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imageDeleteTitle') }));
  await user.click(within(confirmAgain).getByRole('button', { name: translate('gallery.deleteConfirmAction') }));
  await waitFor(() => {
    assert.deepEqual(deleted, [0]);
    assert.equal(closed, 1);
  });
});

test('1b. GalleryView lightbox delete shows confirmation and clears chat message cache on confirm', async t => {
  const user = userEvent.setup({ document });
  const item = makeItem(1);
  const deletedUrls = [];
  const forgottenBlobs = [];
  const messageCache = require(path.join(root, 'src/lib/chat-message-cache.ts'));
  // 预置聊天缓存中的图片引用，确认删除后同步失效（用真实缓存函数验证）
  messageCache.clearCachedMessages();
  messageCache.writeCachedMessages('conv-1', {
    messages: [{
      id: 'msg-1',
      conversation_id: 'conv-1',
      role: 'assistant',
      content: '',
      created_at: item.createdAt,
      metadata: { generatedImages: [{ id: item.imageId, url: item.url, prompt: item.prompt }] },
    }],
    hasMore: false,
    oldestSeq: 1,
  });
  t.after(() => messageCache.clearCachedMessages());
  assert.ok(messageCache.getCachedMessagesSnapshot('conv-1') !== null);

  const GalleryView = loadGalleryView({
    imageBlobCache: {
      forgetImageBlobs: async urls => { forgottenBlobs.push(...urls); },
    },
  });

  t.mock.method(global, 'fetch', async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === '/api/characters') {
      return Response.json([{ id: 'char-1', name: 'Alice' }]);
    }
    if (urlStr.startsWith('/api/images') && (!init.method || init.method === 'GET')) {
      return Response.json({ items: [item], total: 1, page: 1, pageSize: 24, totalPages: 1, hasMore: false });
    }
    if (urlStr === '/api/images' && init.method === 'DELETE') {
      deletedUrls.push(...JSON.parse(String(init.body)).items.map(i => i.url));
      return Response.json({ ok: true, deletedCount: 1, deletedUrls: [item.url] });
    }
    return new Response('{}', { status: 404 });
  });

  const toasts = [];
  showToastImpl = (msg, type) => toasts.push({ msg, type });
  const view = render(React.createElement(GalleryView));
  const openButton = await view.findAllByRole('button', { name: format(zh['gallery.openImageAria'], { character: 'Alice', title: 'Gallery chat' }) });
  await user.click(openButton[0]);

  const lightboxDialog = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imagePreviewTitle') }));
  await user.click(within(lightboxDialog).getByRole('button', { name: translate('message.imageDeleteTitle') }));

  // 未确认前不得发 DELETE 请求
  assert.deepEqual(deletedUrls, []);
  const confirmDialog = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imageDeleteTitle') }));
  await user.click(within(confirmDialog).getByRole('button', { name: translate('gallery.deleteConfirmAction') }));

  await waitFor(() => {
    assert.deepEqual(deletedUrls, [item.url]);
  });
  assert.ok(messageCache.getCachedMessagesSnapshot('conv-1') === null, 'deleting from gallery must invalidate chat message cache');
  assert.deepEqual(forgottenBlobs, [
    item.url,
    `${item.url}?w=384&fmt=webp`,
    `${item.url}?w=512&fmt=webp`,
  ]);
});

test('2. Cross-page selection downloads all selected images in a single zip and button count matches', async t => {
  const user = userEvent.setup({ document });
  const JSZip = require('jszip');
  const allItems = Array.from({ length: 30 }, (_, i) => makeItem(i + 1));
  const requestedUrls = [];
  let archiveBlob = null;

  const GalleryView = loadGalleryView();
  t.mock.method(global, 'fetch', async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === '/api/characters') return Response.json([{ id: 'char-1', name: 'Alice' }]);
    if (urlStr.startsWith('/api/images') && (!init.method || init.method === 'GET')) {
      const u = new URL(urlStr, 'http://localhost');
      const page = Number(u.searchParams.get('page') || 1);
      const pageSize = Number(u.searchParams.get('pageSize') || 24);
      const items = allItems.slice((page - 1) * pageSize, page * pageSize);
      return Response.json({ items, total: allItems.length, page, pageSize, totalPages: 2, hasMore: page < 2 });
    }
    if (urlStr.startsWith('/api/files/generated/')) {
      requestedUrls.push(urlStr);
      return new Response(`content-of-${urlStr.split('/').pop()}`, { headers: { 'Content-Type': 'image/png' } });
    }
    return new Response('{}', { status: 404 });
  });
  t.mock.method(URL, 'revokeObjectURL', () => {});
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function captureDownload() {
    if (this.download && this.download.endsWith('.zip')) {
      archiveBlob = resolveObjectURL(this.href);
    }
  });

  const view = render(React.createElement(GalleryView));
  await view.findAllByRole('button', { name: format(zh['gallery.openImageAria'], { character: 'Alice', title: 'Gallery chat' }) });

  // 选中当前页全部 24 张（通过全选按钮）
  await user.click(view.getByRole('button', { name: zh['chat.imageSelectAll'] }));
  assert.ok(view.getByRole('button', { name: format(zh['chat.imageDownloadSelected'], { count: 24 }) }));

  // 翻到第 2 页，选中剩余 6 张（页码按钮在 ModalPagination 里）
  await user.click(view.getByRole('button', { name: zh['common.nextPage'] }));
  await waitFor(() => assert.equal(view.container.querySelectorAll('img').length, 6));

  const selectButtons = view.getAllByRole('button', { name: zh['chat.imageSelect'] });
  assert.equal(selectButtons.length, 6);
  for (const btn of selectButtons) await user.click(btn);

  // 按钮数字显示跨页总数 30
  const downloadButton = view.getByRole('button', { name: format(zh['chat.imageDownloadSelected'], { count: 30 }) });
  await user.click(downloadButton);

  await waitFor(() => assert.ok(archiveBlob, 'expected a zip download to be triggered'));
  const zip = await JSZip.loadAsync(await archiveBlob.arrayBuffer());
  const names = Object.keys(zip.files).filter(name => !zip.files[name].dir).sort();
  assert.equal(names.length, 30, `expected 30 files in zip, got ${names.length}: ${names.join(',')}`);
  assert.equal(requestedUrls.length, 30, 'must fetch blobs for all 30 selected images across both pages');
  assert.equal(await zip.file('gallery-img-25.png').async('string'), 'content-of-gallery-img-25.png');
  assert.equal(await zip.file('gallery-img-30.png').async('string'), 'content-of-gallery-img-30.png');
});

test('4b. GalleryView sends browser-local date boundary ISO timestamps in GET /api/images query', async t => {
  const previousTz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  t.after(() => {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  });

  const requestedImageUrls = [];
  const GalleryView = loadGalleryView();
  t.mock.method(global, 'fetch', async url => {
    const urlStr = String(url);
    if (urlStr === '/api/characters') return Response.json([{ id: 'char-1', name: 'Alice' }]);
    if (urlStr.startsWith('/api/images')) {
      requestedImageUrls.push(urlStr);
      return Response.json({ items: [], total: 0, page: 1, pageSize: 24, totalPages: 1, hasMore: false });
    }
    return new Response('{}', { status: 404 });
  });

  const view = render(React.createElement(GalleryView));
  await waitFor(() => assert.ok(requestedImageUrls.length >= 1));

  fireEvent.change(view.getByLabelText(zh['gallery.fromDate']), { target: { value: '2026-03-05' } });
  fireEvent.change(view.getByLabelText(zh['gallery.toDate']), { target: { value: '2026-03-05' } });

  await waitFor(() => {
    const last = requestedImageUrls[requestedImageUrls.length - 1];
    assert.ok(last.includes('from=2026-03-04T16%3A00%3A00.000Z') || new URL(last, 'http://localhost').searchParams.get('from') === '2026-03-04T16:00:00.000Z', `from param must be local midnight in UTC: ${last}`);
    assert.equal(new URL(last, 'http://localhost').searchParams.get('to'), '2026-03-05T15:59:59.999Z', `to param must be local end-of-day in UTC: ${last}`);
  });
});

test('6b. Cross-page batch delete deletes all selected URLs and invalidates chat message cache', async t => {
  const user = userEvent.setup({ document });
  const allItems = Array.from({ length: 28 }, (_, i) => makeItem(i + 1));
  let remaining = [...allItems];
  let deletedBody = null;

  const messageCache = require(path.join(root, 'src/lib/chat-message-cache.ts'));
  messageCache.clearCachedMessages();
  messageCache.writeCachedMessages('conv-1', {
    messages: [{
      id: 'msg-cached',
      conversation_id: 'conv-1',
      role: 'assistant',
      content: '',
      created_at: allItems[0].createdAt,
      metadata: { generatedImages: [{ id: 'cached-img', url: allItems[0].url, prompt: 'cached' }] },
    }],
    hasMore: false,
    oldestSeq: 1,
  });
  t.after(() => messageCache.clearCachedMessages());

  const GalleryView = loadGalleryView();
  t.mock.method(global, 'fetch', async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === '/api/characters') return Response.json([{ id: 'char-1', name: 'Alice' }]);
    if (urlStr.startsWith('/api/images') && (!init.method || init.method === 'GET')) {
      const u = new URL(urlStr, 'http://localhost');
      const page = Number(u.searchParams.get('page') || 1);
      const pageSize = Number(u.searchParams.get('pageSize') || 24);
      return Response.json({
        items: remaining.slice((page - 1) * pageSize, page * pageSize),
        total: remaining.length,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(remaining.length / pageSize)),
        hasMore: false,
      });
    }
    if (urlStr === '/api/images' && init.method === 'DELETE') {
      deletedBody = JSON.parse(String(init.body));
      const urls = new Set(deletedBody.items.map(i => i.url));
      remaining = remaining.filter(item => !urls.has(item.url));
      return Response.json({ ok: true, deletedCount: urls.size, deletedUrls: [...urls] });
    }
    return new Response('{}', { status: 404 });
  });

  const view = render(React.createElement(GalleryView));
  await view.findAllByRole('button', { name: format(zh['gallery.openImageAria'], { character: 'Alice', title: 'Gallery chat' }) });

  await user.click(view.getByRole('button', { name: zh['chat.imageSelectAll'] }));
  await user.click(view.getByRole('button', { name: zh['common.nextPage'] }));
  await waitFor(() => assert.equal(view.container.querySelectorAll('img').length, 4));
  for (const btn of view.getAllByRole('button', { name: zh['chat.imageSelect'] })) await user.click(btn);

  const deleteSelectedBtn = view.getByRole('button', { name: format(zh['chat.imageDeleteSelected'], { count: 28 }) });
  await user.click(deleteSelectedBtn);
  const confirmDialog = await waitFor(() => within(document.body).getByRole('dialog', { name: zh['gallery.deleteConfirmTitle'] }));
  await user.click(within(confirmDialog).getByRole('button', { name: zh['gallery.deleteConfirmAction'] }));

  await waitFor(() => assert.ok(deletedBody !== null, 'batch DELETE request should be sent after confirmation'));
  assert.equal(deletedBody.items.length, 28, 'batch delete must include all 28 selected URLs across pages');
  assert.equal(new Set(deletedBody.items.map(i => i.url)).size, 28);
  assert.ok(messageCache.getCachedMessagesSnapshot('conv-1') === null, 'chat message cache must be cleared after gallery delete');
});

test('8. Non-ASCII and slash-escaped filenames referenced elsewhere are never deleted by /api/images', async t => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  t.after(() => db.close());
  const { __migrateForTests } = require(path.join(root, 'src/lib/db.ts'));
  __migrateForTests(db);

  const unicodeName = '图库 中文图 01.png';
  const slashName = 'plain-shared.png';
  const orphanName = 'real-orphan.png';
  const unicodeUrl = `/api/files/generated/char-1/${unicodeName}`;
  const slashUrl = `/api/files/generated/char-1/${slashName}`;
  const orphanUrl = `/api/files/generated/char-1/${orphanName}`;

  db.prepare("INSERT INTO characters (id, name, avatar_url, created_at, updated_at) VALUES ('char-1', 'A', NULL, '2026', '2026')").run();
  db.prepare("INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES ('conv-1', 'char-1', 'c1', '2026', '2026'), ('conv-2', 'char-1', 'c2', '2026', '2026')").run();

  const insertMsg = db.prepare('INSERT INTO messages (id, conversation_id, role, content, metadata, created_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?)');
  // assistant 消息带 generatedImages（供图库查到并删除），但 unicodeUrl 在一条 user 消息的 JSON 中被 \uXXXX 全转义引用
  const escapedUserMeta = JSON.stringify({
    attachments: [{ type: 'image', url: `/api/files/generated/char-1/${unicodeName}` }],
  }).replace(/[^\x00-\x7F]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  assert.ok(escapedUserMeta.includes('\\u56fe'));

  insertMsg.run('m-user-unicode', 'conv-2', 'user', '用户附件引用', escapedUserMeta, '2026-03-05T00:00:00.000Z', 1);
  insertMsg.run('m-assistant-1', 'conv-1', 'assistant', '', JSON.stringify({
    generatedImages: [
      { id: 'i1', url: unicodeUrl, prompt: 'p1' },
      { id: 'i2', url: slashUrl, prompt: 'p2' },
      { id: 'i3', url: orphanUrl, prompt: 'p3' },
    ],
  }), '2026-03-05T01:00:00.000Z', 2);
  // slashUrl 在另一条消息的历史版本正文（versions.content）里引用，removeGeneratedImageReferences 不会改动历史版本正文
  insertMsg.run('m-version-ref', 'conv-2', 'assistant', '新版回复不带图', JSON.stringify({
    versions: [{ content: `旧回复里有图 ![img](${slashUrl})`, token_count: 3 }],
    activeVersion: 1,
  }), '2026-03-05T02:00:00.000Z', 3);

  const scratchBase = path.join(root, '.tmp-tests');
  fs.mkdirSync(scratchBase, { recursive: true });
  const publicRoot = fs.mkdtempSync(path.join(scratchBase, 'gallery-unicode-'));
  t.after(() => removeTempDir(publicRoot));
  fs.mkdirSync(path.join(publicRoot, 'generated', 'char-1'), { recursive: true });
  for (const name of [unicodeName, slashName, orphanName]) {
    fs.writeFileSync(path.join(publicRoot, 'generated', 'char-1', name), `bytes-${name}`);
  }
  const exists = name => fs.existsSync(path.join(publicRoot, 'generated', 'char-1', name));

  const realStore = require(path.join(root, 'src/lib/local-asset-store.ts'));
  const route = requireFreshRouteWithDb(db, realStore, publicRoot);

  const del = await route.DELETE({
    json: async () => ({ items: [{ url: unicodeUrl }, { url: slashUrl }, { url: orphanUrl }] }),
  });
  assert.equal(del.status, 200);
  assert.equal(exists(unicodeName), true, 'unicode filename escaped as \\uXXXX in user attachment metadata must stay on disk');
  assert.equal(exists(slashName), true, 'filename still referenced by generatedImages in another message must stay on disk');
  assert.equal(exists(orphanName), false, 'unreferenced orphan file should be deleted');
});

function requireFreshRouteWithDb(db, store, publicRoot) {
  const routePath = require.resolve(path.join(root, 'src/app/api/images/route.ts'));
  delete require.cache[routePath];
  Module._load = function loadRouteWithDeps(request, parent, isMain) {
    if (request === 'next/server') return { NextResponse: { json: (body, init = {}) => Response.json(body, { status: init.status ?? 200 }) } };
    if (request === '@/lib/db') return { getDb: () => db };
    if (request === '@/lib/local-asset-store') {
      return {
        ...store,
        deleteUnreferencedLocalAssets: (actualDb, candidates) => {
          assert.equal(actualDb, db);
          return store.deleteUnreferencedLocalAssets(actualDb, candidates, publicRoot);
        },
      };
    }
    return loadWithMocks.call(this, request, parent, isMain);
  };
  try {
    return require(routePath);
  } finally {
    Module._load = loadWithMocks;
    delete require.cache[routePath];
  }
}

test('10b. Lightbox locks body scroll while open and restores previous style after unmount', () => {
  const previousOverflow = document.body.style.overflow;
  document.body.style.overflow = 'scroll';
  try {
    const ImageLightbox = loadImageLightbox();
    const view = render(React.createElement(ImageLightbox, {
      images: [{ ...makeItem(1), id: 'ver-1' }],
      initialIndex: 0,
      onClose() {},
    }));
    assert.equal(document.body.style.overflow, 'hidden', 'body scroll is locked while lightbox is mounted');
    view.unmount();
    assert.equal(document.body.style.overflow, 'scroll', 'body scroll style restored after unmount');
  } finally {
    document.body.style.overflow = previousOverflow;
  }
});

test('3. Reuse prompt copies prompt to clipboard and toasts without touching ChatInput or navigating', async t => {
  const user = userEvent.setup({ document });
  const item = makeItem(7);
  item.prompt = '1girl, solo, sunset, masterpiece';
  const copied = [];
  const toasts = [];
  const pushed = [];
  copyImpl = async text => { copied.push(text); };
  showToastImpl = (msg, type) => toasts.push({ msg, type });
  routerPush = href => { pushed.push(href); };

  let storedJump = null;
  t.mock.method(window.sessionStorage.constructor.prototype, 'setItem', function spySetItem(key, value) {
    if (key === 'lumimuse_gallery_jump') storedJump = value;
  });

  const GalleryView = loadGalleryView();
  t.mock.method(global, 'fetch', async url => {
    const urlStr = String(url);
    if (urlStr === '/api/characters') return Response.json([{ id: 'char-1', name: 'Alice' }]);
    if (urlStr.startsWith('/api/images')) {
      return Response.json({ items: [item], total: 1, page: 1, pageSize: 24, totalPages: 1, hasMore: false });
    }
    return new Response('{}', { status: 404 });
  });

  const view = render(React.createElement(GalleryView));
  await user.click((await view.findAllByRole('button', { name: format(zh['gallery.openImageAria'], { character: 'Alice', title: 'Gallery chat' }) }))[0]);
  const lightboxDialog = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imagePreviewTitle') }));
  const showBtn = within(lightboxDialog).queryByRole('button', { name: zh['lightbox.showDetails'] });
  if (showBtn) await user.click(showBtn);

  await user.click(within(lightboxDialog).getByRole('button', { name: zh['lightbox.copyPrompt'] }));
  await waitFor(() => assert.deepEqual(copied, ['1girl, solo, sunset, masterpiece']));
  assert.ok(toasts.some(entry => entry.msg === zh['lightbox.promptCopied']), `expected promptCopied toast, got ${JSON.stringify(toasts)}`);
  assert.deepEqual(pushed, [], 'copy prompt must not navigate away');
  assert.ok(storedJump === null, 'copy prompt must not write jump prefill payload');
  assert.ok(view.container.querySelector('textarea') === null, 'gallery must not render a prefilled chat textarea');
});

test('3b. ChatInput no longer exposes prefillPrompt props that would inject image tags into the chat box', () => {
  const source = fs.readFileSync(path.join(root, INPUT_MODULE), 'utf8');
  assert.ok(!source.includes('prefillPrompt'), 'ChatInput must not contain prefillPrompt logic');
  const chatViewSource = fs.readFileSync(path.join(root, CHATVIEW_MODULE), 'utf8');
  assert.ok(!chatViewSource.includes('prefillPrompt'), 'ChatView must not forward prefillPrompt');
});

test('7. Lightbox info panel is collapsed by default and toolbar stays on one line on phones; Modal keeps viewportBound=false and scrollable=false', async () => {
  const user = userEvent.setup({ document });
  const ImageLightbox = loadImageLightbox();
  const images = [makeItem(1), makeItem(2)].map(i => ({ ...i, id: i.versionId }));

  const view = render(React.createElement(ImageLightbox, { images, initialIndex: 0, onClose() {} }));
  const dialog = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imagePreviewTitle') }));
  // 默认收起信息面板：不显示提示词正文
  assert.ok(within(dialog).queryByTestId('lightbox-prompt') === null, 'info panel prompt must be hidden by default');
  const infoToggle = within(dialog).getByRole('button', { name: translate('lightbox.showDetails') });
  assert.equal(infoToggle.getAttribute('aria-expanded'), 'false');

  // 顶部工具栏不换行（单行 flex），宽度自适应内容且不被 max-w-full 挤成两行
  const toolbarInner = infoToggle.parentElement;
  assert.ok(toolbarInner.classList.contains('flex-nowrap'), `toolbar must use flex-nowrap, classes: ${toolbarInner.className}`);
  assert.ok(!toolbarInner.classList.contains('flex-wrap'), `toolbar must not use flex-wrap, classes: ${toolbarInner.className}`);

  // 320 宽或大字号时按钮要能收窄，否则最左边的按钮会被挤出屏幕
  for (const button of toolbarInner.querySelectorAll('button')) assert.ok(!button.classList.contains('shrink-0'));
  // 提示条要盖在大图和它的确认弹窗之上
  const layers = file => [...fs.readFileSync(path.join(root, file), 'utf8').matchAll(/z-\[(\d+)\]/g)].map(m => Number(m[1]));
  assert.ok(Math.max(...layers('src/components/ui/Toast.tsx')) > Math.max(...layers(LIGHTBOX_MODULE)));

  // 点击展开信息面板后再点关闭
  await user.click(infoToggle);
  assert.ok(within(dialog).getByTestId('lightbox-prompt'));
  await user.click(within(dialog).getByRole('button', { name: translate('lightbox.hideDetails') }));
  assert.ok(within(dialog).queryByTestId('lightbox-prompt') === null);

  // Modal 的 viewportBound / scrollable 约定
  assert.ok(!dialog.classList.contains('modal-viewport-bound'), 'lightbox dialog must not be viewport-bound');
  assert.ok(!dialog.classList.contains('overflow-y-auto'), 'lightbox dialog must not be scrollable');
  void view;
});

test('9. icons.tsx keeps the icons added by both sides of the merge', () => {
  const icons = require(path.join(root, 'src/components/ui/icons.tsx'));
  assert.equal(typeof icons.GripVerticalIcon, 'function');
  assert.equal(typeof icons.DownloadIcon, 'function');
  assert.equal(typeof icons.UserIcon, 'function');
});

test('3c + 7b. ImageGenCard lightbox copies the prompt to the clipboard', async () => {
  const user = userEvent.setup({ document });
  const copied = [];
  const toasts = [];
  copyImpl = async text => { copied.push(text); };
  showToastImpl = (msg, type) => toasts.push({ msg, type });
  clearModules(['src/components/chat/ImageGenCard.tsx', LIGHTBOX_MODULE]);
  const { ImageGenCard } = require(path.join(root, 'src/components/chat/ImageGenCard.tsx'));

  const view = render(React.createElement(ImageGenCard, {
    img: { id: 'img-1', url: '/api/files/generated/card-1.png', prompt: 'danbooru tag one', status: 'ready' },
    allImages: [{ id: 'v-1', url: '/api/files/generated/card-1.png', prompt: 'danbooru tag one' }],
    initialIndex: 0,
    messageId: 'msg-1',
    onRegenerate() {},
    onEditPrompt() {},
  }));

  // 点击图片区域打开大图
  const openCardBtn = view.getByRole('button', { name: new RegExp(`^${zh['message.imageOpenTitle']}`) });
  await user.click(openCardBtn);
  const dialog = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imagePreviewTitle') }));
  const showBtn2 = within(dialog).queryByRole('button', { name: zh['lightbox.showDetails'] }); if (showBtn2) await user.click(showBtn2);
  await user.click(within(dialog).getByRole('button', { name: zh['lightbox.copyPrompt'] }));
  await waitFor(() => assert.deepEqual(copied, ['danbooru tag one']));
  assert.ok(toasts.some(entry => entry.msg === zh['lightbox.promptCopied']));
});

test('10. Modals in lightbox manage focus, Escape stack order, inert background and toast exemption per #92/#110 Modal rules', async () => {
  const user = userEvent.setup({ document });
  const outside = document.createElement('div');
  outside.id = 'outside-app-root';
  const outsideButton = document.createElement('button');
  outsideButton.textContent = 'outside';
  outside.appendChild(outsideButton);
  document.body.appendChild(outside);

  const toastHost = document.createElement('div');
  toastHost.setAttribute('data-modal-exempt', 'true');
  document.body.appendChild(toastHost);

  const focusOrder = [];
  const ImageLightbox = loadImageLightbox();
  outsideButton.focus();
  function ControlledLightbox() {
    const [open, setOpen] = React.useState(true);
    if (!open) return null;
    return React.createElement(ImageLightbox, {
      images: [{ ...makeItem(1), id: 'ver-1' }],
      initialIndex: 0,
      onClose: () => { focusOrder.push('lightbox-close'); setOpen(false); },
      onDelete: () => { focusOrder.push('deleted'); },
      onNotify: () => {},
    });
  }
  render(React.createElement(ControlledLightbox));

  try {
    const lightboxDialog = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imagePreviewTitle') }));
    assert.equal(lightboxDialog.getAttribute('aria-modal'), 'true');
    await waitFor(() => assert.ok(lightboxDialog.contains(document.activeElement), 'focus moves into lightbox dialog'));

    // 确认弹窗打开时：背景（含下层大图）被隔离，Escape 只关闭确认弹窗
    await user.click(within(lightboxDialog).getByRole('button', { name: translate('message.imageDeleteTitle') }));
    const confirmDialog = await waitFor(() => within(document.body).getByRole('dialog', { name: translate('message.imageDeleteTitle') }));
    assert.equal(confirmDialog.getAttribute('aria-modal'), 'true');
    assert.ok(lightboxDialog.getAttribute('aria-modal') === null);
    assert.equal(lightboxDialog.getAttribute('aria-hidden'), 'true');
    assert.ok(lightboxDialog.hasAttribute('inert'));
    assert.ok(toastHost.hasAttribute('inert') === false, 'toast exempt container must not be inert');

    await user.keyboard('{Escape}');
    await waitFor(() => {
      assert.ok(within(document.body).queryByRole('dialog', { name: translate('message.imageDeleteTitle') }) === null);
    });
    assert.ok(within(document.body).queryByRole('dialog', { name: translate('message.imagePreviewTitle') }), 'lightbox stays open after closing confirm');
    assert.equal(lightboxDialog.getAttribute('aria-modal'), 'true');
    assert.ok(!lightboxDialog.hasAttribute('inert'));

    // 再按 Escape 关闭大图并恢复焦点
    await user.keyboard('{Escape}');
    await waitFor(() => {
      assert.ok(within(document.body).queryByRole('dialog', { name: translate('message.imagePreviewTitle') }) === null);
    });
    assert.ok(document.activeElement === outsideButton, 'focus returns to element focused before opening lightbox');
    assert.ok(!outside.hasAttribute('inert'), 'background inert is restored after all modals close');
  } finally {
    outside.remove();
    toastHost.remove();
  }
});

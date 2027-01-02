const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');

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

const image = {
  url: '/api/files/generated/cached-image.png',
  conversationId: 'conversation-1',
  conversationTitle: 'Cached conversation',
  messageId: 'message-1',
  referenceCount: 1,
};

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadImageManagerModal(imageBlobCache, { useRealModal = false, images = [image] } = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/image-blob-cache') return imageBlobCache;
    if (request === '@/lib/character-image-list-cache') {
      const makePage = (page = 1, pageSize = 12) => {
        const total = images.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const clamped = Math.min(Math.max(1, page), totalPages);
        const start = (clamped - 1) * pageSize;
        return {
          items: images.slice(start, start + pageSize),
          total,
          page: clamped,
          pageSize,
          totalPages,
          hasMore: clamped < totalPages,
        };
      };
      return {
        DEFAULT_CHARACTER_IMAGE_PAGE_SIZE: 12,
        getCharacterImagePageCache: (_charId, page = 1, pageSize = 12) => makePage(page, pageSize),
        loadCharacterImagePage: async (_charId, options = {}) => makePage(options.page ?? 1, options.pageSize ?? 12),
        setCharacterImagePageCache() {},
        subscribeCharacterImagePage: () => () => {},
        invalidateCharacterImageListCache() {},
      };
    }
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/lib/i18n') {
      return { formatTemplate: template => template };
    }
    if (request === '@/components/ui/icons') {
      return { ChevronDownIcon: icon, ChatIcon: icon, ImageIcon: icon, TrashIcon: icon };
    }
    if (!useRealModal && request === '@/components/ui/Modal') {
      return {
        __esModule: true,
        default: ({ open, children }) => open ? React.createElement('section', null, children) : null,
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const zipHelperPath = '../src/lib/image-zip-download.ts';
    delete require.cache[require.resolve(zipHelperPath)];
    const modulePath = '../src/components/chat/ImageManagerModal.tsx';
    delete require.cache[require.resolve(modulePath)];
    return require(modulePath).default;
  } finally {
    Module._load = originalLoad;
  }
}

function renderModal(imageBlobCache, options) {
  const ImageManagerModal = loadImageManagerModal(imageBlobCache, options);
  return render(React.createElement(ImageManagerModal, {
    open: true,
    character: { id: 'character-1', name: 'Alice' },
    onClose() {},
    showToast() {},
  }));
}

test.afterEach(async () => {
  cleanup();
  await act(async () => {
    await Promise.resolve();
  });
});
test.after(() => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('gallery consumes a warmed blob when the cache fills between render and effect', async () => {
  const blobUrl = 'blob:http://localhost/cached-image';
  let peekCalls = 0;
  let warmCalls = 0;
  const view = renderModal({
    peekImageBlobUrl: () => {
      peekCalls += 1;
      return peekCalls === 1 ? null : blobUrl;
    },
    warmImageBlob: async () => {
      warmCalls += 1;
      return blobUrl;
    },
    forgetImageBlobs() {},
  });

  await waitFor(() => {
    const renderedImage = view.container.querySelector('img');
    assert.ok(renderedImage, 'the placeholder should be replaced with a rendered image');
    assert.equal(renderedImage.getAttribute('src'), blobUrl);
  });
  assert.equal(warmCalls, 1, 'the effect must consume warmImageBlob even after an effect-time cache hit');
});

test('gallery falls back to the raw URL when warming produces no blob', async () => {
  const view = renderModal({
    peekImageBlobUrl: () => null,
    warmImageBlob: async () => null,
    forgetImageBlobs() {},
  });

  await waitFor(() => {
    const renderedImage = view.container.querySelector('img');
    assert.ok(renderedImage, 'the raw image should render after the cache miss');
    assert.equal(renderedImage.getAttribute('src'), `${image.url}?w=384&fmt=webp`);
  });
});

test('gallery downloads ten images at full resolution without fetching blob URLs and only requests cache misses', async t => {
  const cache = require('../src/lib/image-blob-cache.ts');
  const { resolveObjectURL } = require('node:buffer');
  const JSZip = require('jszip');
  const images = Array.from({ length: 10 }, (_, i) => ({
    ...image, url: `/api/files/generated/${i}.png`,
  }));
  t.after(() => {
    cache.__setImageBlobCacheLimitsForTests();
    cache.resetImageBlobCache();
  });
  cache.__setImageBlobCacheLimitsForTests(20);
  const requests = [];
  t.mock.method(global, 'fetch', async url => {
    const urlStr = String(url);
    requests.push(urlStr);
    if (urlStr.startsWith('blob:')) throw new TypeError('Failed to fetch');
    return new Response(urlStr, { headers: { 'Content-Type': 'image/png' } });
  });
  let archive;
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function () {
    archive = resolveObjectURL(this.href);
  });
  const view = renderModal(cache, { images });
  await waitFor(() => assert.equal(view.container.querySelectorAll('img').length, 10));
  // Grid cards should have requested WebP thumbnails, not full-resolution originals
  assert.ok(requests.every(u => u.endsWith('?w=384&fmt=webp')), `expected grid cards to request thumbnails, got: ${JSON.stringify(requests)}`);
  requests.length = 0;
  fireEvent.click(view.getByText('chat.imageSelectAll'));
  fireEvent.click(view.getByText('chat.imageDownloadSelected'));
  await view.findByText('chat.imageDownloadSelected');
  // ZIP download must fetch full-resolution originals (never thumbnails or blob URLs)
  assert.deepEqual(requests, images.map(i => i.url));
  const zip = await JSZip.loadAsync(await archive.arrayBuffer());
  assert.equal(Object.keys(zip.files).length, images.length);
  for (const { url } of images) {
    assert.equal(await zip.file(path.basename(url)).async('string'), url);
  }
});

test('gallery preview is the only active dialog and Escape closes only the preview', async () => {
  const user = userEvent.setup({ document });
  let closeCalls = 0;
  const ImageManagerModal = loadImageManagerModal({
    peekImageBlobUrl: () => 'blob:http://localhost/cached-image',
    warmImageBlob: async () => 'blob:http://localhost/cached-image',
    forgetImageBlobs: async () => {},
  }, { useRealModal: true });
  render(React.createElement(ImageManagerModal, {
    open: true,
    character: { id: 'character-1', name: 'Alice' },
    onClose: () => { closeCalls += 1; },
    showToast() {},
  }));

  const galleryDialog = await waitFor(() => (
    within(document.body).getByRole('dialog', { name: 'chat.imageManagerTitle' })
  ));
  const previewTrigger = within(galleryDialog).getByRole('button', { name: /^chat\.imageViewLarge/ });
  await user.click(previewTrigger);

  const previewDialog = within(document.body).getByRole('dialog', { name: 'chat.imagePreviewTitle' });
  assert.ok(within(previewDialog).getByRole('img', { name: 'chat.imagePreviewAlt' }));
  assert.equal(galleryDialog.getAttribute('aria-hidden'), 'true');
  await waitFor(() => assert.ok(document.activeElement === previewDialog, 'the preview starts focused on the dialog'));
  await user.tab();
  const closeButton = within(previewDialog).getByRole('button', { name: 'chat.imagePreviewClose' });
  assert.ok(document.activeElement === closeButton, 'Tab can reach the hidden close button');
  assert.ok(closeButton.parentElement.classList.contains('focus-within:opacity-100'));

  await user.keyboard('{Escape}');
  await waitFor(() => assert.equal(
    within(document.body).queryByRole('dialog', { name: 'chat.imagePreviewTitle' }),
    null,
  ));
  assert.equal(closeCalls, 0, 'Escape must not close the underlying gallery');
  assert.ok(within(document.body).getByRole('dialog', { name: 'chat.imageManagerTitle' }));
  assert.ok(document.activeElement === previewTrigger, 'focus should return to the preview trigger');
});

test('gallery preview jumps to the image message and closes the whole gallery', async () => {
  const user = userEvent.setup({ document });
  const calls = [];
  const imageBlobCache = {
    peekImageBlobUrl: () => 'blob:http://localhost/cached-image',
    warmImageBlob: async () => 'blob:http://localhost/cached-image',
    forgetImageBlobs: async () => {},
  };
  const ImageManagerModal = loadImageManagerModal(imageBlobCache, { useRealModal: true });
  const element = onJumpToImage => React.createElement(ImageManagerModal, {
    open: true,
    character: { id: 'character-1', name: 'Alice' },
    onClose: () => calls.push(['close']),
    onJumpToImage,
    showToast() {},
  });
  const view = render(element(undefined));
  const jumpButton = () => within(document.body).queryByRole('button', { name: 'chat.imageJumpToMessage' });

  await user.click(within(document.body).getByRole('button', { name: /^chat\.imageViewLarge/ }));
  assert.ok(jumpButton() === null, 'without a jump handler the preview must not offer the button');

  view.rerender(element(target => calls.push(['jump', target.conversationId, target.messageId])));
  await user.click(jumpButton());

  assert.deepEqual(calls, [['close'], ['jump', 'conversation-1', 'message-1']]);
  assert.ok(
    within(document.body).queryByRole('dialog', { name: 'chat.imagePreviewTitle' }) === null,
    'the preview must close so the chat is visible',
  );
});

test('phone-sized previews hide their controls until the image is tapped, and reopen hidden', async () => {
  const user = userEvent.setup({ document });
  const ImageManagerModal = loadImageManagerModal({
    peekImageBlobUrl: () => 'blob:http://localhost/cached-image',
    warmImageBlob: async () => 'blob:http://localhost/cached-image',
    forgetImageBlobs: async () => {},
  }, { useRealModal: true });
  render(React.createElement(ImageManagerModal, {
    open: true,
    character: { id: 'character-1', name: 'Alice' },
    onClose() {},
    onJumpToImage() {},
    showToast() {},
  }));
  const body = () => within(document.body);
  const openPreview = () => user.click(body().getByRole('button', { name: /^chat\.imageViewLarge/ }));
  const tapImage = () => user.click(body().getByRole('img', { name: 'chat.imagePreviewAlt' }));
  // 每个控件自身或其容器都必须带隐藏态；媒体查询前缀保证桌面不受影响
  const hiddenStates = () => ['chat.imagePreviewClose', 'chat.imageJumpToMessage'].map(name => {
    const control = body().getByRole('button', { name });
    const classes = [...control.classList, ...control.parentElement.classList];
    const hiding = classes.filter(value => /(^|:)opacity-0$/.test(value));
    assert.ok(
      hiding.every(value => value.startsWith('[@media(max-width:767px)_or_(max-height:500px)]:')),
      'controls must never be hidden on large screens',
    );
    return hiding.length > 0;
  });

  await openPreview();
  assert.deepEqual(hiddenStates(), [true, true]);
  await tapImage();
  assert.deepEqual(hiddenStates(), [false, false]);
  await tapImage();
  assert.deepEqual(hiddenStates(), [true, true]);

  await tapImage();
  await user.click(body().getByRole('button', { name: 'chat.imagePreviewClose' }));
  await openPreview();
  assert.deepEqual(hiddenStates(), [true, true], 'a newly opened preview starts clean');
});

test('swiping the preview image switches images without toggling the controls', async t => {
  const user = userEvent.setup({ document });
  const urls = ['a', 'b', 'c'].map(name => `/api/files/generated/${name}.png`);
  const previousViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const viewport = Object.assign(new window.EventTarget(), { scale: 1 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  t.after(() => {
    cleanup();
    if (previousViewport) Object.defineProperty(window, 'visualViewport', previousViewport);
    else delete window.visualViewport;
  });
  const zoomTo = scale => act(() => {
    viewport.scale = scale;
    viewport.dispatchEvent(new window.Event('resize'));
  });
  const ImageManagerModal = loadImageManagerModal({
    peekImageBlobUrl: url => url,
    warmImageBlob: async url => url,
    forgetImageBlobs: async () => {},
  }, { useRealModal: true, images: urls.map(url => ({ ...image, url })) });
  render(React.createElement(ImageManagerModal, {
    open: true,
    character: { id: 'character-1', name: 'Alice' },
    onClose() {},
    showToast() {},
  }));
  const body = () => within(document.body);
  const preview = () => body().getByRole('img', { name: 'chat.imagePreviewAlt' });
  const shown = () => urls.indexOf(preview().getAttribute('src'));
  const at = (clientX, clientY) => ({ identifier: 1, clientX, clientY });
  const swipe = (dx, dy = 0) => {
    const target = preview();
    fireEvent.touchStart(target, { touches: [at(200, 200)] });
    fireEvent.touchEnd(target, { touches: [], changedTouches: [at(200 + dx, 200 + dy)] });
  };
  const controlsHidden = () => body().getByRole('button', { name: 'chat.imagePreviewClose' })
    .parentElement.className.includes(':opacity-0');

  await user.click(body().getAllByRole('button', { name: /^chat\.imageViewLarge/ })[1]);
  assert.equal(shown(), 1);

  swipe(-80);
  assert.equal(shown(), 2, 'swiping left goes to the next image');
  swipe(-80);
  assert.equal(shown(), 2, 'the last image has no next');
  swipe(80);
  swipe(80);
  assert.equal(shown(), 0, 'swiping right goes back');
  swipe(80);
  assert.equal(shown(), 0, 'the first image has no previous');
  assert.equal(controlsHidden(), true, 'swiping must not reveal the controls');

  swipe(-30);
  assert.equal(shown(), 0, 'a short drag is not a swipe');
  swipe(-60, 80);
  assert.equal(shown(), 0, 'a mostly vertical drag is not a swipe');

  // 双指缩放：第二根手指落下后整个手势作废，先后抬起都不翻页
  fireEvent.touchStart(preview(), { touches: [at(200, 200)] });
  fireEvent.touchStart(preview(), { touches: [at(200, 200), { identifier: 2, clientX: 260, clientY: 200 }] });
  fireEvent.touchEnd(preview(), { touches: [at(100, 200)], changedTouches: [at(360, 200)] });
  fireEvent.touchEnd(preview(), { touches: [], changedTouches: [at(100, 200)] });
  assert.equal(shown(), 0, 'pinching is not a swipe');

  // 两根手指同时抬起：只有一次 touchend
  fireEvent.touchStart(preview(), { touches: [at(200, 200), { identifier: 2, clientX: 260, clientY: 200 }] });
  fireEvent.touchEnd(preview(), { touches: [], changedTouches: [at(100, 200), { identifier: 2, clientX: 360, clientY: 200 }] });
  assert.equal(shown(), 0, 'lifting both fingers at once is not a swipe');

  fireEvent.touchStart(preview(), { touches: [at(200, 200)] });
  fireEvent.touchCancel(preview(), { touches: [] });
  fireEvent.touchEnd(preview(), { touches: [], changedTouches: [at(100, 200)] });
  assert.equal(shown(), 0, 'a cancelled gesture is not a swipe');

  // 另一根手指还按在图片外面
  fireEvent.touchStart(preview(), { touches: [at(200, 200)] });
  fireEvent.touchEnd(preview(), { touches: [at(10, 10)], changedTouches: [at(100, 200)] });
  assert.equal(shown(), 0, 'a finger still resting elsewhere is not a swipe');

  const claimsHorizontalGestures = () => preview().classList.contains('touch-pan-y');
  assert.equal(claimsHorizontalGestures(), true, 'otherwise Chromium treats the swipe as history back');
  assert.ok(preview().classList.contains('touch-pinch-zoom'), 'pinch zoom must stay available');
  zoomTo(2);
  swipe(-80);
  assert.equal(shown(), 0, 'dragging a zoomed-in page pans it instead of switching images');
  assert.equal(claimsHorizontalGestures(), false, 'a zoomed-in page must be pannable in every direction');
  zoomTo(1);
  swipe(-80);
  assert.equal(shown(), 1);
});

test('gallery preview keeps a visible loading viewport while cache warming is pending', async () => {
  const user = userEvent.setup({ document });
  let resolveWarm;
  const warmPromise = new Promise(resolve => { resolveWarm = resolve; });
  const view = renderModal({
    peekImageBlobUrl: () => null,
    warmImageBlob: () => warmPromise,
    forgetImageBlobs: async () => {},
  }, { useRealModal: true });

  const galleryDialog = await waitFor(() => (
    within(document.body).getByRole('dialog', { name: 'chat.imageManagerTitle' })
  ));
  await user.click(within(galleryDialog).getByRole('button', { name: /^chat\.imageViewLarge/ }));

  const previewDialog = within(document.body).getByRole('dialog', { name: 'chat.imagePreviewTitle' });
  const loadingStatus = within(previewDialog).getByRole('status');
  assert.equal(loadingStatus.textContent, 'common.loading');
  assert.match(loadingStatus.className, /h-\[70dvh\]/);
  assert.match(loadingStatus.className, /w-\[90vw\]/);

  await act(async () => {
    resolveWarm(null);
    await warmPromise;
  });
  await waitFor(() => assert.ok(within(previewDialog).getByRole('img', { name: 'chat.imagePreviewAlt' })));
  assert.equal(view.container.isConnected, true);
});

test('gallery preview anchors controls to a full-viewport dialog and closes on backdrop click without closing the gallery', async () => {
  const user = userEvent.setup({ document });
  let closeCalls = 0;
  const ImageManagerModal = loadImageManagerModal({
    peekImageBlobUrl: () => 'blob:http://localhost/cached-image',
    warmImageBlob: async () => 'blob:http://localhost/cached-image',
    forgetImageBlobs: async () => {},
  }, { useRealModal: true });
  render(React.createElement(ImageManagerModal, {
    open: true,
    character: { id: 'character-1', name: 'Alice' },
    onClose: () => { closeCalls += 1; },
    showToast() {},
  }));

  const galleryDialog = await waitFor(() => (
    within(document.body).getByRole('dialog', { name: 'chat.imageManagerTitle' })
  ));
  await user.click(within(galleryDialog).getByRole('button', { name: /^chat\.imageViewLarge/ }));

  const previewDialog = within(document.body).getByRole('dialog', { name: 'chat.imagePreviewTitle' });
  assert.ok(previewDialog.className.includes('h-full') && previewDialog.className.includes('w-full'));
  const previewImg = within(previewDialog).getByRole('img', { name: 'chat.imagePreviewAlt' });
  assert.ok(previewImg.className.includes('object-contain'));
  const conversationTitle = within(previewDialog).getByText(image.conversationTitle);
  assert.ok(conversationTitle.parentElement.classList.contains('pointer-events-none'));
  assert.ok(!conversationTitle.classList.contains('pointer-events-auto'));

  // 点击图片本体仅切换控件显示，不关闭预览
  await user.click(previewImg);
  assert.ok(within(document.body).getByRole('dialog', { name: 'chat.imagePreviewTitle' }));

  // 点击预览空白背景关闭预览，保留底层图库
  await user.click(previewDialog.firstElementChild);
  await waitFor(() => assert.equal(
    within(document.body).queryByRole('dialog', { name: 'chat.imagePreviewTitle' }),
    null,
  ));
  assert.equal(closeCalls, 0);
  assert.ok(within(document.body).getByRole('dialog', { name: 'chat.imageManagerTitle' }));
});

test('gallery jumps directly to the last page and back', async () => {
  const images = Array.from({ length: 729 }, (_, i) => ({ ...image, url: '/image-' + i }));
  const view = renderModal({
    peekImageBlobUrl: url => url,
    warmImageBlob: async url => url,
    forgetImageBlobs() {},
  }, { images });
  const picker = await view.findByRole('combobox');
  assert.equal(picker.options.length, 61);
  const user = userEvent.setup({ document });
  await user.selectOptions(picker, '61');
  assert.equal(view.container.querySelectorAll('img').length, 9);
  assert.equal(view.container.querySelector('img').getAttribute('src'), '/image-720');
  assert.equal(view.getByText('common.nextPage').disabled, true);
  await user.selectOptions(picker, '1');
  assert.equal(view.container.querySelector('img').getAttribute('src'), '/image-0');
  assert.equal(view.getByText('common.prevPage').disabled, true);
});

test('gallery thumbnails expose descriptive alt text and distinguishable button names with blank-title fallback', async () => {
  const galleryImages = [
    { ...image, url: '/api/files/generated/one.png', conversationTitle: 'Starlight Talk' },
    { ...image, url: '/api/files/generated/two.png', conversationTitle: 'Starlight Talk' },
    { ...image, url: '/api/files/generated/three.png', conversationTitle: '   ' },
  ];
  const view = renderModal({
    peekImageBlobUrl: url => url,
    warmImageBlob: async url => url,
    forgetImageBlobs() {},
  }, { images: galleryImages });

  const buttons = await waitFor(() => {
    const matches = view.getAllByRole('button', { name: /^chat\.imageViewLarge/ });
    assert.equal(matches.length, 3);
    return matches;
  });

  assert.equal(buttons[0].getAttribute('aria-label'), 'chat.imageViewLarge: Starlight Talk (1/3)');
  assert.equal(buttons[1].getAttribute('aria-label'), 'chat.imageViewLarge: Starlight Talk (2/3)');
  assert.equal(buttons[2].getAttribute('aria-label'), 'chat.imageViewLarge: chat.imagePreviewAlt');

  const imgs = view.container.querySelectorAll('img');
  assert.equal(imgs[0].getAttribute('alt'), 'Starlight Talk');
  assert.equal(imgs[1].getAttribute('alt'), 'Starlight Talk');
  assert.equal(imgs[2].getAttribute('alt'), 'chat.imagePreviewAlt');
});

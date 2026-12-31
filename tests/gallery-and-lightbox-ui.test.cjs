const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;

Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });

const { cleanup, fireEvent, render, waitFor, within } = require('@testing-library/react');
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

function requireWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

test.afterEach(() => cleanup());
test.after(async () => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('ImageLightbox renders full prompt, metadata, keyboard navigation, copy, reuse, jump, and set-as-avatar', async () => {
  const user = userEvent.setup({ document });
  const copiedTexts = [];
  const jumped = [];
  const avatarTargets = [];
  const notified = [];
  let closed = 0;

  const { ImageLightbox } = requireWithMocks('../src/components/chat/ImageLightbox.tsx', {
    '@/lib/i18n-context': { useTranslation: () => ({ t: key => key }) },
    '@/lib/i18n': { formatTemplate: template => template },
    '@/lib/clipboard': { copyTextToClipboard: async text => { copiedTexts.push(text); } },
    '@/lib/image-blob-cache': {
      peekImageBlob: () => undefined,
      peekImageBlobUrl: url => url,
      warmImageBlob: async url => url,
      isInMemoryImageSrc: () => false,
    },
  });

  const images = [
    {
      id: 'v-1',
      url: '/api/files/generated/one.png',
      prompt: 'golden hour portrait in a sunlit library',
      characterId: 'char-1',
      characterName: 'Alice',
      conversationId: 'conv-1',
      conversationTitle: 'Library Afternoon',
      messageId: 'msg-1',
      createdAt: '2026-03-01T12:00:00.000Z',
    },
    {
      id: 'v-2',
      url: '/api/files/generated/two.png',
      prompt: 'cyberpunk rainy rooftop at midnight',
      characterId: 'char-2',
      characterName: 'Bob',
      conversationId: 'conv-2',
      conversationTitle: 'Midnight Rooftop',
      messageId: 'msg-2',
      createdAt: '2026-03-02T12:00:00.000Z',
    },
  ];

  render(React.createElement(ImageLightbox, {
    images,
    initialIndex: 0,
    onClose: () => { closed += 1; },
    onJumpToMessage: item => jumped.push(item.messageId),
    onSetAsAvatar: item => avatarTargets.push({ characterId: item.characterId, url: item.url }),
    onNotify: (message, type) => notified.push({ message, type }),
  }));

  const dialog = within(document.body).getByRole('dialog');
  // 信息面板默认收起，点开后再显示提示词与角色信息
  assert.ok(within(dialog).queryByTestId('lightbox-prompt') === null);
  await user.click(within(dialog).getByRole('button', { name: 'lightbox.showDetails' }));
  assert.equal(within(dialog).getByTestId('lightbox-prompt').textContent, images[0].prompt);
  assert.ok(within(dialog).getByText('Alice'));
  assert.ok(within(dialog).getByText('Library Afternoon'));

  // Copy prompt
  await user.click(within(dialog).getByRole('button', { name: 'lightbox.copyPrompt' }));
  assert.deepEqual(copiedTexts, [images[0].prompt]);

  // ArrowRight navigates to second image
  fireEvent.keyDown(window, { key: 'ArrowRight' });
  await waitFor(() => {
    assert.equal(within(dialog).getByTestId('lightbox-prompt').textContent, images[1].prompt);
  });
  assert.ok(within(dialog).getByText('Bob'));

  // Reuse prompt (copies to clipboard and notifies), jump to message, set as avatar
  await user.click(within(dialog).getByRole('button', { name: 'lightbox.reusePrompt' }));
  await user.click(within(dialog).getByRole('button', { name: 'chat.imageJumpToMessage' }));
  await user.click(within(dialog).getByRole('button', { name: 'lightbox.setAsAvatar' }));
  await waitFor(() => assert.deepEqual(copiedTexts, [images[0].prompt, images[1].prompt]));
  assert.ok(notified.some(n => n.message === 'lightbox.promptCopied'));
  assert.deepEqual(jumped, ['msg-2']);
  assert.deepEqual(avatarTargets, [{ characterId: 'char-2', url: images[1].url }]);

  // ArrowLeft returns to first image
  fireEvent.keyDown(window, { key: 'ArrowLeft' });
  await waitFor(() => {
    assert.equal(within(dialog).getByTestId('lightbox-prompt').textContent, images[0].prompt);
  });

  // Escape closes the lightbox
  await user.keyboard('{Escape}');
  assert.equal(closed, 1);
});

test('GalleryView filters via GET /api/images, updates avatar via PUT /api/characters/[id], and batch deletes', async t => {
  const user = userEvent.setup({ document });
  const toasts = [];
  const pushedRoutes = [];
  const fetchCalls = [];
  let currentItems = [
    {
      url: '/api/files/generated/a.png',
      prompt: 'moonlit forest spirit',
      characterId: 'char-1',
      characterName: 'Alice',
      conversationId: 'conv-1',
      conversationTitle: 'Forest Walk',
      messageId: 'msg-1',
      imageId: 'img-1',
      versionId: 'v-1',
      createdAt: '2026-03-01T12:00:00.000Z',
      referenceCount: 1,
      references: [],
    },
  ];

  t.mock.method(global, 'fetch', async (url, init = {}) => {
    const urlStr = String(url);
    fetchCalls.push({ url: urlStr, method: init.method ?? 'GET', body: init.body });

    if (urlStr === '/api/characters') {
      return new Response(JSON.stringify([{ id: 'char-1', name: 'Alice' }, { id: 'char-2', name: 'Bob' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.startsWith('/api/images') && (!init.method || init.method === 'GET')) {
      const parsed = new URL(urlStr, 'http://localhost');
      const charFilter = parsed.searchParams.get('characterId');
      const filtered = charFilter ? currentItems.filter(i => i.characterId === charFilter) : currentItems;
      return new Response(JSON.stringify({
        items: filtered,
        total: filtered.length,
        page: 1,
        pageSize: 24,
        totalPages: 1,
        hasMore: false,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/images' && init.method === 'DELETE') {
      currentItems = [];
      return new Response(JSON.stringify({ ok: true, deletedCount: 1, deletedUrls: ['/api/files/generated/a.png'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr === '/api/characters/char-1' && init.method === 'PUT') {
      return new Response(JSON.stringify({ id: 'char-1', name: 'Alice', avatar_url: '/api/files/generated/a.png' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  });

  const GalleryView = requireWithMocks('../src/components/gallery/GalleryView.tsx', {
    'next/link': {
      __esModule: true,
      default: ({ href, children, ...rest }) => React.createElement('a', { href, ...rest }, children),
    },
    'next/navigation': {
      useRouter: () => ({ push: href => pushedRoutes.push(href) }),
    },
    '@/lib/i18n-context': { useTranslation: () => ({ t: key => key }) },
    '@/lib/i18n': { formatTemplate: template => template },
    '@/components/ui/Toast': {
      useToast: () => ({ showToast: (msg, type) => toasts.push({ msg, type }) }),
    },
    '@/lib/image-blob-cache': {
      peekImageBlob: () => undefined,
      peekImageBlobUrl: url => url,
      warmImageBlob: async url => url,
      warmImageBlobs: () => {},
      forgetImageBlobs: async () => {},
      isInMemoryImageSrc: () => false,
    },
    '@/lib/character-image-list-cache': {
      resetCharacterImageListCache: () => {},
    },
    '@/lib/clipboard': {
      copyTextToClipboard: async () => {},
    },
  }).default;

  const view = render(React.createElement(GalleryView));

  // Initial image rendered
  const openBtn = await view.findByRole('button', { name: 'gallery.openImageAria' });
  await user.click(openBtn);

  // Lightbox opens with details collapsed; expand to view prompt and set avatar
  const dialog = within(document.body).getByRole('dialog');
  await user.click(within(dialog).getByRole('button', { name: 'lightbox.showDetails' }));
  assert.equal(within(dialog).getByTestId('lightbox-prompt').textContent, 'moonlit forest spirit');
  await user.click(within(dialog).getByRole('button', { name: 'lightbox.setAsAvatar' }));

  await waitFor(() => {
    assert.ok(fetchCalls.some(c => c.url === '/api/characters/char-1' && c.method === 'PUT'));
    assert.ok(toasts.some(toast => toast.msg === 'gallery.avatarUpdated' && toast.type === 'info'));
  });

  // Close lightbox
  await user.keyboard('{Escape}');

  // Filter by Bob -> empty state shown
  const charSelect = view.getByLabelText('gallery.characterFilter');
  await user.selectOptions(charSelect, 'char-2');
  await view.findByText('gallery.emptyFiltered');

  // Reset filters -> image returns
  await user.click(view.getAllByRole('button', { name: 'gallery.resetFilters' })[0]);
  await view.findByRole('button', { name: 'gallery.openImageAria' });

  // Select and batch delete
  await user.click(view.getByRole('button', { name: 'chat.imageSelect' }));
  await user.click(view.getByRole('button', { name: 'chat.imageDeleteSelected' }));
  const confirmDialog = within(document.body).getByRole('dialog');
  await user.click(within(confirmDialog).getByRole('button', { name: 'gallery.deleteConfirmAction' }));

  await waitFor(() => {
    assert.ok(fetchCalls.some(c => c.url === '/api/images' && c.method === 'DELETE'));
    assert.ok(view.getByText('chat.imageEmpty'));
  });
});

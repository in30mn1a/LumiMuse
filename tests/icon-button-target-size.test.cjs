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

const { act, cleanup, fireEvent, render } = require('@testing-library/react');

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

function loadTypeScript(mod, filename) {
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
  mod._compile(output.outputText, filename);
}

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

function dummyIcon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadWithMocks(relativePath, mocks = {}) {
  Module._load = function mockedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => dummyIcon });
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const absolutePath = path.join(root, relativePath);
    delete require.cache[require.resolve(absolutePath)];
    return require(absolutePath);
  } finally {
    Module._load = originalLoad;
  }
}

test.afterEach(() => cleanup());
test.after(() => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('globals.css defines .hit-target-min with explicit 24px CSS minimums (C42)', () => {
  const css = fs.readFileSync(path.join(root, 'src/app/globals.css'), 'utf8');
  const match = css.match(/\.hit-target-min\s*\{([^}]+)\}/);
  assert.ok(match, 'expected .hit-target-min rule in globals.css');
  assert.match(match[1], /min-width:\s*24px\s*;/);
  assert.match(match[1], /min-height:\s*24px\s*;/);
});

test('IconButton defaults to type="button", applies hit-target-min, and supports compact mode', () => {
  const IconButton = loadWithMocks('src/components/ui/IconButton.tsx').default;
  const view = render(
    React.createElement(
      'div',
      null,
      React.createElement(IconButton, { 'aria-label': 'Default action' }, 'A'),
      React.createElement(IconButton, { 'aria-label': 'Compact action', compact: true, className: 'rounded-full' }, 'B'),
    ),
  );

  const defaultBtn = view.getByRole('button', { name: 'Default action' });
  assert.equal(defaultBtn.getAttribute('type'), 'button');
  assert.ok(defaultBtn.classList.contains('hit-target-min'));
  assert.ok(defaultBtn.classList.contains('inline-flex'));
  assert.ok(!defaultBtn.classList.contains('-my-1'));

  const compactBtn = view.getByRole('button', { name: 'Compact action' });
  assert.equal(compactBtn.getAttribute('type'), 'button');
  assert.ok(compactBtn.classList.contains('hit-target-min'));
  assert.ok(compactBtn.classList.contains('-my-1'));
  assert.ok(compactBtn.classList.contains('-mr-1'));
  assert.ok(compactBtn.classList.contains('rounded-full'));
});

test('Sidebar search clear button uses IconButton with localized aria-label, type="button", and returns focus', () => {
  const translations = require(path.join(root, 'src/lib/i18n.ts')).default;
  assert.equal(translations.zh['search.clear'], '清除搜索');
  assert.equal(translations.en['search.clear'], 'Clear search');

  let cleared = 0;
  const Sidebar = loadWithMocks('src/components/sidebar/Sidebar.tsx', {
    './CharacterList': { __esModule: true, default: () => React.createElement('div') },
    'next/link': { __esModule: true, default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children) },
    '@/hooks/use-message-search': {
      useMessageSearch: () => ({
        results: [],
        loading: false,
        loadingMore: false,
        hasMore: false,
        error: null,
        loadMore() {},
        clearSearch() { cleared += 1; },
      }),
    },
  }).default;

  const view = render(React.createElement(Sidebar, {
    selectedCharacterId: null,
    onCharacterSelect() {},
  }));

  const input = view.getByPlaceholderText('search.placeholder');
  fireEvent.change(input, { target: { value: 'hello' } });

  const clearBtn = view.getByRole('button', { name: 'search.clear' });
  assert.equal(clearBtn.getAttribute('type'), 'button');
  assert.ok(clearBtn.classList.contains('hit-target-min'));
  assert.equal(clearBtn.querySelector('[aria-hidden="true"]')?.textContent, '×');

  fireEvent.click(clearBtn);
  assert.equal(input.value, '');
  assert.equal(cleared, 1);
  assert.equal(document.activeElement, input);
});

test('TagChipInput and ComposerActions remove buttons use compact IconButton with type="button"', () => {
  const TagChipInput = loadWithMocks('src/components/ui/TagChipInput.tsx').default;
  const { AttachmentChips } = loadWithMocks('src/components/ui/ComposerActions.tsx');

  const removedAttachments = [];
  const view = render(
    React.createElement(
      'div',
      null,
      React.createElement(TagChipInput, { value: 'alpha, beta', onChange() {} }),
      React.createElement(AttachmentChips, {
        attachments: [
          { id: 'att-1', type: 'text', name: 'notes.txt', data: 'hi' },
          { id: 'att-2', type: 'text', name: 'spec.md', data: 'md' },
        ],
        onRemove: id => removedAttachments.push(id),
      }),
    ),
  );

  const tagRemoveBtn = view.getByRole('button', { name: 'common.delete alpha' });
  assert.equal(tagRemoveBtn.getAttribute('type'), 'button');
  assert.ok(tagRemoveBtn.classList.contains('hit-target-min'));
  assert.ok(tagRemoveBtn.classList.contains('-my-1'));

  const attRemoveBtn = view.getAllByRole('button', { name: 'message.removeAttachmentShort' })[0];
  assert.equal(attRemoveBtn.getAttribute('type'), 'button');
  assert.ok(attRemoveBtn.classList.contains('hit-target-min'));
  assert.ok(attRemoveBtn.classList.contains('-my-1'));

  fireEvent.click(attRemoveBtn);
  assert.deepEqual(removedAttachments, ['att-1']);
});

test('ImageManagerModal gallery selection button uses IconButton, reveals on focus-visible, and toggles without opening preview', async () => {
  const sampleImage = {
    url: '/api/files/generated/sample.png',
    conversationId: 'conv-1',
    conversationTitle: 'Gallery chat',
    messageId: 'msg-1',
    referenceCount: 1,
  };
  const ImageManagerModal = loadWithMocks('src/components/chat/ImageManagerModal.tsx', {
    '@/lib/image-blob-cache': {
      forgetImageBlobs() {},
      peekImageBlob: () => null,
      peekImageBlobUrl: () => null,
      warmImageBlob: async () => null,
    },
    '@/lib/character-image-list-cache': {
      DEFAULT_CHARACTER_IMAGE_PAGE_SIZE: 12,
      getCharacterImagePageCache: () => ({
        items: [sampleImage],
        total: 1,
        page: 1,
        pageSize: 12,
        totalPages: 1,
        hasMore: false,
      }),
      loadCharacterImagePage: async () => ({
        items: [sampleImage],
        total: 1,
        page: 1,
        pageSize: 12,
        totalPages: 1,
        hasMore: false,
      }),
      invalidateCharacterImageListCache() {},
      subscribeCharacterImagePage: () => () => {},
    },
    '@/components/ui/Modal': {
      __esModule: true,
      default: ({ open, children }) => (open ? React.createElement('section', null, children) : null),
    },
  }).default;

  const view = render(React.createElement(ImageManagerModal, {
    open: true,
    character: { id: 'char-1', name: 'Alice' },
    onClose() {},
    showToast() {},
  }));

  await act(async () => {
    await Promise.resolve();
  });

  const selectBtn = view.getByRole('button', { name: 'chat.imageSelect' });
  assert.equal(selectBtn.getAttribute('type'), 'button');
  assert.equal(selectBtn.getAttribute('aria-pressed'), 'false');
  assert.ok(selectBtn.classList.contains('hit-target-min'));
  assert.ok(selectBtn.classList.contains('focus-visible:opacity-100'));

  fireEvent.click(selectBtn);
  assert.equal(selectBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(selectBtn.getAttribute('aria-label'), 'chat.imageSelect');
  // Clicking the selection button must not open the full-tile preview dialog.
  assert.equal(view.queryByRole('dialog'), null);

  // chat.imageUnselect 已不再使用：中英文案和组件引用都已清理
  const i18nSrc = fs.readFileSync(path.join(root, 'src/lib/i18n.ts'), 'utf8');
  const modalSrc = fs.readFileSync(path.join(root, 'src/components/chat/ImageManagerModal.tsx'), 'utf8');
  assert.equal(i18nSrc.includes("'chat.imageUnselect':"), false);
  assert.equal(/imageUnselect(?!All)/.test(modalSrc), false);
});

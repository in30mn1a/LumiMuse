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

const { act, cleanup, fireEvent, render, waitFor } = require('@testing-library/react');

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

function deferred() {
  let resolve;
  const promise = new Promise(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function loadReservedChatImage(imageBlobCache, aspectRatio = null) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/image-blob-cache') return imageBlobCache;
    if (request === '@/lib/image-aspect-cache') {
      return {
        DEFAULT_IMAGE_ASPECT_RATIO: 1,
        peekImageAspectRatio: () => aspectRatio,
        rememberImageAspectRatio() {},
        warmImageAspectRatio: async () => aspectRatio ?? 1,
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const modulePath = '../src/components/chat/ReservedChatImage.tsx';
    delete require.cache[require.resolve(modulePath)];
    return require(modulePath).default;
  } finally {
    Module._load = originalLoad;
  }
}

function renderImage(warmResult, src = '/api/files/generated/persisted-image.png') {
  const ReservedChatImage = loadReservedChatImage({
    isInMemoryImageSrc: () => false,
    peekImageBlobUrl: () => null,
    warmImageBlob: () => warmResult,
  });
  return {
    src,
    view: render(React.createElement(ReservedChatImage, { src, alt: 'cached image' })),
  };
}

test.afterEach(() => cleanup());
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
});

test('waits for the persistent cache before exposing the remote image source, then shows the warmed blob', async () => {
  const warming = deferred();
  const blobUrl = 'blob:http://localhost/persisted-image';
  const { src, view } = renderImage(warming.promise);

  await waitFor(() => {
    const pendingImage = view.container.querySelector('img');
    assert.notEqual(
      pendingImage?.getAttribute('src'),
      src,
      'the remote URL must not be exposed while the persistent cache lookup is pending',
    );
  });

  await act(async () => warming.resolve(blobUrl));

  await waitFor(() => {
    const renderedImage = view.container.querySelector('img');
    assert.ok(renderedImage);
    assert.equal(renderedImage.getAttribute('src'), blobUrl);
    assert.notEqual(renderedImage.getAttribute('src'), src);
  });
});

test('falls back to the remote image source only after persistent warming misses', async () => {
  const warming = deferred();
  const { src, view } = renderImage(warming.promise);

  await waitFor(() => {
    const pendingImage = view.container.querySelector('img');
    assert.notEqual(pendingImage?.getAttribute('src'), src);
  });

  await act(async () => warming.resolve(null));

  await waitFor(() => {
    const renderedImage = view.container.querySelector('img');
    assert.ok(renderedImage);
    assert.equal(renderedImage.getAttribute('src'), src);
  });
});

test('shows a blob that appears between render and the effect cache lookup', async () => {
  const src = '/api/files/generated/render-effect-race.png';
  const blobUrl = 'blob:http://localhost/render-effect-race';
  let peekCount = 0;
  let warmCount = 0;
  const peekImageBlobUrl = () => {
    peekCount += 1;
    return peekCount % 2 === 0 ? blobUrl : null;
  };
  const ReservedChatImage = loadReservedChatImage({
    isInMemoryImageSrc: () => false,
    peekImageBlobUrl,
    warmImageBlob: async () => {
      warmCount += 1;
      return peekImageBlobUrl();
    },
  });

  const view = render(React.createElement(ReservedChatImage, { src, alt: 'cached image' }));

  await waitFor(() => {
    const renderedImage = view.container.querySelector('img');
    assert.ok(renderedImage, 'the effect-time cache hit must leave the placeholder state');
    assert.equal(renderedImage.getAttribute('src'), blobUrl);
  });
  assert.equal(warmCount, 1, 'the component must consume the authoritative warm result');
});

test('falls back to the raw URL when a warmed blob image fails to load', async () => {
  const blobUrl = 'blob:http://localhost/revoked-image';
  const { src, view } = renderImage(Promise.resolve(blobUrl), '/api/files/generated/blob-error.png');

  const renderedImage = await waitFor(() => {
    const image = view.container.querySelector('img');
    assert.ok(image);
    assert.equal(image.getAttribute('src'), blobUrl);
    return image;
  });

  fireEvent.error(renderedImage);

  await waitFor(() => {
    const fallbackImage = view.container.querySelector('img');
    assert.ok(fallbackImage);
    assert.equal(fallbackImage.getAttribute('src'), src);
  });
});

test('maxHeight mode clamps width to 100% of parent, shrinks tall ratios, caps wide ratios, and honors minWidth', () => {
  const blobCache = {
    isInMemoryImageSrc: () => true,
    peekImageBlobUrl: () => null,
    warmImageBlob: async () => null,
  };

  // 9:21 竖图（640x1472）：28rem * (640/1472) ≈ 12.17rem < 22rem，高度封顶且宽度等比收窄
  const TallImage = loadReservedChatImage(blobCache, 640 / 1472);
  const tallView = render(React.createElement(TallImage, {
    src: 'blob:http://localhost/tall-image',
    alt: 'tall image',
    maxWidth: '22rem',
    maxHeight: '28rem',
    minWidth: '7.5rem',
  }));
  const tallBox = tallView.container.firstElementChild;
  assert.ok(tallBox);
  assert.equal(tallBox.style.maxHeight, '28rem');
  assert.equal(tallBox.style.maxWidth, '100%');
  assert.match(tallBox.style.width, /12\.17\d*rem/);
  tallView.unmount();

  // 收缩包裹卡片需要从 width 得到固定的下限，避免百分比最小宽度循环依赖父级。
  const NarrowImage = loadReservedChatImage(blobCache, 256 / 2048);
  const narrowView = render(React.createElement(NarrowImage, {
    src: 'blob:http://localhost/narrow-image',
    maxWidth: '22rem',
    maxHeight: '28rem',
    minWidth: '7.5rem',
  }));
  assert.match(narrowView.container.firstElementChild.style.width, /7\.5rem/);
  narrowView.unmount();

  // 21:9 横图（1472x640）：28rem * 2.3 = 64.4rem > 22rem，宽度封顶 22rem
  const WideImage = loadReservedChatImage(blobCache, 1472 / 640);
  const wideView = render(React.createElement(WideImage, {
    src: 'blob:http://localhost/wide-image',
    alt: 'wide image',
    maxWidth: '22rem',
    maxHeight: '28rem',
  }));
  const wideBox = wideView.container.firstElementChild;
  assert.ok(wideBox);
  assert.equal(wideBox.style.maxWidth, '100%');
  assert.match(wideBox.style.width, /22rem/);
  assert.equal(wideBox.style.minWidth, '');
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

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

function loadTypeScript(loadedModule, filename) {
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
  loadedModule._compile(output.outputText, filename);
}

Module._load = function load(request, parent, isMain) {
  const resolved = Module._resolveFilename(request, parent, isMain);
  if (resolved.endsWith('.ts') || resolved.endsWith('.tsx')) {
    const cached = require.cache[resolved];
    if (cached) return cached.exports;
    const loadedModule = new Module(resolved, parent);
    loadedModule.filename = resolved;
    loadedModule.paths = Module._nodeModulePaths(path.dirname(resolved));
    require.cache[resolved] = loadedModule;
    loadTypeScript(loadedModule, resolved);
    loadedModule.loaded = true;
    return loadedModule.exports;
  }
  return originalLoad.apply(this, arguments);
};

const {
  DEFAULT_CHARACTER_IMAGE_PAGE_SIZE,
  getCharacterImagePageCache,
  setCharacterImagePageCache,
  subscribeCharacterImagePage,
  loadCharacterImagePage,
  invalidateCharacterImageListCache,
  resetCharacterImageListCache,
} = require('../src/lib/character-image-list-cache.ts');

function sampleImages(urls) {
  return urls.map((url, index) => ({
    messageId: `msg-${index}`,
    conversationId: `conv-${index}`,
    conversationTitle: `title-${index}`,
    createdAt: `2026-01-0${index + 1}`,
    imageId: `img-${index}`,
    versionId: `ver-${index}`,
    url,
    prompt: `prompt-${index}`,
    referenceCount: 1,
    references: [],
  }));
}

function pagePayload(urls, { page = 1, pageSize = DEFAULT_CHARACTER_IMAGE_PAGE_SIZE, total } = {}) {
  const items = sampleImages(urls);
  const resolvedTotal = total ?? items.length;
  const totalPages = Math.max(1, Math.ceil(resolvedTotal / pageSize));
  return {
    items,
    total: resolvedTotal,
    page,
    pageSize,
    totalPages,
    hasMore: page < totalPages,
  };
}

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

test.afterEach(() => {
  resetCharacterImageListCache();
  delete global.fetch;
});

test.after(() => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
});

test('setCharacterImagePageCache notifies subscribers and is readable by page', () => {
  const seen = [];
  const unsubscribe = subscribeCharacterImagePage(
    'char-a',
    1,
    DEFAULT_CHARACTER_IMAGE_PAGE_SIZE,
    (data) => seen.push(data.items.map((i) => i.url)),
  );
  const next = pagePayload(['/a.png', '/b.png']);
  setCharacterImagePageCache('char-a', next);
  assert.deepEqual(getCharacterImagePageCache('char-a', 1)?.items.map((i) => i.url), ['/a.png', '/b.png']);
  assert.equal(getCharacterImagePageCache('char-a', 2), null);
  assert.deepEqual(seen, [['/a.png', '/b.png']]);
  unsubscribe();
});

test('loadCharacterImagePage dedupes concurrent fetches and requests paginated URL', async () => {
  let fetchCount = 0;
  const requestedUrls = [];
  global.fetch = async (url) => {
    fetchCount += 1;
    requestedUrls.push(String(url));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return jsonResponse(pagePayload(['/x.png', '/y.png'], { page: 2, pageSize: 12, total: 14 }));
  };

  const [first, second] = await Promise.all([
    loadCharacterImagePage('char-x', { page: 2, pageSize: 12 }),
    loadCharacterImagePage('char-x', { page: 2, pageSize: 12 }),
  ]);
  assert.equal(fetchCount, 1);
  assert.deepEqual(requestedUrls, ['/api/characters/char-x/images?page=2&pageSize=12']);
  assert.deepEqual(first.items.map((i) => i.url), ['/x.png', '/y.png']);
  assert.deepEqual(second.items.map((i) => i.url), ['/x.png', '/y.png']);
  assert.equal(first.total, 14);
  assert.equal(first.totalPages, 2);
  assert.deepEqual(getCharacterImagePageCache('char-x', 2, 12)?.items.map((i) => i.url), ['/x.png', '/y.png']);
});

test('loadCharacterImagePage after success starts a new revalidation fetch', async () => {
  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount += 1;
    return jsonResponse(pagePayload([`/round-${fetchCount}.png`]));
  };

  await loadCharacterImagePage('char-r', { page: 1 });
  await loadCharacterImagePage('char-r', { page: 1 });
  assert.equal(fetchCount, 2);
  assert.deepEqual(getCharacterImagePageCache('char-r', 1)?.items.map((i) => i.url), ['/round-2.png']);
});

test('in-flight loadCharacterImagePage does not overwrite optimistic setCharacterImagePageCache', async () => {
  let releaseFetch;
  const fetchGate = new Promise((resolve) => {
    releaseFetch = resolve;
  });
  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount += 1;
    await fetchGate;
    return jsonResponse(pagePayload(['/stale-a.png', '/stale-b.png']));
  };

  const loadPromise = loadCharacterImagePage('char-opt', { page: 1 });
  setCharacterImagePageCache('char-opt', pagePayload(['/new.png', '/stale-a.png']));
  releaseFetch();
  await loadPromise;

  assert.equal(fetchCount, 1);
  assert.deepEqual(
    getCharacterImagePageCache('char-opt', 1)?.items.map((i) => i.url),
    ['/new.png', '/stale-a.png'],
  );
});

test('loadCharacterImagePage does not eagerly preload full-resolution image blobs', async () => {
  const { resetImageBlobCache } = require('../src/lib/image-blob-cache.ts');
  resetImageBlobCache();
  const imageRequests = [];
  global.window = global;
  global.fetch = async (url) => {
    const target = String(url);
    if (target.startsWith('/api/characters/')) {
      return jsonResponse(pagePayload(['/api/files/generated/a.png', '/api/files/generated/b.png']));
    }
    imageRequests.push(target);
    return {
      ok: true,
      blob: async () => new Blob([new Uint8Array(4)], { type: 'image/png' }),
    };
  };

  try {
    await loadCharacterImagePage('char-thumbs', { page: 1 });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(imageRequests, []);
  } finally {
    delete global.window;
    resetImageBlobCache();
  }
});

test('force loadCharacterImagePage starts a new fetch even when one is in flight', async () => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      await firstGate;
      return jsonResponse(pagePayload(['/stale.png']));
    }
    return jsonResponse(pagePayload(['/fresh.png']));
  };

  const firstPromise = loadCharacterImagePage('char-force', { page: 1 });
  const forcedPromise = loadCharacterImagePage('char-force', {
    page: 1,
    pageSize: DEFAULT_CHARACTER_IMAGE_PAGE_SIZE,
    force: true,
  });
  releaseFirst();
  await firstPromise;
  const forced = await forcedPromise;

  assert.equal(fetchCount, 2);
  assert.deepEqual(forced.items.map((i) => i.url), ['/fresh.png']);
  assert.deepEqual(getCharacterImagePageCache('char-force', 1)?.items.map((i) => i.url), ['/fresh.png']);
});

test('invalidateCharacterImageListCache clears all cached pages for a character', () => {
  setCharacterImagePageCache('char-inv', pagePayload(['/p1.png'], { page: 1, total: 24 }));
  setCharacterImagePageCache('char-inv', pagePayload(['/p2.png'], { page: 2, total: 24 }));
  setCharacterImagePageCache('char-other', pagePayload(['/other.png'], { page: 1, total: 1 }));

  invalidateCharacterImageListCache('char-inv');

  assert.equal(getCharacterImagePageCache('char-inv', 1), null);
  assert.equal(getCharacterImagePageCache('char-inv', 2), null);
  assert.deepEqual(getCharacterImagePageCache('char-other', 1)?.items.map((i) => i.url), ['/other.png']);
});

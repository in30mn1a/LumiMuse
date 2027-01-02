const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const sharp = require('sharp');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const originalLoad = Module._load;

function requireFreshWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

class NextResponseMock {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.headers = new Headers(init.headers);
  }
}

const mockFileStat = {
  size: 1234,
  mtimeMs: 1710000000000,
  mtime: new Date('2026-06-05T12:00:00.000Z'),
};

function loadFilesRoute(extraFs = {}, extraMocks = {}) {
  return requireFreshWithMocks('../src/app/api/files/[...path]/route.ts', {
    'next/server': { NextResponse: NextResponseMock },
    'fs/promises': {
      stat: async () => mockFileStat,
      readFile: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      ...extraFs,
    },
    ...extraMocks,
  });
}

function requestWithHeaders(headers = {}, url = 'http://localhost/api/files/generated/sample.png') {
  return { headers: new Headers(headers), url };
}

async function getFileResponse(route, dir, filename, headers, query = '') {
  const url = `http://localhost/api/files/${dir}/${filename}${query}`;
  return route.GET(
    requestWithHeaders(headers, url),
    { params: Promise.resolve({ path: [dir, filename] }) },
  );
}

test('/api/files generated images use one year private browser cache', async () => {
  const route = loadFilesRoute();

  const response = await getFileResponse(route, 'generated', 'sample.png');

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
});

test('/api/files generated image 304 responses keep one year private browser cache', async () => {
  const route = loadFilesRoute();
  const etag = `"${mockFileStat.size.toString(16)}-${mockFileStat.mtimeMs.toString(16)}"`;

  const response = await getFileResponse(route, 'generated', 'sample.png', {
    'If-None-Match': etag,
  });

  assert.equal(response.status, 304);
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
});

test('/api/files serves generated images from a character subdirectory', async () => {
  let statPath = null;
  const route = loadFilesRoute({
    stat: async filePath => {
      statPath = filePath;
      return mockFileStat;
    },
  });

  const response = await route.GET(
    requestWithHeaders(),
    { params: Promise.resolve({ path: ['generated', 'char-a', 'sample.png'] }) },
  );

  assert.equal(response.status, 200);
  assert.match(statPath, /public[\\/]generated[\\/]char-a[\\/]sample\.png$/);
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
});

test('/api/files avatars use one year private browser cache', async () => {
  const route = loadFilesRoute();

  const response = await getFileResponse(route, 'avatars', 'avatar.png');

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
});

test('/api/files attachments keep one week private browser cache', async () => {
  const route = loadFilesRoute();

  const response = await getFileResponse(route, 'attachments', 'attachment.png');

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=604800, immutable');
});

test('/api/files generates, caches, and serves WebP thumbnails with ETag 304, allowlist 400, traversal 403, and corrupt fallback', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-thumbs-'));
  const origCwd = process.cwd();
  process.chdir(tmpDir);
  t.after(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const genDir = path.join(tmpDir, 'public', 'generated', 'char-a');
  fs.mkdirSync(genDir, { recursive: true });
  const samplePngPath = path.join(genDir, 'hero.png');
  const pngBuffer = await sharp({
    create: { width: 1024, height: 768, channels: 4, background: { r: 24, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();
  fs.writeFileSync(samplePngPath, pngBuffer);

  const corruptPngPath = path.join(genDir, 'corrupt.png');
  const corruptBytes = Buffer.from('not-a-valid-png-payload');
  fs.writeFileSync(corruptPngPath, corruptBytes);

  // Load route and thumbnail-cache with real fs/promises
  delete require.cache[require.resolve('../src/lib/thumbnail-cache.ts')];
  const route = requireFreshWithMocks('../src/app/api/files/[...path]/route.ts', {
    'next/server': { NextResponse: NextResponseMock },
  });

  // 1. Disallowed width -> 400
  const badWidth = await route.GET(
    requestWithHeaders({}, 'http://localhost/api/files/generated/char-a/hero.png?w=200&fmt=webp'),
    { params: Promise.resolve({ path: ['generated', 'char-a', 'hero.png'] }) },
  );
  assert.equal(badWidth.status, 400);

  // 2. Disallowed format -> 400
  const badFmt = await route.GET(
    requestWithHeaders({}, 'http://localhost/api/files/generated/char-a/hero.png?w=384&fmt=png'),
    { params: Promise.resolve({ path: ['generated', 'char-a', 'hero.png'] }) },
  );
  assert.equal(badFmt.status, 400);

  // 3. Path traversal -> 403
  const traversal = await route.GET(
    requestWithHeaders({}, 'http://localhost/api/files/generated/../secret.png?w=384&fmt=webp'),
    { params: Promise.resolve({ path: ['generated', '..', 'secret.png'] }) },
  );
  assert.equal(traversal.status, 403);

  // 4. First valid WebP thumbnail request -> 200, image/webp, MISS, resized to width 384
  const missRes = await route.GET(
    requestWithHeaders({}, 'http://localhost/api/files/generated/char-a/hero.png?w=384&fmt=webp'),
    { params: Promise.resolve({ path: ['generated', 'char-a', 'hero.png'] }) },
  );
  assert.equal(missRes.status, 200);
  assert.equal(missRes.headers.get('Content-Type'), 'image/webp');
  assert.equal(missRes.headers.get('X-Thumbnail-Cache'), 'MISS');
  assert.equal(missRes.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
  const etag = missRes.headers.get('ETag');
  assert.ok(etag, 'thumbnail response must include ETag');
  const thumbMeta = await sharp(missRes.body).metadata();
  assert.equal(thumbMeta.format, 'webp');
  assert.equal(thumbMeta.width, 384);
  assert.equal(thumbMeta.height, 288);

  // 5. Second request -> 200, HIT from disk cache
  const hitRes = await route.GET(
    requestWithHeaders({}, 'http://localhost/api/files/generated/char-a/hero.png?w=384&fmt=webp'),
    { params: Promise.resolve({ path: ['generated', 'char-a', 'hero.png'] }) },
  );
  assert.equal(hitRes.status, 200);
  assert.equal(hitRes.headers.get('X-Thumbnail-Cache'), 'HIT');
  assert.equal(hitRes.headers.get('ETag'), etag);

  // 6. Conditional request with matching ETag -> 304
  const notModified = await route.GET(
    requestWithHeaders({ 'If-None-Match': etag }, 'http://localhost/api/files/generated/char-a/hero.png?w=384&fmt=webp'),
    { params: Promise.resolve({ path: ['generated', 'char-a', 'hero.png'] }) },
  );
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');

  // 7. Corrupt source image -> falls back to serving original bytes without 500
  const fallbackRes = await route.GET(
    requestWithHeaders({}, 'http://localhost/api/files/generated/char-a/corrupt.png?w=384&fmt=webp'),
    { params: Promise.resolve({ path: ['generated', 'char-a', 'corrupt.png'] }) },
  );
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(Buffer.from(fallbackRes.body), corruptBytes);

  // 8. Deleting source asset cleans up its cached thumbnails
  const { resolveThumbnailPath, cleanOrphanThumbnails } = require('../src/lib/thumbnail-cache.ts');
  const { removeLocalAssetFile } = require('../src/lib/character-file-utils.ts');
  const cachedThumbPath = resolveThumbnailPath('generated', 'char-a/hero.png', 384);
  assert.ok(cachedThumbPath && fs.existsSync(cachedThumbPath), 'thumbnail should exist on disk before deletion');
  await removeLocalAssetFile(path.join(tmpDir, 'public'), 'generated', 'char-a/hero.png');
  assert.equal(fs.existsSync(samplePngPath), false);
  assert.equal(fs.existsSync(cachedThumbPath), false, 'cached thumbnail must be deleted with source asset');

  // 9. Orphan thumbnail cleanup removes thumbnails whose source no longer exists
  const orphanThumbPath = resolveThumbnailPath('generated', 'char-a/ghost.png', 512);
  fs.mkdirSync(path.dirname(orphanThumbPath), { recursive: true });
  fs.writeFileSync(orphanThumbPath, Buffer.from('orphan-webp'));
  const removedOrphans = await cleanOrphanThumbnails(path.join(tmpDir, 'public'));
  assert.equal(removedOrphans, 1);
  assert.equal(fs.existsSync(orphanThumbPath), false);
});

test('/api/files still serves originals when the sharp native module cannot be loaded', async t => {
  const thumbnailCachePath = require.resolve('../src/lib/thumbnail-cache.ts');
  delete require.cache[thumbnailCachePath];
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[thumbnailCachePath];
  });
  const route = loadFilesRoute();
  Module._load = function loadWithoutSharp(request, parent, isMain) {
    if (request === 'sharp') throw new Error('Could not load the "sharp" module');
    return originalLoad.call(this, request, parent, isMain);
  };

  const thumbnail = await getFileResponse(route, 'generated', 'sample.png', {}, '?w=384&fmt=webp');
  assert.equal(thumbnail.status, 200);
  assert.equal(thumbnail.headers.get('Content-Type'), 'image/png');
  const original = await getFileResponse(route, 'generated', 'sample.png');
  assert.equal(original.status, 200);
});

test('/api/files returns 404 when fewer than two path segments are provided', async () => {
  for (const segments of [['generated'], [], undefined]) {
    let statCalled = false;
    let readFileCalled = false;
    const route = loadFilesRoute({
      stat: async () => {
        statCalled = true;
        return mockFileStat;
      },
      readFile: async () => {
        readFileCalled = true;
        return Buffer.alloc(0);
      },
    });

    const response = await route.GET(
      requestWithHeaders(),
      { params: Promise.resolve({ path: segments }) },
    );

    assert.equal(response.status, 404);
    assert.equal(response.body, 'Not found');
    assert.equal(statCalled, false);
    assert.equal(readFileCalled, false);
  }
});

test('/api/files returns 403 for disallowed directories', async () => {
  for (const segments of [['secrets', 'token.txt'], ['..', 'package.json'], ['public', 'index.html']]) {
    let statCalled = false;
    let readFileCalled = false;
    const route = loadFilesRoute({
      stat: async () => {
        statCalled = true;
        return mockFileStat;
      },
      readFile: async () => {
        readFileCalled = true;
        return Buffer.alloc(0);
      },
    });

    const response = await route.GET(
      requestWithHeaders(),
      { params: Promise.resolve({ path: segments }) },
    );

    assert.equal(response.status, 403);
    assert.equal(response.body, 'Forbidden');
    assert.equal(statCalled, false);
    assert.equal(readFileCalled, false);
  }
});

test('/api/files returns 403 for path traversal escaping the allowed directory', async () => {
  const traversalCases = [
    ['generated', '..', 'avatars', 'avatar.png'],
    ['generated', '..', '..', 'package.json'],
    ['generated', 'char-a', '..', '..', 'secret.txt'],
  ];

  for (const segments of traversalCases) {
    let statCalled = false;
    let readFileCalled = false;
    const route = loadFilesRoute({
      stat: async () => {
        statCalled = true;
        return mockFileStat;
      },
      readFile: async () => {
        readFileCalled = true;
        return Buffer.alloc(0);
      },
    });

    const response = await route.GET(
      requestWithHeaders(),
      { params: Promise.resolve({ path: segments }) },
    );

    assert.equal(response.status, 403);
    assert.equal(response.body, 'Forbidden');
    assert.equal(statCalled, false);
    assert.equal(readFileCalled, false);
  }
});

test('/api/files falls back to application/octet-stream for unknown or missing extensions', async () => {
  const route = loadFilesRoute();

  for (const filename of ['archive.bin', 'README']) {
    const response = await getFileResponse(route, 'attachments', filename);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'application/octet-stream');
  }
});

test('/api/files returns 404 when stat throws', async () => {
  let readFileCalled = false;
  const route = loadFilesRoute({
    stat: async () => {
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    readFile: async () => {
      readFileCalled = true;
      return Buffer.alloc(0);
    },
  });

  const response = await getFileResponse(route, 'generated', 'missing.png');

  assert.equal(response.status, 404);
  assert.equal(response.body, 'Not found');
  assert.equal(readFileCalled, false);
});

test('/api/files returns 404 when readFile throws', async () => {
  const route = loadFilesRoute({
    readFile: async () => {
      const err = new Error('EACCES');
      err.code = 'EACCES';
      throw err;
    },
  });

  const response = await getFileResponse(route, 'generated', 'unreadable.png');

  assert.equal(response.status, 404);
  assert.equal(response.body, 'Not found');
});

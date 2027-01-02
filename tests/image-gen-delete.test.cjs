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

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

function requireFreshWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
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

test('/api/image-gen/delete preserves the character directory while checking nested references', async () => {
  const db = {};
  let checkedCandidates = null;
  const route = requireFreshWithMocks('../src/app/api/image-gen/delete/route.ts', {
    'next/server': {
      NextResponse: {
        json(body, init = {}) {
          return { status: init.status ?? 200, json: async () => body };
        },
      },
    },
    '@/lib/db': { getDb: () => db },
    '@/lib/request-json': {
      readJsonObject: async () => ({
        ok: true,
        data: { url: '/api/files/generated/char-a/image.png' },
      }),
    },
    '@/lib/local-asset-store': {
      async deleteUnreferencedLocalAssets(receivedDb, candidates) {
        assert.equal(receivedDb, db);
        checkedCandidates = [...candidates];
        return checkedCandidates;
      },
    },
  });

  const response = await route.POST({});

  assert.equal(response.status, 200);
  assert.deepEqual(checkedCandidates, ['/api/files/generated/char-a/image.png']);
  assert.deepEqual(await response.json(), {
    ok: true,
    deletedUrls: ['/api/files/generated/char-a/image.png'],
  });
});

function createJsonResponse(body, init = {}) {
  return { status: init.status ?? 200, json: async () => body };
}

function loadImageGenDeleteRoute({
  db = {},
  readJsonObject,
  deleteUnreferencedLocalAssets,
}) {
  return requireFreshWithMocks('../src/app/api/image-gen/delete/route.ts', {
    'next/server': {
      NextResponse: {
        json: createJsonResponse,
      },
    },
    '@/lib/db': { getDb: () => db },
    '@/lib/request-json': { readJsonObject },
    '@/lib/local-asset-store': { deleteUnreferencedLocalAssets },
  });
}

test('/api/image-gen/delete returns 400 response when JSON body parsing fails', async () => {
  let deleteCalled = false;
  const invalidJsonResponse = createJsonResponse({ error: 'Invalid JSON body' }, { status: 400 });
  const route = loadImageGenDeleteRoute({
    readJsonObject: async () => ({ ok: false, response: invalidJsonResponse }),
    deleteUnreferencedLocalAssets: async () => {
      deleteCalled = true;
      return [];
    },
  });

  const response = await route.POST({});

  assert.equal(response, invalidJsonResponse);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Invalid JSON body' });
  assert.equal(deleteCalled, false);
});

test('/api/image-gen/delete rejects missing or non-string url values with 400', async () => {
  for (const data of [{}, { url: '' }, { url: null }, { url: 123 }, { url: ['/generated/a.png'] }]) {
    let deleteCalled = false;
    const route = loadImageGenDeleteRoute({
      readJsonObject: async () => ({ ok: true, data }),
      deleteUnreferencedLocalAssets: async () => {
        deleteCalled = true;
        return [];
      },
    });

    const response = await route.POST({});

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: '缺少 url' });
    assert.equal(deleteCalled, false);
  }
});

test('/api/image-gen/delete rejects disallowed URL prefixes with 403', async () => {
  const disallowedUrls = [
    '/avatars/avatar.png',
    '/api/files/avatars/avatar.png',
    '/attachments/note.png',
    '/api/files/attachments/note.png',
    'https://example.com/generated/image.png',
    '/etc/passwd',
  ];

  for (const url of disallowedUrls) {
    let deleteCalled = false;
    const route = loadImageGenDeleteRoute({
      readJsonObject: async () => ({ ok: true, data: { url } }),
      deleteUnreferencedLocalAssets: async () => {
        deleteCalled = true;
        return [];
      },
    });

    const response = await route.POST({});

    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: '不允许删除该路径' });
    assert.equal(deleteCalled, false);
  }
});

test('/api/image-gen/delete rejects path traversal and malformed filenames with 400', async () => {
  const malformedUrls = [
    '/api/files/generated/../avatars/avatar.png',
    '/generated/../../etc/passwd',
    '/generated/char-a/nested/image.png',
    '/api/files/generated/..%2favatars%2favatar.png',
    '/generated/char%5ca/image.png',
    '/generated/bad.dir/image.png',
    '/generated/',
  ];

  for (const url of malformedUrls) {
    let deleteCalled = false;
    const route = loadImageGenDeleteRoute({
      readJsonObject: async () => ({ ok: true, data: { url } }),
      deleteUnreferencedLocalAssets: async () => {
        deleteCalled = true;
        return [];
      },
    });

    const response = await route.POST({});

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: '非法文件名' });
    assert.equal(deleteCalled, false);
  }
});

test('/api/image-gen/delete accepts legacy /generated/ URLs', async () => {
  for (const url of ['/generated/legacy.png', '/generated/char-a/legacy.png']) {
    const db = {};
    let checkedCandidates = null;
    const route = loadImageGenDeleteRoute({
      db,
      readJsonObject: async () => ({ ok: true, data: { url } }),
      deleteUnreferencedLocalAssets: async (receivedDb, candidates) => {
        assert.equal(receivedDb, db);
        checkedCandidates = [...candidates];
        return checkedCandidates;
      },
    });

    const response = await route.POST({});

    assert.equal(response.status, 200);
    assert.deepEqual(checkedCandidates, [url]);
    assert.deepEqual(await response.json(), {
      ok: true,
      deletedUrls: [url],
    });
  }
});

test('/api/image-gen/delete treats ENOENT as idempotent 200', async () => {
  const route = loadImageGenDeleteRoute({
    readJsonObject: async () => ({ ok: true, data: { url: '/generated/missing.png' } }),
    deleteUnreferencedLocalAssets: async () => {
      const err = new Error("ENOENT: no such file or directory, unlink '/app/public/generated/missing.png'");
      err.code = 'ENOENT';
      throw err;
    },
  });

  const response = await route.POST({});

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, deletedUrls: [] });
});

test('/api/image-gen/delete redacts Node system errors as 500 via publicErrorMessage', async () => {
  const route = loadImageGenDeleteRoute({
    readJsonObject: async () => ({ ok: true, data: { url: '/api/files/generated/locked.png' } }),
    deleteUnreferencedLocalAssets: async () => {
      const err = new Error("EACCES: permission denied, unlink '/srv/internal/public/generated/locked.png'");
      err.code = 'EACCES';
      throw err;
    },
  });

  const response = await route.POST({});

  assert.equal(response.status, 500);
  const body = await response.json();
  assert.deepEqual(body, { error: '删除失败' });
  assert.equal(body.error.includes('/srv/internal'), false);
});

test('/api/characters/[id]/images returns only URLs confirmed physically absent', async () => {
  const db = {
    prepare(sql) {
      if (sql.includes('FROM sqlite_master')) {
        return { get: () => ({ name: 'generated_image_index' }) };
      }
      if (sql.includes('FROM generated_image_index')) {
        return { all: () => [{ id: 'msg-a', metadata: '{}' }] };
      }
      if (sql.includes('WHERE messages.id = ?') && sql.includes('conversations.character_id = ?')) {
        return { get: () => undefined };
      }
      if (sql.includes('WHERE conversations.character_id = ?') && sql.includes("messages.role = 'assistant'")) {
        return { all: () => [{ id: 'msg-a', metadata: '{}' }] };
      }
      if (sql.startsWith('UPDATE messages SET metadata')) {
        return { run: () => ({ changes: 1 }) };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
    transaction(callback) {
      return () => callback();
    },
  };
  const candidates = [
    '/api/files/generated/deleted.png',
    '/api/files/generated/failed.png',
  ];
  const route = requireFreshWithMocks('../src/app/api/characters/[id]/images/route.ts', {
    'next/server': {
      NextResponse: {
        json(body, init = {}) {
          return { status: init.status ?? 200, json: async () => body };
        },
      },
    },
    '@/lib/db': { getDb: () => db },
    '@/lib/request-json': {
      readJsonObject: async () => ({
        ok: true,
        data: { items: [{ url: '/api/files/generated/deleted.png' }] },
      }),
    },
    '@/lib/generated-image-assets': {
      collectUniqueGeneratedImageItems: () => [],
      removeGeneratedImageReferences: () => ({
        changed: true,
        removedUrls: candidates,
        metadata: {},
      }),
    },
    '@/lib/local-asset-store': {
      async deleteUnreferencedLocalAssets(receivedDb, urls) {
        assert.equal(receivedDb, db);
        assert.deepEqual([...urls], candidates);
        return ['/api/files/generated/deleted.png'];
      },
    },
  });

  const response = await route.DELETE({}, {
    params: Promise.resolve({ id: 'char-a' }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    deletedCount: 2,
    deletedUrls: ['/api/files/generated/deleted.png'],
  });
});

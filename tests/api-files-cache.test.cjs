const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const originalLoad = Module._load;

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

function loadFilesRoute(extraFs = {}) {
  return requireFreshWithMocks('../src/app/api/files/[...path]/route.ts', {
    'next/server': { NextResponse: NextResponseMock },
    'fs/promises': {
      stat: async () => mockFileStat,
      readFile: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      ...extraFs,
    },
  });
}

function requestWithHeaders(headers = {}) {
  return { headers: new Headers(headers) };
}

async function getFileResponse(route, dir, filename, headers) {
  return route.GET(
    requestWithHeaders(headers),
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

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { NextRequest } = require('next/server');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
const originalEnv = {
  ACCESS_PASSWORD: process.env.ACCESS_PASSWORD,
  AUTH_SECRET: process.env.AUTH_SECRET,
  NODE_ENV: process.env.NODE_ENV,
  TRUST_PROXY: process.env.TRUST_PROXY,
  TRUST_PROXY_HOPS: process.env.TRUST_PROXY_HOPS,
};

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

function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function setAuthEnv() {
  process.env.ACCESS_PASSWORD = 'correct-password';
  process.env.AUTH_SECRET = 'request-body-limits-test-secret';
  process.env.NODE_ENV = 'test';
  delete process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY_HOPS;
}

function deleteIfCached(relativePath) {
  try {
    const resolved = require.resolve(path.join(root, relativePath));
    delete require.cache[resolved];
  } catch {
    // Ignore uncached modules.
  }
}

function requireFreshWithMocks(modulePath, mocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    for (const relativePath of [
      'next.config.ts',
      'src/proxy.ts',
      'src/lib/request-json.ts',
      'src/lib/auth-token.ts',
      'src/lib/route-auth.ts',
      'src/lib/settings.ts',
      'src/app/api/auth/route.ts',
      'src/app/api/import/route.ts',
    ]) {
      deleteIfCached(relativePath);
    }
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function createStreamingRequest(url, chunks, headers = {}) {
  let cancelled = false;
  let chunksPulled = 0;
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      chunksPulled += 1;
      controller.enqueue(chunks[index]);
      index += 1;
    },
    cancel() {
      cancelled = true;
    },
  });

  const request = new NextRequest(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body,
    duplex: 'half',
  });

  return {
    request,
    wasCancelled: () => cancelled,
    getChunksPulled: () => chunksPulled,
  };
}

test.afterEach(() => {
  restoreEnv();
  Module._load = originalLoad;
});

test('next.config.ts caps experimental.proxyClientMaxBodySize at 11mb', () => {
  const nextConfig = requireFreshWithMocks('../next.config.ts').default;
  assert.equal(nextConfig.experimental?.proxyClientMaxBodySize, '11mb');
});

test('src/proxy.ts config.matcher excludes /api/import while keeping other routes matched', () => {
  const { config } = requireFreshWithMocks('../src/proxy.ts', {
    './lib/settings': { getAuthMinIat: () => 0 },
  });

  assert.ok(Array.isArray(config.matcher) && config.matcher.length === 1);
  const pattern = config.matcher[0];
  // Compile the negative-lookahead matcher pattern into a RegExp.
  const regex = new RegExp(`^${pattern}$`);

  assert.equal(regex.test('/api/import'), false, '/api/import must be excluded from proxy matcher');
  assert.equal(regex.test('/api/import/'), false, '/api/import/ must be excluded from proxy matcher');
  assert.equal(regex.test('/api/auth'), true, '/api/auth must remain matched by proxy');
  assert.equal(regex.test('/api/messages'), true, '/api/messages must remain matched by proxy');
  assert.equal(regex.test('/api/upload'), true, '/api/upload must remain matched by proxy');
  assert.equal(regex.test('/_next/image'), true, '/_next/image must remain matched by proxy');
  assert.equal(regex.test('/api/import-other'), true, 'unrelated paths sharing prefix must remain matched');
});

test('readJsonObject rejects bodies exceeding Content-Length fast path with 413 without reading stream', async () => {
  const { readJsonObject } = requireFreshWithMocks('../src/lib/request-json.ts');
  const encoder = new TextEncoder();
  const { request, wasCancelled, getChunksPulled } = createStreamingRequest(
    'http://test.local/api/works',
    [encoder.encode('{"a":"1234567890"}')],
    { 'content-length': '2048' },
  );

  const result = await readJsonObject(request, 64);
  assert.equal(result.ok, false);
  assert.equal(result.response.status, 413);
  assert.equal(getChunksPulled(), 0);
  assert.equal(wasCancelled(), true);
});

test('readJsonObject streams chunked bodies without Content-Length and aborts with 413 once maxBytes is exceeded', async () => {
  const { readJsonObject } = requireFreshWithMocks('../src/lib/request-json.ts');
  const chunk = new Uint8Array(512).fill(97); // 'a'
  const chunks = Array.from({ length: 10 }, () => chunk); // 5120 bytes total
  const { request, wasCancelled, getChunksPulled } = createStreamingRequest(
    'http://test.local/api/works',
    chunks,
  );

  const result = await readJsonObject(request, 1024);
  assert.equal(result.ok, false);
  assert.equal(result.response.status, 413);
  assert.equal(wasCancelled(), true);
  assert.ok(getChunksPulled() <= 4, `expected early abort, got ${getChunksPulled()} chunks pulled`);
});

test('readJsonObject enforces default 2 MiB limit and accepts payloads at exact maxBytes boundary', async () => {
  const { readJsonObject, DEFAULT_MAX_JSON_BYTES } = requireFreshWithMocks('../src/lib/request-json.ts');
  assert.equal(DEFAULT_MAX_JSON_BYTES, 2 * 1024 * 1024);

  const exactPayload = JSON.stringify({ p: 'x'.repeat(100) });
  const exactLen = Buffer.byteLength(exactPayload, 'utf8');
  const okRequest = new NextRequest('http://test.local/api/works', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: exactPayload,
  });
  const okResult = await readJsonObject(okRequest, exactLen);
  assert.equal(okResult.ok, true);
  assert.equal(okResult.data.p.length, 100);

  const overRequest = new NextRequest('http://test.local/api/works', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: exactPayload,
  });
  const overResult = await readJsonObject(overRequest, exactLen - 1);
  assert.equal(overResult.ok, false);
  assert.equal(overResult.response.status, 413);
});

test('/api/auth POST rejects payloads above 4 KiB with 413 and rate-limits after 10 failures', async () => {
  setAuthEnv();
  const route = requireFreshWithMocks('../src/app/api/auth/route.ts', {
    '@/lib/settings': { getAuthMinIat: () => 0, bumpAuthMinIat: () => 1 },
  });

  const oversized = JSON.stringify({ password: 'a'.repeat(5000) });
  for (let i = 0; i < 10; i += 1) {
    const res = await route.POST(new NextRequest('http://test.local/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized,
    }));
    assert.equal(res.status, 413, `request ${i + 1} should return 413`);
  }

  const limited = await route.POST(new NextRequest('http://test.local/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'correct-password' }),
  }));
  assert.equal(limited.status, 429);
});

test('/api/auth POST rate-limits consecutive malformed and non-object JSON requests with 429 after 10 failures', async () => {
  setAuthEnv();
  const route = requireFreshWithMocks('../src/app/api/auth/route.ts', {
    '@/lib/settings': { getAuthMinIat: () => 0, bumpAuthMinIat: () => 1 },
  });

  for (let i = 0; i < 10; i += 1) {
    const body = i % 2 === 0 ? '["INERT_PAD"]' : '{not-json';
    const res = await route.POST(new NextRequest('http://test.local/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }));
    assert.equal(res.status, 400, `request ${i + 1} should return 400`);
  }

  const eleventh = await route.POST(new NextRequest('http://test.local/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '["INERT_PAD"]',
  }));
  assert.equal(eleventh.status, 429);
});

test('/api/import POST enforces Content-Type CSRF (415), auth (401), and x-request-id when ACCESS_PASSWORD is set', async () => {
  setAuthEnv();
  const importRoute = requireFreshWithMocks('../src/app/api/import/route.ts', {
    '@/lib/db': { getDb: () => { throw new Error('db should not be called'); } },
    '@/lib/settings': { getAuthMinIat: () => 0 },
  });

  // 1. Non-JSON Content-Type -> 415 with echoed x-request-id
  const nonJsonRes = await importRoute.POST(new NextRequest('http://test.local/api/import', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-request-id': 'import-req-415',
    },
    body: 'data=1',
  }));
  assert.equal(nonJsonRes.status, 415);
  assert.equal(nonJsonRes.headers.get('x-request-id'), 'import-req-415');

  // 2. Unauthenticated JSON request -> 401 with generated x-request-id when incoming id is invalid
  const unauthRes = await importRoute.POST(new NextRequest('http://test.local/api/import', {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-request-id': 'bad id with spaces',
    },
    body: '{}',
  }));
  assert.equal(unauthRes.status, 401);
  assert.match(unauthRes.headers.get('x-request-id') || '', /^[0-9a-f-]{36}$/i);

  // 3. Authenticated JSON request with oversized Content-Length -> 413 with echoed x-request-id
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const tooBigRes = await importRoute.POST(new NextRequest('http://test.local/api/import', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://test.local',
      'sec-fetch-site': 'same-origin',
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
      'content-length': String(200 * 1024 * 1024 + 1),
      'x-request-id': 'import-req-413',
    },
    body: '{}',
  }));
  assert.equal(tooBigRes.status, 413);
  assert.equal(tooBigRes.headers.get('x-request-id'), 'import-req-413');
});

// ── 修复回归：BOM、跨 chunk 多字节字符、proxy 截断返回 413、鉴权不可绕过 ──

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function createRawStreamingRequest(url, chunks, headers = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    body,
    duplex: 'half',
  });
}

function loadImportRouteWithMemoryDb(t, { mocks = {} } = {}) {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  require('../src/lib/db.ts').__migrateForTests(db);
  t.after(() => db.close());

  const route = requireFreshWithMocks('../src/app/api/import/route.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/memory-index/worker': {
      triggerMemoryIndexProcessing: () => false,
      resolveMemoryIndexTarget: () => null,
    },
    ...mocks,
  });
  return { db, route };
}

test('/api/import imports UTF-8 BOM-prefixed character card delivered as one chunk', async t => {
  delete process.env.ACCESS_PASSWORD;
  const { db, route } = loadImportRouteWithMemoryDb(t);
  const card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: '露米',
      description: '月光图书馆的记录员',
      personality: '安静',
      first_mes: '你来了。',
      tags: ['图书'],
    },
  };
  const bytes = Buffer.concat([UTF8_BOM, Buffer.from(JSON.stringify(card), 'utf8')]);

  const response = await route.POST(createRawStreamingRequest('http://test.local/api/import', [bytes]));
  const payload = await response.json();

  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(payload.imported, 1);
  const row = db.prepare('SELECT name, personality FROM characters WHERE name = ?').get('露米');
  assert.ok(row !== undefined);
  assert.equal(row.personality, '安静');
});

test('/api/import imports BOM-prefixed backup with multibyte characters split across chunk boundaries', async t => {
  delete process.env.ACCESS_PASSWORD;
  const { db, route } = loadImportRouteWithMemoryDb(t);
  const backup = {
    version: 4,
    characters: [{
      id: 'char-bom-1',
      name: '筱澤😀',
      personality: '温柔🌙、认真📚',
      greeting: '欢迎回来✨',
    }],
  };
  const bytes = Buffer.concat([UTF8_BOM, Buffer.from(JSON.stringify(backup), 'utf8')]);
  // 逐字节切分，BOM 自身也被拆到 3 个 chunk，多字节汉字/emoji 也跨 chunk。
  const byteChunks = Array.from(bytes, byte => Uint8Array.of(byte));

  const response = await route.POST(createRawStreamingRequest('http://test.local/api/import', byteChunks));
  const payload = await response.json();

  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(payload.imported, 1, JSON.stringify(payload));
  const row = db.prepare('SELECT name, personality, greeting FROM characters WHERE name = ?').get('筱澤😀');
  assert.ok(row !== undefined);
  assert.equal(row.name, '筱澤😀');
  assert.equal(row.personality, '温柔🌙、认真📚');
  assert.equal(row.greeting, '欢迎回来✨');
});

test('readJsonObject strips a UTF-8 BOM and decodes multibyte characters split across chunks', async () => {
  const { readJsonObject } = requireFreshWithMocks('../src/lib/request-json.ts');
  const bytes = Buffer.concat([UTF8_BOM, Buffer.from('{"title":"星野🌙"}', 'utf8')]);
  const chunks = [
    bytes.subarray(0, 1),
    bytes.subarray(1, 4),
    bytes.subarray(4, 14),
    bytes.subarray(14),
  ];

  const result = await readJsonObject(createRawStreamingRequest('http://test.local/api/test', chunks));
  assert.equal(result.ok, true);
  assert.equal(result.data.title, '星野🌙');
});

test('readJsonObject returns 413 instead of 400 when proxy truncated the body below Content-Length', async () => {
  const { readJsonObject } = requireFreshWithMocks('../src/lib/request-json.ts');
  const declaredLength = 3 * 1024 * 1024;
  // 模拟 Next proxy 截断：流被静默结束（内容不是完整 JSON），且实际字节数少于 Content-Length。
  // 同时覆盖低于路由自身 maxBytes（默认 2 MiB）的截断与高于 maxBytes 但低于 Content-Length 的截断两种情况。
  const belowRouteLimit = Buffer.from('{"prompt":"' + 'a'.repeat(1024) + '', 'utf8');
  const belowResult = await readJsonObject(createRawStreamingRequest(
    'http://test.local/api/works',
    [belowRouteLimit],
    { 'content-length': String(declaredLength) },
  ));
  assert.equal(belowResult.ok, false);
  assert.equal(belowResult.response.status, 413);
  assert.notEqual((await belowResult.response.json()).error, 'Invalid JSON body');

  const nearProxyLimit = Buffer.from('{"prompt":"' + 'a'.repeat(2.5 * 1024 * 1024) + '', 'utf8');
  const aboveRouteLimit = await readJsonObject(createRawStreamingRequest(
    'http://test.local/api/image-gen',
    [nearProxyLimit],
    { 'content-length': String(declaredLength) },
  ), 11 * 1024 * 1024);
  assert.equal(aboveRouteLimit.ok, false);
  assert.equal(aboveRouteLimit.response.status, 413);
  assert.notEqual((await aboveRouteLimit.response.json()).error, 'Invalid JSON body');
});

test('readJsonObject returns 413 for chunked bodies over 11 MiB matching proxyClientMaxBodySize', async () => {
  const { readJsonObject, PROXY_MAX_BODY_BYTES } = requireFreshWithMocks('../src/lib/request-json.ts');
  assert.equal(PROXY_MAX_BODY_BYTES, 11 * 1024 * 1024);

  const chunk = new Uint8Array(1024 * 1024).fill(97);
  const chunks = Array.from({ length: 12 }, () => chunk); // 12 MiB
  const result = await readJsonObject(createRawStreamingRequest(
    'http://test.local/api/image-gen',
    chunks,
  ));

  assert.equal(result.ok, false);
  assert.equal(result.response.status, 413);
});

test('/api/upload (10MB file + multipart overhead) fits within the 11 MiB proxy limit', async t => {
  const fsPromises = require('node:fs/promises');
  const writes = [];
  const uploadRoute = requireFreshWithMocks('../src/app/api/upload/route.ts', {
    'fs/promises': {
      ...fsPromises,
      mkdir: async () => {},
      writeFile: async (filePath, data) => { writes.push({ filePath, size: data.byteLength }); },
    },
  });
  const { PROXY_MAX_BODY_BYTES } = requireFreshWithMocks('../src/lib/request-json.ts');

  const boundary = '----LumiMuseBodyLimitBoundary';
  const fileBytes = Buffer.alloc(10 * 1024 * 1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]).copy(fileBytes, 0);
  const parts = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nattachment\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n`),
    fileBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  const bodyBuffer = Buffer.concat(parts);
  // 11 MiB（二进制，11 * 1024 * 1024 = 11534336）大于 10 MiB（10485760）+ multipart 开销。
  assert.ok(bodyBuffer.byteLength > 10 * 1024 * 1024);
  assert.ok(bodyBuffer.byteLength <= PROXY_MAX_BODY_BYTES);

  const response = await uploadRoute.POST(new NextRequest('http://test.local/api/upload', {
    method: 'POST',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(bodyBuffer.byteLength),
    },
    body: bodyBuffer,
  }));

  assert.equal(response.status, 200);
  assert.equal(writes.length, 1);
  t.after(() => { /* fs 已 mock，不落盘 */ });
});

test('proxy matcher exclusion only skips /api/import and never bypasses /api/import auth or CSRF', async t => {
  const { pathToRegexp } = require('next/dist/compiled/path-to-regexp');
  const { getMiddlewareRouteMatcher } = require('next/dist/shared/lib/router/utils/middleware-route-matcher');

  const { config } = requireFreshWithMocks('../src/proxy.ts', {
    './lib/settings': { getAuthMinIat: () => 0 },
  });
  const matcher = getMiddlewareRouteMatcher(config.matcher.map(source => {
    const re = pathToRegexp(source, []);
    return { regexp: re.source, originalSource: source };
  }));

  // Next 16 匹配器仅决定 proxy 是否执行；被排除的路径必须恰好只有 /api/import（及其尾斜杠/子路径）。
  assert.equal(matcher('/api/import'), false);
  assert.equal(matcher('/api/import/'), false);
  assert.equal(matcher('/api/import-anything'), true);
  assert.equal(matcher('/api/import/sub'), false);
  assert.equal(matcher('/api/auth'), true);
  assert.equal(matcher('/api/settings'), true);
  assert.equal(matcher('/api/upload'), true);
  assert.equal(matcher('/api/chat'), true);
  assert.equal(matcher('/_next/image'), true);

  // 目录下不存在未做防护的子路由。
  assert.deepEqual(fs.readdirSync(path.join(root, 'src/app/api/import')), ['route.ts']);

  // /api/import 在 proxy 被排除时仍自行鉴权：无 cookie 401、错误密码 cookie 401、伪造 Content-Type 415。
  setAuthEnv();
  delete require.cache[require.resolve(path.join(root, 'src/lib/auth-token.ts'))];
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const validToken = await issueAuthToken();
  const { db, route } = loadImportRouteWithMemoryDb(t);
  const body = JSON.stringify({ characters: [{ id: 'should-not-import', name: '不应导入' }] });

  const noCookie = await route.POST(createRawStreamingRequest('http://test.local/api/import', [Buffer.from(body)]));
  assert.equal(noCookie.status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM characters').get().n, 0);

  const badCookie = await route.POST(createRawStreamingRequest('http://test.local/api/import', [Buffer.from(body)], {
    origin: 'http://test.local',
    'sec-fetch-site': 'same-origin',
    cookie: `${AUTH_COOKIE_NAME}=invalid.token.value`,
  }));
  assert.equal(badCookie.status, 401);

  const badContentType = await route.POST(createRawStreamingRequest('http://test.local/api/import', [Buffer.from(body)], {
    'content-type': 'text/plain',
    origin: 'http://test.local',
    'sec-fetch-site': 'same-origin',
    cookie: `${AUTH_COOKIE_NAME}=${validToken}`,
  }));
  assert.equal(badContentType.status, 415);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM characters').get().n, 0);

  // 合法 cookie + application/json + 同源头才能正常导入。
  const authed = await route.POST(createRawStreamingRequest('http://test.local/api/import', [Buffer.from(body)], {
    origin: 'http://test.local',
    'sec-fetch-site': 'same-origin',
    cookie: `${AUTH_COOKIE_NAME}=${validToken}`,
  }));
  assert.equal(authed.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM characters').get().n, 1);
});

test('direct-json routes behind proxy return explicit 413 instead of Invalid JSON body when body exceeds 11 MiB', async () => {
  const declaredLength = String(12 * 1024 * 1024);
  // 模拟 Next proxy 11 MiB 截断：只给前半段非完整 JSON，Content-Length 仍是 12MB。
  const truncated = Buffer.from('{"conversation_id":"conv-1","action":"preview","pad":"' + 'a'.repeat(10 * 1024 * 1024));
  const cases = [
    ['../src/app/api/chat/route.ts', 'POST'],
    ['../src/app/api/memory-archive/route.ts', 'POST'],
    ['../src/app/api/memory-profile/route.ts', 'POST'],
  ];
  for (const [routePath, method] of cases) {
    const route = requireFreshWithMocks(routePath, {
      '@/lib/db': { getDb: () => { throw new Error('db must not be called for oversized body'); } },
      '@/lib/chat-engine': { runChat: () => { throw new Error('runChat must not be called'); } },
    });
    const response = await route[method](createRawStreamingRequest(
      'http://test.local/api/test',
      [truncated],
      { 'content-length': declaredLength },
    ));
    assert.equal(response.status, 413, `${routePath} should return 413 on proxy-truncated body`);
    const text = await response.text();
    assert.ok(!text.includes('Invalid JSON body'), `${routePath} returned Invalid JSON body: ${text}`);
  }
});

test('/api/chat keeps exact error shapes for invalid JSON and invalid schema after bounded reading', async () => {
  const route = requireFreshWithMocks('../src/app/api/chat/route.ts', {
    '@/lib/db': { getDb: () => { throw new Error('db must not be called'); } },
  });
  const badJson = await route.POST(createRawStreamingRequest('http://test.local/api/chat', [Buffer.from('{bad')]));
  assert.equal(badJson.status, 400);
  assert.deepEqual(await badJson.json(), { error: 'Invalid JSON body' });

  const badSchema = await route.POST(createRawStreamingRequest('http://test.local/api/chat', [Buffer.from('{}')]));
  assert.equal(badSchema.status, 400);
  const body = await badSchema.json();
  assert.equal(body.error, 'Invalid request body');
  assert.ok(Array.isArray(body.fieldErrors.conversation_id));
});

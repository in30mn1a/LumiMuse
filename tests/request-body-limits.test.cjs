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
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
      'content-length': String(200 * 1024 * 1024 + 1),
      'x-request-id': 'import-req-413',
    },
    body: '{}',
  }));
  assert.equal(tooBigRes.status, 413);
  assert.equal(tooBigRes.headers.get('x-request-id'), 'import-req-413');
});

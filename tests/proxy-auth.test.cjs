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
  ALLOW_UNAUTHENTICATED_PRODUCTION: process.env.ALLOW_UNAUTHENTICATED_PRODUCTION,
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
  delete process.env.ALLOW_UNAUTHENTICATED_PRODUCTION;
  process.env.AUTH_SECRET = 'proxy-auth-test-secret';
  process.env.NODE_ENV = 'test';
  delete process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY_HOPS;
}

function clearAuthEnv() {
  delete process.env.ACCESS_PASSWORD;
  delete process.env.ALLOW_UNAUTHENTICATED_PRODUCTION;
  process.env.AUTH_SECRET = 'proxy-auth-test-secret';
  process.env.NODE_ENV = 'test';
  delete process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY_HOPS;
}

function deleteModuleCache(relativePath) {
  const resolved = require.resolve(path.join(root, relativePath));
  delete require.cache[resolved];
}

function resetAuthModules() {
  for (const relativePath of [
    'src/app/api/auth/route.ts',
    'src/app/api/import/route.ts',
    'src/proxy.ts',
    'src/lib/csrf.ts',
    'src/lib/auth-token.ts',
    'src/lib/settings.ts',
  ]) {
    deleteModuleCache(relativePath);
  }
}

function requireFreshWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    resetAuthModules();
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function makeSettingsMock(overrides = {}) {
  return {
    getAuthMinIat: () => 0,
    bumpAuthMinIat: () => 1,
    ...overrides,
  };
}

function loadProxy(settingsMock = makeSettingsMock()) {
  return requireFreshWithMocks('../src/proxy.ts', {
    './lib/settings': settingsMock,
  });
}

function loadAuthRoute(settingsMock = makeSettingsMock()) {
  return requireFreshWithMocks('../src/app/api/auth/route.ts', {
    '@/lib/settings': settingsMock,
  });
}

function authRequest(pathname, init = {}) {
  return new NextRequest(`http://test.local${pathname}`, init);
}

function jsonAuthRequest(method, body, headers = {}) {
  return authRequest('/api/auth', {
    method,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function setCookieHeader(response) {
  return response.headers.get('set-cookie') || '';
}

async function jsonPayload(response) {
  return response.json();
}

test.afterEach(() => {
  restoreEnv();
  resetAuthModules();
});

test('timingSafeEqualString returns false for different lengths, false for different content, and true for equal content', () => {
  resetAuthModules();
  const { timingSafeEqualString } = require('../src/lib/auth-token.ts');

  assert.equal(timingSafeEqualString('secret', 'secret-extra'), false);
  assert.equal(timingSafeEqualString('secret-a', 'secret-b'), false);
  assert.equal(timingSafeEqualString('same-secret', 'same-secret'), true);
});

test('proxy allows all requests when access password is not configured', async () => {
  clearAuthEnv();
  const { proxy } = loadProxy(makeSettingsMock({
    getAuthMinIat: () => {
      throw new Error('getAuthMinIat should not be called without access password');
    },
  }));

  const response = await proxy(authRequest('/api/messages'));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-middleware-next'), '1');
});

test('proxy preserves a valid request id for API routes and forwards it to the route handler', async () => {
  clearAuthEnv();
  const { proxy } = loadProxy();
  const response = await proxy(authRequest('/api/messages', {
    headers: { 'x-request-id': 'client-request-123' },
  }));

  assert.equal(response.headers.get('x-request-id'), 'client-request-123');
  assert.equal(response.headers.get('x-middleware-request-x-request-id'), 'client-request-123');
});

test('proxy replaces malformed request ids before echoing or forwarding them', async () => {
  clearAuthEnv();
  const { proxy } = loadProxy();
  const response = await proxy(authRequest('/api/messages', {
    headers: { 'x-request-id': 'bad request id with spaces' },
  }));

  const requestId = response.headers.get('x-request-id');
  assert.match(requestId, /^[0-9a-f-]{36}$/i);
  assert.equal(response.headers.get('x-middleware-request-x-request-id'), requestId);
});

test('proxy returns 401 for protected API requests without a cookie', async () => {
  setAuthEnv();
  const { proxy } = loadProxy();

  const response = await proxy(authRequest('/api/messages'));
  const payload = await jsonPayload(response);

  assert.equal(response.status, 401);
  assert.equal(payload.error, '未授权，请先登录');
});

test('proxy allows unauthenticated health checks when access password is configured', async () => {
  setAuthEnv();
  const { proxy } = loadProxy();

  const response = await proxy(authRequest('/api/health'));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-middleware-next'), '1');
});

test('proxy protects health subpaths when access password is configured', async () => {
  setAuthEnv();
  const { proxy } = loadProxy();

  const response = await proxy(authRequest('/api/health/anything'));

  assert.equal(response.status, 401);
  const payload = await jsonPayload(response);
  assert.equal(payload.error, '未授权，请先登录');
});

test('proxy protects auth subpaths when access password is configured', async () => {
  setAuthEnv();
  const { proxy } = loadProxy();

  const response = await proxy(authRequest('/api/auth/anything'));

  assert.equal(response.status, 401);
  const payload = await jsonPayload(response);
  assert.equal(payload.error, '未授权，请先登录');
});

test('proxy allows protected API requests with a valid auth token', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const { proxy } = loadProxy();

  const response = await proxy(authRequest('/api/messages', {
    headers: {
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
    },
  }));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-middleware-next'), '1');
});

// 旧静态路径兼容重写必须在认证之后：否则未登录访客可经 /avatars/xxx 读到 public 下的私有文件。
test('proxy rewrites legacy asset paths only after authentication', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const { proxy } = loadProxy();

  for (const pathname of ['/avatars/a.png', '/generated/b.png', '/attachments/c.png']) {
    const anonymous = await proxy(authRequest(pathname));
    assert.equal(anonymous.headers.get('x-middleware-rewrite'), null, `${pathname} must not be rewritten without a valid token`);
    assert.notEqual(anonymous.status, 200, `${pathname} must not be served without a valid token`);

    const authenticated = await proxy(authRequest(pathname, { headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` } }));
    assert.equal(authenticated.headers.get('x-middleware-rewrite'), `http://test.local/api/files${pathname}`);
  }
});

test('proxy rejects cross-site style API write requests with unsupported content type', async () => {
  setAuthEnv();
  const { proxy } = loadProxy();

  const response = await proxy(authRequest('/api/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'message=hi',
  }));
  const payload = await jsonPayload(response);

  assert.equal(response.status, 415);
  assert.equal(payload.error, '请求 Content-Type 不被允许');
});

test('/api/auth POST sets the expected auth cookie attributes on successful login', async () => {
  setAuthEnv();
  const route = loadAuthRoute();

  const response = await route.POST(jsonAuthRequest('POST', { password: 'correct-password' }));
  const payload = await jsonPayload(response);
  const cookie = setCookieHeader(response);

  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.match(cookie, /lumimuse_auth=/);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Max-Age=2592000/i);
  assert.match(cookie, /Path=\//i);
  assert.doesNotMatch(cookie, /Secure/i);
});

test('/api/auth DELETE without a valid cookie clears only the response cookie and does not bump min_iat', async () => {
  setAuthEnv();
  let bumpCalls = 0;
  const route = loadAuthRoute(makeSettingsMock({
    bumpAuthMinIat: () => {
      bumpCalls += 1;
      return 1;
    },
  }));

  const response = await route.DELETE(authRequest('/api/auth', { method: 'DELETE' }));
  const cookie = setCookieHeader(response);

  assert.equal(response.status, 200);
  assert.equal(bumpCalls, 0);
  assert.match(cookie, /lumimuse_auth=;/);
  assert.match(cookie, /Max-Age=0/i);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Path=\//i);
});

test('/api/auth DELETE with a valid cookie bumps min_iat and clears the response cookie', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  let bumpCalls = 0;
  const route = loadAuthRoute(makeSettingsMock({
    bumpAuthMinIat: () => {
      bumpCalls += 1;
      return 1;
    },
  }));

  const response = await route.DELETE(authRequest('/api/auth', {
    method: 'DELETE',
    headers: {
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
    },
  }));
  const cookie = setCookieHeader(response);

  assert.equal(response.status, 200);
  assert.equal(bumpCalls, 1);
  assert.match(cookie, /lumimuse_auth=;/);
  assert.match(cookie, /Max-Age=0/i);
});

test('/api/auth POST rate limits spoofed X-Forwarded-For via shared untrusted bucket', async () => {
  setAuthEnv();
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
      'x-forwarded-for': `203.0.113.${i}`,
    }));
  }

  assert.equal(response.status, 429);

  response = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }));
  assert.equal(response.status, 401);
});

test('/api/auth POST rate limits the same forwarded IP when TRUST_PROXY is enabled', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
      'x-forwarded-for': '203.0.113.10',
    }));
  }

  const payload = await jsonPayload(response);
  assert.equal(response.status, 429);
  assert.equal(payload.error, '尝试次数过多，请稍后再试');
});

test('/api/auth POST ignores forged XFF prefixes when one trusted proxy hop is configured', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
      'x-forwarded-for': `203.0.113.${i}, 198.51.100.20`,
    }));
  }

  assert.equal(response.status, 429);
  const retryAfter = Number(response.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0);
});

test('/api/auth POST ignores malformed leftmost XFF prefixes and returns Retry-After on 429', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  const route = loadAuthRoute();

  for (let i = 0; i < 10; i += 1) {
    const res = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
      'x-forwarded-for': `invalid-value, 198.51.100.20`,
    }));
    assert.equal(res.status, 401);
  }

  const limited = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
    'x-forwarded-for': 'invalid-value, 198.51.100.20',
  }));
  const payload = await jsonPayload(limited);
  assert.equal(limited.status, 429);
  assert.equal(payload.error, '尝试次数过多，请稍后再试');
  const retryAfter = Number(limited.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0);
});

function loadImportRoute(overrides = {}) {
  return requireFreshWithMocks('../src/app/api/import/route.ts', {
    '@/lib/db': { getDb: () => { throw new Error('db should not be called'); } },
    '@/lib/settings': makeSettingsMock(),
    ...overrides,
  });
}

test('proxy blocks POST /api/upload multipart requests from sibling subdomain (same-site or mismatched Origin) with 403', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const { proxy } = loadProxy();

  const cases = [
    {
      name: 'Sec-Fetch-Site: same-site',
      headers: {
        host: 'app.example.com',
        'content-type': 'multipart/form-data; boundary=----test',
        'sec-fetch-site': 'same-site',
        origin: 'https://evil.example.com',
        cookie: `${AUTH_COOKIE_NAME}=${token}`,
      },
    },
    {
      name: 'sibling Origin without Sec-Fetch-Site',
      headers: {
        host: 'app.example.com',
        'content-type': 'multipart/form-data; boundary=----test',
        origin: 'https://sibling.example.com',
        cookie: `${AUTH_COOKIE_NAME}=${token}`,
      },
    },
    {
      name: 'Sec-Fetch-Site: cross-site',
      headers: {
        host: 'app.example.com',
        'content-type': 'multipart/form-data; boundary=----test',
        'sec-fetch-site': 'cross-site',
        origin: 'https://attacker.invalid',
        cookie: `${AUTH_COOKIE_NAME}=${token}`,
      },
    },
    {
      name: 'Origin: null',
      headers: {
        host: 'app.example.com',
        'content-type': 'multipart/form-data; boundary=----test',
        origin: 'null',
        cookie: `${AUTH_COOKIE_NAME}=${token}`,
      },
    },
  ];

  for (const testCase of cases) {
    const response = await proxy(new NextRequest('https://app.example.com/api/upload', {
      method: 'POST',
      headers: testCase.headers,
      body: '------test--',
    }));
    const payload = await jsonPayload(response);
    assert.equal(response.status, 403, testCase.name);
    assert.equal(payload.error, '跨站请求被拒绝', testCase.name);
  }
});

test('proxy allows same-origin POST /api/upload, POST /api/auth, and DELETE /api/auth requests', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const { proxy } = loadProxy();

  const uploadRes = await proxy(new NextRequest('https://app.example.com/api/upload', {
    method: 'POST',
    headers: {
      host: 'app.example.com',
      'content-type': 'multipart/form-data; boundary=----test',
      origin: 'https://app.example.com',
      'sec-fetch-site': 'same-origin',
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
    },
    body: '------test--',
  }));
  assert.equal(uploadRes.status, 200);
  assert.equal(uploadRes.headers.get('x-middleware-next'), '1');

  const loginRes = await proxy(new NextRequest('https://app.example.com/api/auth', {
    method: 'POST',
    headers: {
      host: 'app.example.com',
      'content-type': 'application/json',
      origin: 'https://app.example.com',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ password: 'correct-password' }),
  }));
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.headers.get('x-middleware-next'), '1');

  const logoutRes = await proxy(new NextRequest('https://app.example.com/api/auth', {
    method: 'DELETE',
    headers: {
      host: 'app.example.com',
      'content-type': 'application/json',
      origin: 'https://app.example.com',
      'sec-fetch-site': 'same-origin',
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
    },
  }));
  assert.equal(logoutRes.status, 200);
  assert.equal(logoutRes.headers.get('x-middleware-next'), '1');
});

test('proxy enforces same-origin checks across POST, PUT, PATCH, and DELETE and supports Sec-Fetch-Site: none', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const { proxy } = loadProxy();

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const blocked = await proxy(authRequest('/api/messages', {
      method,
      headers: {
        'content-type': 'application/json',
        origin: 'http://evil.local',
        cookie: `${AUTH_COOKIE_NAME}=${token}`,
      },
      body: method === 'DELETE' ? undefined : '{}',
    }));
    assert.equal(blocked.status, 403, `${method} with mismatched origin should be 403`);

    const allowedNone = await proxy(authRequest('/api/messages', {
      method,
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'none',
        cookie: `${AUTH_COOKIE_NAME}=${token}`,
      },
      body: method === 'DELETE' ? undefined : '{}',
    }));
    assert.equal(allowedNone.status, 200, `${method} with Sec-Fetch-Site: none should be allowed`);
  }
});

test('proxy uses Referer fallback only when Origin is absent', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const { proxy } = loadProxy();

  const matchingReferer = await proxy(authRequest('/api/upload', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=----test',
      referer: 'http://test.local/characters/1',
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
    },
    body: '------test--',
  }));
  assert.equal(matchingReferer.status, 200);
  assert.equal(matchingReferer.headers.get('x-middleware-next'), '1');

  const mismatchedReferer = await proxy(authRequest('/api/upload', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=----test',
      referer: 'http://sibling.test.local/attack',
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
    },
    body: '------test--',
  }));
  assert.equal(mismatchedReferer.status, 403);

  const originWinsOverReferer = await proxy(authRequest('/api/upload', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=----test',
      origin: 'http://sibling.test.local',
      referer: 'http://test.local/characters/1',
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
    },
    body: '------test--',
  }));
  assert.equal(originWinsOverReferer.status, 403);
});

test('proxy lets non-browser clients without Origin, Referer or Sec-Fetch-Site through to authentication', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const { proxy } = loadProxy();
  const post = headers => proxy(authRequest('/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  }));

  assert.equal((await post({ cookie: `${AUTH_COOKIE_NAME}=${token}` })).status, 200);
  assert.equal((await post({})).status, 401);
});

test('proxy accepts same-origin writes behind reverse proxies without TRUST_PROXY and still blocks sibling sites', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const { proxy } = loadProxy();
  const origin = 'https://lumimuse.example.com';
  const sibling = 'https://sibling.example.com';

  const cases = [
    ['代理改写 Host，现代浏览器', 200, { host: '127.0.0.1:3000', origin, 'sec-fetch-site': 'same-origin' }],
    ['代理没有传协议，旧浏览器', 200, { host: 'lumimuse.example.com', origin }],
    ['Host 显式带默认端口', 200, { host: 'lumimuse.example.com:443', origin }],
    ['代理改写 Host 但传了 X-Forwarded-Host', 200, { host: '127.0.0.1:3000', 'x-forwarded-host': 'lumimuse.example.com, inner', origin }],
    ['局域网 HTTP 直连', 200, { host: '192.168.1.20:3000', origin: 'http://192.168.1.20:3000' }],
    ['同主机的其他端口', 403, { host: '192.168.1.20:3000', origin: 'http://192.168.1.20:8080' }],
    ['同站子域，现代浏览器', 403, { host: '127.0.0.1:3000', origin: sibling, 'sec-fetch-site': 'same-site' }],
    ['同站子域，旧浏览器', 403, { host: 'lumimuse.example.com', origin: sibling }],
  ];
  for (const [name, expected, headers] of cases) {
    const response = await proxy(new NextRequest('http://127.0.0.1:3000/api/upload', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=----test',
        cookie: `${AUTH_COOKIE_NAME}=${token}`,
        ...headers,
      },
      body: '------test--',
    }));
    assert.equal(response.status, expected, name);
  }
});

test('proxy skips same-origin CSRF checks when ACCESS_PASSWORD is unset', async () => {
  clearAuthEnv();
  const { proxy } = loadProxy();

  const response = await proxy(authRequest('/api/upload', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=----test',
      origin: 'https://evil.example.com',
      'sec-fetch-site': 'cross-site',
    },
    body: '------test--',
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-middleware-next'), '1');
});

test('/api/import POST rejects mismatched Origin or Sec-Fetch-Site: same-site with 403 before parsing body', async () => {
  setAuthEnv();
  resetAuthModules();
  const { issueAuthToken, AUTH_COOKIE_NAME } = require('../src/lib/auth-token.ts');
  const token = await issueAuthToken();
  const importRoute = loadImportRoute();

  for (const contentType of ['application/json', 'image/png']) {
    let bodyRead = false;
    const body = new ReadableStream({
      pull() {
        bodyRead = true;
        throw new Error('body should not be read when CSRF check fails');
      },
    }, { highWaterMark: 0 });
    const req = new NextRequest('https://app.example.com/api/import', {
      method: 'POST',
      headers: {
        host: 'app.example.com',
        'content-type': contentType,
        origin: 'https://sibling.example.com',
        'sec-fetch-site': 'same-site',
        'x-request-id': 'import-csrf-403',
        cookie: `${AUTH_COOKIE_NAME}=${token}`,
      },
      body,
      duplex: 'half',
    });
    const res = await importRoute.POST(req);
    const payload = await jsonPayload(res);
    assert.equal(res.status, 403, contentType);
    assert.equal(payload.error, '跨站请求被拒绝', contentType);
    assert.equal(res.headers.get('x-request-id'), 'import-csrf-403', contentType);
    assert.equal(bodyRead, false, `${contentType} body must not be read`);
    assert.equal(req.bodyUsed, false, `${contentType} request body must remain unread`);
  }

  // 非浏览器客户端不带来源头：通过来源校验和鉴权，由内容校验拒绝
  const nativeClientRes = await importRoute.POST(new NextRequest('https://app.example.com/api/import', {
    method: 'POST',
    headers: {
      host: 'app.example.com',
      'content-type': 'application/json',
      cookie: `${AUTH_COOKIE_NAME}=${token}`,
    },
    body: '{invalid-json',
  }));
  assert.equal(nativeClientRes.status, 400);
});

test('/api/auth POST isolates spoofed forwarding headers from direct users and uses progressive backoff', async () => {
  setAuthEnv();
  const realDateNow = Date.now;
  let now = 1_750_000_100_000;
  Date.now = () => now;

  try {
    const route = loadAuthRoute();

    for (let i = 0; i < 10; i += 1) {
      const res = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
        'x-forwarded-for': `203.0.113.${i}`,
      }));
      assert.equal(res.status, 401);
    }

    const limitedUntrusted = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
      'x-forwarded-for': '203.0.113.99',
    }));
    assert.equal(limitedUntrusted.status, 429);
    assert.equal(limitedUntrusted.headers.get('retry-after'), '5');

    // Direct user login is completely unaffected by spoofed forwarding traffic
    const directLogin = await route.POST(jsonAuthRequest('POST', { password: 'correct-password' }));
    assert.equal(directLogin.status, 200);

    // After 5s, another untrusted failure escalates backoff to 10s
    now += 5000;
    const retryUntrusted = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
      'x-real-ip': '203.0.113.100',
    }));
    assert.equal(retryUntrusted.status, 401);

    const escalated = await route.POST(jsonAuthRequest('POST', { password: 'wrong-password' }, {
      forwarded: 'for=203.0.113.101',
    }));
    assert.equal(escalated.status, 429);
    assert.equal(escalated.headers.get('retry-after'), '10');
  } finally {
    Date.now = realDateNow;
  }
});

test('proxy fails closed with 503 in production when ACCESS_PASSWORD is unset, while enforcing CSRF', async () => {
  clearAuthEnv();
  process.env.NODE_ENV = 'production';
  const { proxy } = loadProxy();

  const apiGet = await proxy(authRequest('/api/messages'));
  assert.equal(apiGet.status, 503);
  const apiPayload = await jsonPayload(apiGet);
  assert.match(apiPayload.error, /ACCESS_PASSWORD/);

  const pageGet = await proxy(authRequest('/'));
  assert.equal(pageGet.status, 503);

  const csrfBlocked = await proxy(authRequest('/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'message=hi',
  }));
  assert.equal(csrfBlocked.status, 415);

  const healthGet = await proxy(authRequest('/api/health'));
  assert.equal(healthGet.status, 200);
  assert.equal(healthGet.headers.get('x-middleware-next'), '1');
});

test('/api/auth fails closed with 503 in production when ACCESS_PASSWORD is unset', async () => {
  clearAuthEnv();
  process.env.NODE_ENV = 'production';
  const route = loadAuthRoute();

  const postRes = await route.POST(jsonAuthRequest('POST', { password: 'anything' }));
  assert.equal(postRes.status, 503);

  const deleteRes = await route.DELETE(authRequest('/api/auth', { method: 'DELETE' }));
  assert.equal(deleteRes.status, 503);

  const getRes = await route.GET();
  assert.equal(getRes.status, 503);
  const getPayload = await jsonPayload(getRes);
  assert.equal(getPayload.authEnabled, true);
  assert.equal(getPayload.misconfigured, true);
});

test('/api/auth POST explains an unusable signing secret instead of crashing', async () => {
  setAuthEnv();
  process.env.AUTH_SECRET = 'changeme';
  const response = await loadAuthRoute().POST(jsonAuthRequest('POST', { password: 'correct-password' }));
  assert.equal(response.status, 500);
  assert.match((await jsonPayload(response)).error, /AUTH_SECRET/);
});

test('ALLOW_UNAUTHENTICATED_PRODUCTION=1 explicitly restores open access in production', async () => {
  clearAuthEnv();
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_UNAUTHENTICATED_PRODUCTION = '1';

  const { proxy } = loadProxy();
  const proxyRes = await proxy(authRequest('/api/messages'));
  assert.equal(proxyRes.status, 200);
  assert.equal(proxyRes.headers.get('x-middleware-next'), '1');

  const route = loadAuthRoute();
  const postRes = await route.POST(jsonAuthRequest('POST', { password: '' }));
  assert.equal(postRes.status, 200);
  assert.equal((await jsonPayload(postRes)).ok, true);

  const getRes = await route.GET();
  assert.equal(getRes.status, 200);
  assert.equal((await jsonPayload(getRes)).authEnabled, false);
});

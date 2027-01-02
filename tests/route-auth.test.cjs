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
  process.env.AUTH_SECRET = 'route-auth-test-secret';
  process.env.NODE_ENV = 'test';
  delete process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY_HOPS;
}

function clearAuthEnv() {
  delete process.env.ACCESS_PASSWORD;
  delete process.env.ALLOW_UNAUTHENTICATED_PRODUCTION;
  process.env.AUTH_SECRET = 'route-auth-test-secret';
  process.env.NODE_ENV = 'test';
  delete process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY_HOPS;
}

function deleteIfCached(relativePath) {
  try {
    const resolved = require.resolve(path.join(root, relativePath));
    delete require.cache[resolved];
  } catch {
    // Optional module not present before the remediation is implemented.
  }
}

function resetModules(extra = []) {
  for (const relativePath of [
    'src/lib/auth-token.ts',
    'src/lib/route-auth.ts',
    'src/lib/settings.ts',
    'src/app/api/auth/route.ts',
    'src/app/api/providers/route.ts',
    'src/app/api/providers/activate/route.ts',
    'src/app/api/maintenance/route.ts',
    'src/app/api/import/route.ts',
    'src/app/api/settings/route.ts',
    'src/app/api/export/route.ts',
    ...extra,
  ]) {
    deleteIfCached(relativePath);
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
    resetModules([modulePath.replace('../', '')]);
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function getDbMock() {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('SELECT * FROM api_providers')) return [];
          if (sql.includes('SELECT avatar_url FROM characters')) return [];
          return [];
        },
        get() {
          if (sql.includes('COUNT(*) as n')) return { n: 0 };
          return undefined;
        },
        run() {
          return { changes: 0 };
        },
      };
    },
    transaction(fn) {
      return fn;
    },
  };
}

function settingsMock(minIat) {
  return {
    getAuthMinIat: () => minIat,
    loadSettings: () => ({
      active_provider_id: '',
      api_key: '',
      image_gen: {},
      memory_engine: {},
    }),
  };
}

function makeRequest(pathname, token) {
  const headers = token ? { cookie: `lumimuse_auth=${token}` } : {};
  return new NextRequest(`http://test.local${pathname}`, { headers });
}

function jsonRequest(pathname, token, body, headers = {}) {
  return new NextRequest(`http://test.local${pathname}`, {
    method: 'POST',
    headers: {
      cookie: token ? `lumimuse_auth=${token}` : '',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function loadAuthRoute() {
  return requireFreshWithMocks('../src/app/api/auth/route.ts', {
    '@/lib/settings': {
      getAuthMinIat: () => 0,
      bumpAuthMinIat: () => 1,
    },
  });
}

function authMinIatDbMock() {
  const rows = new Map();
  return {
    prepare(sql) {
      if (sql.includes('SELECT value FROM settings WHERE key = ?')) {
        return {
          get(key) {
            const value = rows.get(key);
            return value === undefined ? undefined : { value };
          },
        };
      }
      if (sql.includes('INSERT INTO settings')) {
        return {
          run(key, value) {
            rows.set(key, value);
            return { changes: 1 };
          },
        };
      }
      throw new Error(`Unexpected SQL in auth min_iat test: ${sql}`);
    },
  };
}

async function issueToken() {
  resetModules();
  const { issueAuthToken } = require('../src/lib/auth-token.ts');
  return issueAuthToken();
}

test.afterEach(() => {
  restoreEnv();
  resetModules();
});

test('/api/auth POST rate limits direct bad password attempts without TRUST_PROXY', async () => {
  setAuthEnv();
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }));
  }

  const payload = await response.json();
  assert.equal(response.status, 429);
  assert.equal(payload.error, '尝试次数过多，请稍后再试');
});

test('/api/auth POST rate limits untrusted x-forwarded-for with shared bucket', async () => {
  setAuthEnv();
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': `203.0.113.${i}`,
    }));
  }

  const payload = await response.json();
  assert.equal(response.status, 429);
  assert.equal(payload.error, '尝试次数过多，请稍后再试');
});

test('/api/auth POST selects the client from the right when TRUST_PROXY is enabled', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 10; i += 1) {
    response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': `203.0.113.${i}, 198.51.100.20`,
    }));
    assert.equal(response.status, 401);
  }

  response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
    'x-forwarded-for': '203.0.113.250, 198.51.100.20',
  }));

  assert.equal(response.status, 429);
});

test('/api/auth POST supports multiple trusted proxy hops', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  process.env.TRUST_PROXY_HOPS = '2';
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': `192.0.2.${i}, 203.0.113.30, 198.51.100.40`,
    }));
  }

  assert.equal(response.status, 429);
});

test('/api/auth POST uses the shared untrusted bucket for short trusted proxy chains', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  process.env.TRUST_PROXY_HOPS = '2';
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': `203.0.113.${i}`,
    }));
  }

  assert.equal(response.status, 429);
});

test('/api/auth POST uses the shared untrusted bucket for malformed XFF chains', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': `203.0.113.${i}, invalid-${i}`,
    }));
  }

  assert.equal(response.status, 429);
});

test('/api/auth POST uses the shared untrusted bucket for invalid TRUST_PROXY_HOPS', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  process.env.TRUST_PROXY_HOPS = '0';
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': `203.0.113.${i}`,
    }));
  }

  assert.equal(response.status, 429);
});

test('/api/auth POST allows local mode when ACCESS_PASSWORD is unset', async () => {
  clearAuthEnv();
  const route = loadAuthRoute();
  let response = null;

  for (let i = 0; i < 11; i += 1) {
    response = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }));
  }

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
});

test('bumpAuthMinIat immediately rejects tokens issued in the same millisecond', async () => {
  setAuthEnv();
  const realDateNow = Date.now;
  Date.now = () => 1_717_171_717_000;

  try {
    const settings = requireFreshWithMocks('../src/lib/settings.ts', {
      '@/lib/db': { getDb: authMinIatDbMock },
    });
    const { issueAuthToken, verifyAuthToken } = require('../src/lib/auth-token.ts');
    const oldToken = await issueAuthToken();

    const minIat = settings.bumpAuthMinIat();

    assert.equal(minIat, 1_717_171_717_001);
    assert.equal(await verifyAuthToken(oldToken, { minIat }), false);
  } finally {
    Date.now = realDateNow;
  }
});

test('sensitive route-level auth rejects tokens issued before current min_iat', async () => {
  setAuthEnv();
  const oldToken = await issueToken();
  const minIat = Date.now() + 1000;
  const mocks = {
    '@/lib/db': { getDb: getDbMock },
    '@/lib/settings': settingsMock(minIat),
    'fs': { existsSync: () => true },
    'fs/promises': { readdir: async () => [] },
  };

  const providers = requireFreshWithMocks('../src/app/api/providers/route.ts', mocks);
  const activate = requireFreshWithMocks('../src/app/api/providers/activate/route.ts', mocks);
  const maintenance = requireFreshWithMocks('../src/app/api/maintenance/route.ts', mocks);
  const importRoute = requireFreshWithMocks('../src/app/api/import/route.ts', mocks);
  const settings = requireFreshWithMocks('../src/app/api/settings/route.ts', mocks);
  const exportRoute = requireFreshWithMocks('../src/app/api/export/route.ts', mocks);

  const cases = [
    ['providers GET', () => providers.GET(makeRequest('/api/providers', oldToken))],
    ['providers activate POST', () => activate.POST(jsonRequest('/api/providers/activate', oldToken, {
      id: '11111111-1111-4111-8111-111111111111',
    }))],
    ['maintenance GET', () => maintenance.GET(makeRequest('/api/maintenance', oldToken))],
    ['import POST', () => importRoute.POST(jsonRequest('/api/import', oldToken, { version: 2 }))],
    ['settings GET', () => settings.GET(makeRequest('/api/settings', oldToken))],
    ['export GET', () => exportRoute.GET(makeRequest('/api/export?type=all', oldToken))],
  ];

  for (const [name, call] of cases) {
    const response = await call();
    assert.equal(response.status, 401, `${name} should reject old tokens`);
  }
});

test('sensitive route-level auth allows local mode when ACCESS_PASSWORD is unset', async () => {
  clearAuthEnv();
  const mocks = {
    '@/lib/db': { getDb: getDbMock },
    '@/lib/settings': {
      ...settingsMock(() => {
        throw new Error('getAuthMinIat should not be called in local mode');
      }),
      getAuthMinIat: () => {
        throw new Error('getAuthMinIat should not be called in local mode');
      },
    },
  };

  const providers = requireFreshWithMocks('../src/app/api/providers/route.ts', mocks);
  const settings = requireFreshWithMocks('../src/app/api/settings/route.ts', mocks);
  const exportRoute = requireFreshWithMocks('../src/app/api/export/route.ts', mocks);

  const providersResponse = await providers.GET(makeRequest('/api/providers'));
  const settingsResponse = await settings.GET(makeRequest('/api/settings'));
  const exportResponse = await exportRoute.GET(makeRequest('/api/export?type=all'));

  assert.equal(providersResponse.status, 200);
  assert.equal(settingsResponse.status, 200);
  assert.equal(exportResponse.status, 200);
});

test('/api/export GET rejects unauthenticated requests when ACCESS_PASSWORD is set', async () => {
  setAuthEnv();
  const mocks = {
    '@/lib/db': { getDb: getDbMock },
    '@/lib/settings': settingsMock(0),
  };
  const exportRoute = requireFreshWithMocks('../src/app/api/export/route.ts', mocks);
  const response = await exportRoute.GET(makeRequest('/api/export?type=all'));
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.error, '未授权');
});

test('/api/auth POST returns 400 for non-object JSON bodies instead of 500', async () => {
  setAuthEnv();
  const route = loadAuthRoute();

  for (const payload of [null, [], 'not-an-object', 42]) {
    const request = new NextRequest('http://test.local/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const response = await route.POST(request);
    assert.equal(response.status, 400, `payload ${JSON.stringify(payload)} should be 400`);
    const body = await response.json();
    assert.equal(body.error, '请求格式错误');
  }
});

test('sensitive route-level auth fails closed with 503 in production when ACCESS_PASSWORD is unset', async () => {
  clearAuthEnv();
  process.env.NODE_ENV = 'production';
  const mocks = {
    '@/lib/db': { getDb: getDbMock },
    '@/lib/settings': settingsMock(0),
  };

  const providers = requireFreshWithMocks('../src/app/api/providers/route.ts', mocks);
  const settings = requireFreshWithMocks('../src/app/api/settings/route.ts', mocks);
  const importRoute = requireFreshWithMocks('../src/app/api/import/route.ts', mocks);

  assert.equal((await providers.GET(makeRequest('/api/providers'))).status, 503);
  assert.equal((await settings.GET(makeRequest('/api/settings'))).status, 503);
  assert.equal((await importRoute.POST(jsonRequest('/api/import', '', { version: 2 }))).status, 503);

  const csrfBlocked = await importRoute.POST(new NextRequest('http://test.local/api/import', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'x=1',
  }));
  assert.equal(csrfBlocked.status, 415);

  process.env.ALLOW_UNAUTHENTICATED_PRODUCTION = '1';
  assert.equal((await providers.GET(makeRequest('/api/providers'))).status, 200);
});

test('/api/auth POST ignores malformed leftmost XFF entries when TRUST_PROXY=1 and TRUST_PROXY_HOPS=1', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  process.env.TRUST_PROXY_HOPS = '1';
  const route = loadAuthRoute();

  for (let i = 0; i < 10; i += 1) {
    const res = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': `invalid-value-${i}, 198.51.100.20`,
    }));
    assert.equal(res.status, 401);
  }

  // Same client IP with a malformed leftmost entry is rate-limited with Retry-After
  const limited = await route.POST(jsonRequest('/api/auth', '', { password: 'correct-password' }, {
    'x-forwarded-for': 'invalid-value, 198.51.100.20',
  }));
  const limitedPayload = await limited.json();
  assert.equal(limited.status, 429);
  assert.equal(limitedPayload.error, '尝试次数过多，请稍后再试');
  const retryAfter = Number(limited.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0, `expected positive integer Retry-After, got ${limited.headers.get('retry-after')}`);

  // Unrelated valid client IP and the untrusted bucket are unaffected
  const otherClient = await route.POST(jsonRequest('/api/auth', '', { password: 'correct-password' }, {
    'x-forwarded-for': 'invalid-value, 198.51.100.21',
  }));
  assert.equal(otherClient.status, 200);

  const untrusted = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
    'x-forwarded-for': 'not-an-ip',
  }));
  assert.equal(untrusted.status, 401);
});

test('/api/auth POST validates only rightmost 2 XFF entries when TRUST_PROXY_HOPS=2', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  process.env.TRUST_PROXY_HOPS = '2';
  const route = loadAuthRoute();

  for (let i = 0; i < 10; i += 1) {
    const res = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': `spoofed-garbage-${i}, 203.0.113.30, 198.51.100.40`,
    }));
    assert.equal(res.status, 401);
  }

  // Second entry from the right (203.0.113.30) is pinned and rate-limited
  const limited = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
    'x-forwarded-for': 'also-garbage, 203.0.113.30, 198.51.100.99',
  }));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);

  // Invalid entry inside the rightmost 2 entries falls back to FORWARDED_UNTRUSTED_BUCKET (not 203.0.113.30)
  const fallback = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
    'x-forwarded-for': '203.0.113.30, invalid-proxy-hop',
  }));
  assert.equal(fallback.status, 401);
});

test('/api/auth POST normalizes IPv4-mapped IPv6 addresses to a single canonical bucket', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  const route = loadAuthRoute();

  const variants = [
    '::ffff:198.51.100.20',
    '::FFFF:198.51.100.20',
    '0:0:0:0:0:ffff:198.51.100.20',
    '0000:0000:0000:0000:0000:ffff:198.51.100.20',
    '::ffff:c633:6414',
    '198.51.100.20',
  ];

  for (let i = 0; i < 10; i += 1) {
    const ip = variants[i % variants.length];
    const res = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': ip,
    }));
    assert.equal(res.status, 401);
  }

  const limited = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
    'x-forwarded-for': '::ffff:198.51.100.20',
  }));
  assert.equal(limited.status, 429);
  const retryAfter = Number(limited.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0);
});

test('/api/auth POST applies progressive backoff with Retry-After on shared direct bucket instead of a 5-minute lockout', async () => {
  setAuthEnv();
  const realDateNow = Date.now;
  let now = 1_750_000_000_000;
  Date.now = () => now;

  try {
    const route = loadAuthRoute();

    // 10 failed attempts trigger initial 5s backoff
    for (let i = 0; i < 10; i += 1) {
      const res = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }));
      assert.equal(res.status, 401);
    }

    const blocked1 = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }));
    assert.equal(blocked1.status, 429);
    assert.equal(blocked1.headers.get('retry-after'), '5');
    assert.equal((await blocked1.json()).error, '尝试次数过多，请稍后再试');

    // Spoofed forwarding headers (x-forwarded-for / x-real-ip / forwarded) stay isolated from direct bucket
    for (const header of [
      { 'x-forwarded-for': '203.0.113.1' },
      { 'x-real-ip': '203.0.113.2' },
      { forwarded: 'for=203.0.113.3' },
    ]) {
      const res = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, header));
      assert.equal(res.status, 401);
    }

    // After 5s cooldown, repeated failures escalate exponentially and cap at 60s (10 -> 20 -> 40 -> 60 -> 60)
    const expectedSeconds = [10, 20, 40, 60, 60];
    let lastWaitSeconds = 5;
    for (const nextWaitSeconds of expectedSeconds) {
      now += lastWaitSeconds * 1000;
      const failRes = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }));
      assert.equal(failRes.status, 401);

      const blockedRes = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }));
      assert.equal(blockedRes.status, 429);
      assert.equal(blockedRes.headers.get('retry-after'), String(nextWaitSeconds));
      lastWaitSeconds = nextWaitSeconds;
    }

    // Once the short cooldown expires, a legitimate direct user can sign in without waiting 5 minutes
    now += lastWaitSeconds * 1000;
    const successRes = await route.POST(jsonRequest('/api/auth', '', { password: 'correct-password' }));
    assert.equal(successRes.status, 200);
  } finally {
    Date.now = realDateNow;
  }
});

test('/api/auth POST clears only the resolved bucket on successful login without clearing unrelated buckets', async () => {
  setAuthEnv();
  process.env.TRUST_PROXY = '1';
  const route = loadAuthRoute();

  // Lock out client A
  for (let i = 0; i < 10; i += 1) {
    const res = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': '198.51.100.10',
    }));
    assert.equal(res.status, 401);
  }

  // Client B has some failures then logs in successfully
  for (let i = 0; i < 5; i += 1) {
    const res = await route.POST(jsonRequest('/api/auth', '', { password: 'wrong-password' }, {
      'x-forwarded-for': '198.51.100.11',
    }));
    assert.equal(res.status, 401);
  }
  const loginB = await route.POST(jsonRequest('/api/auth', '', { password: 'correct-password' }, {
    'x-forwarded-for': '198.51.100.11',
  }));
  assert.equal(loginB.status, 200);

  // Client A must still be rate-limited
  const blockedA = await route.POST(jsonRequest('/api/auth', '', { password: 'correct-password' }, {
    'x-forwarded-for': '198.51.100.10',
  }));
  assert.equal(blockedA.status, 429);
  assert.ok(Number(blockedA.headers.get('retry-after')) > 0);
});

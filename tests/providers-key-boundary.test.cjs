const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');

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
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const modulesToReset = [
      modulePath,
      '../src/lib/settings.ts',
      '../src/lib/schemas.ts',
      '../src/lib/constants.ts',
      '../src/lib/request-json.ts',
    ];
    for (const resetPath of modulesToReset) {
      const resolved = require.resolve(resetPath);
      delete require.cache[resolved];
    }
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function jsonResponseMock() {
  return {
    NextResponse: {
      json(body, init = {}) {
        return {
          status: init.status ?? 200,
          body,
          async json() {
            return body;
          },
        };
      },
    },
  };
}

function jsonRequest(body, url = 'http://test.local/api/providers') {
  return {
    nextUrl: new URL(url),
    cookies: { get: () => undefined },
    async json() {
      return body;
    },
  };
}

function createProviderDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE api_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      api_base TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      temperature REAL NOT NULL DEFAULT 1,
      max_tokens INTEGER NOT NULL DEFAULT 4096,
      context_window INTEGER NOT NULL DEFAULT 131072,
      json_mode INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return db;
}

function upsertSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, JSON.stringify(value));
}

function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : undefined;
}

function insertProvider(db, fields = {}) {
  const provider = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Existing Provider',
    api_base: 'https://old-provider.example/v1',
    api_key: 'old-provider-key',
    model: 'old-model',
    temperature: 0.7,
    max_tokens: 2048,
    context_window: 8192,
    json_mode: 0,
    ...fields,
  };
  db.prepare(`
    INSERT INTO api_providers (
      id, name, api_base, api_key, model, temperature,
      max_tokens, context_window, json_mode
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    provider.id,
    provider.name,
    provider.api_base,
    provider.api_key,
    provider.model,
    provider.temperature,
    provider.max_tokens,
    provider.context_window,
    provider.json_mode,
  );
  return provider;
}

function loadRoute(db) {
  return requireFreshWithMocks('../src/app/api/providers/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });
}

function loadActivateRoute(db) {
  return requireFreshWithMocks('../src/app/api/providers/activate/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });
}

const { API_KEY_MASK } = require('../src/lib/constants.ts');
const {
  ENCRYPTED_CREDENTIAL_PREFIX,
  decryptCredential,
} = require('../src/lib/credential-crypto.ts');

const originalDataEncryptionKey = process.env.DATA_ENCRYPTION_KEY;
process.env.DATA_ENCRYPTION_KEY = 'providers-key-boundary-test-key';
test.after(() => {
  if (originalDataEncryptionKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
  else process.env.DATA_ENCRYPTION_KEY = originalDataEncryptionKey;
});

function assertStoredEncryptedKey(stored, expectedPlaintext, label = 'api_key') {
  assert.ok(stored.startsWith(ENCRYPTED_CREDENTIAL_PREFIX), `${label} should be encrypted at rest`);
  assert.notEqual(stored, expectedPlaintext, `${label} should not be stored as plaintext`);
  assert.equal(decryptCredential(stored), expectedPlaintext, `${label} should decrypt to expected value`);
}

test('/api/providers POST clears masked api_key when api_base changes from current settings', async () => {
  const db = createProviderDb();
  upsertSetting(db, 'api_base', 'https://old-provider.example/v1');
  upsertSetting(db, 'api_key', 'old-settings-key');
  const route = loadRoute(db);

  const response = await route.POST(jsonRequest({
    name: 'New Provider',
    api_base: 'https://new-provider.example/v1',
    api_key: API_KEY_MASK,
  }));
  const payload = await response.json();
  const provider = db.prepare('SELECT api_key FROM api_providers WHERE id = ?').get(payload.id);

  assert.equal(response.status, 200);
  assert.equal(provider.api_key, '');
  assert.notEqual(provider.api_key, 'old-settings-key');
});

test('/api/providers PUT clears masked api_key when api_base changes from existing provider', async () => {
  const db = createProviderDb();
  const existing = insertProvider(db);
  const route = loadRoute(db);

  const response = await route.PUT(jsonRequest({
    id: existing.id,
    api_base: 'https://new-provider.example/v1',
    api_key: API_KEY_MASK,
  }));
  const provider = db.prepare('SELECT api_key FROM api_providers WHERE id = ?').get(existing.id);

  assert.equal(response.status, 200);
  assert.equal(provider.api_key, '');
  assert.notEqual(provider.api_key, 'old-provider-key');
});

test('/api/providers save_as_current writes the cleared provider key into settings', async () => {
  const db = createProviderDb();
  const existing = insertProvider(db);
  upsertSetting(db, 'api_key', 'old-settings-key');
  const route = loadRoute(db);

  const response = await route.PUT(jsonRequest({
    id: existing.id,
    api_base: 'https://new-provider.example/v1',
    api_key: API_KEY_MASK,
    save_as_current: true,
  }));

  assert.equal(response.status, 200);
  assert.equal(getSetting(db, 'api_key'), '');
  assert.notEqual(getSetting(db, 'api_key'), 'old-provider-key');
  assert.notEqual(getSetting(db, 'api_key'), 'old-settings-key');
});

test('/api/providers keeps masked api_key when api_base is unchanged', async () => {
  const db = createProviderDb();
  const existing = insertProvider(db);
  const route = loadRoute(db);

  const response = await route.PUT(jsonRequest({
    id: existing.id,
    api_base: existing.api_base,
    api_key: API_KEY_MASK,
  }));
  const provider = db.prepare('SELECT api_key FROM api_providers WHERE id = ?').get(existing.id);

  assert.equal(response.status, 200);
  assertStoredEncryptedKey(provider.api_key, 'old-provider-key');
});

test('/api/providers can retry masked synchronization from server settings after a refresh', async () => {
  const db = createProviderDb();
  try {
    const existing = insertProvider(db);
    const persisted = {
      active_provider_id: existing.id,
      api_base: 'https://saved-provider.example/v1',
      api_key: 'new-saved-settings-key',
      model: 'saved-model', temperature: 0.9, max_tokens: 8192,
      context_window: 65536, json_mode: true,
    };
    for (const [key, value] of Object.entries(persisted)) upsertSetting(db, key, value);
    const route = loadRoute(db);
    const response = await route.PUT(jsonRequest({
      id: existing.id, sync_from_settings: true, api_key: API_KEY_MASK,
      api_base: existing.api_base, model: 'stale-browser-model', save_as_current: true,
    }));
    assert.equal(response.status, 200);
    const provider = db.prepare('SELECT * FROM api_providers WHERE id = ?').get(existing.id);
    for (const key of ['api_base', 'model', 'temperature', 'max_tokens', 'context_window']) {
      assert.equal(provider[key], persisted[key], key);
      assert.equal(getSetting(db, key), persisted[key], `global ${key} stays authoritative`);
    }
    assertStoredEncryptedKey(provider.api_key, persisted.api_key, 'provider api_key');
    assert.equal(getSetting(db, 'api_key'), persisted.api_key, 'global api_key stays authoritative');
    // 全局 JSON 模式已移除：同步时库里残留的开启值不再带进供应商
    assert.equal(provider.json_mode, 0);
    assert.equal(JSON.stringify(await response.json()).includes(persisted.api_key), false);
    const publicList = await route.GET(jsonRequest({}));
    assert.equal((await publicList.json()).providers[0].api_key, API_KEY_MASK);
  } finally { db.close(); }
});

test('/api/providers synchronization copies an explicitly cleared server key', async () => {
  const db = createProviderDb();
  try {
    const existing = insertProvider(db);
    upsertSetting(db, 'active_provider_id', existing.id);
    upsertSetting(db, 'api_base', 'https://new-provider.example/v1');
    upsertSetting(db, 'api_key', '');
    const route = loadRoute(db);
    const response = await route.PUT(jsonRequest({ id: existing.id, sync_from_settings: true, api_key: API_KEY_MASK }));
    assert.equal(response.status, 200);
    assert.equal(db.prepare('SELECT api_key FROM api_providers WHERE id = ?').get(existing.id).api_key, '');
  } finally { db.close(); }
});

test('/api/providers refuses synchronization when another provider became active', async () => {
  const db = createProviderDb();
  try {
    const existing = insertProvider(db);
    upsertSetting(db, 'active_provider_id', '22222222-2222-4222-8222-222222222222');
    upsertSetting(db, 'api_key', 'other-provider-key');
    const route = loadRoute(db);
    const response = await route.PUT(jsonRequest({ id: existing.id, sync_from_settings: true }));
    assert.equal(response.status, 409);
    assert.equal(db.prepare('SELECT api_key FROM api_providers WHERE id = ?').get(existing.id).api_key, 'old-provider-key');
    assert.equal(getSetting(db, 'api_key'), 'other-provider-key');
  } finally { db.close(); }
});

test('/api/providers/activate rejects invalid UUID values with 400 and leaves settings unchanged', async () => {
  const db = createProviderDb();
  try {
    upsertSetting(db, 'active_provider_id', '11111111-1111-4111-8111-111111111111');
    upsertSetting(db, 'api_key', 'existing-settings-key');
    const activateRoute = loadActivateRoute(db);

    for (const body of [{}, { id: 123 }, { id: 'not-a-uuid' }]) {
      const response = await activateRoute.POST(
        jsonRequest(body, 'http://test.local/api/providers/activate'),
      );
      assert.equal(response.status, 400);
    }

    assert.equal(getSetting(db, 'active_provider_id'), '11111111-1111-4111-8111-111111111111');
    assert.equal(getSetting(db, 'api_key'), 'existing-settings-key');
  } finally { db.close(); }
});

test('/api/providers/activate returns 404 for unknown valid UUID and leaves settings unchanged', async () => {
  const db = createProviderDb();
  try {
    const existing = insertProvider(db);
    upsertSetting(db, 'active_provider_id', existing.id);
    upsertSetting(db, 'api_key', 'existing-settings-key');
    const activateRoute = loadActivateRoute(db);

    const response = await activateRoute.POST(
      jsonRequest(
        { id: '99999999-9999-4999-8999-999999999999' },
        'http://test.local/api/providers/activate',
      ),
    );

    assert.equal(response.status, 404);
    assert.equal(getSetting(db, 'active_provider_id'), existing.id);
    assert.equal(getSetting(db, 'api_key'), 'existing-settings-key');
  } finally { db.close(); }
});

test('/api/providers/activate updates all eight settings keys in a transaction', async () => {
  const db = createProviderDb();
  try {
    const provider = insertProvider(db, {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Activated Provider',
      api_base: 'https://activated.example/v1',
      api_key: 'activated-provider-key',
      model: 'activated-model',
      temperature: 0.4,
      max_tokens: 4096,
      context_window: 32768,
      json_mode: 1,
    });
    upsertSetting(db, 'active_provider_id', '11111111-1111-4111-8111-111111111111');
    upsertSetting(db, 'api_base', 'https://stale.example/v1');
    upsertSetting(db, 'api_key', 'stale-key');
    upsertSetting(db, 'model', 'stale-model');
    upsertSetting(db, 'temperature', 1.2);
    upsertSetting(db, 'max_tokens', 512);
    upsertSetting(db, 'context_window', 4096);
    upsertSetting(db, 'json_mode', 0);

    const activateRoute = loadActivateRoute(db);
    const response = await activateRoute.POST(
      jsonRequest({ id: provider.id }, 'http://test.local/api/providers/activate'),
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(getSetting(db, 'active_provider_id'), provider.id);
    assert.equal(getSetting(db, 'api_base'), provider.api_base);
    assertStoredEncryptedKey(getSetting(db, 'api_key'), provider.api_key, 'activated settings api_key');
    assert.equal(getSetting(db, 'model'), provider.model);
    assert.equal(getSetting(db, 'temperature'), provider.temperature);
    assert.equal(getSetting(db, 'max_tokens'), provider.max_tokens);
    assert.equal(getSetting(db, 'context_window'), provider.context_window);
    assert.equal(getSetting(db, 'json_mode'), 1);
  } finally { db.close(); }
});

test('/api/providers/activate overwrites prior settings api_key when provider api_key is empty', async () => {
  const db = createProviderDb();
  try {
    const provider = insertProvider(db, {
      id: '44444444-4444-4444-8444-444444444444',
      api_base: 'https://keyless.example/v1',
      api_key: '',
      json_mode: 0,
    });
    upsertSetting(db, 'active_provider_id', '11111111-1111-4111-8111-111111111111');
    upsertSetting(db, 'api_key', 'prior-secret-key');
    upsertSetting(db, 'json_mode', 1);

    const activateRoute = loadActivateRoute(db);
    const response = await activateRoute.POST(
      jsonRequest({ id: provider.id }, 'http://test.local/api/providers/activate'),
    );

    assert.equal(response.status, 200);
    assert.equal(getSetting(db, 'active_provider_id'), provider.id);
    assert.equal(getSetting(db, 'api_base'), provider.api_base);
    assert.equal(getSetting(db, 'api_key'), '');
    assert.notEqual(getSetting(db, 'api_key'), 'prior-secret-key');
    assert.equal(getSetting(db, 'json_mode'), 0);
  } finally { db.close(); }
});

test('/api/providers POST with save_as_current writes all active provider fields to settings', async () => {
  const db = createProviderDb();
  try {
    upsertSetting(db, 'api_base', 'https://old.example/v1');
    upsertSetting(db, 'api_key', 'old-settings-key');
    const route = loadRoute(db);

    const response = await route.POST(jsonRequest({
      name: 'Current Provider',
      api_base: 'https://current.example/v1',
      api_key: 'current-provider-key',
      model: 'current-model',
      temperature: 0.6,
      max_tokens: 3072,
      context_window: 65536,
      json_mode: true,
      save_as_current: true,
    }));
    const payload = await response.json();

    assert.equal(response.status, 200);
    assert.equal(getSetting(db, 'active_provider_id'), payload.id);
    assert.equal(getSetting(db, 'api_base'), 'https://current.example/v1');
    assertStoredEncryptedKey(getSetting(db, 'api_key'), 'current-provider-key', 'settings api_key');
    assert.equal(getSetting(db, 'model'), 'current-model');
    assert.equal(getSetting(db, 'temperature'), 0.6);
    assert.equal(getSetting(db, 'max_tokens'), 3072);
    assert.equal(getSetting(db, 'context_window'), 65536);
    assert.equal(getSetting(db, 'json_mode'), 1);
  } finally { db.close(); }
});

test('/api/providers POST with save_as_current clears settings api_key when api_base changes with masked key', async () => {
  const db = createProviderDb();
  try {
    upsertSetting(db, 'api_base', 'https://old-provider.example/v1');
    upsertSetting(db, 'api_key', 'old-settings-key');
    upsertSetting(db, 'json_mode', 1);
    const route = loadRoute(db);

    const response = await route.POST(jsonRequest({
      name: 'Switched Provider',
      api_base: 'https://new-provider.example/v1',
      api_key: API_KEY_MASK,
      model: 'switched-model',
      json_mode: false,
      save_as_current: true,
    }));
    const payload = await response.json();
    const provider = db.prepare('SELECT api_key, json_mode FROM api_providers WHERE id = ?').get(payload.id);

    assert.equal(response.status, 200);
    assert.equal(provider.api_key, '');
    assert.equal(provider.json_mode, 0);
    assert.equal(getSetting(db, 'active_provider_id'), payload.id);
    assert.equal(getSetting(db, 'api_base'), 'https://new-provider.example/v1');
    assert.equal(getSetting(db, 'api_key'), '');
    assert.notEqual(getSetting(db, 'api_key'), 'old-settings-key');
    assert.equal(getSetting(db, 'json_mode'), 0);
  } finally { db.close(); }
});

test('/api/providers DELETE rejects missing or invalid id parameters with 400', async () => {
  const db = createProviderDb();
  try {
    const existing = insertProvider(db);
    upsertSetting(db, 'active_provider_id', existing.id);
    const route = loadRoute(db);

    for (const url of [
      'http://test.local/api/providers',
      'http://test.local/api/providers?id=',
      'http://test.local/api/providers?id=not-a-uuid',
    ]) {
      const response = await route.DELETE(jsonRequest(undefined, url));
      assert.equal(response.status, 400);
    }

    assert.ok(db.prepare('SELECT id FROM api_providers WHERE id = ?').get(existing.id));
    assert.equal(getSetting(db, 'active_provider_id'), existing.id);
  } finally { db.close(); }
});

test('/api/providers DELETE removes provider row and resets active_provider_id only when deleting active provider', async () => {
  const db = createProviderDb();
  try {
    const active = insertProvider(db, {
      id: '55555555-5555-4555-8555-555555555555',
      name: 'Active Provider',
    });
    const inactive = insertProvider(db, {
      id: '66666666-6666-4666-8666-666666666666',
      name: 'Inactive Provider',
    });
    upsertSetting(db, 'active_provider_id', active.id);
    const route = loadRoute(db);

    const inactiveResponse = await route.DELETE(
      jsonRequest(undefined, `http://test.local/api/providers?id=${inactive.id}`),
    );
    assert.equal(inactiveResponse.status, 200);
    assert.deepEqual(await inactiveResponse.json(), { ok: true });
    assert.equal(db.prepare('SELECT id FROM api_providers WHERE id = ?').get(inactive.id), undefined);
    assert.ok(db.prepare('SELECT id FROM api_providers WHERE id = ?').get(active.id));
    assert.equal(getSetting(db, 'active_provider_id'), active.id);

    const activeResponse = await route.DELETE(
      jsonRequest(undefined, `http://test.local/api/providers?id=${active.id}`),
    );
    assert.equal(activeResponse.status, 200);
    assert.deepEqual(await activeResponse.json(), { ok: true });
    assert.equal(db.prepare('SELECT id FROM api_providers WHERE id = ?').get(active.id), undefined);
    assert.equal(getSetting(db, 'active_provider_id'), '');
  } finally { db.close(); }
});

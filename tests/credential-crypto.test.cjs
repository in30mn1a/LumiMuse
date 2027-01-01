const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const Module = require('node:module');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const {
  ENCRYPTED_CREDENTIAL_PREFIX,
  CredentialDecryptionError,
  CredentialEncryptionConfigError,
  decryptCredential,
  encryptCredential,
  hasEncryptionKeyConfigured,
  isEncryptedCredential,
  migratePlaintextCredentials,
} = require('../src/lib/credential-crypto.ts');
const { __migrateForTests, __resetDbForTests, __setDbForTests } = require('../src/lib/db.ts');
const { loadSettings, resolveAgentConfig } = require('../src/lib/settings.ts');
const { prepareBackgroundTask } = require('../src/lib/background-llm.ts');
const { redactCredentials } = require('../src/lib/agent/tools/credentials.ts');
const { API_KEY_MASK } = require('../src/lib/constants.ts');

const originalLoad = Module._load;

function withEnv(t, overrides) {
  const keys = ['DATA_ENCRYPTION_KEY', 'DATA_ENCRYPTION_PREVIOUS_KEYS', 'AUTH_SECRET', 'ACCESS_PASSWORD'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    } else {
      delete process.env[key];
    }
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function setupMemoryDb(t) {
  const db = new Database(':memory:');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => {
    __setDbForTests(null);
    db.close();
  });
  return db;
}

function jsonRequest(body, url = 'http://localhost/api/test') {
  const raw = body === undefined ? '' : JSON.stringify(body);
  return {
    nextUrl: new URL(url),
    cookies: { get: () => undefined },
    headers: new Headers({ 'content-type': 'application/json' }),
    signal: new AbortController().signal,
    async text() {
      return raw;
    },
    async json() {
      return body;
    },
  };
}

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

test('encrypts with AES-256-GCM enc:v1: envelope, unique 96-bit IV per write, and empty string passthrough', t => {
  withEnv(t, { DATA_ENCRYPTION_KEY: 'primary-test-key-material-01' });

  assert.equal(encryptCredential(''), '');
  assert.equal(decryptCredential(''), '');

  const secret = 'sk-live-super-secret-value-12345';
  const enc1 = encryptCredential(secret);
  const enc2 = encryptCredential(secret);

  assert.ok(isEncryptedCredential(enc1));
  assert.ok(enc1.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.notEqual(enc1, enc2, 'each write must use a unique random 96-bit IV');
  assert.equal(enc1.includes(secret), false);

  const [ivB64, tagB64, cipherB64] = enc1.slice(ENCRYPTED_CREDENTIAL_PREFIX.length).split('.');
  assert.equal(Buffer.from(ivB64, 'base64url').length, 12, 'IV must be 96 bits (12 bytes)');
  assert.equal(Buffer.from(tagB64, 'base64url').length, 16, 'GCM auth tag must be 128 bits (16 bytes)');
  assert.ok(Buffer.from(cipherB64, 'base64url').length > 0);

  assert.equal(decryptCredential(enc1), secret);
  assert.equal(decryptCredential(enc2), secret);
});

test('derives key from AUTH_SECRET when DATA_ENCRYPTION_KEY is unset and prefers DATA_ENCRYPTION_KEY when set', t => {
  withEnv(t, { AUTH_SECRET: 'fallback-auth-secret-material' });
  assert.equal(hasEncryptionKeyConfigured(), true);
  const encryptedWithAuth = encryptCredential('sk-auth-fallback-key');
  assert.equal(decryptCredential(encryptedWithAuth), 'sk-auth-fallback-key');

  process.env.DATA_ENCRYPTION_KEY = 'dedicated-data-encryption-key';
  assert.throws(
    () => decryptCredential(encryptedWithAuth),
    CredentialDecryptionError,
    'DATA_ENCRYPTION_KEY must take precedence over AUTH_SECRET',
  );

  const encryptedWithDataKey = encryptCredential('sk-data-key-secret');
  assert.equal(decryptCredential(encryptedWithDataKey), 'sk-data-key-secret');
});

test('supports key rotation via DATA_ENCRYPTION_PREVIOUS_KEYS and comma-separated DATA_ENCRYPTION_KEY', t => {
  withEnv(t, { DATA_ENCRYPTION_KEY: 'old-key-v1' });
  const encV1 = encryptCredential('sk-rotated-secret-1');

  process.env.DATA_ENCRYPTION_KEY = 'old-key-v2';
  const encV2 = encryptCredential('sk-rotated-secret-2');

  // Rotate to primary v3 with previous keys in DATA_ENCRYPTION_PREVIOUS_KEYS
  process.env.DATA_ENCRYPTION_KEY = 'primary-key-v3';
  process.env.DATA_ENCRYPTION_PREVIOUS_KEYS = 'old-key-v2, old-key-v1';

  assert.equal(decryptCredential(encV1), 'sk-rotated-secret-1');
  assert.equal(decryptCredential(encV2), 'sk-rotated-secret-2');

  const encV3 = encryptCredential('sk-rotated-secret-3');
  // Removing previous keys should still decrypt v3 (proving new writes use primary key)
  delete process.env.DATA_ENCRYPTION_PREVIOUS_KEYS;
  assert.equal(decryptCredential(encV3), 'sk-rotated-secret-3');
  assert.throws(() => decryptCredential(encV1), CredentialDecryptionError);

  // Also supports comma-separated list directly in DATA_ENCRYPTION_KEY
  process.env.DATA_ENCRYPTION_KEY = 'primary-key-v3, old-key-v2, old-key-v1';
  assert.equal(decryptCredential(encV1), 'sk-rotated-secret-1');
  assert.equal(decryptCredential(encV2), 'sk-rotated-secret-2');
  assert.equal(decryptCredential(encV3), 'sk-rotated-secret-3');
});

test('fails closed on tampered bytes anywhere in an enc:v1: envelope', t => {
  withEnv(t, { DATA_ENCRYPTION_KEY: 'tamper-detection-test-key' });
  const encrypted = encryptCredential('sk-tamper-sensitive-secret');
  const prefixLen = ENCRYPTED_CREDENTIAL_PREFIX.length;

  for (let i = prefixLen; i < encrypted.length; i += 1) {
    const ch = encrypted[i];
    if (ch === '.') continue;
    const replacement = ch === 'A' ? 'B' : 'A';
    const tampered = encrypted.slice(0, i) + replacement + encrypted.slice(i + 1);
    assert.throws(
      () => decryptCredential(tampered),
      CredentialDecryptionError,
      `tampering at index ${i} (${ch} -> ${replacement}) must fail closed`,
    );
  }

  for (const malformed of [
    'enc:v1:',
    'enc:v1:only-one-part',
    'enc:v1:a.b',
    'enc:v1:a.b.c.d',
    'enc:v1:not!valid.base64.chars',
  ]) {
    assert.throws(() => decryptCredential(malformed), CredentialDecryptionError);
  }
});

test('fails closed on credential writes and logs explicit error when neither DATA_ENCRYPTION_KEY nor AUTH_SECRET is set', async t => {
  withEnv(t, {});
  assert.equal(hasEncryptionKeyConfigured(), false);
  assert.throws(() => encryptCredential('sk-must-not-write'), CredentialEncryptionConfigError);

  const db = setupMemoryDb(t);
  const settingsRoute = require('../src/app/api/settings/route.ts');
  const providersRoute = require('../src/app/api/providers/route.ts');

  const settingsRes = await settingsRoute.PUT(jsonRequest({
    api_base: 'https://llm.example/v1',
    api_key: 'sk-blocked-without-key',
  }, 'http://localhost/api/settings'));
  assert.equal(settingsRes.status, 500);
  const rawSetting = db.prepare("SELECT value FROM settings WHERE key = 'api_key'").get();
  assert.equal(rawSetting, undefined, 'failed settings write must not persist plaintext');

  const providerRes = await providersRoute.POST(jsonRequest({
    name: 'Blocked Provider',
    api_base: 'https://llm.example/v1',
    api_key: 'sk-blocked-provider-key',
  }, 'http://localhost/api/providers'));
  assert.equal(providerRes.status, 500);
  const providerCount = db.prepare('SELECT COUNT(*) AS count FROM api_providers').get();
  assert.equal(providerCount.count, 0, 'failed provider write must not persist plaintext');

  // Verify explicit error logging when migrating legacy plaintext without a key configured
  db.prepare('INSERT INTO api_providers (id, name, api_base, api_key) VALUES (?, ?, ?, ?)')
    .run('legacy-p1', 'Legacy', 'https://legacy.example/v1', 'sk-legacy-plain');
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    const result = migratePlaintextCredentials(db);
    assert.equal(result.skippedDueToMissingKey, true);
    assert.equal(result.providersMigrated, 0);
  } finally {
    console.error = originalConsoleError;
  }
  assert.ok(
    errors.some(msg => msg.includes('DATA_ENCRYPTION_KEY') && msg.includes('AUTH_SECRET')),
    'must log explicit startup error when encryption key is missing',
  );
});

test('startup migration encrypts all legacy plaintext keys in one idempotent transaction without data loss', t => {
  withEnv(t, { DATA_ENCRYPTION_KEY: 'migration-test-encryption-key' });
  const db = new Database(':memory:');
  t.after(() => db.close());

  // Create initial schema with no keys yet
  __migrateForTests(db);

  // Seed legacy plaintext credentials across api_providers and settings
  db.prepare('INSERT INTO api_providers (id, name, api_base, api_key, model) VALUES (?, ?, ?, ?, ?)')
    .run('p-1', 'Provider One', 'https://one.example/v1', 'sk-provider-one', 'm1');
  db.prepare('INSERT INTO api_providers (id, name, api_base, api_key, model) VALUES (?, ?, ?, ?, ?)')
    .run('p-2', 'Provider Empty', 'https://empty.example/v1', '', 'm2');

  const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  upsert.run('api_key', JSON.stringify('sk-main-legacy'));
  upsert.run('image_gen', JSON.stringify({
    enabled: true,
    engine: 'nai',
    nai_api_key: 'sk-nai-legacy',
    nai_custom_api_key: 'sk-nai-custom-legacy',
    custom_api_key: 'sk-img-custom-legacy',
  }));
  upsert.run('memory_engine', JSON.stringify({
    enabled: true,
    embedding_api_key: 'sk-embed-legacy',
    reranker_api_key: 'sk-rerank-legacy',
  }));
  upsert.run('web_search', JSON.stringify({
    enabled: true,
    provider: 'tavily',
    api_keys: {
      deepseek: 'sk-ws-deepseek-legacy',
      tavily: 'sk-ws-tavily-legacy',
      exa: '',
    },
  }));

  // Run startup migration
  __migrateForTests(db);

  // Inspect raw SQLite rows: zero plaintext secrets may remain
  const rawProvider1 = db.prepare("SELECT api_key FROM api_providers WHERE id = 'p-1'").get().api_key;
  const rawProvider2 = db.prepare("SELECT api_key FROM api_providers WHERE id = 'p-2'").get().api_key;
  assert.ok(rawProvider1.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.equal(rawProvider2, '');

  const rawSettings = Object.fromEntries(
    db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, JSON.parse(r.value)]),
  );
  assert.ok(rawSettings.api_key.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.ok(rawSettings.image_gen.nai_api_key.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.ok(rawSettings.image_gen.nai_custom_api_key.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.ok(rawSettings.image_gen.custom_api_key.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.ok(rawSettings.memory_engine.embedding_api_key.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.ok(rawSettings.memory_engine.reranker_api_key.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.ok(rawSettings.web_search.api_keys.deepseek.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.ok(rawSettings.web_search.api_keys.tavily.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.equal(rawSettings.web_search.api_keys.exa, '');

  const rawDump = JSON.stringify({ rawProvider1, rawSettings });
  for (const secret of [
    'sk-provider-one',
    'sk-main-legacy',
    'sk-nai-legacy',
    'sk-nai-custom-legacy',
    'sk-img-custom-legacy',
    'sk-embed-legacy',
    'sk-rerank-legacy',
    'sk-ws-deepseek-legacy',
    'sk-ws-tavily-legacy',
  ]) {
    assert.equal(rawDump.includes(secret), false, `raw SQLite must not contain ${secret}`);
  }

  // Decrypted settings match original values exactly
  const loaded = loadSettings(db);
  assert.equal(loaded.api_key, 'sk-main-legacy');
  assert.equal(loaded.image_gen.nai_api_key, 'sk-nai-legacy');
  assert.equal(loaded.image_gen.nai_custom_api_key, 'sk-nai-custom-legacy');
  assert.equal(loaded.image_gen.custom_api_key, 'sk-img-custom-legacy');
  assert.equal(loaded.memory_engine.embedding_api_key, 'sk-embed-legacy');
  assert.equal(loaded.memory_engine.reranker_api_key, 'sk-rerank-legacy');
  assert.equal(loaded.web_search.api_keys.deepseek, 'sk-ws-deepseek-legacy');
  assert.equal(loaded.web_search.api_keys.tavily, 'sk-ws-tavily-legacy');
  assert.equal(loaded.web_search.api_keys.exa, '');

  // Second run is idempotent: zero rows migrated and ciphertexts unchanged
  const secondRun = migratePlaintextCredentials(db);
  assert.equal(secondRun.providersMigrated, 0);
  assert.equal(secondRun.settingsMigrated, 0);
  assert.equal(db.prepare("SELECT api_key FROM api_providers WHERE id = 'p-1'").get().api_key, rawProvider1);
});

test('end-to-end settings, providers, activate, models, background-llm, agent config, and tool redaction work with encrypted keys', async t => {
  withEnv(t, { DATA_ENCRYPTION_KEY: 'e2e-integration-encryption-key' });
  const db = setupMemoryDb(t);

  const settingsRoute = require('../src/app/api/settings/route.ts');
  const providersRoute = require('../src/app/api/providers/route.ts');
  const activateRoute = require('../src/app/api/providers/activate/route.ts');

  // 1. Save settings via PUT /api/settings
  const putRes = await settingsRoute.PUT(jsonRequest({
    api_base: 'https://main.example/v1',
    api_key: 'sk-main-secret-111',
    model: 'main-model',
    image_gen: {
      nai_api_key: 'sk-nai-secret-222',
      nai_custom_api_key: 'sk-nai-custom-333',
      custom_api_key: 'sk-custom-img-444',
    },
    memory_engine: {
      embedding_api_key: 'sk-embed-secret-555',
      reranker_api_key: 'sk-rerank-secret-666',
    },
    web_search: {
      provider: 'tavily',
      api_keys: {
        deepseek: 'sk-deepseek-777',
        tavily: 'sk-tavily-888',
        exa: 'sk-exa-999',
      },
    },
  }, 'http://localhost/api/settings'));
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  assert.equal(putBody.api_key, API_KEY_MASK);
  assert.equal(putBody.image_gen.nai_api_key, API_KEY_MASK);
  assert.equal(putBody.memory_engine.embedding_api_key, API_KEY_MASK);
  assert.equal(putBody.web_search.api_keys.tavily, API_KEY_MASK);
  assert.equal(JSON.stringify(putBody).includes(ENCRYPTED_CREDENTIAL_PREFIX), false);
  assert.equal(JSON.stringify(putBody).includes('sk-'), false);

  // 2. Create provider via POST /api/providers and activate via POST /api/providers/activate
  const createProviderRes = await providersRoute.POST(jsonRequest({
    name: 'Secondary Provider',
    api_base: 'https://secondary.example/v1',
    api_key: 'sk-secondary-provider-key',
    model: 'secondary-model',
  }, 'http://localhost/api/providers'));
  assert.equal(createProviderRes.status, 200);
  const { id: providerId } = await createProviderRes.json();

  const rawProviderKey = db.prepare('SELECT api_key FROM api_providers WHERE id = ?').get(providerId).api_key;
  assert.ok(rawProviderKey.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.equal(rawProviderKey.includes('sk-secondary-provider-key'), false);

  const listRes = await providersRoute.GET(jsonRequest(undefined, 'http://localhost/api/providers'));
  const listBody = await listRes.json();
  assert.equal(listBody.providers[0].api_key, API_KEY_MASK);
  assert.equal(JSON.stringify(listBody).includes(ENCRYPTED_CREDENTIAL_PREFIX), false);

  const activateRes = await activateRoute.POST(jsonRequest({ id: providerId }, 'http://localhost/api/providers/activate'));
  assert.equal(activateRes.status, 200);
  const rawSettingsApiKey = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'api_key'").get().value);
  assert.ok(rawSettingsApiKey.startsWith(ENCRYPTED_CREDENTIAL_PREFIX));
  assert.notEqual(rawSettingsApiKey, rawProviderKey, 'activated settings key should use a fresh IV');
  assert.equal(loadSettings(db).api_key, 'sk-secondary-provider-key');

  // 3. Agent config resolves decrypted provider key
  await settingsRoute.PUT(jsonRequest({ agent_provider_id: providerId }, 'http://localhost/api/settings'));
  const agentConfig = resolveAgentConfig(loadSettings(db));
  assert.equal(agentConfig.api_key, 'sk-secondary-provider-key');

  // 4. Background LLM resolves decrypted provider key
  db.prepare('INSERT INTO characters (id, name, background_provider_id, background_model) VALUES (?, ?, ?, ?)')
    .run('char-1', 'Alice', providerId, 'bg-model');
  let capturedBgKey = null;
  const bgTask = prepareBackgroundTask({ db, settings: loadSettings(db), characterId: 'char-1', task: 'extract' }, {
    async chatCompletion(cfg) {
      capturedBgKey = cfg.api_key;
      return 'ok';
    },
  });
  await bgTask.complete([{ role: 'user', content: 'hi' }]);
  assert.equal(capturedBgKey, 'sk-secondary-provider-key');

  // 5. /api/models POST with provider_id sends decrypted Bearer token upstream
  let capturedAuthHeader = null;
  const modelsRoute = requireFreshWithMocks('../src/app/api/models/route.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/ssrf-guard': {
      safeFetch: async (_url, init) => {
        capturedAuthHeader = init.headers.Authorization;
        return new Response(JSON.stringify({ data: [{ id: 'secondary-model' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  });
  const modelsRes = await modelsRoute.POST(jsonRequest({ provider_id: providerId, refresh: true }, 'http://localhost/api/models'));
  assert.equal(modelsRes.status, 200);
  assert.equal(capturedAuthHeader, 'Bearer sk-secondary-provider-key');

  // 6. Agent tool output redaction strips decrypted plaintext keys from tool outputs
  const redacted = redactCredentials(
    { db, settings: loadSettings(db), sessionId: 'sess-1' },
    {
      ok: true,
      data: {
        leakedProvider: 'Here is sk-secondary-provider-key in a message',
        leakedNai: 'NAI key is sk-nai-secret-222',
        leakedTavily: 'Tavily key is sk-tavily-888',
      },
    },
  );
  assert.equal(redacted.data.leakedProvider, 'Here is [REDACTED] in a message');
  assert.equal(redacted.data.leakedNai, 'NAI key is [REDACTED]');
  assert.equal(redacted.data.leakedTavily, 'Tavily key is [REDACTED]');
});

test.after(() => {
  __resetDbForTests();
});

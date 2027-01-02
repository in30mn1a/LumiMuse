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
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    for (const resetPath of [
      modulePath,
      '../src/lib/schemas.ts',
      '../src/lib/constants.ts',
      '../src/types/index.ts',
    ]) {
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

function jsonRequest(body) {
  return {
    signal: new AbortController().signal,
    async json() {
      return body;
    },
  };
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function createSettingsHarness(initialSettings = {}) {
  const settingsState = {
    api_base: 'https://llm.example/v1',
    api_key: 'main-secret',
    model: 'chat-model',
    temperature: 0.7,
    max_tokens: 4096,
    context_window: 131072,
    json_mode: false,
    image_gen: {
      enabled: false,
      nai_api_key: 'nai-secret',
      custom_api_key: 'custom-secret',
    },
    memory_engine: {
      enabled: false,
      embedding_api_base: 'https://embedding.example/v1',
      embedding_api_key: 'embedding-secret',
      embedding_model: 'embedding-model',
      embedding_dimension: 1024,
      reranker_api_base: 'https://reranker.example/v1',
      reranker_api_key: 'reranker-secret',
      reranker_model: 'reranker-model',
    },
    ...initialSettings,
  };
  const writes = [];
  const db = {
    prepare() {
      return {
        run(key, value) {
          writes.push({ key, value });
          settingsState[key] = JSON.parse(value);
        },
      };
    },
    transaction(fn) {
      return () => fn();
    },
  };
  const route = requireFreshWithMocks('../src/app/api/settings/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
    '@/lib/settings': { loadSettings: () => deepClone(settingsState) },
  });

  return { route, settingsState, writes };
}

function loadSettingsFromRows(rows) {
  const db = {
    prepare() {
      return {
        all() {
          return rows;
        },
      };
    },
  };
  const { loadSettings } = requireFreshWithMocks('../src/lib/settings.ts', {
    '@/lib/db': { getDb: () => db },
  });
  return loadSettings();
}

async function assertInvalidSettingsPut(body) {
  const harness = createSettingsHarness();
  const before = deepClone(harness.settingsState);

  const response = await harness.route.PUT(jsonRequest(body));
  const payload = await response.json();

  assert.equal(response.status, 400);
  assert.equal(payload.error, 'Invalid request body');
  assert.deepEqual(harness.settingsState, before);
  assert.deepEqual(harness.writes, []);
}

test('every top-level default has an explicit update validator and survives validation', () => {
  const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { settingsUpdateSchema } = require('../src/lib/schemas.ts');
  assert.deepEqual(Object.keys(settingsUpdateSchema.shape).sort(), Object.keys(DEFAULT_SETTINGS).sort());
  assert.deepEqual(settingsUpdateSchema.parse(DEFAULT_SETTINGS), DEFAULT_SETTINGS);
});

test('/api/settings PUT rejects invalid time zones without writing any part of the update', async () => {
  for (const client_timezone of [17, null, 'Not/AZone', 'x'.repeat(65)]) {
    await assertInvalidSettingsPut({ client_timezone, temperature: 0.5 });
  }
});

test('/api/settings PUT accepts a browser time zone and allows clearing it', async () => {
  const { route, settingsState } = createSettingsHarness();
  for (const client_timezone of [' Asia/Tokyo ', 'UTC', '']) {
    const response = await route.PUT(jsonRequest({ client_timezone }));
    assert.equal(response.status, 200);
    assert.equal(settingsState.client_timezone, client_timezone.trim());
  }
});

test('invalid stored time zones fall back to the default so settings can still be saved', () => {
  const { settingsUpdateSchema } = require('../src/lib/schemas.ts');
  for (const value of [17, null, 'Not/AZone']) {
    const settings = loadSettingsFromRows([{ key: 'client_timezone', value: JSON.stringify(value) }]);
    assert.equal(settings.client_timezone, '');
    assert.equal(settingsUpdateSchema.safeParse(settings).success, true);
  }
});

test('loadSettings normalizes legacy numeric booleans into a saveable settings payload', () => {
  const { settingsUpdateSchema, formatZodFieldErrors } = require('../src/lib/schemas.ts');
  const settings = loadSettingsFromRows([
    { key: 'json_mode', value: '0' },
  ]);

  const parsed = settingsUpdateSchema.safeParse(settings);

  assert.equal(settings.json_mode, false);
  assert.equal(settings.render_markdown, false, 'markdown rendering stays off until the user opts in');
  assert.equal(loadSettingsFromRows([{ key: 'render_markdown', value: '1' }]).render_markdown, true);
  // 全局 JSON 模式已移除：库里残留的开启值也不生效
  assert.equal(loadSettingsFromRows([{ key: 'json_mode', value: 'true' }]).json_mode, false);
  assert.equal(
    parsed.success,
    true,
    parsed.success ? undefined : JSON.stringify(formatZodFieldErrors(parsed.error))
  );
});

test('loadSettings normalizes legacy memory preset retrieval modes into a saveable settings payload', () => {
  const { settingsUpdateSchema, formatZodFieldErrors } = require('../src/lib/schemas.ts');
  const settings = loadSettingsFromRows([
    { key: 'memory_engine', value: JSON.stringify({ retrieval_mode: 'balanced' }) },
  ]);

  const parsed = settingsUpdateSchema.safeParse(settings);

  assert.equal(settings.memory_engine.retrieval_mode, 'hybrid');
  assert.equal(
    parsed.success,
    true,
    parsed.success ? undefined : JSON.stringify(formatZodFieldErrors(parsed.error))
  );
});

test('loadSettings derives orthogonal memory policy fields from legacy memory_engine JSON', () => {
  const settings = loadSettingsFromRows([
    {
      key: 'memory_engine',
      value: JSON.stringify({
        enabled: true,
        embedding_enabled: true,
        fallback_local_enabled: false,
        reranker_enabled: true,
      }),
    },
  ]);

  assert.equal(settings.memory_engine.index_enabled, true);
  assert.equal(settings.memory_engine.chat_injection_mode, 'vector');

  const legacyLocalSettings = loadSettingsFromRows([
    {
      key: 'memory_engine',
      value: JSON.stringify({
        enabled: true,
        embedding_enabled: false,
        fallback_local_enabled: true,
      }),
    },
  ]);
  assert.equal(legacyLocalSettings.memory_engine.index_enabled, false);
  assert.equal(legacyLocalSettings.memory_engine.chat_injection_mode, 'local');

  const { settingsUpdateSchema } = require('../src/lib/schemas.ts');
  const parsed = settingsUpdateSchema.safeParse({
    memory_engine: {
      index_enabled: false,
      chat_injection_mode: 'hybrid',
      reranker_enabled: true,
    },
  });
  assert.equal(parsed.success, true);
});

test('loadSettings maps legacy limit_inject when no memory_engine row exists', () => {
  const legacyLimited = loadSettingsFromRows([
    { key: 'limit_inject', value: JSON.stringify(true) },
  ]);
  assert.equal(legacyLimited.memory_engine.index_enabled, false);
  assert.equal(legacyLimited.memory_engine.chat_injection_mode, 'local');

  const fresh = loadSettingsFromRows([]);
  assert.equal(fresh.memory_engine.index_enabled, false);
  assert.equal(fresh.memory_engine.chat_injection_mode, 'full');
});

test('settings schema rejects unknown chat injection mode', () => {
  const { settingsUpdateSchema } = require('../src/lib/schemas.ts');
  const parsed = settingsUpdateSchema.safeParse({
    memory_engine: { chat_injection_mode: 'invalid' },
  });
  assert.equal(parsed.success, false);
});

test('/api/settings PUT rejects string max_tokens without writing settings', async () => {
  await assertInvalidSettingsPut({ max_tokens: 'x' });
});

test('/api/settings PUT rejects string image_gen.enabled without writing settings', async () => {
  await assertInvalidSettingsPut({ image_gen: { enabled: 'false' } });
});

test('/api/settings PUT rejects object api_base without writing settings', async () => {
  await assertInvalidSettingsPut({ api_base: {} });
});

test('/api/settings PUT accepts reasoning_effort_by_model and rejects invalid effort values', async () => {
  const harness = createSettingsHarness();

  const accepted = await harness.route.PUT(jsonRequest({
    reasoning_effort: 'high',
    reasoning_effort_by_model: {
      'gpt-5': 'high',
      'local-model': 'default',
    },
  }));
  assert.equal(accepted.status, 200);
  assert.deepEqual(harness.settingsState.reasoning_effort_by_model, {
    'gpt-5': 'high',
    'local-model': 'default',
  });

  await assertInvalidSettingsPut({
    reasoning_effort_by_model: { 'gpt-5': 'extreme' },
  });
});

test('loadSettings sanitizes invalid reasoning_effort_by_model entries', () => {
  const settings = loadSettingsFromRows([
    {
      key: 'reasoning_effort_by_model',
      value: JSON.stringify({
        'gpt-5': 'high',
        bad: 'nope',
        '': 'low',
      }),
    },
  ]);

  assert.deepEqual(settings.reasoning_effort_by_model, { 'gpt-5': 'high' });
});

test('/api/settings PUT accepts pinned_models and rejects malformed lists', async () => {
  const harness = createSettingsHarness();

  const accepted = await harness.route.PUT(jsonRequest({ pinned_models: ['gpt-5', 'local-model'] }));
  assert.equal(accepted.status, 200);
  assert.deepEqual(harness.settingsState.pinned_models, ['gpt-5', 'local-model']);

  await assertInvalidSettingsPut({ pinned_models: 'gpt-5' });
  await assertInvalidSettingsPut({ pinned_models: [''] });
  await assertInvalidSettingsPut({ pinned_models: [42] });
});

test('loadSettings defaults pinned_models to an empty list and drops junk entries', () => {
  assert.deepEqual(loadSettingsFromRows([]).pinned_models, []);
  assert.deepEqual(loadSettingsFromRows([{ key: 'pinned_models', value: JSON.stringify('gpt-5') }]).pinned_models, []);
  assert.deepEqual(
    loadSettingsFromRows([{ key: 'pinned_models', value: JSON.stringify(['gpt-5', '', 'gpt-5', 7, 'local']) }]).pinned_models,
    ['gpt-5', 'local'],
  );
});

test('/api/settings PUT accepts known typed fields and preserves unknown fields', async () => {
  const harness = createSettingsHarness();

  const response = await harness.route.PUT(jsonRequest({
    api_base: 'https://llm.example/v1',
    model: 'chat-model-v2',
    max_tokens: 8192,
    image_gen: {
      enabled: true,
      custom_model: 'dall-e-3',
      future_image_option: { keep: true },
    },
    future_top_level_option: { keep: true },
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(harness.settingsState.model, 'chat-model-v2');
  assert.equal(harness.settingsState.max_tokens, 8192);
  assert.equal(harness.settingsState.image_gen.enabled, true);
  assert.equal(harness.settingsState.image_gen.custom_model, 'dall-e-3');
  assert.deepEqual(harness.settingsState.image_gen.future_image_option, { keep: true });
  assert.equal(harness.settingsState.future_top_level_option, undefined);
  assert.equal(payload.model, 'chat-model-v2');
});

test('/api/settings PUT deep-merges a partial image_gen update and preserves masked keys', async () => {
  const { API_KEY_MASK } = require('../src/lib/constants.ts');
  const harness = createSettingsHarness({
    image_gen: {
      enabled: false,
      nai_api_key: 'nai-secret',
      custom_api_key: 'custom-secret',
      custom_model: 'existing-model',
      future_image_option: { keep: true },
    },
  });

  const response = await harness.route.PUT(jsonRequest({
    image_gen: {
      enabled: true,
      nai_api_key: API_KEY_MASK,
      custom_api_key: API_KEY_MASK,
    },
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(harness.settingsState.image_gen.enabled, true);
  assert.equal(harness.settingsState.image_gen.custom_model, 'existing-model');
  assert.deepEqual(harness.settingsState.image_gen.future_image_option, { keep: true });
  assert.equal(harness.settingsState.image_gen.nai_api_key, 'nai-secret');
  assert.equal(harness.settingsState.image_gen.custom_api_key, 'custom-secret');
  assert.equal(payload.image_gen.nai_api_key, API_KEY_MASK);
  assert.equal(payload.image_gen.custom_api_key, API_KEY_MASK);
});

function createCustomImageHarness() {
  return createSettingsHarness({
    image_gen: {
      enabled: true,
      nai_api_key: 'nai-secret',
      custom_url: 'https://image.example/v1/images',
      custom_api_key: 'custom-secret',
    },
  });
}

test('/api/settings PUT clears masked custom_api_key when custom_url changes', async () => {
  const { API_KEY_MASK } = require('../src/lib/constants.ts');
  const harness = createCustomImageHarness();

  const response = await harness.route.PUT(jsonRequest({
    image_gen: {
      custom_url: 'https://other-image.example/v1/images',
      custom_api_key: API_KEY_MASK,
      nai_api_key: API_KEY_MASK,
    },
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(harness.settingsState.image_gen.custom_url, 'https://other-image.example/v1/images');
  assert.equal(harness.settingsState.image_gen.custom_api_key, '');
  assert.equal(harness.settingsState.image_gen.nai_api_key, 'nai-secret');
  assert.equal(payload.image_gen.custom_api_key, '');
});

test('/api/settings PUT clears custom_api_key when custom_url changes without any key field', async () => {
  const harness = createCustomImageHarness();

  const response = await harness.route.PUT(jsonRequest({
    image_gen: { custom_url: 'https://other-image.example/v1/images' },
  }));

  assert.equal(response.status, 200);
  assert.equal(harness.settingsState.image_gen.custom_api_key, '');
});

test('/api/settings PUT keeps masked custom_api_key when custom_url is unchanged', async () => {
  const { API_KEY_MASK } = require('../src/lib/constants.ts');
  const harness = createCustomImageHarness();

  const response = await harness.route.PUT(jsonRequest({
    image_gen: {
      custom_url: 'https://image.example/v1/images',
      custom_api_key: API_KEY_MASK,
    },
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(harness.settingsState.image_gen.custom_api_key, 'custom-secret');
  assert.equal(payload.image_gen.custom_api_key, API_KEY_MASK);
});

test('/api/settings PUT stores a new custom_api_key sent together with a new custom_url', async () => {
  const harness = createCustomImageHarness();

  const response = await harness.route.PUT(jsonRequest({
    image_gen: {
      custom_url: 'https://other-image.example/v1/images',
      custom_api_key: 'other-secret',
    },
  }));

  assert.equal(response.status, 200);
  assert.equal(harness.settingsState.image_gen.custom_url, 'https://other-image.example/v1/images');
  assert.equal(harness.settingsState.image_gen.custom_api_key, 'other-secret');
});

test('/api/settings PUT applies the same key protection to the NovelAI-format custom API', async () => {
  const { API_KEY_MASK } = require('../src/lib/constants.ts');
  const url = 'https://relay.example/ai/generate-image';
  const otherUrl = 'https://other-relay.example/ai/generate-image';
  const put = async update => {
    const harness = createSettingsHarness({
      image_gen: {
        enabled: true,
        engine: 'nai_custom',
        nai_api_key: 'nai-secret',
        custom_url: 'https://image.example/v1/images',
        custom_api_key: 'custom-secret',
        nai_custom_url: url,
        nai_custom_api_key: 'relay-secret',
      },
    });
    const response = await harness.route.PUT(jsonRequest({ image_gen: update }));
    assert.equal(response.status, 200);
    const stored = harness.settingsState.image_gen;
    // 两种自定义 API 与官方 NovelAI 的密钥互不影响
    assert.equal(stored.nai_api_key, 'nai-secret');
    assert.equal(stored.custom_api_key, 'custom-secret');
    const { image_gen: returned } = await response.json();
    return { stored, returned };
  };

  const unchanged = await put({ engine: 'nai_custom', nai_custom_url: url, nai_custom_api_key: API_KEY_MASK });
  assert.equal(unchanged.stored.nai_custom_api_key, 'relay-secret');
  assert.equal(unchanged.returned.nai_custom_api_key, API_KEY_MASK);

  const moved = await put({ nai_custom_url: otherUrl, nai_custom_api_key: API_KEY_MASK });
  assert.equal(moved.stored.nai_custom_url, otherUrl);
  assert.equal(moved.stored.nai_custom_api_key, '');

  const replaced = await put({ nai_custom_url: otherUrl, nai_custom_api_key: 'other-secret' });
  assert.equal(replaced.stored.nai_custom_api_key, 'other-secret');
  assert.equal(replaced.returned.nai_custom_api_key, API_KEY_MASK);

  // 部署前打开的旧页面不会提交新字段，保存时不能冲掉已有配置
  const legacyPage = await put({ engine: 'nai' });
  assert.equal(legacyPage.stored.nai_custom_url, url);
  assert.equal(legacyPage.stored.nai_custom_api_key, 'relay-secret');
});

test('/api/settings PUT keeps masked api_key when api_base is unchanged', async () => {
  const { API_KEY_MASK } = require('../src/lib/constants.ts');
  const harness = createSettingsHarness();

  const response = await harness.route.PUT(jsonRequest({
    api_base: 'https://llm.example/v1',
    api_key: API_KEY_MASK,
    model: 'chat-model-v2',
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(harness.settingsState.api_key, 'main-secret');
  assert.equal(harness.settingsState.model, 'chat-model-v2');
  assert.equal(payload.api_key, API_KEY_MASK);
});

test('/api/settings PUT clears masked api_key when api_base changes', async () => {
  const { API_KEY_MASK } = require('../src/lib/constants.ts');
  const harness = createSettingsHarness();

  const response = await harness.route.PUT(jsonRequest({
    api_base: 'https://new-llm.example/v1',
    api_key: API_KEY_MASK,
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(harness.settingsState.api_base, 'https://new-llm.example/v1');
  assert.equal(harness.settingsState.api_key, '');
  assert.equal(payload.api_key, '');
});

test('settingsUpdateSchema rejects non-finite temperature values and formats field errors', () => {
  const { settingsUpdateSchema, formatZodFieldErrors } = require('../src/lib/schemas.ts');

  for (const value of [Infinity, -Infinity, Number.NaN]) {
    const parsed = settingsUpdateSchema.safeParse({ temperature: value });
    assert.equal(parsed.success, false);
    const formatted = formatZodFieldErrors(parsed.error);
    assert.deepEqual(Object.keys(formatted), ['temperature']);
    assert.ok(Array.isArray(formatted.temperature) && formatted.temperature.length > 0);
    assert.equal(formatted._form, undefined);
  }

  // embedding_dimension explicitly preserves NaN while still rejecting +/-Infinity
  assert.equal(
    settingsUpdateSchema.safeParse({ memory_engine: { embedding_dimension: Number.NaN } }).success,
    true,
  );
  for (const value of [Infinity, -Infinity]) {
    assert.equal(
      settingsUpdateSchema.safeParse({ memory_engine: { embedding_dimension: value } }).success,
      false,
    );
  }
});

test('formatZodFieldErrors maps form-level errors to _form and omits empty field arrays', () => {
  const { z } = require('zod');
  const { formatZodFieldErrors } = require('../src/lib/zod-field-errors.ts');

  const rootFailure = z.object({ temperature: z.number() }).safeParse('not-an-object');
  assert.equal(rootFailure.success, false);
  const rootFormatted = formatZodFieldErrors(rootFailure.error);
  assert.deepEqual(Object.keys(rootFormatted), ['_form']);
  assert.ok(Array.isArray(rootFormatted._form) && rootFormatted._form.length > 0);

  const combinedSchema = z.object({ temperature: z.number() }).superRefine((value, ctx) => {
    ctx.addIssue({ code: 'custom', message: 'root mismatch' });
  });
  const combinedFailure = combinedSchema.safeParse({ temperature: 'bad' });
  assert.equal(combinedFailure.success, false);
  const combinedFormatted = formatZodFieldErrors(combinedFailure.error);
  assert.ok(Array.isArray(combinedFormatted.temperature) && combinedFormatted.temperature.length > 0);
  assert.equal(combinedFormatted._form, undefined);

  const formOnlyFailure = combinedSchema.safeParse({ temperature: 1 });
  assert.equal(formOnlyFailure.success, false);
  assert.deepEqual(formatZodFieldErrors(formOnlyFailure.error), {
    _form: ['root mismatch'],
  });
});


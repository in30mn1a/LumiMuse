const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');
const { NextRequest } = require('next/server');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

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
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const dbModulePath = require.resolve(path.join(root, 'src', 'lib', 'db.ts'));
const presetModulePath = require.resolve(path.join(root, 'src', 'lib', 'prompt-presets.ts'));
const entryRouteModulePath = require.resolve(path.join(
  root,
  'src',
  'app',
  'api',
  'prompt-presets',
  '[id]',
  'entries',
  '[entryId]',
  'route.ts',
));
const exportRouteModulePath = require.resolve(path.join(
  root,
  'src',
  'app',
  'api',
  'prompt-presets',
  '[id]',
  'export',
  'route.ts',
));
const presetRouteModulePath = require.resolve(path.join(
  root,
  'src',
  'app',
  'api',
  'prompt-presets',
  '[id]',
  'route.ts',
));
const presetsRouteModulePath = require.resolve(path.join(
  root,
  'src',
  'app',
  'api',
  'prompt-presets',
  'route.ts',
));
const importRouteModulePath = require.resolve(path.join(
  root,
  'src',
  'app',
  'api',
  'prompt-presets',
  'import',
  'route.ts',
));
const entriesRouteModulePath = require.resolve(path.join(
  root,
  'src',
  'app',
  'api',
  'prompt-presets',
  '[id]',
  'entries',
  'route.ts',
));

let db;
let presetLib;
let entryRoute;
let exportRoute;
let presetRoute;
let presetsRoute;
let importRoute;
let entriesRoute;

test.beforeEach(() => {
  const keysBefore = Object.keys(require.cache).filter(key => (
    key.startsWith(root + path.sep + 'src' + path.sep + 'lib')
    || key.includes(path.join('src', 'app', 'api', 'prompt-presets'))
  ));
  for (const key of keysBefore) delete require.cache[key];

  const dbModule = require(dbModulePath);
  dbModule.__resetDbForTests();
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  dbModule.__migrateForTests(db);
  dbModule.__setDbForTests(db);

  presetLib = require(presetModulePath);
  entryRoute = require(entryRouteModulePath);
  exportRoute = require(exportRouteModulePath);
  presetRoute = require(presetRouteModulePath);
  presetsRoute = require(presetsRouteModulePath);
  importRoute = require(importRouteModulePath);
  entriesRoute = require(entriesRouteModulePath);
});

test.afterEach(() => {
  try { db && db.close(); } catch {}
});

test('nested entry GET/PATCH/DELETE reject an entry owned by another preset', async () => {
  const requestedParent = presetLib.createPreset({ name: 'Requested parent' });
  const actualParent = presetLib.createPreset({ name: 'Actual parent' });
  const entry = presetLib.upsertEntry({
    preset_id: actualParent.id,
    name: 'victim',
    role: 'user',
    content: 'unchanged',
  });
  const params = {
    params: Promise.resolve({ id: requestedParent.id, entryId: entry.id }),
  };

  const getResponse = await entryRoute.GET({}, params);
  assert.equal(getResponse.status, 404);

  const patchRequest = new NextRequest(
    `http://localhost/api/prompt-presets/${requestedParent.id}/entries/${entry.id}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'corrupted' }),
    },
  );
  const patchResponse = await entryRoute.PATCH(patchRequest, params);
  assert.equal(patchResponse.status, 404);
  assert.equal(presetLib.getEntry(entry.id).content, 'unchanged');

  const deleteResponse = await entryRoute.DELETE({}, params);
  assert.equal(deleteResponse.status, 404);
  assert.ok(presetLib.getEntry(entry.id));
});

test('export uses an ASCII-safe Content-Disposition with UTF-8 filename metadata', async () => {
  const preset = presetLib.createPreset({ name: '中文\r\n预设 × 示例' });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'entry',
    role: 'user',
    content: 'hello',
  });

  const request = new NextRequest(
    `http://localhost/api/prompt-presets/${preset.id}/export?format=lumimuse`
  );
  const response = await exportRoute.GET(request, {
    params: Promise.resolve({ id: preset.id }),
  });

  assert.equal(response.status, 200);
  const disposition = response.headers.get('content-disposition');
  assert.ok(disposition);
  assert.match(disposition, /^[\x20-\x7e]+$/);
  assert.match(disposition, /filename\*=UTF-8''/);
  assert.match(disposition, /%E4%B8%AD%E6%96%87/);
  assert.doesNotMatch(disposition, /[\r\n]/);

  const payload = await response.json();
  assert.equal(payload.preset.name, preset.name);
});

test('preset PATCH rejects invalid and conflicting strip_tags', async () => {
  const preset = presetLib.createPreset({ name: 'Rules' });
  const params = { params: Promise.resolve({ id: preset.id }) };

  for (const strip_tags of [
    ['#'], [''], ['content', '#CONTENT'],
    ['#draft_notes~', '#DRAFT_NOTES~'], ['draft_notes~', '#DRAFT_NOTES~'],
    ['#draft_notes~>'], ['<draft_notes~>'], ['#draft notes~'], ['#draft_notes~/'], ['#~think'],
  ]) {
    const request = new NextRequest(
      `http://localhost/api/prompt-presets/${preset.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ strip_tags }),
      },
    );
    const response = await presetRoute.PATCH(request, params);
    assert.equal(response.status, 400);
  }

  assert.deepEqual(presetLib.getPreset(preset.id).strip_tags, []);
});

test('preset PATCH saves tilde strip tags that GET and the reply stripper can use', async () => {
  const preset = presetLib.createPreset({ name: 'Tilde rules' });
  const params = { params: Promise.resolve({ id: preset.id }) };
  const strip_tags = ['content', '#draft_notes~'];
  const response = await presetRoute.PATCH(new NextRequest(
    `http://localhost/api/prompt-presets/${preset.id}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ story_plot_strip: true, strip_tags }),
    },
  ), params);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).strip_tags, strip_tags);

  const reloaded = await presetRoute.GET({}, params);
  assert.equal(reloaded.status, 200);
  const saved = await reloaded.json();
  assert.equal(saved.story_plot_strip, true);
  assert.deepEqual(saved.strip_tags, strip_tags);
  assert.deepEqual(JSON.parse(db.prepare('SELECT strip_tags FROM prompt_presets WHERE id = ?').get(preset.id).strip_tags), strip_tags);

  const { stripByPresetRules } = require(path.join(root, 'src', 'lib', 'story-plot-strip.ts'));
  assert.equal(
    stripByPresetRules('<draft_notes~>private draft</draft_notes~><content>reply</content>', saved.strip_tags),
    'reply',
  );
});

test('entry POST/PATCH save trigger lists and PATCH omission preserves the existing list', async () => {
  const preset = presetLib.createPreset({ name: 'Generation triggers' });
  const entriesRoute = require(path.join(root, 'src', 'app', 'api', 'prompt-presets', '[id]', 'entries', 'route.ts'));
  const created = await entriesRoute.POST(new NextRequest(
    `http://localhost/api/prompt-presets/${preset.id}/entries`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Triggered', role: 'user', content: '正文', injection_trigger: ['normal'] }),
    },
  ), { params: Promise.resolve({ id: preset.id }) });
  assert.equal(created.status, 201);
  const entry = await created.json();
  assert.deepEqual(entry.injection_trigger, ['normal']);
  const params = { params: Promise.resolve({ id: preset.id, entryId: entry.id }) };
  const patch = body => entryRoute.PATCH(new NextRequest(
    `http://localhost/api/prompt-presets/${preset.id}/entries/${entry.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    },
  ), params);
  assert.equal((await patch({ injection_trigger: ['regenerate', 'future-scene'] })).status, 200);
  assert.deepEqual(presetLib.getEntry(entry.id).injection_trigger, ['regenerate', 'future-scene']);
  assert.equal((await patch({ content: '新正文' })).status, 200);
  assert.deepEqual(presetLib.getEntry(entry.id).injection_trigger, ['regenerate', 'future-scene']);
  assert.equal((await patch({ injection_trigger: [false] })).status, 400);
  assert.deepEqual(presetLib.getEntry(entry.id).injection_trigger, ['regenerate', 'future-scene']);
});

test('POST /api/prompt-presets/import imports valid SillyTavern JSON and rejects invalid payloads', async () => {
  const stPayload = {
    name: 'Source ST Name',
    prompts: [
      {
        identifier: 'main-prompt',
        name: 'Main System Prompt',
        role: 'system',
        content: 'Follow the synthetic test instructions.',
        enabled: true,
        system_prompt: true,
      },
      {
        identifier: 'charDescription',
        name: 'Char Description',
        role: 'system',
        content: '',
        marker: true,
        enabled: true,
      },
    ],
    prompt_order: [
      {
        character_id: 100001,
        order: [
          { identifier: 'main-prompt', enabled: true },
          { identifier: 'charDescription', enabled: true },
        ],
      },
    ],
  };

  const okResponse = await importRoute.POST(new NextRequest(
    'http://localhost/api/prompt-presets/import',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Imported Preset', json: JSON.stringify(stPayload) }),
    },
  ));
  assert.equal(okResponse.status, 201);
  const report = await okResponse.json();
  assert.ok(report.preset_id);
  assert.equal(report.preset_name, 'Imported Preset');
  assert.equal(report.total, 2);
  assert.equal(report.enabled, 2);
  assert.equal(report.markers_recognized, 1);

  const persisted = presetLib.getPreset(report.preset_id);
  assert.ok(persisted);
  assert.equal(persisted.name, 'Imported Preset');
  const persistedEntries = presetLib.listEntries(report.preset_id);
  assert.equal(persistedEntries.length, 2);
  assert.equal(persistedEntries[0].name, 'Main System Prompt');
  assert.equal(persistedEntries[1].marker_key, 'charDescription');

  const invalidJsonResponse = await importRoute.POST(new NextRequest(
    'http://localhost/api/prompt-presets/import',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    },
  ));
  assert.equal(invalidJsonResponse.status, 400);
  const invalidJsonBody = await invalidJsonResponse.json();
  assert.equal(invalidJsonBody.error, 'Invalid JSON body');

  const schemaErrorResponse = await importRoute.POST(new NextRequest(
    'http://localhost/api/prompt-presets/import',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ json: '' }),
    },
  ));
  assert.equal(schemaErrorResponse.status, 400);
  const schemaErrorBody = await schemaErrorResponse.json();
  assert.equal(schemaErrorBody.error, 'Invalid request body');
  assert.ok(schemaErrorBody.fieldErrors && schemaErrorBody.fieldErrors.json);

  const parserErrorResponse = await importRoute.POST(new NextRequest(
    'http://localhost/api/prompt-presets/import',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ json: '{not-valid-sillytavern-json' }),
    },
  ));
  assert.equal(parserErrorResponse.status, 400);
  const parserErrorBody = await parserErrorResponse.json();
  assert.ok(typeof parserErrorBody.error === 'string' && parserErrorBody.error.length > 0);
});

test('POST /api/prompt-presets creates presets visible in GET and validates input', async () => {
  const createResponse = await presetsRoute.POST(new NextRequest(
    'http://localhost/api/prompt-presets',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Created Preset', description: 'Synthetic description' }),
    },
  ));
  assert.equal(createResponse.status, 201);
  const created = await createResponse.json();
  assert.ok(created.id);
  assert.equal(created.name, 'Created Preset');
  assert.equal(created.description, 'Synthetic description');

  const listResponse = await presetsRoute.GET();
  assert.equal(listResponse.status, 200);
  const listBody = await listResponse.json();
  assert.ok(Array.isArray(listBody.presets));
  assert.ok(listBody.presets.some(p => p.id === created.id && p.name === 'Created Preset'));

  const invalidJsonResponse = await presetsRoute.POST(new NextRequest(
    'http://localhost/api/prompt-presets',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{broken-json',
    },
  ));
  assert.equal(invalidJsonResponse.status, 400);
  const invalidJsonBody = await invalidJsonResponse.json();
  assert.equal(invalidJsonBody.error, 'Invalid JSON body');

  const emptyNameResponse = await presetsRoute.POST(new NextRequest(
    'http://localhost/api/prompt-presets',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '' }),
    },
  ));
  assert.equal(emptyNameResponse.status, 400);
  const emptyNameBody = await emptyNameResponse.json();
  assert.equal(emptyNameBody.error, 'Invalid request body');
  assert.ok(emptyNameBody.fieldErrors && emptyNameBody.fieldErrors.name);
});

test('GET and POST /api/prompt-presets/[id]/entries list sorted entries and handle errors', async () => {
  const preset = presetLib.createPreset({ name: 'Entry Listing Preset' });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Third',
    role: 'user',
    content: 'c',
    sort_order: 30,
  });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'First',
    role: 'system',
    content: 'a',
    sort_order: 10,
  });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Second',
    role: 'assistant',
    content: 'b',
    sort_order: 20,
  });

  const getOk = await entriesRoute.GET(
    new NextRequest(`http://localhost/api/prompt-presets/${preset.id}/entries`),
    { params: Promise.resolve({ id: preset.id }) },
  );
  assert.equal(getOk.status, 200);
  const getOkBody = await getOk.json();
  assert.deepEqual(
    getOkBody.entries.map(e => ({ name: e.name, sort_order: e.sort_order })),
    [
      { name: 'First', sort_order: 10 },
      { name: 'Second', sort_order: 20 },
      { name: 'Third', sort_order: 30 },
    ],
  );

  const missingParams = { params: Promise.resolve({ id: 'missing-preset-id' }) };
  const getMissing = await entriesRoute.GET(
    new NextRequest('http://localhost/api/prompt-presets/missing-preset-id/entries'),
    missingParams,
  );
  assert.equal(getMissing.status, 404);
  assert.equal((await getMissing.json()).error, 'Not found');

  const postMissing = await entriesRoute.POST(
    new NextRequest('http://localhost/api/prompt-presets/missing-preset-id/entries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Orphan', role: 'user', content: 'x' }),
    }),
    missingParams,
  );
  assert.equal(postMissing.status, 404);
  assert.equal((await postMissing.json()).error, 'Not found');

  const postInvalidJson = await entriesRoute.POST(
    new NextRequest(`http://localhost/api/prompt-presets/${preset.id}/entries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    }),
    { params: Promise.resolve({ id: preset.id }) },
  );
  assert.equal(postInvalidJson.status, 400);
  assert.equal((await postInvalidJson.json()).error, 'Invalid JSON body');

  const postSchemaError = await entriesRoute.POST(
    new NextRequest(`http://localhost/api/prompt-presets/${preset.id}/entries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', role: 'invalid-role' }),
    }),
    { params: Promise.resolve({ id: preset.id }) },
  );
  assert.equal(postSchemaError.status, 400);
  const postSchemaErrorBody = await postSchemaError.json();
  assert.equal(postSchemaErrorBody.error, 'Invalid request body');
  assert.ok(postSchemaErrorBody.fieldErrors && postSchemaErrorBody.fieldErrors.name);
  assert.ok(postSchemaErrorBody.fieldErrors && postSchemaErrorBody.fieldErrors.role);
});

test('GET /api/prompt-presets/[id]/export supports sillytavern/st formats and rejects invalid format or missing preset', async () => {
  const preset = presetLib.createPreset({ name: 'ST Export Sample' });
  const textEntry = presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'System Guide',
    role: 'system',
    content: 'Synthetic guide content',
    is_system_prompt: true,
    sort_order: 10,
  });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Character Description',
    role: 'system',
    content: '',
    is_marker: true,
    marker_key: 'charDescription',
    sort_order: 20,
  });

  for (const format of ['sillytavern', 'st']) {
    const response = await exportRoute.GET(
      new NextRequest(`http://localhost/api/prompt-presets/${preset.id}/export?format=${format}`),
      { params: Promise.resolve({ id: preset.id }) },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    const disposition = response.headers.get('content-disposition');
    assert.ok(disposition);
    assert.match(disposition, /^attachment; filename="st-preset-/);
    assert.match(disposition, /filename\*=UTF-8''st-preset-/);

    const payload = await response.json();
    assert.ok(Array.isArray(payload.prompts));
    assert.equal(payload.prompts.length, 2);
    assert.equal(payload.prompts[0].identifier, textEntry.id);
    assert.equal(payload.prompts[0].content, 'Synthetic guide content');
    assert.equal(payload.prompts[1].identifier, 'charDescription');
    assert.equal(payload.prompts[1].marker, true);

    assert.ok(Array.isArray(payload.prompt_order));
    assert.equal(payload.prompt_order.length, 1);
    assert.deepEqual(
      payload.prompt_order[0].order.map(item => item.identifier),
      [textEntry.id, 'charDescription'],
    );
  }

  const unknownFormatResponse = await exportRoute.GET(
    new NextRequest(`http://localhost/api/prompt-presets/${preset.id}/export?format=unknown`),
    { params: Promise.resolve({ id: preset.id }) },
  );
  assert.equal(unknownFormatResponse.status, 400);
  assert.equal((await unknownFormatResponse.json()).error, 'Unknown format');

  const missingPresetResponse = await exportRoute.GET(
    new NextRequest('http://localhost/api/prompt-presets/missing-preset-id/export?format=sillytavern'),
    { params: Promise.resolve({ id: 'missing-preset-id' }) },
  );
  assert.equal(missingPresetResponse.status, 404);
  assert.equal((await missingPresetResponse.json()).error, 'Not found');
});

test('entries GET returns exact js-tiktoken token_count per entry and total_enabled_tokens', async () => {
  const { estimateTokens } = require(path.join(root, 'src', 'lib', 'token-counter.ts'));
  const entriesRoute = require(path.join(root, 'src', 'app', 'api', 'prompt-presets', '[id]', 'entries', 'route.ts'));
  const preset = presetLib.createPreset({ name: 'Token count preset' });
  const e1 = presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Enabled entry',
    role: 'system',
    content: 'You are a helpful storytelling assistant.',
    enabled: true,
    sort_order: 10,
  });
  const e2 = presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Disabled entry',
    role: 'user',
    content: 'This disabled entry should not count toward enabled total.',
    enabled: false,
    sort_order: 20,
  });

  const res = await entriesRoute.GET({}, { params: Promise.resolve({ id: preset.id }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.entries.length, 2);
  assert.equal(body.entries[0].id, e1.id);
  assert.equal(body.entries[0].token_count, estimateTokens(e1.content));
  assert.equal(body.entries[1].id, e2.id);
  assert.equal(body.entries[1].token_count, estimateTokens(e2.content));
  assert.equal(body.total_enabled_tokens, estimateTokens(e1.content));
});

test('entries reorder PUT atomically updates sort_order and rejects foreign or duplicate IDs', async () => {
  const reorderRoute = require(path.join(
    root, 'src', 'app', 'api', 'prompt-presets', '[id]', 'entries', 'reorder', 'route.ts',
  ));
  const preset = presetLib.createPreset({ name: 'Reorder preset' });
  const otherPreset = presetLib.createPreset({ name: 'Other preset' });
  const e1 = presetLib.upsertEntry({ preset_id: preset.id, name: 'First', role: 'system', content: 'one', sort_order: 10 });
  const e2 = presetLib.upsertEntry({ preset_id: preset.id, name: 'Second', role: 'user', content: 'two', sort_order: 20 });
  const e3 = presetLib.upsertEntry({ preset_id: preset.id, name: 'Third', role: 'assistant', content: 'three', sort_order: 30 });
  const foreign = presetLib.upsertEntry({ preset_id: otherPreset.id, name: 'Foreign', role: 'user', content: 'x', sort_order: 10 });

  const makeReq = (presetId, payload) => reorderRoute.PUT(
    new NextRequest(`http://localhost/api/prompt-presets/${presetId}/entries/reorder`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({ id: presetId }) },
  );

  // Valid reorder
  const okRes = await makeReq(preset.id, { ids: [e3.id, e1.id, e2.id] });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.deepEqual(okBody.entries.map(e => e.id), [e3.id, e1.id, e2.id]);
  assert.deepEqual(presetLib.listEntries(preset.id).map(e => e.id), [e3.id, e1.id, e2.id]);
  assert.deepEqual(presetLib.listEntries(preset.id).map(e => e.sort_order), [0, 10, 20]);

  // Duplicate IDs rejected without changing DB
  assert.equal((await makeReq(preset.id, { ids: [e1.id, e1.id] })).status, 400);
  // Foreign entry rejected without changing DB
  assert.equal((await makeReq(preset.id, { ids: [e1.id, foreign.id] })).status, 400);
  // Empty array rejected
  assert.equal((await makeReq(preset.id, { ids: [] })).status, 400);
  // Missing preset returns 404
  assert.equal((await makeReq('non-existent', { ids: [e1.id] })).status, 404);
  assert.deepEqual(presetLib.listEntries(preset.id).map(e => e.id), [e3.id, e1.id, e2.id]);
});

test('preview POST runs assemblePresetPrompt read-only for character, conversation, and generationType', async () => {
  const previewRoute = require(path.join(
    root, 'src', 'app', 'api', 'prompt-presets', '[id]', 'preview', 'route.ts',
  ));
  const preset = presetLib.createPreset({ name: 'Preview preset' });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'System header',
    role: 'system',
    content: 'Character is {{char}} talking to {{user}}.',
    enabled: true,
    sort_order: 10,
  });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Char description marker',
    role: 'system',
    content: '',
    is_marker: true,
    marker_key: 'charDescription',
    enabled: true,
    sort_order: 20,
  });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Chat history marker',
    role: 'system',
    content: '',
    is_marker: true,
    marker_key: 'chatHistory',
    enabled: true,
    sort_order: 30,
  });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Regenerate-only reminder',
    role: 'system',
    content: 'REGEN_ONLY_MARKER_TEXT',
    injection_trigger: ['regenerate'],
    enabled: true,
    sort_order: 40,
  });

  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO characters (id, name, basic_info, system_prompt, personality, scenario, greeting, example_dialogue, other_info, image_tags, user_image_tags, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('char-1', 'Luna', 'A moonlit archivist.', 'Stay in character.', '', '', '', '', '', '', '', now, now);

  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run('conv-1', 'char-1', 'First chat', now, now);

  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('msg-1', 'conv-1', 'user', 'Hello Luna!', 0, now, 1, '{}');

  const callPreview = (presetId, payload) => previewRoute.POST(
    new NextRequest(`http://localhost/api/prompt-presets/${presetId}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({ id: presetId }) },
  );

  // Normal generationType excludes regenerate-only entry
  const normalRes = await callPreview(preset.id, {
    characterId: 'char-1',
    conversationId: 'conv-1',
    generationType: 'normal',
  });
  assert.equal(normalRes.status, 200);
  const normalBody = await normalRes.json();
  assert.equal(normalBody.generationType, 'normal');
  assert.ok(normalBody.messages.some(m => m.content.includes('Character is Luna talking to 用户.')));
  assert.ok(normalBody.messages.some(m => m.content.includes('A moonlit archivist.')));
  assert.ok(normalBody.messages.some(m => m.content.includes('Hello Luna!')));
  assert.ok(!normalBody.messages.some(m => m.content.includes('REGEN_ONLY_MARKER_TEXT')));
  assert.ok(normalBody.totals.totalTokens > 0);
  assert.equal(normalBody.markers.find(m => m.key === 'charDescription')?.expanded, true);
  assert.equal(normalBody.markers.find(m => m.key === 'chatHistory')?.expanded, true);
  assert.equal(normalBody.markers.find(m => m.key === 'scenario')?.present, false);

  // Regenerate generationType includes regenerate-only entry
  const regenRes = await callPreview(preset.id, {
    characterId: 'char-1',
    conversationId: 'conv-1',
    generationType: 'regenerate',
  });
  assert.equal(regenRes.status, 200);
  const regenBody = await regenRes.json();
  assert.ok(regenBody.messages.some(m => m.content.includes('REGEN_ONLY_MARKER_TEXT')));

  // Strictly read-only: msg-1 token_count was 0 before preview and must remain 0 in DB
  const msgRow = db.prepare('SELECT token_count, metadata FROM messages WHERE id = ?').get('msg-1');
  assert.equal(msgRow.token_count, 0);
  assert.equal(msgRow.metadata, '{}');

  // Error cases
  assert.equal((await callPreview(preset.id, { characterId: 'missing-char' })).status, 404);
  assert.equal((await callPreview(preset.id, { characterId: 'char-1', conversationId: 'missing-conv' })).status, 404);
  assert.equal((await callPreview('missing-preset', { characterId: 'char-1' })).status, 404);
});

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
  assert.deepEqual(presetLib.listEntries(preset.id).map(e => e.sort_order), [10, 20, 30]);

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

test('reorder moves entries that share a sort_order instead of snapping back', async () => {
  const reorderRoute = require(path.join(
    root, 'src', 'app', 'api', 'prompt-presets', '[id]', 'entries', 'reorder', 'route.ts',
  ));
  const preset = presetLib.createPreset({ name: 'Duplicate order preset' });
  const add = (name, position, sortOrder) => presetLib.upsertEntry({
    preset_id: preset.id, name, role: 'system', content: name, injection_position: position, sort_order: sortOrder,
  });
  add('A', 0, 0);
  add('B', 0, 10);
  add('C', 0, 10);
  add('chat', 1, 10);
  add('D', 0, 20);
  const names = () => presetLib.listEntries(preset.id).map(e => e.name);
  const reorder = async ids => {
    const res = await reorderRoute.PUT(
      new NextRequest(`http://localhost/api/prompt-presets/${preset.id}/entries/reorder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      }),
      { params: Promise.resolve({ id: preset.id }) },
    );
    assert.equal(res.status, 200);
    return (await res.json()).entries.map(e => e.name);
  };

  // 序号相同的条目按 id 排，三条的初始次序随机；拖动后本分区倒序，另一分区条目留在原位置。
  for (let round = 0; round < 2; round += 1) {
    const before = presetLib.listEntries(preset.id);
    const chatIndex = before.findIndex(e => e.name === 'chat');
    const reversed = before.filter(e => e.injection_position === 0).reverse();
    const expected = reversed.map(e => e.name);
    expected.splice(chatIndex, 0, 'chat');
    assert.deepEqual(await reorder(reversed.map(e => e.id)), expected);
    assert.deepEqual(names(), expected);
  }
  assert.equal(new Set(presetLib.listEntries(preset.id).map(e => e.sort_order)).size, 5);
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
  assert.deepEqual(normalBody.markers.map(m => m.key), [...require('../src/types/index.ts').PRESET_MARKER_KEYS]);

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

function insertPreviewCharacterAndConversation(characterId = 'char-prev', conversationId = 'conv-prev') {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO characters (id, name, basic_info, system_prompt, personality, scenario, greeting, example_dialogue, other_info, image_tags, user_image_tags, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(characterId, 'Luna', 'Archivist.', 'Stay in character.', '', '', '', '', '', '', '', now, now);
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(conversationId, characterId, 'Preview chat', now, now);
  return now;
}

function insertPreviewMessage(id, conversationId, role, content, seq, metadata = '{}') {
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, ?, ?, 5, ?, ?, ?)
  `).run(id, conversationId, role, content, new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), seq, metadata);
}

function callPresetPreview(presetId, payload) {
  const previewRoute = require(path.join(
    root, 'src', 'app', 'api', 'prompt-presets', '[id]', 'preview', 'route.ts',
  ));
  return previewRoute.POST(
    new NextRequest(`http://localhost/api/prompt-presets/${presetId}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({ id: presetId }) },
  );
}

test('preview does not change memory usage_count or last_used_at when memories are retrieved', async () => {
  const preset = presetLib.createPreset({ name: 'Read-only memory preview' });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Memory marker',
    role: 'system',
    content: '',
    is_marker: true,
    marker_key: 'memoryPackage',
    enabled: true,
    sort_order: 10,
  });
  insertPreviewCharacterAndConversation();
  insertPreviewMessage('m-user', 'conv-prev', 'user', 'Do you remember blue scarves?', 1);

  // full 注入与 local 检索两条路径都会选中这条高优先级记忆
  db.prepare(`
    INSERT INTO memories (id, character_id, category, content, importance, pinned, status, usage_count, last_used_at, created_at, updated_at)
    VALUES ('mem-1', 'char-prev', 'preference', 'USER_LOVES_BLUE_SCARVES_MEMORY', 0.9, 1, 'active', 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run();

  const snapshotBefore = db.prepare('SELECT * FROM memories ORDER BY id').all();

  for (const mode of ['full', 'local']) {
    // 通过角色 memory_chat_injection_mode 覆盖走 full / 非 full 两条检索路径
    db.prepare('UPDATE characters SET memory_chat_injection_mode = ? WHERE id = ?').run(mode, 'char-prev');
    const res = await callPresetPreview(preset.id, { characterId: 'char-prev', conversationId: 'conv-prev' });
    assert.equal(res.status, 200);
    const body = await res.json();
    const allText = body.messages.map(m => m.content).join('\n');
    // 判别性样本：记忆必须真的出现在预览结果里，否则「计数没变」什么也证明不了
    assert.ok(allText.includes('USER_LOVES_BLUE_SCARVES_MEMORY'), `memory should be present in ${mode} preview`);

    // markMemoriesUsed 内部是微任务异步执行，排空微任务后再比对数据库
    await new Promise(resolve => setImmediate(resolve));
    const snapshotAfter = db.prepare('SELECT * FROM memories ORDER BY id').all();
    assert.deepEqual(snapshotAfter, snapshotBefore, `preview must not modify memories table in ${mode} mode`);
  }
});

test('preview regenerate truncates target reply and later messages (and later summaries) like chat-engine', async () => {
  const preset = presetLib.createPreset({ name: 'Regenerate truncation preview' });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Chat history',
    role: 'system',
    content: '',
    is_marker: true,
    marker_key: 'chatHistory',
    enabled: true,
    sort_order: 10,
  });
  insertPreviewCharacterAndConversation('char-rg', 'conv-rg');
  insertPreviewMessage('u1', 'conv-rg', 'user', 'USER_ONE_MARKER', 1);
  insertPreviewMessage('a1', 'conv-rg', 'assistant', 'ASSISTANT_ONE_MARKER', 2);
  insertPreviewMessage('u2', 'conv-rg', 'user', 'USER_TWO_MARKER', 3);
  insertPreviewMessage('a2', 'conv-rg', 'assistant', 'ASSISTANT_TWO_MARKER', 4);
  insertPreviewMessage('sum-late', 'conv-rg', 'system', 'SUMMARY_AFTER_TARGET_MARKER', 5, JSON.stringify({ isSummary: true, summaryCoverageVersion: 1, summarizedIds: [] }));

  // normal：全部历史（含 u2、a2 与 summary）都在
  const normalRes = await callPresetPreview(preset.id, {
    characterId: 'char-rg',
    conversationId: 'conv-rg',
    generationType: 'normal',
  });
  assert.equal(normalRes.status, 200);
  const normalText = (await normalRes.json()).messages.map(m => m.content).join('\n');
  assert.ok(normalText.includes('USER_ONE_MARKER'));
  assert.ok(normalText.includes('ASSISTANT_ONE_MARKER'));
  assert.ok(normalText.includes('USER_TWO_MARKER'));
  assert.ok(normalText.includes('ASSISTANT_TWO_MARKER'));
  assert.ok(normalText.includes('SUMMARY_AFTER_TARGET_MARKER'));

  // regenerate 指定目标 a1：截掉 a1 及之后所有消息（u2、a2 与目标之后的 summary 都不进上下文），且触发条件为 regenerate
  const regenRes = await callPresetPreview(preset.id, {
    characterId: 'char-rg',
    conversationId: 'conv-rg',
    generationType: 'regenerate',
    regenerateAssistantId: 'a1',
  });
  assert.equal(regenRes.status, 200);
  const regenBody = await regenRes.json();
  const regenText = regenBody.messages.map(m => m.content).join('\n');
  assert.ok(regenText.includes('USER_ONE_MARKER'), 'message before target reply should remain');
  assert.ok(!regenText.includes('ASSISTANT_ONE_MARKER'), 'target assistant reply itself must be removed');
  assert.ok(!regenText.includes('USER_TWO_MARKER'), 'messages after target reply must be removed');
  assert.ok(!regenText.includes('ASSISTANT_TWO_MARKER'), 'later assistant reply must be removed');
  assert.ok(!regenText.includes('SUMMARY_AFTER_TARGET_MARKER'), 'summary created after target must not leak into past context');

  // 不传 regenerateAssistantId 时，默认重新生成最后一条 assistant 回复 a2
  const regenLastRes = await callPresetPreview(preset.id, {
    characterId: 'char-rg',
    conversationId: 'conv-rg',
    generationType: 'regenerate',
  });
  assert.equal(regenLastRes.status, 200);
  const regenLastText = (await regenLastRes.json()).messages.map(m => m.content).join('\n');
  assert.ok(regenLastText.includes('USER_ONE_MARKER'));
  assert.ok(regenLastText.includes('ASSISTANT_ONE_MARKER'));
  assert.ok(regenLastText.includes('USER_TWO_MARKER'));
  assert.ok(!regenLastText.includes('ASSISTANT_TWO_MARKER'), 'last assistant reply should be the default regenerate target');
});

test('reorder keeps other sections relative order and slots so variable macro evaluation follows expected order', async () => {
  const { assemblePresetPrompt } = require(path.join(root, 'src', 'lib', 'prompt-preset-assembler.ts'));
  const { loadSettings } = require(path.join(root, 'src', 'lib', 'settings.ts'));
  const reorderRoute = require(path.join(
    root, 'src', 'app', 'api', 'prompt-presets', '[id]', 'entries', 'reorder', 'route.ts',
  ));

  const preset = presetLib.createPreset({ name: 'Interleaved macro preset' });
  const character = {
    id: 'char-macro',
    name: 'Luna',
    system_prompt: '',
    basic_info: '',
    personality: '',
    scenario: '',
    example_dialogue: '',
  };
  // R = 普通分区（injection_position=0），C = 聊天内注入分区（injection_position=1）
  // 变量宏在组装期按全局 sort_order 依次执行；reader 放在不参与拖拽的末尾槽位统一读取累加结果
  const r1 = presetLib.upsertEntry({ preset_id: preset.id, name: 'R1', role: 'system', content: '{{addvar::trace::R1,}}R1_BODY', injection_position: 0, sort_order: 0 });
  const c1 = presetLib.upsertEntry({ preset_id: preset.id, name: 'C1', role: 'system', content: '{{addvar::trace::C1,}}C1_BODY', injection_position: 1, injection_depth: 1, sort_order: 10 });
  const r2 = presetLib.upsertEntry({ preset_id: preset.id, name: 'R2', role: 'system', content: '{{addvar::trace::R2,}}R2_BODY', injection_position: 0, sort_order: 20 });
  const c2 = presetLib.upsertEntry({ preset_id: preset.id, name: 'C2', role: 'system', content: '{{addvar::trace::C2,}}C2_BODY', injection_position: 1, injection_depth: 1, sort_order: 30 });
  const r3 = presetLib.upsertEntry({ preset_id: preset.id, name: 'R3', role: 'system', content: '{{addvar::trace::R3,}}R3_BODY', injection_position: 0, sort_order: 40 });
  const reader = presetLib.upsertEntry({ preset_id: preset.id, name: 'Reader', role: 'system', content: 'TRACE={{getvar::trace}}', injection_position: 0, sort_order: 100 });

  const settings = { ...loadSettings(), memory_inject: false };

  // 重排普通分区为 [R3, R1, R2]（前端 PUT 只传当前分区全部 id）
  const res = await reorderRoute.PUT(
    new NextRequest(`http://localhost/api/prompt-presets/${preset.id}/entries/reorder`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [r3.id, r1.id, r2.id] }),
    }),
    { params: Promise.resolve({ id: preset.id }) },
  );
  assert.equal(res.status, 200);

  const allAfter = presetLib.listEntries(preset.id);
  const byId = new Map(allAfter.map(e => [e.id, e]));

  // 其他分区（in-chat）条目的 sort_order 完全不变，相对次序不变
  assert.equal(byId.get(c1.id).sort_order, 10);
  assert.equal(byId.get(c2.id).sort_order, 30);
  assert.deepEqual(allAfter.filter(e => e.injection_position === 1).map(e => e.id), [c1.id, c2.id]);

  // 全局 sort_order 槽位保持原交错结构，R 槽位内按拖拽结果排列
  assert.deepEqual(allAfter.filter(e => e.id !== reader.id).map(e => e.id), [r3.id, c1.id, r1.id, c2.id, r2.id]);

  // 变量宏按全部条目 sort_order 求值：C1、C2 的槽位不变，只有 R 在各自槽位上互换
  const assembled = await assemblePresetPrompt(character, [], settings, '', undefined, preset, allAfter, {});
  const text = assembled.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
  assert.ok(text.includes('TRACE=R3,C1,R1,C2,R2,'), `unexpected macro trace in assembled prompt:\n${text}`);

  // 重排 in-chat 分区自身：普通分区 sort_order 完全不动，in-chat 条目在 C 槽位内互换
  const res2 = await reorderRoute.PUT(
    new NextRequest(`http://localhost/api/prompt-presets/${preset.id}/entries/reorder`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [c2.id, c1.id] }),
    }),
    { params: Promise.resolve({ id: preset.id }) },
  );
  assert.equal(res2.status, 200);
  const allAfterC = presetLib.listEntries(preset.id);
  assert.deepEqual(allAfterC.filter(e => e.id !== reader.id).map(e => e.id), [r3.id, c2.id, r1.id, c1.id, r2.id]);
  assert.equal(byId.get(reader.id) && presetLib.getEntry(reader.id).sort_order, 100);
  const assembledC = await assemblePresetPrompt(character, [], settings, '', undefined, preset, allAfterC, {});
  const textC = assembledC.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
  assert.ok(textC.includes('TRACE=R3,C2,R1,C1,R2,'), `unexpected macro trace after in-chat reorder:\n${textC}`);
});

test('preview filters v1 summary covered messages in SQL, matches chat-engine summary-first order, and preserves read-only token_count', async () => {
  const preset = presetLib.createPreset({ name: 'Summary coverage preview' });
  presetLib.upsertEntry({
    preset_id: preset.id,
    name: 'Chat history',
    role: 'system',
    content: '',
    is_marker: true,
    marker_key: 'chatHistory',
    enabled: true,
    sort_order: 10,
  });
  insertPreviewCharacterAndConversation('char-sum', 'conv-sum');

  const insertZeroTokenMsg = (id, role, content, seq, metadata = '{}') => {
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
      VALUES (?, 'conv-sum', ?, ?, 0, ?, ?, ?)
    `).run(id, role, content, new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), seq, metadata);
  };

  insertZeroTokenMsg('u1', 'user', 'COVERED_USER_ONE', 1);
  insertZeroTokenMsg('old-sum', 'system', 'OLDER_SUMMARY_TEXT', 2, JSON.stringify({
    isSummary: true,
    summaryCoverageVersion: 1,
    summarizedIds: ['u1'],
  }));
  insertZeroTokenMsg('a1', 'assistant', 'COVERED_ASSISTANT_ONE', 3);
  insertZeroTokenMsg('u-uncovered-before', 'user', 'UNCOVERED_BEFORE_SUMMARY', 4);
  insertZeroTokenMsg('latest-sum', 'system', 'LATEST_SUMMARY_TEXT', 5, JSON.stringify({
    isSummary: true,
    summaryCoverageVersion: 1,
    summarizedIds: ['u1', 'old-sum', 'a1'],
  }));
  insertZeroTokenMsg('a-uncovered-after', 'assistant', 'UNCOVERED_AFTER_SUMMARY', 6);
  insertZeroTokenMsg('u-uncovered-latest', 'user', 'UNCOVERED_LATEST_QUESTION', 7);

  const historyQueries = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = function patchedPrepare(sql) {
    const stmt = originalPrepare(sql);
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (normalized.startsWith('SELECT * FROM messages WHERE')) {
      const record = { sql: normalized, calls: [], rowCounts: [] };
      historyQueries.push(record);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          if (prop === 'all') {
            return (...args) => {
              record.calls.push(args);
              const rows = target.all(...args);
              record.rowCounts.push(rows.length);
              return rows;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    return stmt;
  };

  try {
    const res = await callPresetPreview(preset.id, {
      characterId: 'char-sum',
      conversationId: 'conv-sum',
      generationType: 'normal',
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    const contents = body.messages.map(m => m.content);

    // SQLite json_each(?) must receive a JSON array of covered IDs (not "{}") and return only 4 rows
    assert.equal(historyQueries.length, 1);
    assert.match(historyQueries[0].sql, /json_each\(\?\)/);
    assert.deepEqual(historyQueries[0].calls, [[
      'conv-sum',
      'latest-sum',
      JSON.stringify(['u1', 'old-sum', 'a1']),
    ]]);
    assert.deepEqual(historyQueries[0].rowCounts, [4]);

    // Covered messages and older summary are excluded
    const joined = contents.join('\n');
    assert.ok(!joined.includes('COVERED_USER_ONE'));
    assert.ok(!joined.includes('OLDER_SUMMARY_TEXT'));
    assert.ok(!joined.includes('COVERED_ASSISTANT_ONE'));

    // Summary-first ordering matches chat-engine: latest summary -> uncovered before -> uncovered after -> latest
    const summaryIdx = contents.findIndex(c => c.includes('LATEST_SUMMARY_TEXT'));
    const beforeIdx = contents.findIndex(c => c.includes('UNCOVERED_BEFORE_SUMMARY'));
    const afterIdx = contents.findIndex(c => c.includes('UNCOVERED_AFTER_SUMMARY'));
    const latestIdx = contents.findIndex(c => c.includes('UNCOVERED_LATEST_QUESTION'));
    assert.ok(summaryIdx >= 0, 'latest summary should be included');
    assert.ok(beforeIdx > summaryIdx, 'uncovered message before summary seq should appear after summary');
    assert.ok(afterIdx > beforeIdx, 'uncovered assistant message after summary seq should appear next');
    assert.ok(latestIdx > afterIdx, 'latest user message should appear last');

    // Strictly read-only: token_count (0) and metadata must not be repaired/persisted in DB
    const storedRows = db.prepare(
      "SELECT id, token_count, metadata FROM messages WHERE conversation_id = 'conv-sum' ORDER BY seq ASC",
    ).all();
    assert.ok(storedRows.every(row => row.token_count === 0), 'preview must not persist token_count repairs');
    assert.equal(storedRows.find(row => row.id === 'u-uncovered-latest').metadata, '{}');
  } finally {
    db.prepare = originalPrepare;
  }
});


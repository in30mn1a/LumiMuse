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

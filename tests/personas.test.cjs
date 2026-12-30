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
const personasModulePath = require.resolve(path.join(root, 'src', 'lib', 'personas.ts'));
const personasRoutePath = require.resolve(path.join(root, 'src', 'app', 'api', 'personas', 'route.ts'));
const personaIdRoutePath = require.resolve(path.join(root, 'src', 'app', 'api', 'personas', '[id]', 'route.ts'));
const personaDefaultRoutePath = require.resolve(path.join(root, 'src', 'app', 'api', 'personas', '[id]', 'default', 'route.ts'));
const charactersRoutePath = require.resolve(path.join(root, 'src', 'app', 'api', 'characters', 'route.ts'));
const characterIdRoutePath = require.resolve(path.join(root, 'src', 'app', 'api', 'characters', '[id]', 'route.ts'));
const conversationsRoutePath = require.resolve(path.join(root, 'src', 'app', 'api', 'conversations', 'route.ts'));
const conversationIdRoutePath = require.resolve(path.join(root, 'src', 'app', 'api', 'conversations', '[id]', 'route.ts'));
const chatPromptModulePath = require.resolve(path.join(root, 'src', 'lib', 'chat-prompt.ts'));
const behaviorPillModulePath = require.resolve(path.join(root, 'src', 'lib', 'behavior-pill.ts'));
const presetAssemblerModulePath = require.resolve(path.join(root, 'src', 'lib', 'prompt-preset-assembler.ts'));
const presetImportModulePath = require.resolve(path.join(root, 'src', 'lib', 'prompt-preset-import.ts'));
const presetExportModulePath = require.resolve(path.join(root, 'src', 'lib', 'prompt-preset-export.ts'));
const presetsModulePath = require.resolve(path.join(root, 'src', 'lib', 'prompt-presets.ts'));
const stMacrosModulePath = require.resolve(path.join(root, 'src', 'lib', 'st-macros.ts'));
const localAssetStoreModulePath = require.resolve(path.join(root, 'src', 'lib', 'local-asset-store.ts'));
const tableQueryModulePath = require.resolve(path.join(root, 'src', 'lib', 'agent', 'table-query.ts'));

let db;
let dbMod;
let personasLib;
let personasRoute;
let personaIdRoute;
let personaDefaultRoute;
let charactersRoute;
let characterIdRoute;
let conversationsRoute;
let conversationIdRoute;
let chatPromptLib;
let behaviorPillLib;
let presetAssemblerLib;
let presetImportLib;
let presetExportLib;
let presetsLib;
let stMacrosLib;
let localAssetStoreLib;
let tableQueryLib;

function makeJsonReq(url, method, body) {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test.beforeEach(() => {
  const keysBefore = Object.keys(require.cache).filter(key => (
    key.startsWith(root + path.sep + 'src' + path.sep + 'lib')
    || key.startsWith(root + path.sep + 'src' + path.sep + 'app' + path.sep + 'api')
  ));
  for (const key of keysBefore) delete require.cache[key];

  dbMod = require(dbModulePath);
  dbMod.__resetDbForTests();
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);

  personasLib = require(personasModulePath);
  personasRoute = require(personasRoutePath);
  personaIdRoute = require(personaIdRoutePath);
  personaDefaultRoute = require(personaDefaultRoutePath);
  charactersRoute = require(charactersRoutePath);
  characterIdRoute = require(characterIdRoutePath);
  conversationsRoute = require(conversationsRoutePath);
  conversationIdRoute = require(conversationIdRoutePath);
  chatPromptLib = require(chatPromptModulePath);
  behaviorPillLib = require(behaviorPillModulePath);
  presetAssemblerLib = require(presetAssemblerModulePath);
  presetImportLib = require(presetImportModulePath);
  presetExportLib = require(presetExportModulePath);
  presetsLib = require(presetsModulePath);
  stMacrosLib = require(stMacrosModulePath);
  localAssetStoreLib = require(localAssetStoreModulePath);
  tableQueryLib = require(tableQueryModulePath);
});

test.afterEach(() => {
  try { db && db.close(); } catch {}
});

test('DB migration is idempotent and creates personas table and persona_id columns', () => {
  assert.doesNotThrow(() => dbMod.__migrateForTests(db));

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  assert.ok(tables.includes('personas'), 'personas table should exist');

  const charCols = db.prepare('PRAGMA table_info(characters)').all().map(c => c.name);
  const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
  assert.ok(charCols.includes('persona_id'), 'characters.persona_id should exist');
  assert.ok(convCols.includes('persona_id'), 'conversations.persona_id should exist');
});

test('Persona CRUD API and single-default enforcement', async () => {
  const res1 = await personasRoute.POST(makeJsonReq('http://localhost/api/personas', 'POST', {
    name: '旅人',
    description: '一位来自海滨城市的旅行者',
    avatar_url: '/api/files/avatars/p1.png',
    is_default: true,
  }));
  assert.equal(res1.status, 201);
  const p1 = await res1.json();
  assert.equal(p1.name, '旅人');
  assert.equal(p1.is_default, true);

  const res2 = await personasRoute.POST(makeJsonReq('http://localhost/api/personas', 'POST', {
    name: '侦探',
    description: '擅长推理的私家侦探',
    is_default: true,
  }));
  assert.equal(res2.status, 201);
  const p2 = await res2.json();
  assert.equal(p2.is_default, true);

  const listRes = await personasRoute.GET();
  const listData = await listRes.json();
  assert.equal(listData.personas.length, 2);
  const defaults = listData.personas.filter(p => p.is_default);
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].id, p2.id);

  const setDefRes = await personaDefaultRoute.POST(
    makeJsonReq(`http://localhost/api/personas/${p1.id}/default`, 'POST'),
    { params: Promise.resolve({ id: p1.id }) },
  );
  assert.equal(setDefRes.status, 200);
  const updatedP1 = await setDefRes.json();
  assert.equal(updatedP1.is_default, true);

  const p2After = personasLib.getPersona(db, p2.id);
  assert.equal(p2After.is_default, false);

  const putRes = await personaIdRoute.PUT(
    makeJsonReq(`http://localhost/api/personas/${p2.id}`, 'PUT', {
      name: '名侦探',
      description: '更新后的简介',
    }),
    { params: Promise.resolve({ id: p2.id }) },
  );
  assert.equal(putRes.status, 200);
  const p2Updated = await putRes.json();
  assert.equal(p2Updated.name, '名侦探');
  assert.equal(p2Updated.description, '更新后的简介');

  const delRes = await personaIdRoute.DELETE(
    new NextRequest(`http://localhost/api/personas/${p2.id}`, { method: 'DELETE' }),
    { params: Promise.resolve({ id: p2.id }) },
  );
  assert.equal(delRes.status, 200);
  assert.equal(personasLib.getPersona(db, p2.id), null);
});

test('Character and conversation persona_id validation and ON DELETE SET NULL', async () => {
  const persona = personasLib.createPersona(db, {
    name: '学者',
    description: '古代史研究者',
  });

  const badCharRes = await charactersRoute.POST(makeJsonReq('http://localhost/api/characters', 'POST', {
    name: 'Alice',
    persona_id: 'nonexistent-persona',
  }));
  assert.equal(badCharRes.status, 400);

  const charRes = await charactersRoute.POST(makeJsonReq('http://localhost/api/characters', 'POST', {
    name: 'Alice',
    persona_id: persona.id,
  }));
  assert.equal(charRes.status, 201);
  const char = await charRes.json();
  assert.equal(char.persona_id, persona.id);

  const badCharPut = await characterIdRoute.PUT(
    makeJsonReq(`http://localhost/api/characters/${char.id}`, 'PUT', { persona_id: 'missing-id' }),
    { params: Promise.resolve({ id: char.id }) },
  );
  assert.equal(badCharPut.status, 400);

  const badConvRes = await conversationsRoute.POST(makeJsonReq('http://localhost/api/conversations', 'POST', {
    character_id: char.id,
    persona_id: 'missing-id',
  }));
  assert.equal(badConvRes.status, 400);

  const convRes = await conversationsRoute.POST(makeJsonReq('http://localhost/api/conversations', 'POST', {
    character_id: char.id,
    persona_id: persona.id,
  }));
  assert.equal(convRes.status, 201);
  const conv = await convRes.json();
  assert.equal(conv.persona_id, persona.id);

  const badConvPut = await conversationIdRoute.PUT(
    makeJsonReq(`http://localhost/api/conversations/${conv.id}`, 'PUT', { persona_id: 'missing-id' }),
    { params: Promise.resolve({ id: conv.id }) },
  );
  assert.equal(badConvPut.status, 400);

  personasLib.deletePersona(db, persona.id);

  const charRow = db.prepare('SELECT persona_id FROM characters WHERE id = ?').get(char.id);
  const convRow = db.prepare('SELECT persona_id FROM conversations WHERE id = ?').get(conv.id);
  assert.equal(charRow.persona_id, null);
  assert.equal(convRow.persona_id, null);
});

test('Persona resolution precedence: conversation > character > default > localized fallback', () => {
  const defaultP = personasLib.createPersona(db, { name: '默认身份', description: '默认描述', is_default: true });
  const charP = personasLib.createPersona(db, { name: '角色专属身份', description: '角色专属描述' });
  const convP = personasLib.createPersona(db, { name: '对话覆盖身份', description: '对话覆盖描述' });

  const r1 = personasLib.resolveActivePersona(db, {
    conversation: { persona_id: convP.id },
    character: { persona_id: charP.id },
    language: 'zh',
  });
  assert.equal(r1.source, 'conversation');
  assert.equal(r1.name, '对话覆盖身份');
  assert.equal(r1.description, '对话覆盖描述');

  const r2 = personasLib.resolveActivePersona(db, {
    conversation: { persona_id: null },
    character: { persona_id: charP.id },
    language: 'zh',
  });
  assert.equal(r2.source, 'character');
  assert.equal(r2.name, '角色专属身份');

  const r3 = personasLib.resolveActivePersona(db, {
    conversation: { persona_id: null },
    character: { persona_id: null },
    language: 'zh',
  });
  assert.equal(r3.source, 'default');
  assert.equal(r3.name, '默认身份');

  personasLib.deletePersona(db, defaultP.id);
  const rZh = personasLib.resolveActivePersona(db, { language: 'zh' });
  assert.equal(rZh.source, 'fallback');
  assert.equal(rZh.name, '用户');
  assert.equal(rZh.description, '');

  const rEn = personasLib.resolveActivePersona(db, { language: 'en' });
  assert.equal(rEn.source, 'fallback');
  assert.equal(rEn.name, 'User');
});

test('Standard prompt assembly uses resolved userName and places persona in static system prefix', async () => {
  const character = {
    id: 'char-1',
    name: 'Alice',
    avatar_url: null,
    basic_info: 'A librarian',
    personality: 'Calm',
    scenario: 'In an old library',
    greeting: '',
    example_dialogue: '{{user}}: Hello!\n{{char}}: Welcome back, {{user}}.',
    system_prompt: '',
    other_info: '',
    image_tags: '',
    user_image_tags: '',
    created_at: '2026-06-07T00:00:00.000Z',
    updated_at: '2026-06-07T00:00:00.000Z',
  };

  const settings = {
    context_window: 100000,
    max_tokens: 4096,
    example_dialogue: true,
    memory_inject: true,
    show_timestamps: false,
  };

  const messages = [{
    id: 'm1',
    conversation_id: 'c1',
    role: 'user',
    content: 'Hi there',
    token_count: 2,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: {},
  }];

  const prompt = await chatPromptLib.assemblePrompt(
    character,
    messages,
    settings,
    '## 记忆上下文\n- 喜欢喝绿茶',
    undefined,
    true,
    '',
    '',
    { userName: '林风', personaDescription: '热爱古籍的大学生，戴着圆框眼镜。' },
  );

  const sys = prompt[0].content;
  assert.ok(sys.includes('## 用户设定（林风）'), 'system prompt should include persona heading with userName');
  assert.ok(sys.includes('热爱古籍的大学生，戴着圆框眼镜。'), 'system prompt should include persona description');
  assert.ok(sys.includes('林风: Hello!'), 'example dialogue should substitute {{user}} with resolved userName');
  assert.ok(sys.includes('Alice: Welcome back, 林风.'), 'example dialogue should substitute {{user}} in char line');

  const personaIdx = sys.indexOf('## 用户设定（林风）');
  const memoryIdx = sys.indexOf('## 记忆上下文');
  assert.ok(personaIdx >= 0 && memoryIdx > personaIdx, 'persona section should appear in static prefix before memory');

  const pill = behaviorPillLib.renderBehaviorPill('{{user}} 正在和 {{char}} 聊天', { charName: 'Alice', userName: '林风' });
  assert.ok(pill.includes('林风 正在和 Alice 聊天'), 'behavior pill should expand {{user}} and {{char}}');
});

test('Preset prompt assembly supports {{user}}, {{persona}}, and personaDescription marker', async () => {
  const macroState = stMacrosLib.createStMacroState();
  const expanded = stMacrosLib.renderStMacros('Hi {{user}}, bio={{persona}}', macroState, {
    char: 'Alice',
    user: '林风',
    persona: '一位时间旅行者',
  });
  assert.equal(expanded.content, 'Hi 林风, bio=一位时间旅行者');

  const character = {
    id: 'char-1',
    name: 'Alice',
    avatar_url: null,
    basic_info: 'A guide',
    personality: 'Kind',
    scenario: 'Starport',
    greeting: '',
    example_dialogue: '',
    system_prompt: '',
    other_info: '',
    image_tags: '',
    user_image_tags: '',
    created_at: '2026-06-07T00:00:00.000Z',
    updated_at: '2026-06-07T00:00:00.000Z',
  };

  const entries = [
    {
      id: 'e1',
      preset_id: 'p1',
      name: 'Main',
      role: 'system',
      content: 'You are {{char}} talking to {{user}}. Summary: {{persona}}',
      enabled: true,
      sort_order: 1,
      injection_position: 0,
      injection_depth: 4,
      injection_order: 100,
      is_marker: false,
      marker_key: null,
      is_system_prompt: true,
      forbid_overrides: false,
      injection_trigger: [],
      created_at: '2026-06-07T00:00:00.000Z',
      updated_at: '2026-06-07T00:00:00.000Z',
    },
    {
      id: 'e2',
      preset_id: 'p1',
      name: 'Persona Description',
      role: 'system',
      content: '',
      enabled: true,
      sort_order: 2,
      injection_position: 0,
      injection_depth: 4,
      injection_order: 100,
      is_marker: true,
      marker_key: 'personaDescription',
      is_system_prompt: false,
      forbid_overrides: false,
      injection_trigger: [],
      created_at: '2026-06-07T00:00:00.000Z',
      updated_at: '2026-06-07T00:00:00.000Z',
    },
    {
      id: 'e3',
      preset_id: 'p1',
      name: 'Chat History',
      role: 'system',
      content: '',
      enabled: true,
      sort_order: 3,
      injection_position: 0,
      injection_depth: 4,
      injection_order: 100,
      is_marker: true,
      marker_key: 'chatHistory',
      is_system_prompt: false,
      forbid_overrides: false,
      injection_trigger: [],
      created_at: '2026-06-07T00:00:00.000Z',
      updated_at: '2026-06-07T00:00:00.000Z',
    },
  ];

  const messages = [{
    id: 'm1',
    conversation_id: 'c1',
    role: 'user',
    content: 'Hello',
    token_count: 1,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: {},
  }];

  const preset = {
    id: 'p1',
    name: 'Test Preset',
    description: '',
    story_plot_strip: false,
    strip_tags: [],
    import_warnings: [],
    created_at: '2026-06-07T00:00:00.000Z',
    updated_at: '2026-06-07T00:00:00.000Z',
  };

  const prompt = await presetAssemblerLib.assemblePresetPrompt(
    character,
    messages,
    { context_window: 100000, max_tokens: 4096, language: 'zh' },
    '',
    undefined,
    preset,
    entries,
    {
      userName: '林风',
      personaDescription: '来自未来的测绘员',
    },
  );

  const sysText = prompt.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.ok(sysText.includes('You are Alice talking to 林风. Summary: 来自未来的测绘员'));
  assert.ok(sysText.includes('来自未来的测绘员'));
});

test('SillyTavern preset import/export round-trip preserves personaDescription without warning', () => {
  const stJson = JSON.stringify({
    name: 'Persona Parity Preset',
    prompts: [
      { identifier: 'personaDescription', name: 'Persona Description', marker: true, role: 'system', content: '', enabled: true },
      { identifier: 'chatHistory', name: 'Chat History', marker: true, role: 'system', content: '', enabled: true },
    ],
    prompt_order: [{
      character_id: 100001,
      order: [
        { identifier: 'personaDescription', enabled: true },
        { identifier: 'chatHistory', enabled: true },
      ],
    }],
  });

  const report = presetImportLib.importSillyTavernPreset(stJson);
  assert.equal(report.markers_disabled, 0, 'personaDescription should not be disabled as tombstone');
  assert.equal(report.warnings.some(w => w.code === 'missing_data_marker'), false, 'should not emit missing_data_marker warning');

  const entries = presetsLib.listEntries(report.preset_id);
  const personaMarker = entries.find(e => e.marker_key === 'personaDescription');
  assert.ok(personaMarker, 'personaDescription marker should be stored');
  assert.equal(personaMarker.is_marker, true);
  assert.equal(personaMarker.enabled, true);

  const exported = presetExportLib.buildSillyTavernPresetExport(report.preset_id);
  const exportedPrompt = exported.prompts.find(p => p.identifier === 'personaDescription');
  assert.ok(exportedPrompt, 'exported preset should include personaDescription identifier');
  assert.equal(exportedPrompt.marker, true);
});

test('Local asset store preserves persona avatars from orphan cleanup', () => {
  const avatarUrl = '/api/files/avatars/persona-keep-me.png';
  const unusedUrl = '/api/files/avatars/persona-orphan.png';
  personasLib.createPersona(db, {
    name: '有头像的用户',
    description: '测试头像引用',
    avatar_url: avatarUrl,
  });

  const unreferenced = localAssetStoreLib.filterUnreferencedLocalAssetUrls(db, [avatarUrl, unusedUrl]);
  assert.deepEqual(unreferenced, [unusedUrl], 'active persona avatar should be treated as referenced');
});

test('Steward Agent table-query allowlist exposes personas and persona_id columns', () => {
  const persona = personasLib.createPersona(db, {
    name: 'Steward Test Persona',
    description: 'Visible to Steward read tools',
    is_default: true,
  });

  const res = tableQueryLib.runTableQuery(db, { table: 'personas', limit: 10, offset: 0 });
  assert.equal(res.ok, true);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].id, persona.id);
  assert.equal(res.rows[0].name, 'Steward Test Persona');

  const char = db.prepare(`
    INSERT INTO characters (id, name, persona_id, created_at, updated_at)
    VALUES ('c-agent-1', 'AgentChar', ?, datetime('now'), datetime('now'))
  `).run(persona.id);
  assert.equal(char.changes, 1);

  const charQuery = tableQueryLib.runTableQuery(db, {
    table: 'characters',
    columns: ['id', 'name', 'persona_id'],
    where: [{ column: 'id', op: 'eq', value: 'c-agent-1' }],
    limit: 10,
    offset: 0,
  });
  assert.equal(charQuery.ok, true);
  assert.equal(charQuery.rows.length, 1);
  assert.equal(charQuery.rows[0].persona_id, persona.id);

  db.prepare(`
    INSERT INTO conversations (id, character_id, title, persona_id, created_at, updated_at)
    VALUES ('conv-agent-1', 'c-agent-1', 'Test Conv', ?, datetime('now'), datetime('now'))
  `).run(persona.id);

  const convQuery = tableQueryLib.runTableQuery(db, {
    table: 'conversations',
    columns: ['id', 'title', 'persona_id'],
    where: [{ column: 'id', op: 'eq', value: 'conv-agent-1' }],
    limit: 10,
    offset: 0,
  });
  assert.equal(convQuery.ok, true);
  assert.equal(convQuery.rows.length, 1);
  assert.equal(convQuery.rows[0].persona_id, persona.id);
});

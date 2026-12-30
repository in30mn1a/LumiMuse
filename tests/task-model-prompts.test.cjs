const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const {
  loadTaskModelPrompts,
  loadAllTaskModelPrompts,
  setTaskModelPrompt,
  replaceTaskModelPrompts,
  mergeImportedTaskModelPrompts,
} = require(path.resolve(__dirname, '../src/lib/task-model-prompts.ts'));

const { MAX_TASK_PROMPT_CHARS, MAX_TASK_PROMPT_MODELS } = require(
  path.resolve(__dirname, '../src/lib/background-system-prompt.ts'),
);

function freshDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return db;
}

function loadRouteWithDb(db, { unauthorized = false } = {}) {
  const originalLoad = Module._load;
  const routePath = path.resolve(__dirname, '../src/app/api/task-model-prompts/route.ts');
  const nextResponse = {
    json(data, init = {}) {
      return {
        status: init.status ?? 200,
        async json() { return data; },
      };
    },
  };
  Module._load = function mockedLoad(request, parent, isMain) {
    if (request === 'next/server') return { NextResponse: nextResponse };
    if (request === '@/lib/db') return { getDb: () => db };
    if (request === '@/lib/route-auth') {
      return {
        requireAuth: async () => (unauthorized ? nextResponse.json({ error: '未授权' }, { status: 401 }) : null),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(routePath);
    delete require.cache[resolved];
    return require(routePath);
  } finally {
    Module._load = originalLoad;
  }
}

function loadBackupRoutesWithDb(db) {
  const originalLoad = Module._load;
  Module._load = function mockedLoad(request, parent, isMain) {
    if (request === '@/lib/db') return { getDb: () => db };
    if (request === '@/lib/route-auth') return { requireAuth: async () => null };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const importPath = require.resolve('../src/app/api/import/route.ts');
    const exportPath = require.resolve('../src/app/api/export/route.ts');
    delete require.cache[importPath];
    delete require.cache[exportPath];
    return { importer: require(importPath), exporter: require(exportPath) };
  } finally {
    Module._load = originalLoad;
  }
}

function importRequest(body) {
  return {
    headers: new Headers(),
    nextUrl: new URL('http://localhost/api/import?include_memories=0&include_conversations=0&include_profiles=0'),
    async text() { return JSON.stringify(body); },
  };
}

function jsonRequest(body, { raw } = {}) {
  return {
    async json() {
      if (raw !== undefined) return JSON.parse(raw);
      return body;
    },
  };
}

test('setTaskModelPrompt writes per model, keeps kinds independent, and deletes key on empty string', () => {
  const db = freshDb();
  try {
    assert.deepEqual(loadTaskModelPrompts(db, 'background'), {});
    setTaskModelPrompt(db, 'background', 'model-a', 'be precise');
    setTaskModelPrompt(db, 'background', 'model-b', 'be short');
    setTaskModelPrompt(db, 'image_prompt', 'model-a', 'draw');
    assert.deepEqual(loadTaskModelPrompts(db, 'background'), {
      'model-a': 'be precise',
      'model-b': 'be short',
    });
    assert.deepEqual(loadTaskModelPrompts(db, 'image_prompt'), {
      'model-a': 'draw',
    });

    // 清空提示词应移除该键而不是留下 "" 空占位
    setTaskModelPrompt(db, 'background', 'model-a', '');
    assert.deepEqual(loadTaskModelPrompts(db, 'background'), { 'model-b': 'be short' });
    assert.equal(Object.hasOwn(loadTaskModelPrompts(db, 'background'), 'model-a'), false);
  } finally {
    db.close();
  }
});

test('blank or reserved model names are ignored by setTaskModelPrompt', () => {
  const db = freshDb();
  try {
    setTaskModelPrompt(db, 'background', '   ', 'x');
    setTaskModelPrompt(db, 'background', '__proto__', 'bad');
    setTaskModelPrompt(db, 'background', 'constructor', 'bad');
    setTaskModelPrompt(db, 'background', 'prototype', 'bad');
    assert.deepEqual(loadTaskModelPrompts(db, 'background'), {});
  } finally {
    db.close();
  }
});

test('replaceTaskModelPrompts sanitizes prototype pollution keys and oversized prompts', () => {
  const db = freshDb();
  try {
    replaceTaskModelPrompts(db, 'background', {
      '__proto__': 'bad',
      'ok-model': 'good',
      'big-model': 'a'.repeat(MAX_TASK_PROMPT_CHARS + 5),
    });
    const map = loadTaskModelPrompts(db, 'background');
    assert.equal(map['ok-model'], 'good');
    assert.equal(Object.prototype.hasOwnProperty.call(map, '__proto__'), false);
    assert.equal(map['big-model'].length, MAX_TASK_PROMPT_CHARS);
  } finally {
    db.close();
  }
});

test('loadAllTaskModelPrompts returns both kinds', () => {
  const db = freshDb();
  try {
    setTaskModelPrompt(db, 'background', 'm', 'bg');
    setTaskModelPrompt(db, 'image_prompt', 'm', 'img');
    assert.deepEqual(loadAllTaskModelPrompts(db), {
      background: { m: 'bg' },
      image_prompt: { m: 'img' },
    });
  } finally {
    db.close();
  }
});

test('mergeImportedTaskModelPrompts fills missing keys without clobbering local prompts or reviving legacy columns', () => {
  const db = freshDb();
  try {
    setTaskModelPrompt(db, 'background', 'kept', 'local-value');
    mergeImportedTaskModelPrompts(db, {
      task_model_prompts: {
        background: { kept: 'incoming-ignored', added: 'from-backup', blank: '' },
        image_prompt: { draw: 'draw-it' },
      },
      // 新备份同时带出角色旧列：必须忽略，绝不复活已被清空的旧提示词
      characters: [
        {
          id: 'c1',
          updated_at: '2026-06-01T00:00:00.000Z',
          background_system_prompt_by_model: JSON.stringify({ zombie: 'must-not-revive' }),
        },
      ],
    });
    assert.deepEqual(loadTaskModelPrompts(db, 'background'), {
      kept: 'local-value',
      added: 'from-backup',
    });
    assert.deepEqual(loadTaskModelPrompts(db, 'image_prompt'), { draw: 'draw-it' });
  } finally {
    db.close();
  }
});

test('mergeImportedTaskModelPrompts lifts legacy character columns by recency and skips empty placeholders', () => {
  const db = freshDb();
  try {
    setTaskModelPrompt(db, 'background', 'existing', 'keep-me');
    mergeImportedTaskModelPrompts(db, {
      characters: [
        // 较新的 SQLite 时间戳格式，但对该模型存的是空占位，不应压过旧角色的真实提示词
        {
          id: 'newer-empty',
          updated_at: '2026-06-01 23:00:00',
          background_system_prompt_by_model: JSON.stringify({ existing: 'ignored', shared: '', onlyNew: 'new-win' }),
        },
        // 较早的 ISO 格式，带 shared 的真实提示词
        {
          id: 'older-real',
          updated_at: '2026-06-01T01:00:00.000Z',
          background_system_prompt_by_model: JSON.stringify({ shared: 'real-prompt', onlyNew: 'old-lose' }),
        },
      ],
    });
    assert.deepEqual(loadTaskModelPrompts(db, 'background'), {
      existing: 'keep-me',
      shared: 'real-prompt',
      onlyNew: 'new-win',
    });
  } finally {
    db.close();
  }
});

test('/api/import restores prompts from a legacy top-level character card with extra metadata', async () => {
  const { __migrateForTests } = require('../src/lib/db.ts');
  const db = new Database(':memory:');
  try {
    __migrateForTests(db);
    const { importer } = loadBackupRoutesWithDb(db);
    const imported = await importer.POST(importRequest({
      name: 'Legacy fixture',
      characters: { related: 'Supporting character fixture' },
      background_model: 'm',
      background_system_prompt_by_model: { m: 'legacy background' },
      image_prompt_model: 'm',
      image_prompt_system_prompt_by_model: JSON.stringify({ m: 'legacy image' }),
    }));
    assert.equal(imported.status, 200);
    assert.equal((await imported.json()).imported, 1);
    assert.deepEqual(loadAllTaskModelPrompts(db), {
      background: { m: 'legacy background' },
      image_prompt: { m: 'legacy image' },
    });
  } finally {
    db.close();
  }
});

test('backups and the task resolver preserve prompts beyond the manual entry quota', async () => {
  const { __migrateForTests } = require('../src/lib/db.ts');
  const { prepareBackgroundTask } = require('../src/lib/background-llm.ts');
  const source = new Database(':memory:');
  const target = new Database(':memory:');
  try {
    __migrateForTests(source);
    __migrateForTests(target);
    source.prepare('INSERT INTO characters (id, name, background_model) VALUES (?, ?, ?)')
      .run('character', 'Backup fixture', 'current-model');
    const prompts = Object.fromEntries(Array.from({ length: MAX_TASK_PROMPT_MODELS }, (_, index) => [
      `model-${index}`, `prompt-${index}`,
    ]));
    prompts['current-model'] = 'source prompt';
    replaceTaskModelPrompts(source, 'background', prompts);

    const { exporter } = loadBackupRoutesWithDb(source);
    const single = await exporter.GET({
      nextUrl: new URL('http://localhost/api/export?type=character&id=character&format=json'),
    });
    assert.equal(single.status, 200);
    assert.deepEqual(JSON.parse(await single.text()).task_model_prompts.background, {
      'current-model': 'source prompt',
    });
    const all = await exporter.GET({ nextUrl: new URL('http://localhost/api/export?type=all&format=json') });
    assert.equal(all.status, 200);
    const backup = JSON.parse(await all.text());
    assert.deepEqual(backup.task_model_prompts.background, prompts);

    setTaskModelPrompt(target, 'background', 'model-0', 'local prompt');
    const { importer } = loadBackupRoutesWithDb(target);
    const imported = await importer.POST(importRequest(backup));
    assert.equal(imported.status, 200);
    assert.deepEqual(loadTaskModelPrompts(target, 'background'), { ...prompts, 'model-0': 'local prompt' });
    const { id } = target.prepare('SELECT id FROM characters WHERE name = ?').get('Backup fixture');
    const task = prepareBackgroundTask({
      task: 'extract', db: target, characterId: id,
      settings: { api_base: 'https://models.test', memory_background_timeout_ms: 0 },
    }, {
      chatCompletion: async (_, messages) => {
        assert.deepEqual(messages[0], { role: 'system', content: 'source prompt' });
        return 'ok';
      },
    });
    await task.complete([{ role: 'user', content: 'extract' }]);
  } finally {
    source.close();
    target.close();
  }
});

test('/api/task-model-prompts GET/PUT enforces auth, validation, quota, and empty-string deletion', async () => {
  const db = freshDb();
  try {
    const unauthRoute = loadRouteWithDb(db, { unauthorized: true });
    assert.equal((await unauthRoute.GET({})).status, 401);
    assert.equal((await unauthRoute.PUT(jsonRequest({ kind: 'background', model: 'm', prompt: 'x' }))).status, 401);

    const route = loadRouteWithDb(db);
    const initial = await route.GET({});
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), { background: {}, image_prompt: {} });

    // 非法输入校验
    assert.equal((await route.PUT(jsonRequest(null, { raw: '{bad' }))).status, 400);
    assert.equal((await route.PUT(jsonRequest(['not-object']))).status, 400);
    assert.equal((await route.PUT(jsonRequest({ kind: 'invalid', model: 'm', prompt: 'x' }))).status, 400);
    assert.equal((await route.PUT(jsonRequest({ kind: 'background', model: '   ', prompt: 'x' }))).status, 400);
    assert.equal((await route.PUT(jsonRequest({ kind: 'background', model: '__proto__', prompt: 'x' }))).status, 400);
    assert.equal((await route.PUT(jsonRequest({ kind: 'background', model: 'constructor', prompt: 'x' }))).status, 400);
    assert.equal((await route.PUT(jsonRequest({ kind: 'background', model: 'm', prompt: 123 }))).status, 400);
    assert.equal(
      (await route.PUT(jsonRequest({ kind: 'background', model: 'm', prompt: 'a'.repeat(MAX_TASK_PROMPT_CHARS + 1) }))).status,
      400,
    );

    // 正常写入与清空删除
    const written = await route.PUT(jsonRequest({ kind: 'background', model: 'gpt-4o', prompt: 'be concise' }));
    assert.equal(written.status, 200);
    assert.deepEqual(await written.json(), {
      background: { 'gpt-4o': 'be concise' },
      image_prompt: {},
    });

    const cleared = await route.PUT(jsonRequest({ kind: 'background', model: 'gpt-4o', prompt: '' }));
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), { background: {}, image_prompt: {} });

    // 达到模型数量上限时新增键应显式 400；更新已有键或清空释放槽位后可继续写入
    const fullMap = {};
    for (let i = 0; i < MAX_TASK_PROMPT_MODELS; i++) fullMap[`model-${i}`] = `p-${i}`;
    replaceTaskModelPrompts(db, 'background', fullMap);

    assert.equal(
      (await route.PUT(jsonRequest({ kind: 'background', model: 'overflow-model', prompt: 'hi' }))).status,
      400,
    );
    assert.equal(
      (await route.PUT(jsonRequest({ kind: 'background', model: 'model-0', prompt: 'updated' }))).status,
      200,
    );
    assert.equal(
      (await route.PUT(jsonRequest({ kind: 'background', model: 'model-0', prompt: '' }))).status,
      200,
    );
    assert.equal(
      (await route.PUT(jsonRequest({ kind: 'background', model: 'overflow-model', prompt: 'now-fits' }))).status,
      200,
    );
    assert.equal(loadTaskModelPrompts(db, 'background')['overflow-model'], 'now-fits');
  } finally {
    db.close();
  }
});

test('/api/task-model-prompts can read, update and delete imported entries above the manual quota', async () => {
  const db = freshDb();
  try {
    const fullMap = Object.fromEntries(Array.from({ length: MAX_TASK_PROMPT_MODELS }, (_, index) => [
      `model-${index}`, `prompt-${index}`,
    ]));
    replaceTaskModelPrompts(db, 'background', fullMap);
    mergeImportedTaskModelPrompts(db, { task_model_prompts: { background: { extra: 'imported' } } });

    const route = loadRouteWithDb(db);
    const initial = await route.GET({});
    assert.deepEqual((await initial.json()).background, { ...fullMap, extra: 'imported' });

    const update = await route.PUT(jsonRequest({ kind: 'background', model: 'extra', prompt: 'updated' }));
    assert.equal(update.status, 200);
    assert.deepEqual((await update.json()).background, { ...fullMap, extra: 'updated' });

    const rejected = await route.PUT(jsonRequest({ kind: 'background', model: 'new', prompt: 'new' }));
    assert.equal(rejected.status, 400);
    const cleared = await route.PUT(jsonRequest({ kind: 'background', model: 'extra', prompt: '' }));
    assert.equal(cleared.status, 200);
    assert.deepEqual((await cleared.json()).background, fullMap);
  } finally {
    db.close();
  }
});

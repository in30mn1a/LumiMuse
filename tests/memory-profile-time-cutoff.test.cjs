const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { setImmediate } = require('node:timers/promises');
const ts = require('typescript');
const Database = require('better-sqlite3');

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
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

// 未注入 db 的默认路径（runChat）走 getDb()：用已迁移的内存库顶掉单例，避免打开真实数据库与后台队列
const { __migrateForTests, __setDbForTests, ensureMemoryProfileTables } = require('../src/lib/db.ts');
const isolatedDb = new Database(':memory:');
isolatedDb.pragma('foreign_keys = ON');
__migrateForTests(isolatedDb);
__setDbForTests(isolatedDb);
test.after(() => isolatedDb.close());

const {
  deleteMemoryProfileVersion,
  enqueueMemoryProfilePatchExtraction,
  enqueueMemoryProfileUpdate,
  getMemoryProfileVersions,
  processMemoryProfileUpdateTasks,
  readMemoryProfileAsOf,
  rollbackMemoryProfile,
} = require('../src/lib/memory-profile.ts');

const T1 = '2026-05-01T10:00:00.000Z';
const T2 = '2026-05-01T11:00:00.000Z';
const T3 = '2026-05-01T12:00:00.000Z';

function createProfileDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE characters (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-a', '虚构角色')").run();
  return db;
}

/** 模拟一次记忆提取触发的画像更新：来源对话的最晚消息时间为 sourceTime。 */
async function applyExtraction(db, sourceTime, relationship, characterId = 'char-a', sourceMessageIds) {
  const task = enqueueMemoryProfilePatchExtraction(characterId, `虚构对话：${relationship}`, 'memory_extraction', db, {
    sourceTime,
    sourceMessageIds,
  });
  const result = await processMemoryProfileUpdateTasks({
    db,
    taskId: task.id,
    characterId,
    generatePatch: async () => ({ relationship_state: relationship }),
  });
  assert.equal(result.processed, 1);
}

function rawProfile(db, characterId = 'char-a') {
  return db.prepare('SELECT * FROM character_memory_profiles WHERE character_id = ?').get(characterId);
}

function rawVersions(db, characterId = 'char-a') {
  return db.prepare(`
    SELECT version_number, source_time, superseded FROM character_memory_profile_versions
    WHERE character_id = ? ORDER BY version_number
  `).all(characterId);
}

function relationshipAsOf(db, cutoff, inclusive = false) {
  return readMemoryProfileAsOf('char-a', { cutoff, inclusive }, db)?.relationship_state ?? null;
}

test('profile source time follows the source messages and only moves forward', async () => {
  const db = createProfileDb();

  // 首次更新时空画像才刚建出来：不能把建行时刻（现在）当成信息时刻
  await applyExtraction(db, T2, '关系 B');
  assert.equal(rawProfile(db).source_time, T2);

  // 较早对话的提取晚到：LLM 生成时看过含 T2 信息的画像，信息时刻不能倒退
  await applyExtraction(db, T1, '关系 A');
  assert.equal(rawProfile(db).source_time, T2);

  // SQLite 的 "YYYY-MM-DD HH:MM:SS" 按 UTC 读，统一存成 ISO
  await applyExtraction(db, '2026-05-01 12:00:00', '关系 C');
  assert.equal(rawProfile(db).source_time, T3);

  assert.deepEqual(rawVersions(db), [
    { version_number: 1, source_time: T2, superseded: 0 },
    { version_number: 2, source_time: T2, superseded: 0 },
    { version_number: 3, source_time: T3, superseded: 0 },
  ]);

  // 手动修改没有来源对话，内容可能涉及到现在为止的任何事：按应用时刻算
  const before = Date.now();
  const manual = enqueueMemoryProfileUpdate('char-a', { pinned_summary: '虚构置顶摘要' }, 'manual', db);
  await processMemoryProfileUpdateTasks({ db, taskId: manual.id, characterId: 'char-a' });
  assert.ok(Date.parse(rawProfile(db).source_time) >= before);
  assert.equal(rawVersions(db).at(-1).source_time, rawProfile(db).source_time);

  db.close();
});

test('readMemoryProfileAsOf returns the profile as it stood before the cutoff', async () => {
  const db = createProfileDb();
  await applyExtraction(db, T1, '关系 A');
  await applyExtraction(db, T2, '关系 B');
  await applyExtraction(db, T3, '关系 C');

  assert.equal(relationshipAsOf(db, '2026-05-01T13:00:00.000Z'), '关系 C');
  assert.equal(relationshipAsOf(db, '2026-05-01T11:30:00.000Z'), '关系 B');
  // 重新生成以目标消息为界、严格早于；插入回复以那条用户消息为界、含当刻
  assert.equal(relationshipAsOf(db, T2), '关系 A');
  assert.equal(relationshipAsOf(db, T2, true), '关系 B');
  // 那时还没有画像：不注入，而不是退回当前画像
  assert.equal(readMemoryProfileAsOf('char-a', { cutoff: '2026-05-01T09:00:00.000Z', inclusive: false }, db), null);
  // 截止时刻本身解析不了时不过滤，与记忆的时间截断一致
  assert.equal(relationshipAsOf(db, 'not-a-time'), '关系 C');

  const snapshot = readMemoryProfileAsOf('char-a', { cutoff: '2026-05-01T11:30:00.000Z', inclusive: false }, db);
  assert.equal(snapshot.character_id, 'char-a');

  // 合适的版本被删掉时宁可退到更早的，也不能拿更晚的顶上
  const versionB = getMemoryProfileVersions('char-a', db).find(version => version.version_number === 2);
  assert.ok(deleteMemoryProfileVersion('char-a', versionB.id, db));
  assert.equal(relationshipAsOf(db, '2026-05-01T11:30:00.000Z'), '关系 A');

  db.close();
});

test('rollback rewinds the source time and keeps undone versions out of history lookups', async () => {
  const db = createProfileDb();
  await applyExtraction(db, T1, '关系 A', 'char-a', ['message-a']);
  await applyExtraction(db, T2, '误写的关系', 'char-a', ['message-b']);
  const [versionB, versionA] = getMemoryProfileVersions('char-a', db);

  rollbackMemoryProfile('char-a', versionA.id, db);
  assert.equal(rawProfile(db).relationship_state, '关系 A');
  assert.equal(rawProfile(db).source_time, T1);
  assert.deepEqual(JSON.parse(rawProfile(db).source_msg_ids), ['message-a']);
  assert.deepEqual(rawVersions(db), [
    { version_number: 1, source_time: T1, superseded: 0 },
    { version_number: 2, source_time: T2, superseded: 1 },
  ]);

  await applyExtraction(db, T3, '关系 C');
  assert.equal(rawProfile(db).source_time, T3);
  // T2 与 T3 之间：被撤销的「误写的关系」虽然够早，也不能再被挑回来
  assert.equal(relationshipAsOf(db, '2026-05-01T11:30:00.000Z'), '关系 A');

  // 再回滚到被跳过的版本：它重新算作历史，之后的版本改为被跳过
  rollbackMemoryProfile('char-a', versionB.id, db);
  assert.equal(rawProfile(db).source_time, T2);
  assert.deepEqual(JSON.parse(rawProfile(db).source_msg_ids), ['message-b']);
  assert.deepEqual(rawVersions(db), [
    { version_number: 1, source_time: T1, superseded: 0 },
    { version_number: 2, source_time: T2, superseded: 0 },
    { version_number: 3, source_time: T3, superseded: 1 },
  ]);
  assert.equal(relationshipAsOf(db, '2026-05-01T11:30:00.000Z'), '误写的关系');

  db.close();
});

test('rolling back a profile discards every field generated from the reverted profile', async t => {
  const db = createProfileDb();
  t.after(() => db.close());
  await applyExtraction(db, T1, '已确认的关系');
  await applyExtraction(db, T2, '误写的关系');
  const [, previousVersion] = getMemoryProfileVersions('char-a', db);
  const task = enqueueMemoryProfilePatchExtraction('char-a', '虚构对话', 'memory_extraction', db, { sourceTime: T3 });

  let releaseGeneration;
  const resume = new Promise(resolve => { releaseGeneration = resolve; });
  let generationBase;
  const processing = processMemoryProfileUpdateTasks({
    db,
    taskId: task.id,
    generatePatch: async (_task, profile) => {
      generationBase = profile.relationship_state;
      await resume;
      return { relationship_state: '继续沿用误写的关系', pinned_summary: generationBase };
    },
  });
  try {
    assert.equal(generationBase, '误写的关系');
    rollbackMemoryProfile('char-a', previousVersion.id, db);
  } finally {
    releaseGeneration();
  }

  const result = await processing;
  assert.equal(rawProfile(db).pinned_summary, '');
  assert.equal(rawProfile(db).relationship_state, '已确认的关系');
  assert.equal(rawProfile(db).source_time, T1);
  assert.equal(result.skipped, 1);
  assert.equal(result.processed, 0);
  assert.equal(result.remaining, 0);
  assert.equal(rawVersions(db).length, 2);
  assert.equal(db.prepare('SELECT status FROM character_memory_profile_update_tasks WHERE id = ?').get(task.id).status, 'done');
});

test('historical lookups require complete provenance at the cutoff timestamp', async t => {
  const db = createProfileDb();
  t.after(() => db.close());
  await applyExtraction(db, T1, '较早的关系');
  await applyExtraction(db, T2, '无法确认来源顺序的历史画像');
  await applyExtraction(db, T2, '同一时间的新更新', 'char-a', ['anchor']);
  const cutoff = {
    cutoff: T2,
    inclusive: true,
    seq: 2,
    lookupSourceMessage: id => id === 'anchor' ? { created_at: T2, seq: 2 } : undefined,
  };

  assert.equal(readMemoryProfileAsOf('char-a', cutoff, db)?.relationship_state, '较早的关系');
  assert.equal(relationshipAsOf(db, T2, true), '同一时间的新更新');
});

test('linked backups preserve each tied profile source across repeated imports and character copies', async t => {
  const { NextRequest } = require('next/server');
  const { resolveMessageScope } = require('../src/lib/conversation-chain.ts');
  const { GET: exportBackup } = require('../src/app/api/export/route.ts');
  const { POST: importBackup } = require('../src/app/api/import/route.ts');
  const { POST: duplicateCharacter } = require('../src/app/api/characters/[id]/duplicate/route.ts');
  t.mock.method(require('../src/lib/route-auth.ts'), 'requireAuth', async () => null);

  const createDb = () => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    __migrateForTests(db);
    return db;
  };
  t.after(() => __setDbForTests(isolatedDb));

  const source = createDb();
  source.prepare("INSERT INTO characters (id, name) VALUES ('char', '虚构角色')").run();
  source.exec(`
    INSERT INTO conversations (id, character_id, title, parent_id, parent_seq_end)
    VALUES ('root', 'char', '原对话', NULL, NULL),
           ('child', 'char', '完整分支', 'root', 2),
           ('early', 'char', '早期分支', 'root', 1);
  `);
  const addMessage = source.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, created_at, seq)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  addMessage.run('one', 'root', 'user', '第一条来源', T2, 1);
  addMessage.run('two', 'root', 'user', '第二条来源', T2, 2);
  addMessage.run('root-reply', 'root', 'assistant', '原始回复', T2, 3);
  addMessage.run('child-reply', 'child', 'assistant', '分支回复', T2, 3);
  addMessage.run('early-reply', 'early', 'assistant', '早期回复', T2, 2);
  await applyExtraction(source, T2, '第一条来源的画像', 'char', ['one']);
  await applyExtraction(source, T2, '两条来源的画像', 'char', ['two']);

  const verifyViews = (db, characterId) => {
    for (const title of ['原对话', '完整分支', '早期分支']) {
      const conv = db.prepare('SELECT id FROM conversations WHERE title = ? AND character_id = ?').get(title, characterId);
      const anchor = db.prepare("SELECT seq FROM messages WHERE conversation_id = ? AND role = 'assistant'")
        .get(conv.id);
      const scope = resolveMessageScope(db, conv.id);
      const findSource = db.prepare(`SELECT created_at, seq FROM messages WHERE ${scope.sql} AND id = ?`);
      const profile = readMemoryProfileAsOf(characterId, {
        cutoff: T2,
        inclusive: false,
        seq: anchor.seq,
        lookupSourceMessage: id => findSource.get(...scope.params, id),
      }, db);
      assert.equal(profile?.relationship_state, title === '早期分支' ? '第一条来源的画像' : '两条来源的画像', title);
    }
  };

  verifyViews(source, 'char');
  let current = source;
  let characterId = 'char';
  for (const query of ['type=character&id=char', 'type=all']) {
    __setDbForTests(current);
    const exported = await exportBackup(new NextRequest('http://localhost/api/export?' + query));
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('Content-Type'), 'application/zip');
    const backup = await exported.arrayBuffer();
    current = createDb();
    __setDbForTests(current);
    const imported = await importBackup(new NextRequest('http://localhost/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: backup,
    }));
    assert.equal(imported.status, 200);
    characterId = current.prepare('SELECT id FROM characters WHERE name = ?').get('虚构角色').id;
    verifyViews(current, characterId);
  }
  const duplicate = await duplicateCharacter(
    new NextRequest(`http://localhost/api/characters/${characterId}/duplicate`, { method: 'POST' }),
    { params: Promise.resolve({ id: characterId }) },
  );
  assert.equal(duplicate.status, 201);
  verifyViews(current, (await duplicate.json()).id);
});

test('legacy rows without source time fall back to their write time', async () => {
  const db = createProfileDb();
  db.exec(`
    CREATE TABLE character_memory_profiles (
      character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
      profile_name TEXT NOT NULL DEFAULT '',
      relationship_state TEXT NOT NULL DEFAULT '',
      recent_story_state TEXT NOT NULL DEFAULT '',
      emotional_baseline TEXT NOT NULL DEFAULT '',
      open_threads TEXT NOT NULL DEFAULT '[]',
      user_profile_summary TEXT NOT NULL DEFAULT '',
      pinned_summary TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE character_memory_profile_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      task_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO character_memory_profiles (character_id, relationship_state, updated_at)
      VALUES ('char-a', '旧库当前关系', '2026-05-03 00:00:00');
    INSERT INTO character_memory_profile_versions (character_id, version_number, snapshot_json, reason, created_at)
      VALUES ('char-a', 1, '{"relationship_state":"旧库历史关系"}', 'memory_extraction', '2026-05-02 00:00:00');
  `);
  ensureMemoryProfileTables(db);

  assert.equal(relationshipAsOf(db, '2026-05-04T00:00:00.000Z'), '旧库当前关系');
  assert.equal(relationshipAsOf(db, '2026-05-02T12:00:00.000Z'), '旧库历史关系');
  assert.equal(relationshipAsOf(db, '2026-05-01T00:00:00.000Z'), null);

  // 迁移后的第一次更新：旧画像的信息时刻要在 patch 刷新 updated_at 之前读出来，否则会变成「现在」
  await applyExtraction(db, '2026-04-30T00:00:00.000Z', '迁移后的关系');
  assert.equal(rawProfile(db).source_time, '2026-05-03T00:00:00.000Z');

  db.close();
});

for (const [scenario, batches, visibleProfileExpected] of [
  ['visible turn extracted first', [[0], [4]], true],
  ['later turn extracted first', [[4], [0]], false],
  ['both turns extracted together', [[0, 4]], false],
]) {
  test(`regeneration excludes profiles and works from later messages with older imported timestamps (${scenario})`, async t => {
    const { NextRequest } = require('next/server');
    const { POST: importBackup } = require('../src/app/api/import/route.ts');
    const { enqueueExtraction, isProcessing } = require('../src/lib/memory-queue.ts');
    const { processWorksCatalogUpdateTasks } = require('../src/lib/works-catalog-update.ts');
    const { loadSettings } = require('../src/lib/settings.ts');
    const { runChat } = require('../src/lib/chat-engine.ts');
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    __migrateForTests(db);
    __setDbForTests(db);
    t.after(() => {
      __setDbForTests(isolatedDb);
      db.close();
    });
    t.mock.method(require('../src/lib/route-auth.ts'), 'requireAuth', async () => null);
    t.mock.method(require('../src/lib/memory-profile.ts'), 'triggerMemoryProfileQueue', () => {});
    t.mock.method(require('../src/lib/works-catalog-update.ts'), 'triggerWorksCatalogQueue', () => {});

    const contents = [
      'VISIBLE_USER', 'VISIBLE_REPLY', 'REGEN_USER', 'REGEN_OLD_REPLY', 'FUTURE_USER', 'FUTURE_REPLY',
    ];
    const imported = await importBackup(new NextRequest('http://localhost/api/import', {
      method: 'POST',
      body: JSON.stringify({
        character: { id: 'backup-character', name: '虚构的历史角色', memory_chat_injection_mode: 'local' },
        conversations: [{
          id: 'backup-conversation',
          character_id: 'backup-character',
          messages: contents.map((content, index) => ({
            id: `backup-${index + 1}`,
            seq: index + 1,
            role: index % 2 === 0 ? 'user' : 'assistant',
            content,
            created_at: index < 4 ? T2 : T1,
          })),
        }],
      }),
    }));
    assert.equal(imported.status, 200);
    const { id: conversationId, character_id: characterId } = db.prepare('SELECT id, character_id FROM conversations').get();
    const messages = db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq').all(conversationId);
    assert.deepEqual(messages.map(({ content, created_at }) => [content, created_at]),
      contents.map((content, index) => [content, index < 4 ? T2 : T1]));

    const setSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [key, value] of Object.entries({
      api_base: 'https://upstream.test/v1', api_key: 'test-key', model: 'test-model', streaming: false,
    })) setSetting.run(key, JSON.stringify(value));
    let responseText;
    const requests = [];
    t.mock.method(require('../src/lib/ssrf-guard.ts'), 'safeFetch', async (_url, init) => {
      requests.push(init.body);
      const { messages: modelMessages } = JSON.parse(init.body);
      const content = modelMessages[0].content.startsWith('你是 LumiMuse 的记忆生命周期判定助手')
        ? JSON.stringify({ decisions: [{ index: 0, lifecycle_action: 'insert', target: null }] })
        : responseText;
      return Response.json({
        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      });
    });

    for (const offsets of batches) {
      const memory = offsets.includes(0) ? '虚构的初次见面' : '一起规划远行路线';
      responseText = JSON.stringify({ memories: [{ category: '关系动态', content: memory, source_refs: ['M1', 'M2'] }] });
      enqueueExtraction(characterId, conversationId, offsets.flatMap(offset => messages.slice(offset, offset + 2)));
      // 模型响应由本测试立即给出，等提取的自动 drain 腾出队列后再处理画像。
      await setImmediate();
      assert.equal(isProcessing(), false);
      const result = await processMemoryProfileUpdateTasks({
        db,
        characterId,
        generatePatch: async task => ({
          ...(task.source_text.includes('VISIBLE_REPLY') ? { relationship_state: 'VISIBLE_PROFILE' } : {}),
          ...(task.source_text.includes('FUTURE_REPLY') ? { recent_story_state: 'FUTURE_PROFILE' } : {}),
        }),
      });
      assert.equal(result.processed, 1);
      const works = await processWorksCatalogUpdateTasks({
        db,
        callLlm: async ({ prompt }) => JSON.stringify({
          works: [{ type: 'movie', status: 'watched', title: prompt.includes('FUTURE_REPLY') ? 'FUTURE_WORK' : 'VISIBLE_WORK' }],
        }),
      });
      assert.equal(works.processed, 1);
    }
    const currentProfile = rawProfile(db, characterId);
    assert.equal(currentProfile.relationship_state, 'VISIBLE_PROFILE');
    assert.equal(currentProfile.recent_story_state, 'FUTURE_PROFILE');

    const requestCount = requests.length;
    responseText = '虚构的重生成回复';
    await runChat(conversationId, '', loadSettings(), {
      onChunk() {},
      onDone() {},
      onError(error) { assert.fail(error.message); },
    }, { regenerateAssistantId: messages[3].id, skipUserInsert: true });
    assert.equal(requests.length, requestCount + 1);
    const regeneratedRequest = requests.at(-1);
    assert.match(regeneratedRequest, /REGEN_USER/);
    assert.doesNotMatch(regeneratedRequest, /FUTURE_(USER|REPLY)/);
    assert.equal(regeneratedRequest.includes('FUTURE_PROFILE'), false, 'uneven clocks must not expose the later profile');
    assert.equal(regeneratedRequest.includes('VISIBLE_PROFILE'), visibleProfileExpected);
    assert.doesNotMatch(regeneratedRequest, /FUTURE_WORK/);
    assert.equal(regeneratedRequest.includes('VISIBLE_WORK'), batches.length > 1);
  });
}

for (const [generation, tied] of [
  ['regenerate', false], ['insert', false], ['new message', false],
  ['regenerate', true], ['insert', true],
]) {
  test(`runChat ${generation} injects the right profile with ${tied ? 'tied' : 'distinct'} source times`, async t => {
    const prefix = `profile-${generation.replace(' ', '-')}${tied ? '-tied' : ''}`;
    const characterId = `${prefix}-char`;
    const conversationId = `${prefix}-conv`;
    isolatedDb.prepare('INSERT INTO characters (id, name, memory_chat_injection_mode) VALUES (?, ?, ?)')
      .run(characterId, '虚构历史角色', 'local');
    isolatedDb.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)')
      .run(conversationId, characterId, '虚构对话');
    const insertMessage = isolatedDb.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, created_at, seq)
      VALUES (?, ?, ?, '虚构对话内容', ?, ?)
    `);
    const anchorTime = '2026-03-01T12:00:00.000Z';
    const targetTime = tied ? anchorTime : '2026-03-01T12:00:10.000Z';
    const laterTime = tied ? anchorTime : '2026-03-01T12:00:20.000Z';
    insertMessage.run(`${prefix}-anchor`, conversationId, 'user', anchorTime, 1);
    insertMessage.run(`${prefix}-target`, conversationId, 'assistant', targetTime, 2);
    insertMessage.run(`${prefix}-later`, conversationId, 'user', laterTime, 3);

    // 每次提取后的画像：信息时刻分别止于锚点之前、锚点、目标回复、之后的消息
    await applyExtraction(isolatedDb, '2026-03-01T11:00:00.000Z', 'PROFILE_BEFORE_ANCHOR', characterId);
    await applyExtraction(isolatedDb, anchorTime, 'PROFILE_AT_ANCHOR', characterId, [`${prefix}-anchor`]);
    await applyExtraction(isolatedDb, targetTime, 'PROFILE_AT_TARGET', characterId, [`${prefix}-target`]);
    await applyExtraction(isolatedDb, laterTime, 'PROFILE_AT_LATER', characterId, [`${prefix}-later`]);
    if (tied) {
      // 早期消息的补提取也看过最新画像，不能覆盖同一时间的后续来源。
      await applyExtraction(isolatedDb, anchorTime, 'PROFILE_LATE_ANCHOR', characterId, [`${prefix}-anchor`]);
    }

    const requests = [];
    t.mock.method(require('../src/lib/ssrf-guard.ts'), 'safeFetch', async (_url, init) => {
      requests.push(init.body);
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '虚构回复' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const settings = {
      ...require('../src/lib/settings.ts').loadSettings(),
      api_base: 'https://upstream.test/v1', api_key: 'test-key', model: 'test-model', streaming: false,
    };
    const errors = [];
    let completed = false;
    const callbacks = {
      onChunk() {},
      onDone() { completed = true; },
      onError(error) { errors.push(error.message); },
    };
    const { runChat } = require('../src/lib/chat-engine.ts');
    if (generation === 'regenerate') {
      await runChat(conversationId, '', settings, callbacks, { regenerateAssistantId: `${prefix}-target`, skipUserInsert: true });
    } else if (generation === 'insert') {
      await runChat(conversationId, '', settings, callbacks, { insertAssistantAfterUserId: `${prefix}-anchor`, skipUserInsert: true });
    } else {
      await runChat(conversationId, '虚构的新消息', settings, callbacks);
    }

    assert.deepEqual(errors, []);
    assert.equal(completed, true);
    assert.equal(requests.length, 1);
    // 重新生成：目标回复本身提取出的画像也算「之后」；插入回复：锚点那条用户消息算「之前」；正常聊天用当前画像
    const expected = generation === 'new message' ? 'PROFILE_AT_LATER' : 'PROFILE_AT_ANCHOR';
    for (const marker of ['PROFILE_BEFORE_ANCHOR', 'PROFILE_AT_ANCHOR', 'PROFILE_AT_TARGET', 'PROFILE_AT_LATER', 'PROFILE_LATE_ANCHOR']) {
      assert.equal(requests[0].includes(marker), marker === expected, marker);
    }
  });
}

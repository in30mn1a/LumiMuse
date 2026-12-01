const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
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
async function applyExtraction(db, sourceTime, relationship, characterId = 'char-a') {
  const task = enqueueMemoryProfilePatchExtraction(characterId, `虚构对话：${relationship}`, 'memory_extraction', db, { sourceTime });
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
  await applyExtraction(db, T1, '关系 A');
  await applyExtraction(db, T2, '误写的关系');
  const [versionB, versionA] = getMemoryProfileVersions('char-a', db);

  rollbackMemoryProfile('char-a', versionA.id, db);
  assert.equal(rawProfile(db).relationship_state, '关系 A');
  assert.equal(rawProfile(db).source_time, T1);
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
  assert.deepEqual(rawVersions(db), [
    { version_number: 1, source_time: T1, superseded: 0 },
    { version_number: 2, source_time: T2, superseded: 0 },
    { version_number: 3, source_time: T3, superseded: 1 },
  ]);
  assert.equal(relationshipAsOf(db, '2026-05-01T11:30:00.000Z'), '误写的关系');

  db.close();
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

for (const generation of ['regenerate', 'insert', 'new message']) {
  test(`runChat ${generation} injects the memory profile as of the reply being generated`, async t => {
    const prefix = `profile-${generation.replace(' ', '-')}`;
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
    insertMessage.run(`${prefix}-anchor`, conversationId, 'user', '2026-03-01T12:00:00.000Z', 1);
    insertMessage.run(`${prefix}-target`, conversationId, 'assistant', '2026-03-01T12:00:10.000Z', 2);
    insertMessage.run(`${prefix}-later`, conversationId, 'user', '2026-03-01T12:00:20.000Z', 3);

    // 每次提取后的画像：信息时刻分别止于锚点之前、锚点、目标回复、之后的消息
    await applyExtraction(isolatedDb, '2026-03-01T11:00:00.000Z', 'PROFILE_BEFORE_ANCHOR', characterId);
    await applyExtraction(isolatedDb, '2026-03-01T12:00:00.000Z', 'PROFILE_AT_ANCHOR', characterId);
    await applyExtraction(isolatedDb, '2026-03-01T12:00:10.000Z', 'PROFILE_AT_TARGET', characterId);
    await applyExtraction(isolatedDb, '2026-03-01T12:00:20.000Z', 'PROFILE_AT_LATER', characterId);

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
    for (const marker of ['PROFILE_BEFORE_ANCHOR', 'PROFILE_AT_ANCHOR', 'PROFILE_AT_TARGET', 'PROFILE_AT_LATER']) {
      assert.equal(requests[0].includes(marker), marker === expected, marker);
    }
  });
}

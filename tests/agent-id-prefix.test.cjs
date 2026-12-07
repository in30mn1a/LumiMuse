const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
registerTsLoader();

const { __migrateForTests } = require('../src/lib/db.ts');
const {
  formatAmbiguousIdError,
  resolveIdPrefix,
  resolveIdPrefixFromList,
  resolveRequiredId,
} = require('../src/lib/agent/id-prefix.ts');
const { getMemoriesTool, getMemorySourcesTool } = require('../src/lib/agent/tools/memory-tools.ts');
const { readMessagesTool, searchMessagesTool } = require('../src/lib/agent/tools/conversation-tools.ts');

function setupDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  __migrateForTests(db);
  const now = '2026-12-08T00:00:00.000Z';
  db.prepare(`INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`).run('char-a', '角色甲', now, now);
  db.prepare(`INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`).run('char-b', '角色乙', now, now);
  db.prepare(`INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run('conv-1111-alpha', 'char-a', '对话一', now, now);
  db.prepare(`INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run('conv-1111-beta', 'char-a', '对话二', now, now);
  db.prepare(`INSERT INTO conversations (id, character_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run('conv-2222-other', 'char-b', '对话三', now, now);

  const insertMsg = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, seq, created_at)
    VALUES (?, ?, 'user', ?, ?, ?)
  `);
  insertMsg.run('msg-aaaa-1', 'conv-1111-alpha', '第一条', 1, now);
  insertMsg.run('msg-aaaa-2', 'conv-1111-alpha', '第二条', 2, now);
  insertMsg.run('msg-aaaa-other', 'conv-2222-other', '别的角色', 1, now);

  const insertMem = db.prepare(`
    INSERT INTO memories (id, character_id, content, category, status, created_at, updated_at)
    VALUES (?, ?, ?, '基础信息', 'active', ?, ?)
  `);
  insertMem.run('mem-Case1234-lower', 'char-a', '小写', now, now);
  insertMem.run('mem-CASE1234-upper', 'char-a', '大写', now, now);
  insertMem.run('mem-exact123', 'char-a', '精确短命', now, now);
  insertMem.run('mem-exact123-extended', 'char-a', '更长同前缀', now, now);
  insertMem.run('mem-wild%_12-real', 'char-a', '字面百分号下划线', now, now);
  insertMem.run('mem-wildXX12-fake', 'char-a', '普通字母', now, now);
  insertMem.run('mem-dup-0001-a', 'char-a', '重复一', now, now);
  insertMem.run('mem-dup-0001-b', 'char-a', '重复二', now, now);
  insertMem.run('mem-dup-0001-c', 'char-a', '重复三', now, now);
  insertMem.run('mem-dup-0001-d', 'char-a', '重复四', now, now);
  insertMem.run('mem-dup-0001-e', 'char-a', '重复五', now, now);
  insertMem.run('mem-dup-0001-f', 'char-a', '重复六', now, now);
  insertMem.run('mem-cross-99-a', 'char-a', '角色甲记忆', now, now);
  insertMem.run('mem-cross-99-b', 'char-b', '角色乙记忆', now, now);

  return db;
}

test('resolveIdPrefix is case-sensitive, wildcard-safe, exact-first, and respects character scope', t => {
  const db = setupDb(t);

  // Exact match always wins over longer prefix sharing the same start
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, 'mem-exact123'), {
    status: 'exact',
    id: 'mem-exact123',
  });

  // Case-sensitive: lowercase prefix matches only lowercase ID (old LIKE was case-insensitive!)
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, 'mem-Case1234'), {
    status: 'unique',
    id: 'mem-Case1234-lower',
  });
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, 'mem-CASE1234'), {
    status: 'unique',
    id: 'mem-CASE1234-upper',
  });

  // Wildcard characters (% _ * ? [) are matched strictly as literals
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, 'mem-wild%_12'), {
    status: 'unique',
    id: 'mem-wild%_12-real',
  });
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, 'mem-Case*'), {
    status: 'not_found',
    input: 'mem-Case*',
  });

  // Shorter than 8 chars does not guess prefixes
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, 'mem-Cas'), {
    status: 'not_found',
    input: 'mem-Cas',
  });

  // Ambiguous caps at 5 candidates with hasMore=true and sorted deterministically
  const dup = resolveIdPrefix(db, { kind: 'memories' }, 'mem-dup-0001');
  assert.equal(dup.status, 'ambiguous');
  assert.deepEqual(dup.candidates, [
    'mem-dup-0001-a',
    'mem-dup-0001-b',
    'mem-dup-0001-c',
    'mem-dup-0001-d',
    'mem-dup-0001-e',
  ]);
  assert.equal(dup.hasMore, true);
  assert.equal(
    formatAmbiguousIdError('记忆 ID', dup),
    '记忆 ID mem-dup-0001 对应多条：mem-dup-0001-a、mem-dup-0001-b、mem-dup-0001-c、mem-dup-0001-d、mem-dup-0001-e 等，请写完整 ID',
  );

  // Scope isolation: cross-character prefix is ambiguous globally, unique within char-a
  assert.equal(resolveIdPrefix(db, { kind: 'memories' }, 'mem-cross-99').status, 'ambiguous');
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories', characterId: 'char-a' }, 'mem-cross-99'), {
    status: 'unique',
    id: 'mem-cross-99-a',
  });

  // Message scope with characterId join
  assert.deepEqual(resolveIdPrefix(db, { kind: 'messages', characterId: 'char-b' }, 'msg-aaaa-'), {
    status: 'unique',
    id: 'msg-aaaa-other',
  });
  assert.equal(resolveIdPrefix(db, { kind: 'messages', characterId: 'char-a' }, 'msg-aaaa-').status, 'ambiguous');

  // Unpaired UTF-16 surrogate safely returns not_found
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, '1234567\uD800'), {
    status: 'not_found',
    input: '1234567\uD800',
  });
});

test('resolveIdPrefix handles high-Unicode boundary code points and pure list resolution matches DB rules', t => {
  const db = setupDb(t);
  const now = '2026-12-08T00:00:00.000Z';
  const highPrefix = `id-\uD7FF\uD7FF\uD7FF\uD7FF\uD7FF`;
  const maxPrefix = `\u{10FFFF}\u{10FFFF}\u{10FFFF}\u{10FFFF}\u{10FFFF}\u{10FFFF}\u{10FFFF}\u{10FFFF}`;
  db.prepare(`INSERT INTO memories (id, character_id, content, category, status, created_at, updated_at) VALUES (?, 'char-a', 'hi', '基础信息', 'active', ?, ?)`)
    .run(`${highPrefix}-1`, now, now);
  db.prepare(`INSERT INTO memories (id, character_id, content, category, status, created_at, updated_at) VALUES (?, 'char-a', 'max', '基础信息', 'active', ?, ?)`)
    .run(`${maxPrefix}-1`, now, now);

  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, highPrefix), {
    status: 'unique',
    id: `${highPrefix}-1`,
  });
  assert.deepEqual(resolveIdPrefix(db, { kind: 'memories' }, maxPrefix), {
    status: 'unique',
    id: `${maxPrefix}-1`,
  });

  const ids = ['work-1234-a', 'work-1234-b', 'work-exact', 'work-exact-more'];
  assert.deepEqual(resolveIdPrefixFromList(ids, 'work-exact'), { status: 'exact', id: 'work-exact' });
  assert.deepEqual(resolveIdPrefixFromList(ids, 'work-1234-a'), { status: 'exact', id: 'work-1234-a' });
  assert.deepEqual(resolveIdPrefixFromList(ids, 'work-1234'), {
    status: 'ambiguous',
    input: 'work-1234',
    candidates: ['work-1234-a', 'work-1234-b'],
    hasMore: false,
  });
  assert.deepEqual(resolveRequiredId(db, { kind: 'conversations' }, 'conv-missing', '对话 ID'), {
    ok: false,
    error: '对话 ID不存在：conv-missing',
  });
});

test('read tools surface candidate IDs on ambiguous prefixes while keeping existing contract', async t => {
  const db = setupDb(t);
  const ctx = { db, sessionId: 'sess-1', characterId: null, signal: new AbortController().signal, settings: {} };

  const convRead = await readMessagesTool.execute({ conversation_id: 'conv-1111', limit: 20, offset: 0, before: 3, after: 3 }, ctx);
  assert.equal(convRead.ok, false);
  assert.match(convRead.error, /对应多条：conv-1111-alpha、conv-1111-beta/);

  const convSearch = await searchMessagesTool.execute({ conversation_id: 'conv-1111', query: '第一条', limit: 20, offset: 0, content: 'snippet' }, ctx);
  assert.equal(convSearch.ok, false);
  assert.match(convSearch.error, /对应多条：conv-1111-alpha、conv-1111-beta/);

  const anchorRead = await readMessagesTool.execute({ around_message_id: 'msg-aaaa-', limit: 20, offset: 0, before: 3, after: 3 }, ctx);
  assert.equal(anchorRead.ok, false);
  assert.match(anchorRead.error, /消息 ID msg-aaaa- 对应多条：msg-aaaa-1、msg-aaaa-2、msg-aaaa-other/);

  const memSearch = await searchMessagesTool.execute({ memory_id: 'mem-dup-0001', query: '第一条', limit: 20, offset: 0, content: 'snippet' }, ctx);
  assert.equal(memSearch.ok, false);
  assert.match(memSearch.error, /记忆 ID mem-dup-0001 对应多条：/);

  const memGet = await getMemoriesTool.execute({ memory_ids: ['mem-dup-0001', 'mem-Case1234'] }, ctx);
  assert.equal(memGet.ok, true);
  assert.deepEqual(memGet.memories.map(m => m.id), ['mem-Case1234-lower']);
  assert.deepEqual(memGet.missing_ids, ['mem-dup-0001']);
  assert.equal(memGet.ambiguous_ids.length, 1);
  assert.equal(memGet.ambiguous_ids[0].prefix, 'mem-dup-0001');
  assert.equal(memGet.ambiguous_ids[0].has_more, true);

  // Scoped get_memories resolves cross-character prefix uniquely without leaking char-b
  const scoped = await getMemoriesTool.execute({ memory_ids: ['mem-cross-99'], character_id: 'char-a' }, ctx);
  assert.equal(scoped.ok, true);
  assert.deepEqual(scoped.memories.map(m => m.id), ['mem-cross-99-a']);
  assert.equal(scoped.ambiguous_ids, undefined);

  const sources = await getMemorySourcesTool.execute({ memory_ids: ['mem-dup-0001'], context: 2, source_offset: 0 }, ctx);
  assert.equal(sources.ok, true);
  assert.deepEqual(sources.missing_memory_ids, ['mem-dup-0001']);
  assert.equal(sources.ambiguous_memory_ids.length, 1);
});

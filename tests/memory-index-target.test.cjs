const test = require('node:test');
const assert = require('node:assert/strict');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();
const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { resolveMemoryIndexTarget } = require('../src/lib/memory-index/worker.ts');

const RUNNABLE = {
  index_enabled: true,
  embedding_api_base: 'https://embedding.invalid/v1',
  embedding_model: ' embed-model ',
  embedding_dimension: 768,
};

function useSettings(t, memoryEngine) {
  const db = new Database(':memory:');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => { __setDbForTests(null); db.close(); });
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('memory_engine', JSON.stringify(memoryEngine));
  return db;
}

test('resolveMemoryIndexTarget reports the model and dimension the index queue embeds with', t => {
  useSettings(t, RUNNABLE);
  assert.deepEqual(resolveMemoryIndexTarget(), { provider: 'openai-compatible', model: 'embed-model', dimension: 768 });
});

test('resolveMemoryIndexTarget is null whenever the queue would not produce vectors', async t => {
  const cases = {
    'index disabled': { ...RUNNABLE, index_enabled: false },
    'no embedding model': { ...RUNNABLE, embedding_model: '  ' },
    'no embedding endpoint': { ...RUNNABLE, embedding_api_base: '' },
    'external payloads disallowed': { ...RUNNABLE, allow_external_memory_payloads: false },
  };
  for (const [name, memoryEngine] of Object.entries(cases)) {
    await t.test(name, subtest => {
      useSettings(subtest, memoryEngine);
      assert.equal(resolveMemoryIndexTarget(), null);
    });
  }
});

const { backfillMemoryIndexAfterSettingsChange, readMemoryIndexStatus, runMemoryIndexCommand, scheduleMemoryIndex } =
  require('../src/lib/memory-index.ts');
const { loadReadyMemoryEmbeddings, processMemoryEmbeddingTasks } = require('../src/lib/memory-embeddings.ts');

function indexFixture(t, engine = RUNNABLE) {
  const db = useSettings(t, engine);
  db.exec(`
    INSERT INTO characters (id, name) VALUES ('a', 'A'), ('b', 'B');
    INSERT INTO memories (id, character_id, category, content)
    VALUES ('m1', 'a', '话题历史', '原文一'), ('m2', 'b', '话题历史', '原文二');
  `);
  const timers = [];
  t.mock.method(global, 'setTimeout', (fn, delay) => {
    if (delay === 0 || delay === 30000) timers.push({ fn, delay });
    return timers.length;
  });
  const requests = [];
  function respond(handler) {
    t.mock.method(require('../src/lib/ssrf-guard.ts'), 'safeFetch', async (_, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      const failure = handler?.(body);
      if (failure) return new Response('error', { status: failure });
      return Response.json({ data: body.input.map(() => ({ embedding: Array(body.dimensions || 2).fill(1) })) });
    });
  }
  const save = next => {
    db.prepare("UPDATE settings SET value = ? WHERE key = 'memory_engine'").run(JSON.stringify(next));
    return backfillMemoryIndexAfterSettingsChange(db, engine, next);
  };
  return { db, timers, requests, respond, save };
}

test('重新开启索引时即使所有任务已在队列中，仍会唤醒并处理', async t => {
  const { db, timers, respond, save } = indexFixture(t, { ...RUNNABLE, index_enabled: false });
  respond();
  const blocked = runMemoryIndexCommand(db, 'rebuild');
  assert.equal(blocked.queued, 2);
  assert.equal(blocked.processing_blocked_reason, 'memory_index_disabled');
  assert.equal(timers.length, 0);
  assert.deepEqual(save(RUNNABLE), { queued: 0, processing_started: true, reason: 'index_enabled' });
  await timers.shift().fn();
  assert.equal(readMemoryIndexStatus(db).ready, 2);
  assert.equal(loadReadyMemoryEmbeddings('a', { db, model: RUNNABLE.embedding_model }).length, 1);
  assert.equal(loadReadyMemoryEmbeddings('a', { db, model: '   ' }).length, 0);
  assert.equal(loadReadyMemoryEmbeddings('a', { db }).length, 1);
  assert.equal(timers.length, 0);
});

for (const code of [200, 400]) {
  test(`向量请求返回 ${code} 前切换目标，旧任务立即交给新模型处理`, async t => {
    const { db, timers, requests, respond, save } = indexFixture(t);
    respond(body => {
      if (body.model === 'embed-model') {
        save({ ...RUNNABLE, embedding_model: 'next', embedding_dimension: 2 });
        return code === 200 ? null : code;
      }
    });
    runMemoryIndexCommand(db, 'rebuild');
    await timers.shift().fn();
    assert.deepEqual(requests.map(r => r.model), ['embed-model', 'next']);
    const status = readMemoryIndexStatus(db);
    assert.equal(status.ready, 2);
    assert.equal(status.other_target_ready, 0);
    assert.equal(status.failed, 0);
    assert.equal(timers.length, 0);
  });
}

for (const command of ['stop_current', 'clear_index']) {
  test(`${command} 只影响指定角色，同批其他角色的临时失败仍会重试`, async t => {
    const { db, timers, respond } = indexFixture(t);
    respond(() => {
      runMemoryIndexCommand(db, command, 'a');
      return 429;
    });
    runMemoryIndexCommand(db, 'rebuild');
    await timers.shift().fn();
    assert.equal(readMemoryIndexStatus(db, 'a').pending, 0);
    assert.equal(readMemoryIndexStatus(db, 'b').pending, 1);
    assert.deepEqual(timers.map(timer => timer.delay), [30000]);
  });
}

test('入队后归档的记忆不会外发，批量和单条处理均保留同批活跃记忆', async t => {
  const { db } = indexFixture(t, { ...RUNNABLE, index_enabled: false });
  for (const mode of ['embedBatch', 'embed']) {
    db.exec("UPDATE memories SET status = 'active'");
    runMemoryIndexCommand(db, 'rebuild');
    db.exec("UPDATE memories SET status = 'archived' WHERE id = 'm1'");
    const sent = [];
    const result = await processMemoryEmbeddingTasks({ model: 'test' }, {
      db,
      [mode]: async input => {
        if (Array.isArray(input)) {
          sent.push(...input);
          return input.map(() => [1, 0]);
        }
        sent.push(input);
        return [1, 0];
      },
    });
    assert.deepEqual(result, { processed: 2, failed: 0 });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /原文二/);
  }
});

test('全局重建失败时回滚整批，普通写入则保留可正常入队的任务', t => {
  const { db, timers } = indexFixture(t);
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON memory_embedding_tasks
    WHEN NEW.memory_id = 'm2' BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
  assert.throws(() => runMemoryIndexCommand(db, 'rebuild'), /test failure/);
  assert.equal(readMemoryIndexStatus(db).pending, 0);
  assert.equal(timers.length, 0);
  t.mock.method(console, 'error', () => {});
  const result = scheduleMemoryIndex(db, [
    { characterId: 'b', memoryId: 'm2', reason: 'created' },
    { characterId: 'a', memoryId: 'm1', reason: 'created' },
  ]);
  assert.deepEqual(result, { queued: 1, processing_started: true });
  assert.equal(timers.length, 1);
});

for (const command of ['stop_current', 'clear_index']) {
  test(`${command} 后立即重建无需等待旧请求，旧结果不能覆盖新向量`, async t => {
    const { db, timers } = indexFixture(t, { ...RUNNABLE, embedding_dimension: 2 });
    let finishOld;
    const stale = new Promise(resolve => { finishOld = resolve; });
    let calls = 0;
    t.mock.method(require('../src/lib/ssrf-guard.ts'), 'safeFetch', async () => {
      if (++calls === 1) return stale;
      return Response.json({ data: [{ embedding: [0, 1] }] });
    });
    runMemoryIndexCommand(db, 'rebuild', 'a');
    const first = timers.shift().fn();
    assert.equal(readMemoryIndexStatus(db, 'a').processing, 1);
    runMemoryIndexCommand(db, command, 'a');
    runMemoryIndexCommand(db, 'rebuild', 'a');
    assert.equal(timers.length, 1);
    await timers.shift().fn();
    assert.equal(readMemoryIndexStatus(db, 'a').ready, 1);
    finishOld(Response.json({ data: [{ embedding: [1, 0] }] }));
    await first;
    const [row] = loadReadyMemoryEmbeddings('a', { db });
    assert.equal(row.embedding_blob.readFloatLE(4), 1);
    assert.equal(timers.length, 0);
  });
}

test('已收到响应头时，向量请求仍能在读取正文期间超时', async t => {
  let expire;
  t.mock.method(global, 'setTimeout', fn => { expire = fn; return 1; });
  t.mock.method(global, 'clearTimeout', () => { expire = null; });
  t.mock.method(require('../src/lib/ssrf-guard.ts'), 'safeFetch', async (_, { signal }) => ({
    ok: true,
    async json() {
      await Promise.resolve();
      if (!expire) throw new Error('timeout cleared before body');
      expire();
      if (signal.aborted) throw new Error('aborted');
    },
  }));
  const { embedText } = require('../src/lib/memory-embeddings.ts');
  await assert.rejects(embedText('测试', { api_base: RUNNABLE.embedding_api_base, model: 'test', timeout_ms: 42 }),
    /embedding request timed out after 42ms/);
});

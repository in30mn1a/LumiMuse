const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();
const { __migrateForTests, __setDbForTests, __resetDbForTests } = require('../src/lib/db.ts');
const { POST } = require('../src/app/api/chat/route.ts');

function setup(t, streaming = false) {
  const db = new Database(':memory:');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(__resetDbForTests);
  db.exec(`
    INSERT INTO characters (id, name, active_preset_id, created_at, updated_at)
      VALUES ('char', '澪', '__none__', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
      VALUES ('conv', 'char', '测试', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
  `);
  const settings = {
    api_base: 'https://upstream.test/v1', api_key: 'k', model: 'm', streaming,
    memory_inject: false, memory_trigger_interval_enabled: true, memory_interval: 1,
  };
  const set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(settings)) set.run(key, JSON.stringify(value));
  const reply = () => Response.json({ choices: [{ message: { role: 'assistant', content: '你好。' } }] });
  const upstream = t.mock.method(require('../src/lib/ssrf-guard.ts'), 'safeFetch', reply);
  const enqueue = t.mock.method(require('../src/lib/memory-queue.ts'), 'enqueueExtraction', () => {});
  return { db, enqueue, upstream, reply };
}

async function chat(body = { content: '在吗？' }) {
  const response = await POST(new Request('http://localhost/api/chat', {
    method: 'POST',
    body: JSON.stringify({ conversation_id: 'conv', ...body }),
  }));
  return [...(await response.text()).matchAll(/^event: (.+)$/gm)].map(match => match[1]);
}

test('chat publishes done before memory and extracts the saved turn on reply and regeneration', async t => {
  const { db, enqueue } = setup(t);
  assert.deepEqual(await chat(), ['done', 'memory']);
  const ids = db.prepare('SELECT id FROM messages ORDER BY seq').pluck().all();
  assert.equal(ids.length, 2);
  assert.deepEqual(await chat({ content: '', regenerate_assistant_id: ids[1] }), ['done', 'memory']);
  assert.equal(enqueue.mock.callCount(), 2);
  for (const { arguments: [characterId, conversationId, messages] } of enqueue.mock.calls) {
    assert.deepEqual([characterId, conversationId], ['char', 'conv']);
    assert.deepEqual(messages.map(message => message.id), ids);
  }
});

test('chat respects ignore_memory changed while the reply was in flight', async t => {
  const { db, enqueue, upstream, reply } = setup(t);
  upstream.mock.mockImplementation(() => {
    db.exec('UPDATE conversations SET ignore_memory = 1');
    return reply();
  });
  assert.deepEqual(await chat(), ['done']);
  assert.equal(enqueue.mock.callCount(), 0);
});

test('saving a partial reply after a stream error does not trigger extraction', async t => {
  const { db, enqueue, upstream } = setup(t, true);
  upstream.mock.mockImplementation(() => new Response(
    'data: {"choices":[{"delta":{"content":"未完成"}}]}\n\ndata: {"error":{"message":"stream failed"}}\n\n',
  ));
  t.mock.method(console, 'error', () => {});
  assert.deepEqual(await chat(), ['chunk', 'error']);
  assert.equal(db.prepare("SELECT content FROM messages WHERE role = 'assistant'").pluck().get(), '未完成');
  assert.equal(enqueue.mock.callCount(), 0);
});

test('queue failure after a saved reply does not emit an error or extraction event', async t => {
  const { enqueue } = setup(t);
  enqueue.mock.mockImplementation(() => { throw new Error('queue unavailable'); });
  t.mock.method(console, 'error', () => {});
  assert.deepEqual(await chat(), ['done']);
  assert.equal(enqueue.mock.callCount(), 1);
});

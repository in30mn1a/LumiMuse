const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');
const { NextRequest } = require('next/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const dbModule = require('../src/lib/db.ts');
const routeAuth = require('../src/lib/route-auth.ts');
const workerModule = require('../src/lib/memory-index/worker.ts');
const { exportBackup, exportBackupStream } = require('../src/lib/character-portability/export.ts');
const { importBackup } = require('../src/lib/character-portability/import.ts');
const {
  parseBackupJsonChunks,
  parseBackupJsonText,
  parseJsonStreamWithLimit,
} = require('../src/lib/character-portability/streaming-json.ts');
const {
  crc32,
  createFallbackCardPng,
  embedPngCharacterCard,
  encodePngChunk,
  extractPngCharacterCard,
  parsePngChunks,
} = require('../src/lib/character-portability/png-card.ts');
const { GET: exportGet, POST: exportPost } = require('../src/app/api/export/route.ts');

function createDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  dbModule.__migrateForTests(db);
  return db;
}

const ALL_PARTS = {
  includeCharacter: true,
  includeMemories: true,
  includeConversations: true,
  includeProfiles: true,
  includeEmbeddings: true,
};

function countAllTables(db) {
  const tables = [
    'characters',
    'conversations',
    'messages',
    'memories',
    'character_works',
    'character_memory_profiles',
    'character_memory_profile_versions',
    'memory_embeddings',
    'memory_embedding_tasks',
    'character_memory_configs',
    'character_model_preset_bindings',
    'prompt_presets',
    'prompt_preset_entries',
  ];
  return Object.fromEntries(
    tables.map(table => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]),
  );
}

test('exportBackupStream and GET /api/export produce JSON identical in structure to exportBackup', async t => {
  const db = createDb(t);
  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(routeAuth, 'requireAuth', async () => null);

  db.exec(`
    INSERT INTO prompt_presets (id, name, description) VALUES ('p1', 'Preset 1', 'desc');
    INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, sort_order)
      VALUES ('pe1', 'p1', 'Entry 1', 'system', 'Hello preset', 1);
    INSERT INTO characters (id, name, active_preset_id, sort_order)
      VALUES ('c1', 'Alpha', 'p1', 0), ('c2', 'Beta', NULL, 1);
    INSERT INTO character_memory_configs (character_id, enabled, updated_at)
      VALUES ('c1', 1, '2026-01-01T00:00:00.000Z');
    INSERT INTO character_model_preset_bindings (character_id, model, preset_id, sort_order, created_at, updated_at)
      VALUES ('c1', 'gpt-4o', 'p1', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO conversations (id, character_id, title, parent_id, parent_seq_end)
      VALUES ('conv1', 'c1', 'Root', NULL, NULL), ('conv2', 'c1', 'Branch', 'conv1', 1);
    INSERT INTO messages (id, conversation_id, role, content, seq, created_at)
      VALUES ('m1', 'conv1', 'user', 'Hi', 1, '2026-01-01T00:00:01.000Z'),
             ('m2', 'conv1', 'assistant', 'Hello', 2, '2026-01-01T00:00:02.000Z'),
             ('m3', 'conv2', 'assistant', 'Branched reply', 2, '2026-01-01T00:00:03.000Z');
    INSERT INTO memories (id, character_id, content, category, tags, source_msg_ids)
      VALUES ('mem1', 'c1', 'Likes coffee', '话题历史', '["drink"]', '["m1"]');
    INSERT INTO memory_embeddings (memory_id, character_id, provider, model, dimension, embedding_blob, embedding_text_hash, status, created_at, updated_at)
      VALUES ('mem1', 'c1', 'openai', 'text-embedding-3-small', 4, X'01020304', 'hash1', 'ready', '2026-01-01', '2026-01-01');
    INSERT INTO character_works (id, character_id, work_type, title, status, first_seen_at, created_at, updated_at)
      VALUES ('w1', 'c1', 'movie', 'Arrival', 'watched', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO character_memory_profiles (character_id, profile_name, open_threads, source_msg_ids)
      VALUES ('c1', 'Alpha Profile', '["thread1"]', '["m1"]');
    INSERT INTO character_memory_profile_versions (character_id, version_number, snapshot_json, reason, source_msg_ids)
      VALUES ('c1', 1, '{"character_id":"c1"}', 'init', '["m1"]');
  `);

  for (const [label, scope, url] of [
    ['all', 'all', 'http://localhost/api/export?type=all&include_embeddings=1'],
    ['single', { id: 'c1' }, 'http://localhost/api/export?type=character&id=c1&include_embeddings=1'],
  ]) {
    const syncPayload = JSON.parse(JSON.stringify(exportBackup(db, scope, ALL_PARTS)));
    const res = await exportGet({ nextUrl: new URL(url) });
    assert.equal(res.status, 200, label);
    const streamedText = await res.text();
    const streamedPayload = JSON.parse(streamedText);

    assert.deepEqual(Object.keys(streamedPayload), Object.keys(syncPayload), `${label} key order must match`);
    streamedPayload.exported_at = syncPayload.exported_at;
    assert.deepEqual(streamedPayload, syncPayload, `${label} streamed payload must equal sync exportBackup`);
  }

  assert.equal(exportBackupStream(db, { id: 'nonexistent' }, ALL_PARTS), null);
});

test('incremental JSON stream parser handles chunk boundaries, BOM, non-object JSON, and strict syntax errors', async () => {
  const sample = {
    version: 4,
    characters: [{ id: 'c1', name: '测试角色🌙', note: 'quote " and slash \\\\ end' }],
    conversations: [{
      id: 'conv1',
      character_id: 'c1',
      messages: [
        { id: 'm1', role: 'user', content: 'hello [world] {braces}' },
        { id: 'm2', role: 'assistant', content: 'line1\nline2' },
      ],
    }],
    memories: [{ id: 'mem1', content: 'fact', tags: ['a', 'b'] }],
    memory_embeddings: [{ memory_id: 'mem1', embedding_blob: { type: 'Buffer', data: [1, 2, 3, 255] } }],
  };

  // Feed 3-character slices with leading BOM
  const raw = '\uFEFF' + JSON.stringify(sample);
  async function* smallSlices() {
    for (let i = 0; i < raw.length; i += 3) {
      yield raw.slice(i, i + 3);
    }
  }
  assert.deepEqual(await parseBackupJsonChunks(smallSlices()), sample);
  assert.deepEqual(await parseBackupJsonText(raw), sample);

  // Valid non-object JSON values pass through unchanged
  for (const scalar of ['null', '[]', '"str"', '123', 'true', '[{"a":1}]']) {
    assert.deepEqual(await parseBackupJsonText(scalar), JSON.parse(scalar));
  }

  // Invalid JSON syntax must throw
  for (const bad of ['', '{"a":1,}', '{"a":[1,]}', '{"a":1} trailing', '{"a":', '[1, 2', '{"a": undefined}']) {
    await assert.rejects(() => parseBackupJsonText(bad), SyntaxError, `should reject: ${bad}`);
  }

  // Byte limit & Content-Length truncation enforcement via ReadableStream
  const payloadBytes = Buffer.from(JSON.stringify({ version: 4, memories: [{ id: '1', content: 'x'.repeat(200) }] }));
  const makeReq = (bytes, headers = {}) => new NextRequest('http://localhost/api/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 17) {
          controller.enqueue(bytes.subarray(i, i + 17));
        }
        controller.close();
      },
    }),
    duplex: 'half',
  });

  const okRes = await parseJsonStreamWithLimit(makeReq(payloadBytes), payloadBytes.length);
  assert.equal(okRes.ok, true);

  const tooLargeRes = await parseJsonStreamWithLimit(makeReq(payloadBytes), 50);
  assert.deepEqual(tooLargeRes, { ok: false, reason: 'too_large' });

  const truncatedRes = await parseJsonStreamWithLimit(
    makeReq(payloadBytes.subarray(0, 40), { 'content-length': String(payloadBytes.length) }),
    1024 * 1024,
  );
  assert.deepEqual(truncatedRes, { ok: false, reason: 'too_large' });
});

test('chunked importBackup rolls back all committed batches on mid-import failure and defers memory index wake', async t => {
  const db = createDb(t);
  let wakeCalls = 0;
  t.mock.method(workerModule, 'resolveMemoryIndexTarget', () => ({
    provider: 'openai-compatible',
    model: 'embed-test',
    dimension: 4,
  }));
  t.mock.method(workerModule, 'triggerMemoryIndexProcessing', () => {
    wakeCalls++;
    return true;
  });

  const makePayload = () => ({
    version: 4,
    prompt_presets: [{ id: 'p1', name: 'P1' }],
    prompt_preset_entries: [{ id: 'pe1', preset_id: 'p1', name: 'E1', role: 'system', content: 'hi' }],
    characters: [{ id: 'c1', name: 'RollbackChar', active_preset_id: 'p1' }],
    conversations: [{
      id: 'conv1',
      character_id: 'c1',
      title: 'T1',
      messages: [
        { id: 'm1', role: 'user', content: 'u1' },
        { id: 'm2', role: 'assistant', content: 'a1' },
        { id: 'm3', role: 'user', content: 'u2' },
      ],
    }],
    memories: [
      { id: 'mem1', character_id: 'c1', content: 'M1', status: 'active', source_msg_ids: ['m1'] },
      { id: 'mem2', character_id: 'c1', content: 'M2', status: 'active', source_msg_ids: ['m2'] },
      { id: 'mem3', character_id: 'c1', content: 'M3', status: 'active', source_msg_ids: ['m3'] },
    ],
    works: [
      { character_id: 'c1', work_type: 'movie', title: 'W1', status: 'watched' },
      { character_id: 'c1', work_type: 'movie', title: 'W2', status: 'watched' },
    ],
    memory_profiles: [{ character_id: 'c1', profile_name: 'Prof1', open_threads: ['t1'] }],
    memory_profile_versions: [{ character_id: 'c1', version_number: 1, snapshot_json: '{"character_id":"c1"}' }],
    memory_embeddings: [
      { memory_id: 'mem1', character_id: 'c1', provider: 'openai', model: 'm', dimension: 4, embedding_blob: { type: 'Buffer', data: [1, 2, 3, 4] } },
      { memory_id: 'mem2', character_id: 'c1', provider: 'openai', model: 'm', dimension: 4, embedding_blob: { type: 'Buffer', data: [5, 6, 7, 8] } },
    ],
    character_memory_configs: [{ character_id: 'c1', enabled: 1 }],
    character_model_preset_bindings: [{ character_id: 'c1', model: 'gpt-4o', preset_id: 'p1', sort_order: 0 }],
  });

  const beforeFresh = countAllTables(db);

  // 1) Simulate failure mid-way after memories + embeddings batch 0 have already committed
  await assert.rejects(
    () => importBackup(() => db, makePayload(), ALL_PARTS, '', {
      batchSize: 1,
      embeddingBatchSize: 1,
      onBatchCommit(stage, batchIndex) {
        if (stage === 'embeddings' && batchIndex === 0) {
          throw new Error('simulated mid-import crash');
        }
      },
    }),
    /simulated mid-import crash/,
  );

  assert.deepEqual(countAllTables(db), beforeFresh, 'fresh import failure must leave zero orphaned rows');
  assert.equal(wakeCalls, 0, 'triggerMemoryIndexProcessing must NOT run when import rolls back');

  // 2) Overlay import onto an existing character restores overwritten profile/config/bindings on failure
  db.exec(`
    INSERT INTO prompt_presets (id, name) VALUES ('orig-preset', 'OrigPreset');
    INSERT INTO characters (id, name) VALUES ('existing', 'ExistingChar');
    INSERT INTO character_memory_profiles (character_id, profile_name, relationship_state)
      VALUES ('existing', 'OriginalProfile', 'warm');
    INSERT INTO character_memory_configs (character_id, enabled, updated_at)
      VALUES ('existing', 1, '2026-01-01');
    INSERT INTO character_model_preset_bindings (character_id, model, preset_id, sort_order, created_at, updated_at)
      VALUES ('existing', 'orig-model', 'orig-preset', 0, '2026-01-01', '2026-01-01');
  `);
  const beforeOverlay = countAllTables(db);

  await assert.rejects(
    () => importBackup(() => db, makePayload(), ALL_PARTS, 'existing', {
      batchSize: 1,
      embeddingBatchSize: 1,
      onBatchCommit(stage) {
        if (stage === 'model_preset_bindings') {
          throw new Error('simulated overlay crash');
        }
      },
    }),
    /simulated overlay crash/,
  );

  assert.deepEqual(countAllTables(db), beforeOverlay, 'overlay import failure must leave row counts unchanged');
  assert.equal(
    db.prepare("SELECT profile_name FROM character_memory_profiles WHERE character_id = 'existing'").pluck().get(),
    'OriginalProfile',
  );
  assert.equal(
    db.prepare("SELECT model FROM character_model_preset_bindings WHERE character_id = 'existing'").pluck().get(),
    'orig-model',
  );
  assert.equal(wakeCalls, 0);

  // 3) Successful multi-batch import wakes memory index processing exactly once after final commit
  let wakeCallsDuringBatches = 0;
  const okResult = await importBackup(() => db, makePayload(), ALL_PARTS, '', {
    batchSize: 1,
    embeddingBatchSize: 1,
    onBatchCommit() {
      wakeCallsDuringBatches += wakeCalls;
    },
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.memoriesImported, 3);
  assert.equal(okResult.embeddingsImported, 2);
  assert.equal(wakeCallsDuringBatches, 0, 'must defer triggerMemoryIndexProcessing until after final batch commits');
  assert.equal(wakeCalls, 1, 'must trigger memory index processing once after final batch commits');
});

test('crc32 uses native zlib.crc32 and POST /api/export?format=st_png validates carrier PNG in a single pass', async t => {
  // IEEE 802.3 standard check value for "123456789"
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);

  const db = createDb(t);
  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(routeAuth, 'requireAuth', async () => null);
  db.prepare("INSERT INTO characters (id, name, greeting) VALUES ('png-c1', 'CarrierChar', 'Hello')").run();

  // Build a valid carrier PNG with a distinctive large IDAT chunk so we can verify CRC is computed once
  const baseChunks = parsePngChunks(createFallbackCardPng());
  const ihdr = baseChunks.find(c => c.type === 'IHDR');
  const iend = baseChunks.find(c => c.type === 'IEND');
  const bigIdatData = zlib.deflateSync(Buffer.alloc(64 * 1024, 0x42));
  const carrierPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    encodePngChunk('IHDR', ihdr.data),
    encodePngChunk('IDAT', bigIdatData),
    encodePngChunk('IEND', iend.data),
  ]);

  let idatCrcCalls = 0;
  const origCrc32 = zlib.crc32;
  t.mock.method(zlib, 'crc32', (input, ...rest) => {
    if (input.byteLength >= 4 && Buffer.from(input.subarray(0, 4)).toString('ascii') === 'IDAT') {
      idatCrcCalls++;
    }
    return origCrc32(input, ...rest);
  });

  const res = await exportPost(new NextRequest('http://localhost/api/export?type=character&id=png-c1&format=st_png', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ avatar_png_base64: carrierPng.toString('base64') }),
    duplex: 'half',
  }));
  assert.equal(res.status, 200);
  assert.equal(idatCrcCalls, 1, `expected single CRC-32 pass over IDAT chunk, got ${idatCrcCalls}`);

  const outPng = Buffer.from(await res.arrayBuffer());
  const card = await extractPngCharacterCard(outPng);
  assert.equal(card.data.name, 'CarrierChar');

  // Direct embedPngCharacterCard without pre-parsed chunks also computes CRC once for IDAT (during parse, not re-encode)
  idatCrcCalls = 0;
  const embedded = embedPngCharacterCard(carrierPng, { chara: card, ccv3: card });
  assert.equal(idatCrcCalls, 1);
  assert.equal((await extractPngCharacterCard(embedded)).data.name, 'CarrierChar');
});

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const {
  isDeleteImageTarget,
  parseDeleteImageTargets,
  deleteGeneratedImages,
} = require('../src/lib/generated-image-deletion.ts');

function createTestDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      avatar_url TEXT DEFAULT ''
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      title TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT '2026-03-01T00:00:00.000Z',
      seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_messages_generated_images
      ON messages(conversation_id, role, created_at DESC, seq DESC)
      WHERE role = 'assistant' AND metadata LIKE '%"generatedImages"%';
  `);
  return db;
}

function seedMessages(db) {
  db.prepare('INSERT INTO characters (id, name) VALUES (?, ?), (?, ?)').run('char-a', 'Alice', 'char-b', 'Bob');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?), (?, ?, ?)')
    .run('conv-a', 'char-a', 'Chat A', 'conv-b', 'char-b', 'Chat B');

  const insertMsg = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, metadata, seq)
    VALUES (?, ?, ?, ?, ?)
  `);

  insertMsg.run(
    'msg-a1',
    'conv-a',
    'assistant',
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-a1',
          url: '/api/files/generated/shared.png',
          prompt: 'shared',
          activeVersion: 0,
          versions: [
            { id: 'v-a1', url: '/api/files/generated/shared.png', prompt: 'shared' },
            { id: 'v-a2', url: '/api/files/generated/only-a.png', prompt: 'only-a' },
          ],
        },
      ],
    }),
    1,
  );

  insertMsg.run(
    'msg-b1',
    'conv-b',
    'assistant',
    JSON.stringify({
      inlineImagePrompt: 'cached prompt',
      generatedImages: [
        {
          id: 'img-b1',
          url: '/api/files/generated/shared.png',
          prompt: 'shared-b',
          versions: [
            { id: 'v-b1', url: '/api/files/generated/shared.png', prompt: 'shared-b' },
          ],
        },
      ],
    }),
    1,
  );

  insertMsg.run(
    'msg-user',
    'conv-a',
    'user',
    JSON.stringify({
      generatedImages: [
        { id: 'img-u', url: '/api/files/generated/shared.png', prompt: 'user-msg' },
      ],
    }),
    2,
  );
}

function getMetadata(db, messageId) {
  return JSON.parse(db.prepare('SELECT metadata FROM messages WHERE id = ?').get(messageId).metadata);
}

test('isDeleteImageTarget and parseDeleteImageTargets filter non-object entries', () => {
  assert.equal(isDeleteImageTarget({ url: '/api/files/generated/a.png' }), true);
  assert.equal(isDeleteImageTarget({}), true);
  assert.equal(isDeleteImageTarget(null), false);
  assert.equal(isDeleteImageTarget(undefined), false);
  assert.equal(isDeleteImageTarget([]), false);
  assert.equal(isDeleteImageTarget('url'), false);
  assert.equal(isDeleteImageTarget(42), false);

  assert.deepEqual(parseDeleteImageTargets(null), []);
  assert.deepEqual(parseDeleteImageTargets('not-an-array'), []);
  assert.deepEqual(
    parseDeleteImageTargets([
      null,
      'bad',
      123,
      ['nested'],
      { url: '/api/files/generated/a.png' },
      { messageId: 'm1', imageId: 'i1', versionId: 'v1' },
    ]),
    [
      { url: '/api/files/generated/a.png' },
      { messageId: 'm1', imageId: 'i1', versionId: 'v1' },
    ],
  );
});

test('deleteGeneratedImages removes matching URLs across all characters in global mode', async t => {
  const db = createTestDb(t);
  seedMessages(db);

  const cleanedCandidates = [];
  const result = await deleteGeneratedImages(
    db,
    [{ url: '/api/files/generated/shared.png' }],
    {
      deleteUnreferencedLocalAssets: async (_db, candidates) => {
        const urls = [...candidates];
        cleanedCandidates.push(...urls);
        return urls;
      },
    },
  );

  assert.equal(result.deletedCount, 2);
  assert.deepEqual(result.deletedUrls, ['/api/files/generated/shared.png']);
  assert.deepEqual(cleanedCandidates, ['/api/files/generated/shared.png']);

  assert.deepEqual(getMetadata(db, 'msg-a1').generatedImages[0].versions.map(v => v.id), ['v-a2']);
  assert.deepEqual(getMetadata(db, 'msg-b1'), {});
  // User-role message must remain untouched
  assert.equal(getMetadata(db, 'msg-user').generatedImages.length, 1);
});

test('deleteGeneratedImages scopes URL-based deletion to characterId when provided', async t => {
  const db = createTestDb(t);
  seedMessages(db);

  const result = await deleteGeneratedImages(
    db,
    [{ url: '/api/files/generated/shared.png' }],
    {
      characterId: 'char-a',
      deleteUnreferencedLocalAssets: async (_db, candidates) => [...candidates],
    },
  );

  assert.equal(result.deletedCount, 1);
  assert.deepEqual(result.deletedUrls, ['/api/files/generated/shared.png']);

  assert.deepEqual(getMetadata(db, 'msg-a1').generatedImages[0].versions.map(v => v.id), ['v-a2']);
  // Character B's message must remain untouched
  assert.equal(getMetadata(db, 'msg-b1').generatedImages[0].url, '/api/files/generated/shared.png');
  assert.equal(getMetadata(db, 'msg-b1').inlineImagePrompt, 'cached prompt');
});

test('deleteGeneratedImages supports global and character-scoped message-grouped deletion', async t => {
  const db = createTestDb(t);
  seedMessages(db);

  // Character-scoped message-grouped deletion ignores char-b targets and incomplete targets
  const scopedResult = await deleteGeneratedImages(
    db,
    [
      { url: '' }, // empty URL ignored -> stays in message-grouped branch
      { messageId: 'msg-a1', imageId: 'img-a1' }, // missing versionId -> skipped
      { messageId: 'msg-b1', imageId: 'img-b1', versionId: 'v-b1' }, // wrong character -> skipped
      { messageId: 'msg-a1', imageId: 'img-a1', versionId: 'v-a2' },
    ],
    {
      characterId: 'char-a',
      deleteUnreferencedLocalAssets: async (_db, candidates) => [...candidates],
    },
  );

  assert.equal(scopedResult.deletedCount, 1);
  assert.deepEqual(scopedResult.deletedUrls, ['/api/files/generated/only-a.png']);
  assert.deepEqual(getMetadata(db, 'msg-a1').generatedImages[0].versions.map(v => v.id), ['v-a1']);
  assert.equal(getMetadata(db, 'msg-b1').generatedImages.length, 1);

  // Global message-grouped deletion can remove across characters
  const globalResult = await deleteGeneratedImages(
    db,
    [
      { messageId: 'msg-b1', imageId: 'img-b1', versionId: 'v-b1' },
      { messageId: 'msg-user', imageId: 'img-u', versionId: 'img-u' }, // user role -> skipped
    ],
    {
      deleteUnreferencedLocalAssets: async (_db, candidates) => [...candidates],
    },
  );

  assert.equal(globalResult.deletedCount, 1);
  assert.deepEqual(globalResult.deletedUrls, ['/api/files/generated/shared.png']);
  assert.deepEqual(getMetadata(db, 'msg-b1'), {});
  assert.equal(getMetadata(db, 'msg-user').generatedImages.length, 1);
});

test('deleteGeneratedImages handles mixed URL + message targets by taking the URL branch', async t => {
  const db = createTestDb(t);
  seedMessages(db);

  const result = await deleteGeneratedImages(
    db,
    [
      { url: '/api/files/generated/only-a.png' },
      { messageId: 'msg-b1', imageId: 'img-b1', versionId: 'v-b1' },
    ],
    {
      deleteUnreferencedLocalAssets: async (_db, candidates) => [...candidates],
    },
  );

  assert.equal(result.deletedCount, 1);
  assert.deepEqual(result.deletedUrls, ['/api/files/generated/only-a.png']);
  assert.deepEqual(getMetadata(db, 'msg-a1').generatedImages[0].versions.map(v => v.id), ['v-a1']);
  // Message-only target is not executed when targetUrls is non-empty
  assert.equal(getMetadata(db, 'msg-b1').generatedImages.length, 1);
});

test('deleteGeneratedImages handles no-op targets cleanly', async t => {
  const db = createTestDb(t);
  seedMessages(db);

  const noOpUrl = await deleteGeneratedImages(
    db,
    [{ url: '/api/files/generated/does-not-exist.png' }],
    { deleteUnreferencedLocalAssets: async (_db, candidates) => [...candidates] },
  );
  assert.deepEqual(noOpUrl, { deletedCount: 0, deletedUrls: [] });

  const noOpMsg = await deleteGeneratedImages(
    db,
    [
      { messageId: 'missing-msg', imageId: 'img-a1', versionId: 'v-a1' },
      { messageId: 'msg-a1', imageId: 'img-a1', versionId: 'missing-ver' },
    ],
    { deleteUnreferencedLocalAssets: async (_db, candidates) => [...candidates] },
  );
  assert.deepEqual(noOpMsg, { deletedCount: 0, deletedUrls: [] });

  const emptyItems = await deleteGeneratedImages(
    db,
    [],
    { deleteUnreferencedLocalAssets: async (_db, candidates) => [...candidates] },
  );
  assert.deepEqual(emptyItems, { deletedCount: 0, deletedUrls: [] });
});

test('deleteGeneratedImages URL queries use idx_generated_image_index_url in both global and character-scoped modes', async t => {
  const db = createTestDb(t);
  const prepared = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = sql => {
    prepared.push(sql);
    return originalPrepare(sql);
  };

  await deleteGeneratedImages(db, [{ url: '/api/files/generated/none.png' }], {
    deleteUnreferencedLocalAssets: async () => [],
  });
  await deleteGeneratedImages(db, [{ url: '/api/files/generated/none.png' }], {
    characterId: 'char-a',
    deleteUnreferencedLocalAssets: async () => [],
  });

  const likeQueries = prepared.filter(sql => sql.includes('LIKE') && sql.includes('generatedImages'));
  assert.equal(likeQueries.length, 0, 'deleteGeneratedImages must not scan messages with LIKE generatedImages');

  const indexQueries = prepared.filter(sql => sql.includes('FROM generated_image_index'));
  assert.equal(indexQueries.length, 2);
  for (const sql of indexQueries) {
    const bindCount = (sql.match(/\?/g) ?? []).length;
    const plan = originalPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(bindCount).fill('char-a'));
    assert.ok(
      plan.some(row => String(row.detail).includes('idx_generated_image_index_url')),
      `expected EXPLAIN QUERY PLAN to use idx_generated_image_index_url, got: ${JSON.stringify(plan)} for SQL: ${sql}`,
    );
  }
});

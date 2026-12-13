const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { maintenanceFixture } = require('./helpers/maintenance-fixture.cjs');
const { previewMaintenance, cleanMaintenance, deleteUnreferencedLocalAssets } = require('../src/lib/local-asset-store.ts');

test('maintenance preview finds orphans and cleanup preserves avatar/content/metadata references', async t => {
  const { db, publicRoot, nowMs, exists } = maintenanceFixture(t, [
    ['avatars', 'avatar-live.png'],
    ['avatars', 'avatar-orphan.png'],
    ['attachments', 'abc123.png'],
    ['attachments', 'metadata-live.png'],
    ['attachments', 'attachment-orphan.png'],
    ['generated', 'generated-live.png'],
    ['generated', 'generated-orphan.png'],
    ['generated', 'character-live/nested-live.png'],
    ['generated', 'character-live/nested-orphan.png'],
  ]);
  db.exec('CREATE TABLE messages_fts (id TEXT PRIMARY KEY)');

  db.prepare('INSERT INTO characters (id, avatar_url) VALUES (?, ?)')
    .run('character-live', '/avatars/avatar-live.png');
  db.prepare('INSERT INTO conversations (id, character_id) VALUES (?, ?)')
    .run('conversation-live', 'character-live');
  db.prepare('INSERT INTO conversations (id, character_id) VALUES (?, ?)')
    .run('conversation-orphan', 'character-missing');

  db.prepare('INSERT INTO messages (id, conversation_id, content, metadata) VALUES (?, ?, ?, ?)').run(
    'message-live',
    'conversation-live',
    'content image: /api/files/attachments/abc123.png',
    JSON.stringify({
      attachments: [{ url: '/api/files/attachments/metadata-live.png' }],
      generatedImages: [
        { data: '/generated/generated-live.png' },
        { url: '/api/files/generated/character-live/nested-live.png' },
      ],
    }),
  );
  db.prepare('INSERT INTO messages (id, conversation_id, content, metadata) VALUES (?, ?, ?, ?)')
    .run('message-orphan-conversation', 'conversation-orphan', '', '{}');
  db.prepare('INSERT INTO messages (id, conversation_id, content, metadata) VALUES (?, ?, ?, ?)')
    .run('message-orphan', 'conversation-missing', '', '{}');

  db.prepare('INSERT INTO memories (id, character_id) VALUES (?, ?)')
    .run('memory-live', 'character-live');
  db.prepare('INSERT INTO memories (id, character_id) VALUES (?, ?)')
    .run('memory-orphan', 'character-missing');

  db.prepare('INSERT INTO memory_tasks (id, conversation_id) VALUES (?, ?)')
    .run(1, 'conversation-live');
  db.prepare('INSERT INTO memory_tasks (id, conversation_id) VALUES (?, ?)')
    .run(2, 'conversation-orphan');
  db.prepare('INSERT INTO memory_tasks (id, conversation_id) VALUES (?, ?)')
    .run(3, 'conversation-missing');

  db.prepare('INSERT INTO messages_fts (id) VALUES (?)').run('message-live');
  db.prepare('INSERT INTO messages_fts (id) VALUES (?)').run('message-missing');

  t.mock.method(require('../src/lib/db.ts'), 'getDb', () => db);
  t.mock.method(require('../src/lib/route-auth.ts'), 'requireAuth', async () => null);
  const store = require('../src/lib/local-asset-store.ts');
  t.mock.method(store, 'previewMaintenance', conn => previewMaintenance(conn, publicRoot, nowMs));
  t.mock.method(store, 'cleanMaintenance', conn => cleanMaintenance(conn, publicRoot, nowMs));
  const route = require('../src/app/api/maintenance/route.ts');

  const previewResponse = await route.GET({});
  const preview = await previewResponse.json();

  assert.equal(previewResponse.status, 200);
  assert.deepEqual(
    {
      orphanMessages: preview.orphanMessages,
      orphanConversations: preview.orphanConversations,
      orphanMemories: preview.orphanMemories,
      orphanMemoryTasks: preview.orphanMemoryTasks,
      orphanFts: preview.orphanFts,
      total: preview.total,
    },
    {
      orphanMessages: 1,
      orphanConversations: 1,
      orphanMemories: 1,
      orphanMemoryTasks: 1,
      orphanFts: 1,
      total: 5,
    },
  );
  assert.deepEqual(preview.orphanFiles, {
    avatars: { total: 2, orphanCount: 1 },
    attachments: { total: 3, orphanCount: 1 },
    generated: { total: 4, orphanCount: 2 },
  });

  const cleanupResponse = await route.POST({});
  const cleanup = await cleanupResponse.json();

  assert.equal(cleanupResponse.status, 200);
  assert.equal(cleanup.dbDeleted, 5);
  assert.deepEqual(cleanup.fileResults, {
    avatars: { deleted: 1, errors: 0 },
    attachments: { deleted: 1, errors: 0 },
    generated: { deleted: 2, errors: 0 },
  });
  assert.deepEqual(cleanup.deletedUrls.sort(), [
    '/api/files/attachments/attachment-orphan.png',
    '/api/files/avatars/avatar-orphan.png',
    '/api/files/generated/character-live/nested-orphan.png',
    '/api/files/generated/generated-orphan.png',
    '/attachments/attachment-orphan.png',
    '/avatars/avatar-orphan.png',
    '/generated/character-live/nested-orphan.png',
    '/generated/generated-orphan.png',
  ].sort());
  assert.deepEqual(cleanup.after, {
    conversations: 1,
    messages: 1,
    memories: 1,
    memory_tasks: 1,
  });

  assert.deepEqual(db.prepare('SELECT id FROM conversations ORDER BY id').all(), [
    { id: 'conversation-live' },
  ]);
  assert.deepEqual(db.prepare('SELECT id FROM messages ORDER BY id').all(), [
    { id: 'message-live' },
  ]);
  assert.deepEqual(db.prepare('SELECT id FROM memories ORDER BY id').all(), [
    { id: 'memory-live' },
  ]);
  assert.deepEqual(db.prepare('SELECT id FROM memory_tasks ORDER BY id').all(), [
    { id: 1 },
  ]);
  assert.deepEqual(db.prepare('SELECT id FROM messages_fts ORDER BY id').all(), [
    { id: 'message-live' },
  ]);

  for (const [dirName, filename] of [
    ['avatars', 'avatar-live.png'],
    ['attachments', 'abc123.png'],
    ['attachments', 'metadata-live.png'],
    ['generated', 'generated-live.png'],
    ['generated', 'character-live/nested-live.png'],
  ]) {
    assert.equal(exists(dirName, filename), true);
  }
  for (const [dirName, filename] of [
    ['avatars', 'avatar-orphan.png'],
    ['attachments', 'attachment-orphan.png'],
    ['generated', 'generated-orphan.png'],
    ['generated', 'character-live/nested-orphan.png'],
  ]) {
    assert.equal(exists(dirName, filename), false);
  }
});

test('maintenance protects fresh files until the exact 24-hour boundary', async t => {
  const { db, publicRoot, nowMs, exists } = maintenanceFixture(t, [['attachments', 'orphan.png']]);

  const fresh = await previewMaintenance(db, publicRoot, nowMs - 1);
  assert.deepEqual(fresh.orphanFiles.attachments, { total: 1, orphanCount: 0 });
  const protectedResult = await cleanMaintenance(db, publicRoot, nowMs - 1);
  assert.deepEqual(protectedResult.fileResults.attachments, { deleted: 0, errors: 0 });
  assert.deepEqual(protectedResult.deletedUrls, []);
  assert.equal(exists('attachments', 'orphan.png'), true);

  const expired = await previewMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(expired.orphanFiles.attachments, { total: 1, orphanCount: 1 });
  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(cleanup.fileResults.attachments, { deleted: 1, errors: 0 });
  assert.equal(exists('attachments', 'orphan.png'), false);
});

test('maintenance rechecks references after removing orphan messages and protects Agent attachments', async t => {
  const { db, publicRoot, nowMs, exists } = maintenanceFixture(t, [
    ['attachments', 'orphan.png'],
    ['attachments', 'shared.png'],
  ]);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)').run(
    'message-orphan', 'missing', '/attachments/orphan.png /attachments/shared.png', '{}',
  );
  db.prepare('INSERT INTO agent_messages VALUES (?, ?)').run('session', JSON.stringify([
    { type: 'image', url: '/api/files/attachments/shared.png?cache=1' },
  ]));

  const preview = await previewMaintenance(db, publicRoot, nowMs);
  assert.equal(preview.orphanMessages, 1);
  assert.deepEqual(preview.orphanFiles.attachments, { total: 2, orphanCount: 0 });
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.equal(exists('attachments', 'orphan.png'), true);

  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.equal(cleanup.dbDeleted, 1);
  assert.deepEqual(cleanup.fileResults.attachments, { deleted: 1, errors: 0 });
  assert.deepEqual(cleanup.deletedUrls.sort(), ['/api/files/attachments/orphan.png', '/attachments/orphan.png']);
  assert.equal(exists('attachments', 'orphan.png'), false);
  assert.equal(exists('attachments', 'shared.png'), true);
});

test('maintenance skips directory links at the media root and inside generated images', async t => {
  const { db, publicRoot, nowMs, exists } = maintenanceFixture(t, [
    ['unmanaged', 'keep.png'],
    ['generated', 'orphan.png'],
  ]);
  const target = path.join(publicRoot, 'unmanaged');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, path.join(publicRoot, 'avatars'), type);
  fs.symlinkSync(target, path.join(publicRoot, 'generated', 'linked'), type);

  const preview = await previewMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(preview.orphanFiles.avatars, { total: 0, orphanCount: 0 });
  assert.deepEqual(preview.orphanFiles.generated, { total: 1, orphanCount: 1 });

  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(cleanup.fileResults.avatars, { deleted: 0, errors: 0 });
  assert.deepEqual(cleanup.fileResults.generated, { deleted: 1, errors: 0 });
  assert.equal(exists('unmanaged', 'keep.png'), true);
  assert.equal(exists('generated', 'orphan.png'), false);
});

for (const mode of ['maintenance', 'targeted']) {
  test(`${mode} deletion preserves files referenced during asynchronous file checks`, async t => {
    const { db, publicRoot, nowMs, exists } = maintenanceFixture(t, [
      ['generated', 'keep.png'],
      ['generated', 'remove.png'],
    ]);
    const pending = mode === 'maintenance'
      ? cleanMaintenance(db, publicRoot, nowMs)
      : deleteUnreferencedLocalAssets(db, ['/generated/keep.png', '/generated/remove.png'], publicRoot);

    // 首次扫描完成，文件操作仍在等待。另一个请求刚刚把生成图设为头像。
    db.prepare('INSERT INTO characters VALUES (?, ?)').run('live', '/api/files/generated/keep.png?size=large');
    const result = await pending;
    const urls = mode === 'maintenance' ? result.deletedUrls : result;
    assert.equal(exists('generated', 'keep.png'), true);
    assert.equal(exists('generated', 'remove.png'), false);
    assert.deepEqual(urls.sort(), ['/api/files/generated/remove.png', '/generated/remove.png']);
    if (mode === 'maintenance') assert.deepEqual(result.fileResults.generated, { deleted: 1, errors: 0 });
  });
}

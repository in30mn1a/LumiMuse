const test = require('node:test');
const assert = require('node:assert/strict');
const { maintenanceFixture } = require('./helpers/maintenance-fixture.cjs');
const { previewMaintenance, cleanMaintenance } = require('../src/lib/local-asset-store.ts');

test('maintenance cleanup preserves files referenced only by message history versions', async t => {
  const { db, publicRoot, nowMs, exists } = maintenanceFixture(t, [
    ['generated', 'character-live/versioned-keep.png'],
    ['attachments', 'versioned-keep.png'],
    ['attachments', 'legacy-keep.png'],
    ['generated', 'character-live/versioned-orphan.png'],
  ]);

  db.prepare('INSERT INTO characters (id, avatar_url) VALUES (?, ?)')
    .run('character-live', null);
  db.prepare('INSERT INTO conversations (id, character_id) VALUES (?, ?)')
    .run('conversation-live', 'character-live');

  db.prepare('INSERT INTO messages (id, conversation_id, content, metadata) VALUES (?, ?, ?, ?)').run(
    'message-live',
    'conversation-live',
    'active content: no local asset urls here',
    // 转义斜杠，确保仅靠搜索原始 JSON 文本找不到历史版本里的 URL。
    JSON.stringify({
      versions: [
        {
          content: 'old version referenced /api/files/generated/character-live/versioned-keep.png in text',
          attachments: [{ url: '/api/files/attachments/versioned-keep.png' }],
        },
      ],
      activeVersion: 1,
    }).replaceAll('/', '\\/'),
  );
  // 未知字段中的旧引用仍需要通过扫描原文保留。
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)').run(
    'message-legacy', 'conversation-live', '', JSON.stringify({ legacy: '/attachments/legacy-keep.png' }),
  );

  // 预览阶段就应只把无引用文件计为孤儿
  const preview = await previewMaintenance(db, publicRoot, nowMs);
  assert.equal(preview.orphanFiles.generated.total, 2);
  assert.equal(preview.orphanFiles.generated.orphanCount, 1);
  assert.equal(preview.orphanFiles.attachments.total, 2);
  assert.equal(preview.orphanFiles.attachments.orphanCount, 0);

  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(cleanup.fileResults, {
    avatars: { deleted: 0, errors: 0 },
    attachments: { deleted: 0, errors: 0 },
    generated: { deleted: 1, errors: 0 },
  });
  assert.deepEqual(cleanup.deletedUrls.sort(), [
    '/api/files/generated/character-live/versioned-orphan.png',
    '/generated/character-live/versioned-orphan.png',
  ].sort());

  assert.equal(exists('generated', 'character-live/versioned-keep.png'), true);
  assert.equal(exists('attachments', 'versioned-keep.png'), true);
  assert.equal(exists('attachments', 'legacy-keep.png'), true);
  assert.equal(exists('generated', 'character-live/versioned-orphan.png'), false);
});

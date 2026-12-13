const test = require('node:test');
const assert = require('node:assert/strict');
const { maintenanceFixture } = require('./helpers/maintenance-fixture.cjs');
const { previewMaintenance, cleanMaintenance } = require('../src/lib/local-asset-store.ts');

// 审计 2026-10-13 F02：孤儿文件清理的引用集合必须按「URL 解析出的目录」归类，
// 而不是按「被扫描的表」归类——角色头像可以指向 generated/attachments，
// 消息正文 / metadata 也可以引用 avatars。漏判会 unlink 仍在使用的文件（不可恢复）。

function liveConversationFixture(t, { characters = [], messages = [], files }) {
  const fixture = maintenanceFixture(t, files);
  const { db } = fixture;

  // 所有消息都挂在一个「活」对话上，避免被 DB 孤儿清理先删掉而干扰文件引用判定。
  db.prepare('INSERT INTO characters (id, avatar_url) VALUES (?, ?)').run('character-host', null);
  db.prepare('INSERT INTO conversations (id, character_id) VALUES (?, ?)').run('conversation-host', 'character-host');

  const insertCharacter = db.prepare('INSERT INTO characters (id, avatar_url) VALUES (?, ?)');
  characters.forEach((avatarUrl, index) => insertCharacter.run(`character-${index}`, avatarUrl));

  const insertMessage = db.prepare(
    'INSERT INTO messages (id, conversation_id, content, metadata) VALUES (?, ?, ?, ?)',
  );
  const insertMessages = db.transaction(() => {
    messages.forEach((message, index) => {
      insertMessage.run(
        `message-${index}`,
        'conversation-host',
        message.content ?? '',
        JSON.stringify(message.metadata ?? {}),
      );
    });
  });
  insertMessages();

  return fixture;
}

test('F02: character avatar pointing into generated/ is not treated as an orphan', async t => {
  const { db, publicRoot, nowMs, exists } = liveConversationFixture(t, {
    characters: [
      // 「把生成图设为头像」：avatar_url 指向 generated 目录（含角色子目录）
      '/api/files/generated/character-0/avatar-pick.png',
      // legacy 前缀（不带 /api/files）同样必须识别
      '/generated/legacy-avatar-pick.png',
    ],
    messages: [],
    files: [
      ['generated', 'character-0/avatar-pick.png'],
      ['generated', 'legacy-avatar-pick.png'],
      ['generated', 'character-0/true-orphan.png'],
    ],
  });
  const preview = await previewMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(preview.orphanFiles.generated, { total: 3, orphanCount: 1 });

  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(cleanup.fileResults.generated, { deleted: 1, errors: 0 });
  assert.deepEqual(cleanup.deletedUrls.sort(), [
    '/api/files/generated/character-0/true-orphan.png',
    '/generated/character-0/true-orphan.png',
  ].sort());

  assert.equal(exists('generated', 'character-0/avatar-pick.png'), true);
  assert.equal(exists('generated', 'legacy-avatar-pick.png'), true);
  // 对照样本：真正无引用的文件仍被删除，证明不是「什么都不删」
  assert.equal(exists('generated', 'character-0/true-orphan.png'), false);
});

test('F02: character avatar pointing into attachments/ is not treated as an orphan', async t => {
  const { db, publicRoot, nowMs, exists } = liveConversationFixture(t, {
    characters: [
      '/api/files/attachments/avatar-upload.png',
      '/attachments/legacy-avatar-upload.png',
    ],
    messages: [],
    files: [
      ['attachments', 'avatar-upload.png'],
      ['attachments', 'legacy-avatar-upload.png'],
      ['attachments', 'true-orphan.png'],
    ],
  });
  const preview = await previewMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(preview.orphanFiles.attachments, { total: 3, orphanCount: 1 });

  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(cleanup.fileResults.attachments, { deleted: 1, errors: 0 });
  assert.deepEqual(cleanup.deletedUrls.sort(), [
    '/api/files/attachments/true-orphan.png',
    '/attachments/true-orphan.png',
  ].sort());

  assert.equal(exists('attachments', 'avatar-upload.png'), true);
  assert.equal(exists('attachments', 'legacy-avatar-upload.png'), true);
  assert.equal(exists('attachments', 'true-orphan.png'), false);
});

test('F02: avatars/ files referenced by message content, metadata or history versions are not orphans', async t => {
  const { db, publicRoot, nowMs, exists } = liveConversationFixture(t, {
    // 回归对照：角色头像自身的引用仍然有效
    characters: ['/api/files/avatars/character-avatar.png'],
    messages: [
      { content: '![saved](/api/files/avatars/in-content.png)' },
      { metadata: { attachments: [{ url: '/api/files/avatars/in-metadata-attachment.png' }] } },
      { metadata: { generatedImages: [{ data: '/avatars/in-metadata-generated.png' }] } },
      {
        content: 'active version has no local asset url',
        metadata: {
          versions: [{ content: 'old version shows /avatars/in-version.png inline' }],
          activeVersion: 1,
        },
      },
    ],
    files: [
      ['avatars', 'character-avatar.png'],
      ['avatars', 'in-content.png'],
      ['avatars', 'in-metadata-attachment.png'],
      ['avatars', 'in-metadata-generated.png'],
      ['avatars', 'in-version.png'],
      ['avatars', 'true-orphan.png'],
    ],
  });
  const preview = await previewMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(preview.orphanFiles.avatars, { total: 6, orphanCount: 1 });

  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(cleanup.fileResults.avatars, { deleted: 1, errors: 0 });
  assert.deepEqual(cleanup.deletedUrls.sort(), [
    '/api/files/avatars/true-orphan.png',
    '/avatars/true-orphan.png',
  ].sort());

  for (const filename of [
    'character-avatar.png',
    'in-content.png',
    'in-metadata-attachment.png',
    'in-metadata-generated.png',
    'in-version.png',
  ]) {
    assert.equal(exists('avatars', filename), true, `avatars/${filename} is still referenced`);
  }
  assert.equal(exists('avatars', 'true-orphan.png'), false);
});

test('F02: cross-directory references after 2000 messages still protect files', async t => {
  // 把唯一的引用放在两千条消息之后，确保扫描没有提前结束。
  const messages = Array.from({ length: 2004 }, () => ({ content: 'filler without local asset urls' }));
  messages.push({
    content: 'late /api/files/avatars/late-avatar.png and /api/files/generated/late-generated.png',
    metadata: { attachments: [{ url: '/api/files/attachments/late-attachment.png' }] },
  });

  const { db, publicRoot, nowMs, exists } = liveConversationFixture(t, {
    characters: [],
    messages,
    files: [
      ['avatars', 'late-avatar.png'],
      ['generated', 'late-generated.png'],
      ['attachments', 'late-attachment.png'],
    ],
  });
  const preview = await previewMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(preview.orphanFiles, {
    avatars: { total: 1, orphanCount: 0 },
    attachments: { total: 1, orphanCount: 0 },
    generated: { total: 1, orphanCount: 0 },
  });

  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(cleanup.fileResults, {
    avatars: { deleted: 0, errors: 0 },
    attachments: { deleted: 0, errors: 0 },
    generated: { deleted: 0, errors: 0 },
  });
  assert.deepEqual(cleanup.deletedUrls, []);

  assert.equal(exists('avatars', 'late-avatar.png'), true);
  assert.equal(exists('generated', 'late-generated.png'), true);
  assert.equal(exists('attachments', 'late-attachment.png'), true);
});

test('F02: stale files nobody references are still deleted, and a reference only protects its own directory', async t => {
  const { db, publicRoot, nowMs, exists } = liveConversationFixture(t, {
    // 引用按「目录 + 文件名」归类：generated/shared-name.png 被引用，
    // 不能顺带保护 avatars/ 与 attachments/ 下的同名文件。
    characters: ['/api/files/generated/shared-name.png'],
    messages: [{ content: 'see /api/files/generated/shared-name.png' }],
    files: [
      ['avatars', 'shared-name.png'],
      ['avatars', 'true-orphan.png'],
      ['attachments', 'shared-name.png'],
      ['attachments', 'true-orphan.png'],
      ['generated', 'true-orphan.png'],
      ['generated', 'character-0/true-orphan.png'],
    ],
  });
  const preview = await previewMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(preview.orphanFiles, {
    avatars: { total: 2, orphanCount: 2 },
    attachments: { total: 2, orphanCount: 2 },
    generated: { total: 2, orphanCount: 2 },
  });

  const cleanup = await cleanMaintenance(db, publicRoot, nowMs);
  assert.deepEqual(cleanup.fileResults, {
    avatars: { deleted: 2, errors: 0 },
    attachments: { deleted: 2, errors: 0 },
    generated: { deleted: 2, errors: 0 },
  });

  for (const [dirName, filename] of [
    ['avatars', 'shared-name.png'],
    ['avatars', 'true-orphan.png'],
    ['attachments', 'shared-name.png'],
    ['attachments', 'true-orphan.png'],
    ['generated', 'true-orphan.png'],
    ['generated', 'character-0/true-orphan.png'],
  ]) {
    assert.equal(exists(dirName, filename), false, `${dirName}/${filename} should be deleted`);
  }
});

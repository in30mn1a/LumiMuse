const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { __migrateForTests } = require('../src/lib/db.ts');
const { importBackup } = require('../src/lib/character-portability/import.ts');

async function importDraft(payload) {
  const db = new Database(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    __migrateForTests(db);
    db.prepare("INSERT INTO characters (id, name) VALUES ('target', '保留原名')").run();
    const result = await importBackup(() => db, payload, {
      includeCharacter: true,
      includeMemories: false,
      includeConversations: false,
      includeProfiles: false,
      includeEmbeddings: false,
    }, 'target');
    assert.equal(db.prepare("SELECT name FROM characters WHERE id = 'target'").get().name, '保留原名');
    if (!result.ok) {
      assert.equal(result.missingTarget, false);
      return null;
    }
    return result.characterDraft;
  } finally {
    db.close();
  }
}

test('character draft import maps a real v2 card and normalizes optional fields', async () => {
  const draft = await importDraft({
    spec: 'chara_card_v2',
    name: '兼容旧版的名称',
    data: {
      name: '露米',
      description: '月光图书馆记录员',
      creator: 'fixture-author',
      character_version: '1.2',
      personality: '安静、敏锐',
      scenario: '深夜图书馆',
      first_mes: '你终于来了。',
      mes_example: '用户：你好\n露米：晚上好',
      post_history_instructions: '保持沉浸。',
      creator_notes: '边界 fixture',
      tags: [' librarian ', 7, '', 'moonlight'],
      avatar_url: '/cards/lumi.png',
    },
  });

  assert.ok(draft);
  assert.equal(draft.name, '露米');
  assert.equal(draft.avatar_url, '/cards/lumi.png');
  assert.match(draft.basic_info, /月光图书馆记录员/);
  assert.match(draft.example_dialogue, /晚上好/);
  assert.match(draft.other_info, /保持沉浸/);
  assert.equal(draft.greeting, '你终于来了。');
  assert.equal(draft.image_tags, ' librarian , moonlight');
  assert.equal(draft.user_image_tags, '');
  assert.equal(draft.image_prompt_other_requirements, '');
  assert.equal(draft.memory_chat_injection_mode, 'full');
  assert.match(draft.basic_info, /【版本】\n1.2/);
  assert.match(draft.other_info, /【作者备注】\n边界 fixture/);
});

test('character draft import preserves valid LumiMuse memory mode and defaults invalid values', async () => {
  const vectorDraft = await importDraft({
    character: {
      name: '向量角色',
      memory_chat_injection_mode: 'vector',
    },
  });
  const invalidDraft = await importDraft({
    character: {
      name: '旧角色',
      memory_chat_injection_mode: 'unsupported-mode',
    },
  });

  assert.ok(vectorDraft);
  assert.ok(invalidDraft);
  assert.equal(vectorDraft.memory_chat_injection_mode, 'vector');
  assert.equal(invalidDraft.memory_chat_injection_mode, 'full');
});

test('character draft import rejects arrays and nameless cards', async () => {
  assert.equal(await importDraft([]), null);
  assert.equal(await importDraft({ data: { description: 'missing name' } }), null);
});

test('character draft import preserves multiline image prompt requirements and defaults legacy cards to empty', async () => {
  const requirements = '使用柔和逆光。\n背景保留雨夜氛围。';
  assert.equal((await importDraft({
    character: { name: '生图角色', image_prompt_other_requirements: requirements },
  })).image_prompt_other_requirements, requirements);
  assert.equal((await importDraft({ name: '旧角色' })).image_prompt_other_requirements, '');
});

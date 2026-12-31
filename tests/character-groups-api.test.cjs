const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { NextRequest } = require('next/server');

const originalLoad = Module._load;

function loadRoute(relativePath, db) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/db') return { getDb: () => db };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(relativePath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

function createDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  require('../src/lib/db.ts').__migrateForTests(db);
  const insert = db.prepare('INSERT INTO characters (id, name, sort_order) VALUES (?, ?, ?)');
  ['a', 'b', 'c', 'd'].forEach((id, index) => insert.run(id, id.toUpperCase(), index));
  return db;
}

function jsonRequest(url, method, body) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function rows(db) {
  return db.prepare('SELECT id, group_id, sort_order FROM characters ORDER BY id').all()
    .map(row => [row.id, row.group_id, row.sort_order]);
}

function routes(db) {
  return {
    reorder: loadRoute('../src/app/api/characters/reorder/route.ts', db),
    characters: loadRoute('../src/app/api/characters/route.ts', db),
    group: loadRoute('../src/app/api/character-groups/[id]/route.ts', db),
  };
}

test('migration adds character_groups and a nullable characters.group_id', () => {
  const db = createDb();
  try {
    const columns = db.prepare('PRAGMA table_info(characters)').all().map(column => column.name);
    assert.ok(columns.includes('group_id'));
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'character_groups'").get());
    // 重复迁移是幂等的
    require('../src/lib/db.ts').__migrateForTests(db);
  } finally {
    db.close();
  }
});

test('PUT /api/characters/reorder with items writes groups, membership and order atomically', async () => {
  const db = createDb();
  try {
    const { reorder, characters } = routes(db);
    const response = await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [
        { type: 'character', id: 'd' },
        { type: 'group', id: 'g1', name: '  好友  ', members: ['c', 'a'] },
        { type: 'character', id: 'b' },
      ],
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(rows(db), [['a', 'g1', 1], ['b', null, 2], ['c', 'g1', 0], ['d', null, 0]]);

    const list = await (await characters.GET(new NextRequest('http://localhost/api/characters?include=groups'))).json();
    assert.deepEqual(list.groups.map(group => [group.id, group.name, group.sort_order]), [['g1', '好友', 1]]);
    // 按侧栏顺序平铺：d，分组成员 c a，b
    assert.deepEqual(list.characters.map(character => character.id), ['d', 'c', 'a', 'b']);
    // 不带参数时保持旧的数组返回
    const plain = await (await characters.GET(new NextRequest('http://localhost/api/characters'))).json();
    assert.ok(Array.isArray(plain));
    assert.equal(plain.find(character => character.id === 'a').group_id, 'g1');
  } finally {
    db.close();
  }
});

test('layout writes keep existing group names and prune groups that lost every member', async () => {
  const db = createDb();
  try {
    const { reorder, group } = routes(db);
    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [{ type: 'group', id: 'g1', name: '初始', members: ['a', 'b'] }, { type: 'character', id: 'c' }, { type: 'character', id: 'd' }],
    }));
    const renamed = await group.PATCH(jsonRequest('/api/character-groups/g1', 'PATCH', { name: '新名字' }), { params: Promise.resolve({ id: 'g1' }) });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).name, '新名字');

    // 旧页面带着旧名字写布局，不会把改过的名字覆盖回去
    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [{ type: 'character', id: 'c' }, { type: 'group', id: 'g1', name: '初始', members: ['b', 'a'] }, { type: 'character', id: 'd' }],
    }));
    assert.equal(db.prepare('SELECT name FROM character_groups WHERE id = ?').get('g1').name, '新名字');

    // 解散：成员散回顶层后分组行被清理
    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: ['c', 'b', 'a', 'd'].map(id => ({ type: 'character', id })),
    }));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM character_groups').get().n, 0);
    assert.deepEqual(rows(db), [['a', null, 2], ['b', null, 1], ['c', null, 0], ['d', null, 3]]);
  } finally {
    db.close();
  }
});

test('a stale layout cannot dissolve a newer group and the current layout can still reorder it', async () => {
  const db = createDb();
  try {
    const { reorder, group } = routes(db);
    const baseItems = ['a', 'b', 'c', 'd'].map(id => ({ type: 'character', id }));
    const groupedItems = [
      { type: 'group', id: 'g1', name: '好友', members: ['a', 'b'] },
      ...baseItems.slice(2),
    ];
    const put = body => reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', body));
    assert.equal((await put({ baseItems, items: groupedItems })).status, 200);

    const stale = await put({ baseItems, items: [baseItems[0], baseItems[1], baseItems[3], baseItems[2]] });
    assert.equal(stale.status, 409);
    assert.deepEqual(rows(db), [['a', 'g1', 0], ['b', 'g1', 1], ['c', null, 1], ['d', null, 2]]);

    const renamed = await group.PATCH(jsonRequest('/api/character-groups/g1', 'PATCH', { name: '新名字' }), {
      params: Promise.resolve({ id: 'g1' }),
    });
    assert.equal(renamed.status, 200);
    const retry = await put({
      baseItems: groupedItems,
      items: [groupedItems[0], groupedItems[2], groupedItems[1]],
    });
    assert.equal(retry.status, 200);
    assert.deepEqual(rows(db), [['a', 'g1', 0], ['b', 'g1', 1], ['c', null, 2], ['d', null, 1]]);
    assert.equal(db.prepare("SELECT name FROM character_groups WHERE id = 'g1'").get().name, '新名字');
  } finally {
    db.close();
  }
});

test('a new or removed character invalidates an earlier layout basis', async () => {
  const db = createDb();
  try {
    const { reorder, characters } = routes(db);
    const baseItems = ['a', 'b', 'c', 'd'].map(id => ({ type: 'character', id }));
    const body = { baseItems, items: baseItems.slice().reverse() };
    const put = () => reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', body));
    const created = await characters.POST(jsonRequest('/api/characters', 'POST', { name: 'New' }));
    assert.equal(created.status, 201);
    const createdId = (await created.json()).id;
    const withNew = rows(db);
    assert.equal((await put()).status, 409);
    assert.deepEqual(rows(db), withNew);

    db.prepare('DELETE FROM characters WHERE id IN (?, ?)').run(createdId, 'b');
    const withRemoved = rows(db);
    assert.equal((await put()).status, 409);
    assert.deepEqual(rows(db), withRemoved);
  } finally {
    db.close();
  }
});

test('reorder rejects malformed or duplicated layouts without touching the database', async () => {
  const db = createDb();
  try {
    const { reorder } = routes(db);
    const before = rows(db);
    for (const items of [
      [],
      [{ type: 'character', id: 'a' }, { type: 'group', id: 'g', name: 'x', members: ['a'] }],
      [{ type: 'group', id: 'g', name: 'x', members: ['a'] }, { type: 'group', id: 'g', name: 'y', members: ['b'] }],
      [{ type: 'group', id: 'bad id!', name: 'x', members: ['a'] }],
      [{ type: 'group', id: 'g', name: 'x', members: [] }],
      [{ type: 'folder', id: 'a' }],
    ]) {
      const response = await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', { items }));
      assert.equal(response.status, 400, JSON.stringify(items));
    }
    assert.deepEqual(rows(db), before);
  } finally {
    db.close();
  }
});

test('legacy { ids } reorder still works and leaves groups alone', async () => {
  const db = createDb();
  try {
    const { reorder } = routes(db);
    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [{ type: 'group', id: 'g1', name: 'G', members: ['a', 'b'] }, { type: 'character', id: 'c' }, { type: 'character', id: 'd' }],
    }));
    const response = await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', { ids: ['d', 'c'] }));
    assert.equal(response.status, 200);
    assert.deepEqual(rows(db), [['a', 'g1', 0], ['b', 'g1', 1], ['c', null, 1], ['d', null, 0]]);
    const invalid = await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', { ids: [] }));
    assert.equal(invalid.status, 400);
  } finally {
    db.close();
  }
});

test('PATCH /api/character-groups/:id validates names and reports missing groups', async () => {
  const db = createDb();
  try {
    const { reorder, group } = routes(db);
    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [{ type: 'group', id: 'g1', name: 'G', members: ['a'] }],
    }));
    const params = id => ({ params: Promise.resolve({ id }) });
    assert.equal((await group.PATCH(jsonRequest('/api/character-groups/g1', 'PATCH', { name: '   ' }), params('g1'))).status, 400);
    assert.equal((await group.PATCH(jsonRequest('/api/character-groups/g1', 'PATCH', { name: '字'.repeat(41) }), params('g1'))).status, 400);
    assert.equal((await group.PATCH(jsonRequest('/api/character-groups/g1', 'PATCH', 'not json'), params('g1'))).status, 400);
    assert.equal((await group.PATCH(jsonRequest('/api/character-groups/nope', 'PATCH', { name: 'X' }), params('nope'))).status, 404);
  } finally {
    db.close();
  }
});

test('new characters land above a group that sits at the top of the list', async () => {
  const db = createDb();
  try {
    const { reorder, characters } = routes(db);
    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [{ type: 'group', id: 'g1', name: 'G', members: ['a', 'b', 'c'] }, { type: 'character', id: 'd' }],
    }));
    // 删掉组里排在前面的成员后，剩下成员的组内序号都 ≥ 2，只看角色表会把新角色排到分组下面
    db.prepare("DELETE FROM characters WHERE id IN ('a', 'b')").run();
    const created = await characters.POST(jsonRequest('/api/characters', 'POST', { name: '新角色' }));
    const body = await created.json();
    assert.equal(created.status, 201);
    assert.equal(body.group_id, null);
    assert.ok(body.sort_order < 0, `sort_order ${body.sort_order} should be above the group (0)`);
  } finally {
    db.close();
  }
});

test('GET /api/characters lists characters in sidebar order, members where their group sits', async () => {
  const db = createDb();
  try {
    const { reorder, characters } = routes(db);
    // 组内序号 a0 b1 c2，顶层 g1=0 d=1：按 sort_order 平铺会把 d 排到 c 前面
    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [{ type: 'group', id: 'g1', name: 'G', members: ['a', 'b', 'c'] }, { type: 'character', id: 'd' }],
    }));
    const flat = await (await characters.GET(new NextRequest('http://localhost/api/characters'))).json();
    assert.deepEqual(flat.map(character => character.id), ['a', 'b', 'c', 'd']);
    const withGroups = await (await characters.GET(new NextRequest('http://localhost/api/characters?include=groups'))).json();
    assert.deepEqual(withGroups.characters.map(character => character.id), ['a', 'b', 'c', 'd']);
    assert.deepEqual(withGroups.groups.map(group => group.id), ['g1']);
  } finally {
    db.close();
  }
});

test('deleting the last member leaves no visible empty group', async () => {
  const db = createDb();
  try {
    const { reorder, characters } = routes(db);
    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [{ type: 'group', id: 'g1', name: 'G', members: ['a'] }, { type: 'character', id: 'b' }],
    }));
    db.prepare("DELETE FROM characters WHERE id = 'a'").run();
    const list = await (await characters.GET(new NextRequest('http://localhost/api/characters?include=groups'))).json();
    assert.deepEqual(list.groups, []);
  } finally {
    db.close();
  }
});

test('GET /api/characters projects summary columns and keeps 50-character payload >90% smaller than baseline', async () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  try {
    require('../src/lib/db.ts').__migrateForTests(db);
    const { reorder, characters } = routes(db);

    const loreField = 'L'.repeat(1600);
    const systemPrompt = 'S'.repeat(600);
    const insert = db.prepare(`
      INSERT INTO characters (
        id, name, avatar_url, basic_info, personality, scenario, greeting, example_dialogue,
        system_prompt, other_info, image_tags, user_image_tags, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const ids = [];
    for (let i = 0; i < 50; i += 1) {
      const id = `char-${String(i).padStart(2, '0')}`;
      ids.push(id);
      insert.run(
        id,
        `Character ${i}`,
        `/avatars/${id}.png`,
        loreField,
        loreField,
        loreField,
        loreField,
        loreField,
        systemPrompt,
        'extra info',
        'tag1, tag2',
        'user_tag',
        i,
      );
    }

    await reorder.PUT(jsonRequest('/api/characters/reorder', 'PUT', {
      items: [
        { type: 'character', id: ids[1] },
        { type: 'group', id: 'g1', name: 'Group One', members: [ids[3], ids[0]] },
        ...ids.filter(id => id !== ids[1] && id !== ids[3] && id !== ids[0]).map(id => ({ type: 'character', id })),
      ],
    }));

    const expectedOrder = [ids[1], ids[3], ids[0], ...ids.filter(id => id !== ids[1] && id !== ids[3] && id !== ids[0])];
    const expectedKeys = ['avatar_url', 'created_at', 'group_id', 'id', 'name', 'sort_order', 'unread_count', 'updated_at'];
    const omittedKeys = [
      'basic_info',
      'personality',
      'scenario',
      'greeting',
      'example_dialogue',
      'system_prompt',
      'other_info',
      'image_tags',
      'user_image_tags',
      'background_reasoning_by_model',
      'image_prompt_reasoning_by_model',
    ];

    const flatRes = await characters.GET(new NextRequest('http://localhost/api/characters'));
    const flatText = await flatRes.text();
    const flat = JSON.parse(flatText);
    assert.deepEqual(flat.map(character => character.id), expectedOrder);
    for (const item of flat) {
      assert.deepEqual(Object.keys(item).sort(), expectedKeys);
      for (const omitted of omittedKeys) {
        assert.equal(Object.hasOwn(item, omitted), false, `omitted field ${omitted} must not be serialized`);
      }
    }

    const withGroupsRes = await characters.GET(new NextRequest('http://localhost/api/characters?include=groups'));
    const withGroupsText = await withGroupsRes.text();
    const withGroups = JSON.parse(withGroupsText);
    assert.deepEqual(withGroups.characters.map(character => character.id), expectedOrder);
    assert.deepEqual(withGroups.groups.map(group => group.id), ['g1']);
    for (const item of withGroups.characters) {
      assert.deepEqual(Object.keys(item).sort(), expectedKeys);
    }

    const payloadBytes = Buffer.byteLength(withGroupsText, 'utf8');
    const baselineBytes = 472911;
    assert.ok(
      payloadBytes < baselineBytes * 0.1,
      `expected 50-character payload (${payloadBytes} bytes) to be >90% smaller than ${baselineBytes}-byte baseline`,
    );
  } finally {
    db.close();
  }
});

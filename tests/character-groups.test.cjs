const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const {
  applyCharacterLayout,
  buildCharacterLayout,
  characterLayoutPayload,
  combineCharacters,
  dissolveCharacterGroup,
  groupKey,
  insertIntoGroup,
  moveCharacterToTopLevel,
  moveGroupMember,
  moveTopLevelEntry,
  normalizeCharacterGroupName,
  setCharacterGroupMembers,
} = require('../src/lib/character-groups.ts');
const { GROUP_EXIT_ZONE_ID, computeCharacterDropIntent, computeGroupExitIntent } = require('../src/lib/character-list-dnd.ts');

const character = (id, sort_order, group_id = null) => ({ id, name: id.toUpperCase(), avatar_url: null, sort_order, group_id });
const group = (id, sort_order, name = `组${id}`) => ({ id, name, sort_order, created_at: '', updated_at: '' });
const chars = ids => ids.map(id => ({ type: 'character', id }));
const grp = (id, members, name = `组${id}`) => ({ type: 'group', id, name, members });

test('buildCharacterLayout interleaves groups with ungrouped characters by sort_order', () => {
  const layout = buildCharacterLayout(
    [character('a', 0), character('x', 1, 'g'), character('b', 2), character('y', 0, 'g'), character('c', 3, 'ghost')],
    [group('g', 1), group('empty', -5)],
  );
  assert.deepEqual(layout, [
    { type: 'character', id: 'a' },
    // 组内按成员自己的 sort_order 排
    grp('g', ['y', 'x']),
    { type: 'character', id: 'b' },
    // 指向不存在分组的角色当作未分组；没有成员的分组不出现
    { type: 'character', id: 'c' },
  ]);
});

test('buildCharacterLayout puts characters before groups on equal sort_order (new characters stay on top)', () => {
  const layout = buildCharacterLayout([character('x', 0, 'g'), character('fresh', 0)], [group('g', 0)]);
  assert.deepEqual(layout.map(entry => entry.id), ['fresh', 'g']);
});

test('moveTopLevelEntry follows arrayMove semantics with group keys', () => {
  const layout = [...chars(['a']), grp('g', ['x']), ...chars(['b'])];
  assert.deepEqual(moveTopLevelEntry(layout, 'a', 'b').map(entry => entry.id), ['g', 'b', 'a']);
  assert.deepEqual(moveTopLevelEntry(layout, groupKey('g'), 'a').map(entry => entry.id), ['g', 'a', 'b']);
  assert.equal(moveTopLevelEntry(layout, 'a', 'missing'), layout);
});

test('combineCharacters turns the target into a group at its position', () => {
  const layout = chars(['a', 'b', 'c']);
  const next = combineCharacters(layout, 'c', 'a', { id: 'new', name: '新分组' });
  assert.deepEqual(next, [grp('new', ['a', 'c'], '新分组'), { type: 'character', id: 'b' }]);
});

test('combineCharacters pulls a member out of its old group and drops the group when it empties', () => {
  const layout = [grp('g', ['x']), ...chars(['a'])];
  const next = combineCharacters(layout, 'x', 'a', { id: 'new', name: 'N' });
  assert.deepEqual(next, [grp('new', ['a', 'x'], 'N')]);
});

test('combineCharacters onto a grouped character joins that group right after it', () => {
  const layout = [grp('g', ['x', 'y']), ...chars(['a'])];
  assert.deepEqual(combineCharacters(layout, 'a', 'x', { id: 'unused', name: 'N' }), [grp('g', ['x', 'a', 'y'])]);
});

test('insertIntoGroup clamps the index and removes the character from its old place', () => {
  const layout = [...chars(['a']), grp('g', ['x', 'y']), grp('h', ['z'])];
  assert.deepEqual(insertIntoGroup(layout, 'a', 'g', 1), [grp('g', ['x', 'a', 'y']), grp('h', ['z'])]);
  assert.deepEqual(insertIntoGroup(layout, 'z', 'g', 99), [...chars(['a']), grp('g', ['x', 'y', 'z'])]);
  assert.equal(insertIntoGroup(layout, 'a', 'missing', 0), layout);
});

test('moveGroupMember reorders inside one group only', () => {
  const layout = [grp('g', ['x', 'y', 'z']), ...chars(['a'])];
  assert.deepEqual(moveGroupMember(layout, 'g', 'x', 'z'), [grp('g', ['y', 'z', 'x']), ...chars(['a'])]);
});

test('moveCharacterToTopLevel can use its own (now empty) group as the reference', () => {
  const layout = [...chars(['a']), grp('g', ['x']), ...chars(['b'])];
  assert.deepEqual(moveCharacterToTopLevel(layout, 'x', groupKey('g'), 'after').map(entry => entry.id), ['a', 'x', 'b']);
  const two = [...chars(['a']), grp('g', ['x', 'y'])];
  assert.deepEqual(moveCharacterToTopLevel(two, 'y', 'a', 'before'), [...chars(['y', 'a']), grp('g', ['x'])]);
});

test('dissolveCharacterGroup puts members back where the group was', () => {
  const layout = [...chars(['a']), grp('g', ['x', 'y']), ...chars(['b'])];
  assert.deepEqual(dissolveCharacterGroup(layout, 'g').map(entry => entry.id), ['a', 'x', 'y', 'b']);
});

test('setCharacterGroupMembers moves removed members below the group and pulls added ones in', () => {
  const layout = [...chars(['a']), grp('g', ['x', 'y']), grp('h', ['z'])];
  const next = setCharacterGroupMembers(layout, 'g', ['y', 'a', 'z']);
  assert.deepEqual(next, [grp('g', ['y', 'a', 'z']), { type: 'character', id: 'x' }]);
  assert.deepEqual(setCharacterGroupMembers(layout, 'g', []).map(entry => entry.id), ['a', 'x', 'y', 'h']);
});

test('applyCharacterLayout renumbers top level and members like the server does', () => {
  const characters = [character('a', 5), character('x', 9, 'g'), character('b', 7), character('later', -3)];
  const groups = [group('g', 2, '旧名')];
  const { characters: nextCharacters, groups: nextGroups } = applyCharacterLayout(
    characters,
    groups,
    [grp('g', ['x', 'b'], '载荷名字不覆盖已有分组'), ...chars(['a']), grp('n', ['missing'])],
    '2026-01-01T00:00:00.000Z',
  );
  assert.deepEqual(
    nextCharacters.map(c => [c.id, c.group_id, c.sort_order]),
    [['x', 'g', 0], ['b', 'g', 1], ['a', null, 1], ['later', null, -3]],
  );
  assert.deepEqual(nextGroups.map(g => [g.id, g.name, g.sort_order]), [['g', '旧名', 0]]);
});

test('characterLayoutPayload drops empty groups and duplicates', () => {
  assert.deepEqual(
    characterLayoutPayload([...chars(['a']), grp('g', ['a']), grp('h', ['b'])]),
    [{ type: 'character', id: 'a' }, grp('h', ['b'])],
  );
});

test('normalizeCharacterGroupName trims and enforces the length limit', () => {
  assert.equal(normalizeCharacterGroupName('  好友\n '), '好友');
  assert.equal(normalizeCharacterGroupName('   '), null);
  assert.equal(normalizeCharacterGroupName('字'.repeat(41)), null);
  assert.equal(normalizeCharacterGroupName('😀'.repeat(40)), '😀'.repeat(40));
  assert.equal(normalizeCharacterGroupName(42), null);
});

// ---- 拖拽落点几何 ----
// 每行高 40、间隔 4：a[0,40] b[44,84] c[88,128] d[132,172]
function rowRects(keys, start = 0) {
  const rects = new Map();
  keys.forEach((key, index) => {
    const top = start + index * 44;
    rects.set(key, { top, bottom: top + 40, height: 40 });
  });
  return rects;
}

function snapshot(topKeys, counts = {}) {
  return { topKeys, memberCounts: new Map(Object.entries(counts)) };
}

test('dragging down onto a character: before band, combine band, then reorder past it', () => {
  const snap = snapshot(['a', 'b', 'c', 'd']);
  const rects = rowRects(snap.topKeys);
  // c 在 [88,128]：上 20% 停在 c 前面（over=b，c 不让位）
  assert.deepEqual(computeCharacterDropIntent('a', 92, rects, snap), { kind: 'reorder', overId: 'b' });
  // 中段合并：over 仍是 b，c 留在原位高亮
  assert.deepEqual(computeCharacterDropIntent('a', 100, rects, snap), { kind: 'combine', overId: 'b', targetId: 'c' });
  // 60% 之后排到 c 后面
  assert.deepEqual(computeCharacterDropIntent('a', 120, rects, snap), { kind: 'reorder', overId: 'c' });
  // 紧挨着的下一个：over 是自己，不发生让位
  assert.deepEqual(computeCharacterDropIntent('a', 60, rects, snap), { kind: 'combine', overId: 'a', targetId: 'b' });
  // 停在自己原位
  assert.deepEqual(computeCharacterDropIntent('a', 20, rects, snap), { kind: 'reorder', overId: 'a' });
});

test('dragging up onto a character mirrors the bands', () => {
  const snap = snapshot(['a', 'b', 'c', 'd']);
  const rects = rowRects(snap.topKeys);
  // b 在 [44,84]，从 d 往上拖
  assert.deepEqual(computeCharacterDropIntent('d', 80, rects, snap), { kind: 'reorder', overId: 'c' });
  assert.deepEqual(computeCharacterDropIntent('d', 70, rects, snap), { kind: 'combine', overId: 'c', targetId: 'b' });
  assert.deepEqual(computeCharacterDropIntent('d', 50, rects, snap), { kind: 'reorder', overId: 'b' });
});

test('gaps and overshoot fall back to the nearest row', () => {
  const snap = snapshot(['a', 'b']);
  const rects = rowRects(snap.topKeys);
  assert.deepEqual(computeCharacterDropIntent('a', 500, rects, snap), { kind: 'reorder', overId: 'b' });
  assert.deepEqual(computeCharacterDropIntent('b', -50, rects, snap), { kind: 'reorder', overId: 'a' });
});

test('dropping a character on a group joins it at the end', () => {
  const snap = snapshot(['a', 'group:g', 'b'], { 'group:g': 3 });
  const rects = rowRects(snap.topKeys);
  // 分组行 [44,84]：从上往下的中段加入，越过 60% 排到分组后面
  assert.deepEqual(computeCharacterDropIntent('a', 60, rects, snap), { kind: 'join', overId: 'a', groupId: 'g', index: 3 });
  assert.deepEqual(computeCharacterDropIntent('a', 78, rects, snap), { kind: 'reorder', overId: 'group:g' });
  // 从下往上同样可以加入
  assert.deepEqual(computeCharacterDropIntent('b', 64, rects, snap), { kind: 'join', overId: 'b', groupId: 'g', index: 3 });
});

test('dragging a group itself is left to closestCenter', () => {
  const snap = snapshot(['a', 'group:g'], { 'group:g': 2 });
  assert.equal(computeCharacterDropIntent('group:g', 10, rowRects(snap.topKeys), snap), null);
});

test('inside a group page, reaching the header removes the member from the group', () => {
  const rects = new Map([
    [GROUP_EXIT_ZONE_ID, { top: 0, bottom: 56, height: 56 }],
    ['x', { top: 60, bottom: 100, height: 40 }],
    ['y', { top: 104, bottom: 144, height: 40 }],
  ]);
  assert.deepEqual(computeGroupExitIntent('y', 50, rects), { kind: 'exit', overId: 'y' });
  assert.deepEqual(computeGroupExitIntent('y', -30, rects), { kind: 'exit', overId: 'y' });
  // 还在成员区：交给组内排序
  assert.equal(computeGroupExitIntent('y', 70, rects), null);
  assert.equal(computeGroupExitIntent('y', 50, new Map()), null);
});

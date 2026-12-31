import type { Character, CharacterGroup } from '@/types';

/**
 * 侧边栏角色分组的布局计算（纯函数，前后端共用）。
 *
 * 布局是一维的顶层列表：未分组角色与分组按同一套 sort_order 交错排列；
 * 分组内再有自己的成员顺序。分组只有一层，不能嵌套。
 * 空分组没有意义：任何操作之后都会被丢掉，服务端写入时也会顺手清理。
 */

export const CHARACTER_GROUP_NAME_MAX_LENGTH = 40;
export const CHARACTER_GROUP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** dnd-kit 里分组与角色同处一个排序空间，分组 id 加前缀避免与角色 id 撞车 */
export const GROUP_KEY_PREFIX = 'group:';

export type CharacterLayoutEntry =
  | { type: 'character'; id: string }
  | { type: 'group'; id: string; name: string; members: string[] };

export type CharacterGroupEntry = Extract<CharacterLayoutEntry, { type: 'group' }>;

/** 计算布局只用到的角色字段 */
export type LayoutCharacter = Pick<Character, 'id' | 'sort_order' | 'group_id'>;

export function groupKey(groupId: string): string {
  return `${GROUP_KEY_PREFIX}${groupId}`;
}

export function isGroupKey(key: string): boolean {
  return key.startsWith(GROUP_KEY_PREFIX);
}

export function groupIdFromKey(key: string): string {
  return key.slice(GROUP_KEY_PREFIX.length);
}

/** 顶层条目在 dnd-kit 里的 id：角色直接用角色 id，分组加前缀 */
export function layoutEntryKey(entry: CharacterLayoutEntry): string {
  return entry.type === 'group' ? groupKey(entry.id) : entry.id;
}

/** 去掉首尾空白和控制字符；超长或为空返回 null */
export function normalizeCharacterGroupName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!name || Array.from(name).length > CHARACTER_GROUP_NAME_MAX_LENGTH) return null;
  return name;
}

export function createCharacterGroupId(): string {
  const uuid = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return uuid.replace(/-/g, '').slice(0, 12);
}

/**
 * 由角色与分组还原布局。
 * - 角色 group_id 指向不存在的分组时视为未分组
 * - 没有成员的分组不出现
 * - 顶层 sort_order 相同时角色排在分组前（与新建角色「排到最前」的语义一致）
 */
export function buildCharacterLayout(characters: LayoutCharacter[], groups: CharacterGroup[]): CharacterLayoutEntry[] {
  const knownGroups = new Set(groups.map(group => group.id));
  const sorted = characters
    .map((character, index) => ({ character, index }))
    .sort((a, b) => (a.character.sort_order ?? 0) - (b.character.sort_order ?? 0) || a.index - b.index);

  const membersByGroup = new Map<string, string[]>();
  const top: Array<{ sort: number; rank: number; entry: CharacterLayoutEntry }> = [];

  sorted.forEach(({ character }, rank) => {
    const groupId = character.group_id ?? null;
    if (groupId && knownGroups.has(groupId)) {
      const members = membersByGroup.get(groupId);
      if (members) members.push(character.id);
      else membersByGroup.set(groupId, [character.id]);
      return;
    }
    top.push({ sort: character.sort_order ?? 0, rank, entry: { type: 'character', id: character.id } });
  });

  groups.forEach((group, index) => {
    const members = membersByGroup.get(group.id);
    if (!members || members.length === 0) return;
    top.push({
      sort: group.sort_order,
      rank: sorted.length + index,
      entry: { type: 'group', id: group.id, name: group.name, members },
    });
  });

  top.sort((a, b) => a.sort - b.sort || a.rank - b.rank);
  return top.map(item => item.entry);
}

/**
 * 按侧栏显示顺序排好角色的平铺列表：分组在它的位置上依次展开成员。
 * 组内成员的 sort_order 是组内顺序，直接按 sort_order 平铺会和顶层条目混排。
 */
export function orderCharactersByLayout<T extends LayoutCharacter>(characters: T[], groups: CharacterGroup[]): T[] {
  const characterById = new Map(characters.map(character => [character.id, character]));
  const ordered: T[] = [];
  for (const entry of buildCharacterLayout(characters, groups)) {
    for (const id of entry.type === 'group' ? entry.members : [entry.id]) {
      const character = characterById.get(id);
      if (character) ordered.push(character);
    }
  }
  return ordered;
}

/** 丢掉空分组和重复出现的角色（先出现者为准） */
export function normalizeCharacterLayout(layout: CharacterLayoutEntry[]): CharacterLayoutEntry[] {
  const seenCharacters = new Set<string>();
  const seenGroups = new Set<string>();
  const result: CharacterLayoutEntry[] = [];
  for (const entry of layout) {
    if (entry.type === 'character') {
      if (seenCharacters.has(entry.id)) continue;
      seenCharacters.add(entry.id);
      result.push(entry);
      continue;
    }
    if (seenGroups.has(entry.id)) continue;
    const members = entry.members.filter(id => {
      if (seenCharacters.has(id)) return false;
      seenCharacters.add(id);
      return true;
    });
    if (members.length === 0) continue;
    seenGroups.add(entry.id);
    result.push({ ...entry, members });
  }
  return result;
}

export function findCharacterGroup(layout: CharacterLayoutEntry[], groupId: string): CharacterGroupEntry | null {
  for (const entry of layout) {
    if (entry.type === 'group' && entry.id === groupId) return entry;
  }
  return null;
}

/** 角色所在分组 id；未分组或不存在返回 null */
export function findGroupOfCharacter(layout: CharacterLayoutEntry[], characterId: string): string | null {
  for (const entry of layout) {
    if (entry.type === 'group' && entry.members.includes(characterId)) return entry.id;
  }
  return null;
}

/** 从任意位置拿掉角色；空分组暂时保留，由调用方最后统一 normalize，避免参照位置先消失 */
function detachCharacter(layout: CharacterLayoutEntry[], characterId: string): CharacterLayoutEntry[] {
  const result: CharacterLayoutEntry[] = [];
  for (const entry of layout) {
    if (entry.type === 'character') {
      if (entry.id !== characterId) result.push(entry);
      continue;
    }
    result.push(entry.members.includes(characterId)
      ? { ...entry, members: entry.members.filter(id => id !== characterId) }
      : entry);
  }
  return result;
}

function moveItem<T>(items: T[], from: number, to: number): T[] {
  const next = items.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/** 顶层拖拽排序：语义与 dnd-kit arrayMove(activeIndex, overIndex) 一致 */
export function moveTopLevelEntry(layout: CharacterLayoutEntry[], activeKey: string, overKey: string): CharacterLayoutEntry[] {
  const keys = layout.map(layoutEntryKey);
  const from = keys.indexOf(activeKey);
  const to = keys.indexOf(overKey);
  if (from < 0 || to < 0 || from === to) return layout;
  return moveItem(layout, from, to);
}

/** 组内拖拽排序 */
export function moveGroupMember(
  layout: CharacterLayoutEntry[],
  groupId: string,
  activeId: string,
  overId: string,
): CharacterLayoutEntry[] {
  return layout.map(entry => {
    if (entry.type !== 'group' || entry.id !== groupId) return entry;
    const from = entry.members.indexOf(activeId);
    const to = entry.members.indexOf(overId);
    if (from < 0 || to < 0 || from === to) return entry;
    return { ...entry, members: moveItem(entry.members, from, to) };
  });
}

/**
 * 把角色拖到另一个角色上：
 * - 目标在顶层：两人合成新分组，分组占据目标原来的位置
 * - 目标已在某个分组里：拖动的角色加入该分组，排在目标后面
 */
export function combineCharacters(
  layout: CharacterLayoutEntry[],
  activeId: string,
  targetId: string,
  group: { id: string; name: string },
): CharacterLayoutEntry[] {
  if (activeId === targetId) return layout;
  const targetGroupId = findGroupOfCharacter(layout, targetId);
  if (targetGroupId) {
    const members = findCharacterGroup(layout, targetGroupId)?.members ?? [];
    const withoutActive = members.filter(id => id !== activeId);
    return insertIntoGroup(layout, activeId, targetGroupId, withoutActive.indexOf(targetId) + 1);
  }
  if (!layout.some(entry => entry.type === 'character' && entry.id === targetId)) return layout;
  const detached = detachCharacter(layout, activeId);
  const combined = detached.map(entry => (
    entry.type === 'character' && entry.id === targetId
      ? { type: 'group' as const, id: group.id, name: group.name, members: [targetId, activeId] }
      : entry
  ));
  return normalizeCharacterLayout(combined);
}

/** 角色加入分组的第 index 位（index 按「不含该角色」的成员列表计算，越界则夹到首尾） */
export function insertIntoGroup(
  layout: CharacterLayoutEntry[],
  characterId: string,
  groupId: string,
  index: number,
): CharacterLayoutEntry[] {
  if (!findCharacterGroup(layout, groupId)) return layout;
  const detached = detachCharacter(layout, characterId);
  const inserted = detached.map(entry => {
    if (entry.type !== 'group' || entry.id !== groupId) return entry;
    const members = entry.members.slice();
    const at = Math.max(0, Math.min(Number.isFinite(index) ? Math.trunc(index) : members.length, members.length));
    members.splice(at, 0, characterId);
    return { ...entry, members };
  });
  return normalizeCharacterLayout(inserted);
}

/** 把角色放回顶层，位于参照条目之前或之后（参照可以是它原来所在的分组） */
export function moveCharacterToTopLevel(
  layout: CharacterLayoutEntry[],
  characterId: string,
  referenceKey: string,
  place: 'before' | 'after',
): CharacterLayoutEntry[] {
  const detached = detachCharacter(layout, characterId);
  const referenceIndex = detached.findIndex(entry => layoutEntryKey(entry) === referenceKey);
  if (referenceIndex < 0) return layout;
  const next = detached.slice();
  next.splice(place === 'before' ? referenceIndex : referenceIndex + 1, 0, { type: 'character', id: characterId });
  return normalizeCharacterLayout(next);
}

/** 解散分组：成员按组内顺序回到分组原来的位置 */
export function dissolveCharacterGroup(layout: CharacterLayoutEntry[], groupId: string): CharacterLayoutEntry[] {
  const next: CharacterLayoutEntry[] = [];
  for (const entry of layout) {
    if (entry.type === 'group' && entry.id === groupId) {
      next.push(...entry.members.map(id => ({ type: 'character' as const, id })));
    } else {
      next.push(entry);
    }
  }
  return normalizeCharacterLayout(next);
}

/**
 * 新建分组：从原位置抽离选中的成员，把新分组插在锚点角色原来的位置。
 * 若锚点不在最终成员中，则以第一个成员作为锚点；成员为空时保持原布局。
 */
export function createCharacterGroup(
  layout: CharacterLayoutEntry[],
  group: { id: string; name: string; memberIds: string[]; anchorCharacterId?: string },
): CharacterLayoutEntry[] {
  const members = Array.from(new Set(group.memberIds));
  if (members.length === 0) return layout;

  const anchorId = group.anchorCharacterId && members.includes(group.anchorCharacterId)
    ? group.anchorCharacterId
    : members[0];
  const memberSet = new Set(members);
  const newGroup: CharacterGroupEntry = { type: 'group', id: group.id, name: group.name, members };

  const result: CharacterLayoutEntry[] = [];
  let inserted = false;

  for (const entry of layout) {
    if (entry.type === 'character') {
      if (entry.id === anchorId && !inserted) {
        result.push(newGroup);
        inserted = true;
      } else if (!memberSet.has(entry.id)) {
        result.push(entry);
      }
      continue;
    }

    const hadAnchor = entry.members.includes(anchorId);
    const remaining = entry.members.filter(id => !memberSet.has(id));
    if (remaining.length > 0) {
      result.push({ ...entry, members: remaining });
    }
    if (hadAnchor && !inserted) {
      result.push(newGroup);
      inserted = true;
    }
  }

  if (!inserted) result.push(newGroup);
  return normalizeCharacterLayout(result);
}

/**
 * 编辑弹窗保存成员：按 memberIds 的顺序重排；
 * 被移出的角色回到分组正下方（保持原组内顺序），新加入的角色从原位置移过来。
 * memberIds 为空等同于解散。
 */
export function setCharacterGroupMembers(
  layout: CharacterLayoutEntry[],
  groupId: string,
  memberIds: string[],
): CharacterLayoutEntry[] {
  const group = findCharacterGroup(layout, groupId);
  if (!group) return layout;
  const wanted = Array.from(new Set(memberIds));
  const removed = group.members.filter(id => !wanted.includes(id));
  let next = layout;
  for (const id of wanted) {
    if (!group.members.includes(id)) next = detachCharacter(next, id);
  }
  const result: CharacterLayoutEntry[] = [];
  for (const entry of next) {
    if (entry.type === 'group' && entry.id === groupId) {
      if (wanted.length > 0) result.push({ ...entry, members: wanted });
      result.push(...removed.map(id => ({ type: 'character' as const, id })));
    } else {
      result.push(entry);
    }
  }
  return normalizeCharacterLayout(result);
}

export function renameCharacterGroupInLayout(
  layout: CharacterLayoutEntry[],
  groupId: string,
  name: string,
): CharacterLayoutEntry[] {
  return layout.map(entry => (entry.type === 'group' && entry.id === groupId ? { ...entry, name } : entry));
}

export function sameCharacterLayout(a: CharacterLayoutEntry[], b: CharacterLayoutEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, index) => {
    const other = b[index];
    if (entry.type !== other.type || entry.id !== other.id) return false;
    if (entry.type === 'group' && other.type === 'group') {
      return entry.members.length === other.members.length
        && entry.members.every((id, memberIndex) => id === other.members[memberIndex]);
    }
    return true;
  });
}

/**
 * 乐观更新：按布局改写本地角色与分组的 group_id / sort_order。
 * 与服务端写入规则一致：顶层按位置编号，组内成员从 0 编号；
 * 布局里没出现的角色（例如别处刚新建的）原样保留。
 */
export function applyCharacterLayout<T extends LayoutCharacter>(
  characters: T[],
  groups: CharacterGroup[],
  layout: CharacterLayoutEntry[],
  now: string = new Date().toISOString(),
): { characters: T[]; groups: CharacterGroup[] } {
  const characterById = new Map(characters.map(character => [character.id, character]));
  const groupById = new Map(groups.map(group => [group.id, group]));
  const nextCharacters: T[] = [];
  const nextGroups: CharacterGroup[] = [];
  const placed = new Set<string>();

  normalizeCharacterLayout(layout).forEach((entry, index) => {
    if (entry.type === 'character') {
      const character = characterById.get(entry.id);
      if (!character) return;
      placed.add(character.id);
      nextCharacters.push({ ...character, group_id: null, sort_order: index });
      return;
    }
    const members = entry.members.filter(id => characterById.has(id));
    if (members.length === 0) return;
    const existing = groupById.get(entry.id);
    nextGroups.push(existing
      ? { ...existing, sort_order: index }
      : { id: entry.id, name: entry.name, sort_order: index, created_at: now, updated_at: now });
    members.forEach((id, memberIndex) => {
      placed.add(id);
      nextCharacters.push({ ...characterById.get(id)!, group_id: entry.id, sort_order: memberIndex });
    });
  });

  for (const character of characters) {
    if (!placed.has(character.id)) nextCharacters.push(character);
  }
  const usedGroups = new Set(nextGroups.map(group => group.id));
  for (const group of groups) {
    if (!usedGroups.has(group.id)) nextGroups.push(group);
  }
  return { characters: nextCharacters, groups: nextGroups };
}

/** PUT /api/characters/reorder 的 items 载荷 */
export function characterLayoutPayload(layout: CharacterLayoutEntry[]): CharacterLayoutEntry[] {
  return normalizeCharacterLayout(layout).map(entry => (
    entry.type === 'group'
      ? { type: 'group', id: entry.id, name: entry.name, members: entry.members.slice() }
      : { type: 'character', id: entry.id }
  ));
}

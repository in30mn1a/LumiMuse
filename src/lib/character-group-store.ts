import type Database from 'better-sqlite3';
import type { CharacterGroup } from '@/types';
import {
  buildCharacterLayout,
  sameCharacterLayout,
  type CharacterLayoutEntry,
  type LayoutCharacter,
} from '@/lib/character-groups';

/**
 * 侧边栏角色分组的数据库读写。
 * 分组只有在至少一个角色引用时才有意义：读取时过滤空分组，写入布局时顺手清掉。
 */

function isMissingGroupSchema(error: unknown): boolean {
  return error instanceof Error && /no such (table|column)/i.test(error.message);
}

/** 旧库或局部测试表结构里还没有分组表时按「没有分组」处理 */
export function listCharacterGroups(db: Database.Database): CharacterGroup[] {
  try {
    return db.prepare(`
      SELECT g.id, g.name, g.sort_order, g.created_at, g.updated_at
      FROM character_groups g
      WHERE EXISTS (SELECT 1 FROM characters c WHERE c.group_id = g.id)
      ORDER BY g.sort_order ASC, g.created_at ASC
    `).all() as CharacterGroup[];
  } catch (error) {
    if (!isMissingGroupSchema(error)) throw error;
    return [];
  }
}

export function pruneEmptyCharacterGroups(db: Database.Database): number {
  return db.prepare(`
    DELETE FROM character_groups
    WHERE id NOT IN (SELECT group_id FROM characters WHERE group_id IS NOT NULL)
  `).run().changes;
}

/**
 * 顶层条目（未分组角色与非空分组）的最小 sort_order；一个都没有时为 null。
 * 只看角色表会算错：组内成员的 sort_order 是组内顺序，排在最前的分组也会被漏掉。
 * 旧库或局部测试表结构里还没有分组表时退回只看角色。
 */
export function minTopLevelSortOrder(db: Database.Database): number | null {
  try {
    return (db.prepare(`
      SELECT MIN(sort_order) AS min_sort FROM (
        SELECT c.sort_order FROM characters c
        WHERE c.group_id IS NULL OR NOT EXISTS (SELECT 1 FROM character_groups g WHERE g.id = c.group_id)
        UNION ALL
        SELECT g.sort_order FROM character_groups g
        WHERE EXISTS (SELECT 1 FROM characters c WHERE c.group_id = g.id)
      )
    `).get() as { min_sort: number | null }).min_sort;
  } catch (error) {
    if (!isMissingGroupSchema(error)) throw error;
    return (db.prepare('SELECT MIN(sort_order) AS min_sort FROM characters').get() as { min_sort: number | null }).min_sort;
  }
}

/** 新建角色排到列表最前：顶层最小 sort_order - 1（首条则为 0） */
export function nextTopLevelSortOrder(db: Database.Database): number {
  const minSort = minTopLevelSortOrder(db);
  return minSort === null ? 0 : minSort - 1;
}

/**
 * 按布局整体写入顺序与分组归属（单事务）：
 * - 顶层条目按位置编号 0,1,2…，组内成员从 0 编号
 * - 新分组按载荷里的名字创建；已有分组只更新顺序，不覆盖名字（改名走单独接口，避免旧页面覆盖新名字）
 * - 布局里没出现的角色保持原样；不存在的角色 id 忽略
 * - 最后清理没有成员的分组（包括被解散的）
 * - 提供基准布局时，顺序或分组成员已变更则拒绝整次写入
 */
export function applyCharacterLayoutToDb(
  db: Database.Database,
  items: CharacterLayoutEntry[],
  baseItems?: CharacterLayoutEntry[],
): boolean {
  const now = new Date().toISOString();
  const updateCharacter = db.prepare('UPDATE characters SET group_id = ?, sort_order = ? WHERE id = ?');
  const upsertGroup = db.prepare(`
    INSERT INTO character_groups (id, name, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET sort_order = excluded.sort_order
  `);

  return db.transaction(() => {
    if (baseItems) {
      const characters = db.prepare(
        'SELECT id, group_id, sort_order FROM characters ORDER BY sort_order ASC, updated_at DESC',
      ).all() as LayoutCharacter[];
      const current = buildCharacterLayout(characters, listCharacterGroups(db));
      if (!sameCharacterLayout(current, baseItems)) return false;
    }
    items.forEach((item, index) => {
      if (item.type === 'character') {
        updateCharacter.run(null, index, item.id);
        return;
      }
      upsertGroup.run(item.id, item.name, index, now, now);
      item.members.forEach((id, memberIndex) => {
        updateCharacter.run(item.id, memberIndex, id);
      });
    });
    pruneEmptyCharacterGroups(db);
    return true;
  }).immediate();
}

export function renameCharacterGroup(db: Database.Database, id: string, name: string): CharacterGroup | null {
  const result = db.prepare('UPDATE character_groups SET name = ?, updated_at = ? WHERE id = ?')
    .run(name, new Date().toISOString(), id);
  if (result.changes === 0) return null;
  return db.prepare('SELECT id, name, sort_order, created_at, updated_at FROM character_groups WHERE id = ?')
    .get(id) as CharacterGroup;
}

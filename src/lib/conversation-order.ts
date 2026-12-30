import type Database from 'better-sqlite3';

/** 同一角色下对话列表的排序：sort_order 越小越靠前，由主人拖拽决定；并列时退回最近更新。 */
export const CONVERSATION_LIST_ORDER = 'sort_order ASC, updated_at DESC, created_at DESC, id DESC';

export function hasConversationRoomIdColumn(db: Database.Database): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>;
    return cols.some(col => col.name === 'room_id');
  } catch {
    return false;
  }
}

/** 新建 / 复制出的对话放到该角色列表最前面。 */
export function topConversationSortOrder(db: Database.Database, characterId: string): number {
  const sql = hasConversationRoomIdColumn(db)
    ? 'SELECT MIN(sort_order) AS min FROM conversations WHERE character_id = ? AND room_id IS NULL'
    : 'SELECT MIN(sort_order) AS min FROM conversations WHERE character_id = ?';
  const row = db.prepare(sql)
    .get(characterId) as { min: number | null };
  return row.min === null ? 0 : row.min - 1;
}

/** 新建的群聊对话放到该房间列表最前面。 */
export function topRoomConversationSortOrder(db: Database.Database, roomId: string): number {
  const row = db.prepare('SELECT MIN(sort_order) AS min FROM conversations WHERE room_id = ?')
    .get(roomId) as { min: number | null };
  return row.min === null ? 0 : row.min - 1;
}

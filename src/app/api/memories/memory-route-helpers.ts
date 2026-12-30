/**
 * /api/memories/[id] 路由的来源消息解析工具。
 * 路由文件只能导出 HTTP 方法，因此类型与查询助手放在这里，前端只需 `import type`。
 */
import type Database from 'better-sqlite3';
import type { Memory } from '@/types';

export interface MemorySourceMessage {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  /** 正文开头一段（空白折叠后约 160 字） */
  excerpt: string;
  created_at: string;
}

export interface MemorySources {
  messages: MemorySourceMessage[];
}

export type MemoryWithSources = Memory & { sources: MemorySources };

const MESSAGE_EXCERPT_CHARS = 160;

function toExcerpt(content: string): string {
  const chars = Array.from(content.replace(/\s+/g, ' ').trim());
  return chars.length > MESSAGE_EXCERPT_CHARS ? `${chars.slice(0, MESSAGE_EXCERPT_CHARS).join('')}…` : chars.join('');
}

/** 按 source_msg_ids 的原顺序排列查到的消息；查不到或不属于该角色的直接略过。 */
function orderByIds<T extends { id: string }>(ids: readonly string[], rows: readonly T[]): T[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  return ids.flatMap(id => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

/**
 * 读取记忆的来源消息片段（严格限定属于该角色对话的消息）。
 * id 列表经 json_each 传入，不受 SQLite 绑定变量个数限制。
 */
export function loadMemorySources(db: Database.Database, memory: Pick<Memory, 'character_id' | 'source_msg_ids'>): MemorySources {
  const sourceIds = Array.isArray(memory.source_msg_ids)
    ? memory.source_msg_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (sourceIds.length === 0) {
    return { messages: [] };
  }

  const messageRows = db.prepare(`
    SELECT m.id, m.conversation_id, m.role, m.content, m.created_at
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id = ? AND m.id IN (SELECT value FROM json_each(?))
  `).all(memory.character_id, JSON.stringify(sourceIds)) as Array<Omit<MemorySourceMessage, 'excerpt'> & { content: string }>;

  return {
    messages: orderByIds(sourceIds, messageRows).map(({ content, ...row }) => ({
      ...row,
      excerpt: toExcerpt(content),
    })),
  };
}

import type { Database } from 'better-sqlite3';
import type { Message } from '@/types';

export type MessageRow = {
  id: string;
  conversation_id: string;
  role: Message['role'];
  content: string;
  token_count: number;
  created_at: string;
  seq: number;
  metadata: string;
};

/** 按实际存储对话分桶，父子对话的展开或保留由调用方决定。 */
export function loadMessagesByConversation(db: Database, conversationIds: readonly string[]) {
  const buckets = new Map<string, MessageRow[]>();
  for (const id of conversationIds) buckets.set(id, []);

  // 每批 500 个参数，兼容 SQLite 的 999 参数限制。
  const batchSize = 500;
  for (let i = 0; i < conversationIds.length; i += batchSize) {
    const ids = conversationIds.slice(i, i + batchSize);
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT * FROM messages WHERE conversation_id IN (${placeholders}) ORDER BY created_at ASC, seq ASC`,
    ).all(...ids) as MessageRow[];
    for (const row of rows) buckets.get(row.conversation_id)?.push(row);
  }
  return buckets;
}

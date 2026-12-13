import type Database from 'better-sqlite3';
import type { Settings } from '@/types';
import { descendingMessageOrderSqlForChain } from '@/lib/conversation-chain';
import {
  loadPendingMemoryExtractionBatch,
  MEMORY_PROCESSED_SQL,
  type PendingMemoryExtractionBatch,
} from '@/lib/memory-extraction-scope';
import { enqueueExtraction } from '@/lib/memory-queue';

function shouldExtract(
  db: Database.Database,
  settings: Settings,
  { chain, scope, unprocessedUsers }: PendingMemoryExtractionBatch,
): boolean {
  if (!unprocessedUsers.length) return false;
  if (settings.memory_trigger_interval_enabled && unprocessedUsers.length >= settings.memory_interval) return true;

  if (settings.memory_trigger_keyword_enabled && settings.memory_trigger_keywords) {
    const keywords = settings.memory_trigger_keywords.split(',').map(keyword => keyword.trim()).filter(Boolean);
    const lastUserText = unprocessedUsers.at(-1)?.content || '';
    if (keywords.some(keyword => lastUserText.includes(keyword))) return true;
  }

  if (!settings.memory_trigger_time_enabled) return false;
  // 链式对话以可见范围内的消息顺序为准，导入的时间戳可能乱序。
  const lastProcessed = db.prepare(`
    SELECT created_at
    FROM messages
    WHERE ${scope.sql}
      AND role = 'user'
      AND (${MEMORY_PROCESSED_SQL})
    ORDER BY ${descendingMessageOrderSqlForChain(chain)}
    LIMIT 1
  `).get(...scope.params) as { created_at: string } | undefined;
  const lastTime = lastProcessed ? new Date(lastProcessed.created_at).getTime() : 0;
  return Date.now() - lastTime >= (settings.memory_trigger_time_hours || 24) * 60 * 60 * 1000;
}

/** 回复已保存并发出完成通知。后台判定失败不能把成功的回复变成聊天错误。 */
export function scheduleChatMemoryExtraction(
  db: Database.Database,
  conversationId: string,
  settings: Settings,
  onMemory: () => void,
): void {
  queueMicrotask(() => {
    try {
      const conversation = db.prepare('SELECT character_id, ignore_memory FROM conversations WHERE id = ?')
        .get(conversationId) as { character_id: string; ignore_memory: number } | undefined;
      if (!conversation || conversation.ignore_memory) return;

      const batch = loadPendingMemoryExtractionBatch(db, conversationId);
      if (!shouldExtract(db, settings, batch)) return;
      enqueueExtraction(conversation.character_id, conversationId, batch.extractionMessages);
      onMemory();
    } catch (error) {
      console.error('Memory trigger evaluation failed:', error);
    }
  });
}

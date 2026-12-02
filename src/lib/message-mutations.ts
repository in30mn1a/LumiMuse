import type Database from 'better-sqlite3';
import { parseMessageMetadata } from '@/lib/messages';
import { createMessageTokenCount, metadataWithTokenCountProvenance } from '@/lib/message-token-provenance';
import {
  buildChainMessageScope,
  descendingMessageOrderSqlForChain,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import type { MessageAttachment } from '@/types';

/**
 * 修改消息正文和（可选的）附件：重算 token，并同步 metadata.versions 里当前激活的版本，
 * 防止切换版本时覆盖编辑。消息 PUT 路由与 Agent 提案批准共用；调用方负责事务。
 *
 * 不自动 invalidate 该消息支撑的记忆：编辑原因多样（改错别字/调语气/补内容），
 * 自动 supersede 会误伤有效记忆；用户可在记忆管理页手动标记失效。
 */
export function applyMessageEdit(
  db: Database.Database,
  existing: Record<string, unknown>,
  edit: { content?: string; attachments?: unknown[] },
): void {
  let meta: Record<string, unknown> = parseMessageMetadata(existing.metadata);
  const versions = meta.versions as Array<{ content: string; token_count: number }> | undefined;
  const nextContent = edit.content ?? String(existing.content ?? '');

  if (edit.attachments !== undefined) {
    if (edit.attachments.length > 0) {
      meta.attachments = edit.attachments;
    } else {
      delete meta.attachments;
    }
  }
  const role = existing.role === 'assistant' || existing.role === 'system' ? existing.role : 'user';
  const tokenResult = createMessageTokenCount(
    nextContent,
    role,
    Array.isArray(meta.attachments) ? meta.attachments as MessageAttachment[] : undefined,
  );
  meta = metadataWithTokenCountProvenance(meta, tokenResult.provenance);

  if (versions && versions.length > 0) {
    const activeIdx = typeof meta.activeVersion === 'number' ? meta.activeVersion : 0;
    if (activeIdx >= 0 && activeIdx < versions.length) {
      versions[activeIdx] = { content: nextContent, token_count: tokenResult.tokenCount };
      meta.versions = versions;
    }
  }
  db.prepare('UPDATE messages SET content = ?, token_count = ?, metadata = ? WHERE id = ?')
    .run(nextContent, tokenResult.tokenCount, JSON.stringify(meta), existing.id);
}

/**
 * 删除一轮回复依据的联网资料，返回改动过的消息 id；目标不存在或不是助手消息时返回 null。
 *
 * 资料存在触发这轮回复的用户消息上（metadata.web_search，之后每轮都随历史进上下文），
 * 来源存在回复上（metadata.web_search_sources，只供界面展示）。两边一起清：
 * 只清来源会让界面看起来删了、资料却还在喂给角色。回复同一条用户消息的其它助手消息
 * 展示的也是这份资料，来源一并清掉。
 */
export function clearReplyWebSearch(db: Database.Database, assistantId: string): string[] | null {
  return db.transaction(() => {
    const assistant = db.prepare("SELECT conversation_id, seq FROM messages WHERE id = ? AND role = 'assistant'")
      .get(assistantId) as { conversation_id: string; seq: number } | undefined;
    if (!assistant) return null;

    // 回复物理上可能在子对话里、对应的用户消息在父对话里，沿链找
    const chain = resolveConversationChain(db, assistant.conversation_id);
    const scope = buildChainMessageScope(chain);
    // 与聊天组装一致：回复对应它之前最近的一条用户消息
    const user = db.prepare(`
      SELECT id, seq FROM messages
      WHERE ${scope.sql} AND role = 'user' AND seq < ?
      ORDER BY ${descendingMessageOrderSqlForChain(chain)}
      LIMIT 1
    `).get(...scope.params, assistant.seq) as { id: string; seq: number } | undefined;

    let rows: Array<{ id: string; metadata: unknown }>;
    if (user) {
      const nextUser = db.prepare(`SELECT MIN(seq) AS seq FROM messages WHERE ${scope.sql} AND role = 'user' AND seq > ?`)
        .get(...scope.params, user.seq) as { seq: number | null };
      rows = db.prepare(`
        SELECT id, metadata FROM messages
        WHERE ${scope.sql}
          AND (id IN (?, ?) OR (role = 'assistant' AND seq > ? AND seq < ?))
      `).all(...scope.params, user.id, assistantId, user.seq, nextUser.seq ?? Number.MAX_SAFE_INTEGER) as typeof rows;
    } else {
      rows = db.prepare('SELECT id, metadata FROM messages WHERE id = ?').all(assistantId) as typeof rows;
    }

    const update = db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');
    const cleared: string[] = [];
    for (const row of rows) {
      const meta = parseMessageMetadata(row.metadata);
      if (!Object.hasOwn(meta, 'web_search') && !Object.hasOwn(meta, 'web_search_sources')) continue;
      delete meta.web_search;
      delete meta.web_search_sources;
      update.run(JSON.stringify(meta), row.id);
      cleared.push(row.id);
    }
    return cleared;
  })();
}

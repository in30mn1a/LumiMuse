import type Database from 'better-sqlite3';
import { parseMessageMetadata } from '@/lib/messages';
import { createMessageTokenCount, metadataWithTokenCountProvenance } from '@/lib/message-token-provenance';
import { resolveMessageScope } from '@/lib/conversation-chain';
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

  delete meta.generation_stopped;
  delete meta.generation_stop_reason;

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

/** 在当前会话链清理同一次搜索的资料和来源。缺少标识的旧回复仅清自身来源。 */
export function clearReplyWebSearch(
  db: Database.Database,
  assistantId: string,
  conversationId?: string,
  expectedSearchId?: string | null,
) {
  return db.transaction(() => {
    const viewId = conversationId ?? (db.prepare('SELECT conversation_id FROM messages WHERE id = ?')
      .get(assistantId) as { conversation_id: string } | undefined)?.conversation_id;
    if (!viewId) return null;
    const scope = resolveMessageScope(db, viewId);
    const assistant = db.prepare(`
      SELECT metadata FROM messages WHERE ${scope.sql} AND id = ? AND role = 'assistant'
    `).get(...scope.params, assistantId) as { metadata: unknown } | undefined;
    if (!assistant) return null;

    const storedSearchId = parseMessageMetadata(assistant.metadata).web_search_id;
    const searchId = typeof storedSearchId === 'string' && storedSearchId ? storedSearchId : null;
    if (expectedSearchId !== undefined && expectedSearchId !== searchId) return { conflict: true };
    // 搜索标识随缓存替换，旧回复即使仍在同一提问旁也只匹配到它原来采用的资料。
    const rows = searchId ? db.prepare(`
      SELECT id, role, metadata FROM messages
      WHERE ${scope.sql} AND CASE WHEN json_valid(metadata) THEN
        (role = 'user' AND json_extract(metadata, '$.web_search.search_id') = ?)
        OR (role = 'assistant' AND json_extract(metadata, '$.web_search_id') = ?)
      ELSE 0 END
    `).all(...scope.params, searchId, searchId) as Array<{ id: string; role: string; metadata: unknown }>
      : [{ id: assistantId, role: 'assistant', metadata: assistant.metadata }];

    const update = db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');
    const cleared: string[] = [];
    let clearedSearchData = false;
    for (const row of rows) {
      const meta = parseMessageMetadata(row.metadata);
      if (row.role === 'user') {
        delete meta.web_search;
        clearedSearchData = true;
      } else {
        if (!Object.hasOwn(meta, 'web_search_id') && !Object.hasOwn(meta, 'web_search_sources')) continue;
        delete meta.web_search_id;
        delete meta.web_search_sources;
      }
      update.run(JSON.stringify(meta), row.id);
      cleared.push(row.id);
    }
    return { cleared, clearedSearchData, searchId };
  })();
}

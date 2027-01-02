import type Database from 'better-sqlite3';
import type { ChainScope } from '@/lib/conversation-chain';
import { serializeTypedMessages } from '@/lib/messages';
import { getSummaryCoverageIds } from '@/lib/summary-context-tokens';
import type { Message } from '@/types';

export interface HistoryUpperBound {
  seq: number;
  inclusive: boolean;
}

/**
 * 严格只读地加载包含最新总结的对话历史：
 * - 若最新总结带有 v1 `summarizedIds`，在 SQL 层通过 `json_each` 排除已覆盖消息与更早总结，并将该总结置于未覆盖历史之前；
 * - 否则回退到旧版 `seq >= lastSummary.seq` 边界；
 * - 可选 `upperBound` 支持包含（`seq <= ?`）或不含（`seq < ?`）锚点上界。
 */
export function loadSummaryAwareHistory(
  db: Database.Database,
  scope: ChainScope,
  ascendingMessageOrder: string,
  upperBound?: HistoryUpperBound,
): Message[] {
  const upperSql = upperBound
    ? (upperBound.inclusive ? 'AND seq <= ?' : 'AND seq < ?')
    : '';

  // 正常聊天定位全局最后一条 summary；分支生成则只取锚点之前的 summary，且不把锚点之后的消息送入上下文。
  const summarySql = `
    SELECT id, seq, metadata
    FROM messages
    WHERE ${scope.sql}
      ${upperSql}
      AND CASE WHEN json_valid(metadata)
               THEN json_extract(metadata, '$.isSummary') = 1
               ELSE 0 END
    ORDER BY seq DESC
    LIMIT 1
  `;
  const lastSummary = (upperBound
    ? db.prepare(summarySql).get(...scope.params, upperBound.seq)
    : db.prepare(summarySql).get(...scope.params)) as { id: string; seq: number; metadata: string | null } | undefined;

  const coveredIds = lastSummary ? getSummaryCoverageIds(lastSummary.metadata) : undefined;
  const historyFilterSql = lastSummary && coveredIds
    ? `AND (
        id = ?
        OR (
          COALESCE(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.isSummary') END, 0) != 1
          AND id NOT IN (SELECT value FROM json_each(?))
        )
      )`
    : lastSummary
      ? 'AND seq >= ?'
      : '';

  const historySql = [
    `SELECT * FROM messages WHERE ${scope.sql}`,
    historyFilterSql,
    upperSql,
    `ORDER BY ${ascendingMessageOrder}`,
  ].filter(Boolean).join(' ');

  const historyParams: Array<string | number> = [...scope.params];
  if (lastSummary && coveredIds) {
    historyParams.push(lastSummary.id, JSON.stringify(coveredIds));
  } else if (lastSummary) {
    historyParams.push(lastSummary.seq);
  }
  if (upperBound) historyParams.push(upperBound.seq);

  const history = serializeTypedMessages(
    db.prepare(historySql).all(...historyParams) as Message[],
  );
  if (coveredIds && lastSummary) {
    // 总结在等待期间可能被尾插；按实际覆盖ID保留并发消息，且把总结放在未覆盖历史之前。
    const summary = history.find(message => message.id === lastSummary.id);
    const uncovered = history.filter(message => message.id !== lastSummary.id && !message.metadata.isSummary);
    return summary ? [summary, ...uncovered] : uncovered;
  }

  return history;
}

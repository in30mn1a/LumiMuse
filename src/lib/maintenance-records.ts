import type { Database } from 'better-sqlite3';

const missingCharacter = 'character_id NOT IN (SELECT id FROM characters)';
const missingConversation = 'conversation_id NOT IN (SELECT id FROM conversations)';
const missingEmbeddingSource = `${missingCharacter} OR memory_id NOT IN (SELECT id FROM memories)`;

// 表名和条件全部来自固定清单，预览与清理共用同一段 SQL。
const coreRules = [
  { key: 'orphanMessages', from: `messages WHERE ${missingConversation}`, optional: false },
  { key: 'orphanConversations', from: `conversations WHERE ${missingCharacter}`, optional: false },
  { key: 'orphanMemories', from: `memories WHERE ${missingCharacter}`, optional: false },
  { key: 'orphanMemoryTasks', from: `memory_tasks WHERE ${missingConversation}`, optional: false },
  { key: 'orphanFts', from: 'messages_fts WHERE id NOT IN (SELECT id FROM messages)', optional: true },
] as const;

const memoryRules = [
  { key: 'orphanMemoryProfiles', from: `character_memory_profiles WHERE ${missingCharacter}`, optional: true },
  { key: 'orphanMemoryProfileVersions', from: `character_memory_profile_versions WHERE ${missingCharacter}`, optional: true },
  { key: 'orphanMemoryProfileUpdateTasks', from: `character_memory_profile_update_tasks WHERE ${missingCharacter}`, optional: true },
  { key: 'orphanMemoryEmbeddings', from: `memory_embeddings WHERE ${missingEmbeddingSource}`, optional: true },
  { key: 'orphanMemoryEmbeddingTasks', from: `memory_embedding_tasks WHERE ${missingEmbeddingSource}`, optional: true },
  { key: 'orphanMemoryExtractionCandidates', from: `memory_extraction_candidates WHERE ${missingCharacter}`, optional: true },
] as const;

const previewRules = [...coreRules, ...memoryRules];
// 沿用清理顺序，先处理候选、任务与版本，再处理对应的索引或画像。
const cleanupRules = [...coreRules, ...memoryRules.toReversed()];
type Rule = typeof previewRules[number];

function runRule(rule: Rule, action: () => number): number {
  if (!rule.optional) return action();
  try {
    return action();
  } catch {
    // 旧库可能没有全文索引或记忆扩展表。
    return 0;
  }
}

function count(db: Database, from: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get() as { n: number }).n;
}

export function countOrphans(db: Database) {
  const counts = {} as Record<Rule['key'], number>;
  let total = 0;
  for (const rule of previewRules) {
    counts[rule.key] = runRule(rule, () => count(db, rule.from));
    total += counts[rule.key];
  }
  return { ...counts, total };
}

function deleteOrphanConversations(db: Database, from: string): number {
  const rows = db.prepare(`SELECT id FROM ${from}`).all() as { id: string }[];
  let deleted = 0;
  // 分批避开 SQLite 绑定参数上限。随对话删除的消息和任务不额外计入 dbDeleted。
  const batchSize = 500;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const ids = rows.slice(offset, offset + batchSize).map(row => row.id);
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM messages WHERE conversation_id IN (${placeholders})`).run(...ids);
    db.prepare(`DELETE FROM memory_tasks WHERE conversation_id IN (${placeholders})`).run(...ids);
    deleted += db.prepare(`DELETE FROM conversations WHERE id IN (${placeholders})`).run(...ids).changes;
  }
  return deleted;
}

export function cleanOrphans(db: Database): number {
  return db.transaction(() => {
    let deleted = 0;
    for (const rule of cleanupRules) {
      deleted += runRule(rule, () => rule.key === 'orphanConversations'
        ? deleteOrphanConversations(db, rule.from)
        : db.prepare(`DELETE FROM ${rule.from}`).run().changes);
    }
    return deleted;
  })();
}

export function countRemainingRecords(db: Database) {
  return {
    conversations: count(db, 'conversations'),
    messages: count(db, 'messages'),
    memories: count(db, 'memories'),
    memory_tasks: count(db, 'memory_tasks'),
  };
}

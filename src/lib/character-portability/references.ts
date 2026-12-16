import * as crypto from 'crypto';
import { mergeIdLists } from '@/lib/works-catalog';
import { asRecord } from '@/lib/character-portability/format';

export function parseSourceIds(value: unknown): string[] {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && !!id) : [];
}

/** 仅保留本次迁移的来源，避免副本继续依赖原角色的消息或记忆。 */
function mappedSources(value: unknown, ids: ReadonlyMap<string, string | string[]>): string[] {
  return parseSourceIds(value).flatMap(id => ids.get(id) ?? []);
}

export function remapSourceMessageIds(value: unknown, ids: ReadonlyMap<string, string>): string {
  return JSON.stringify(mappedSources(value, ids));
}

export function remapWorkSourceIds(value: unknown, ids: ReadonlyMap<string, string | string[]>): string {
  return JSON.stringify(mergeIdLists(mappedSources(value, ids)));
}

export function remapProfileSnapshotCharacterId(snapshotJson: string, characterId: string): string {
  try {
    const snapshot = asRecord(JSON.parse(snapshotJson));
    return snapshot ? JSON.stringify({ ...snapshot, character_id: characterId }) : snapshotJson;
  } catch {
    // 复制时保留旧库中无法解析的原始快照，外部导入在写入前另作严格校验。
    return snapshotJson;
  }
}

/** metadata 中指向其他记忆的字段：归档摘要 ↔ 被覆盖条目、合并结果 ↔ 来源条目 */
const MEMORY_REF_KEYS = ['summarizedBy', 'mergedInto'] as const;
const MEMORY_REF_LIST_KEYS = ['coveredMemoryIds', 'mergedFromIds'] as const;
/** 归档、合并的批次 id：撤销按「角色 + 批次 id」查成员 */
const BATCH_ID_KEYS = ['archiveBatchId', 'mergeBatchId'] as const;

export function createReferenceMaps() {
  return {
    memoryIdMap: new Map<string, string>(),
    messageIdMap: new Map<string, string>(),
    batchIdMap: new Map<string, string>(),
    sourceCopies: new Map<string, string[]>(),
  };
}

/**
 * 导入会给记忆和消息换新 id，metadata 里指向它们的引用要同步改写，否则归档摘要、
 * 合并结果与被覆盖条目之间的链接全部断开：归档列表找不到摘要，Agent 会误判摘要缺失。
 * 批次 id 每次导入都换新，同一份备份导入同一角色两次时两份数据不共享批次，
 * 撤销一个批次不会动到另一份的条目。不在本次导入里的记忆/消息 id 原样保留。
 */
export function remapMemoryMetadataReferences(
  metadata: Record<string, unknown>,
  maps: ReturnType<typeof createReferenceMaps>,
): Record<string, unknown> {
  const remapId = (map: Map<string, string>, value: unknown) =>
    typeof value === 'string' ? map.get(value) ?? value : value;
  const remapList = (map: Map<string, string>, value: unknown) =>
    Array.isArray(value) ? value.map(item => remapId(map, item)) : value;
  const next: Record<string, unknown> = { ...metadata };

  for (const key of MEMORY_REF_KEYS) {
    if (key in next) next[key] = remapId(maps.memoryIdMap, next[key]);
  }
  for (const key of MEMORY_REF_LIST_KEYS) {
    if (key in next) next[key] = remapList(maps.memoryIdMap, next[key]);
  }
  for (const key of BATCH_ID_KEYS) {
    const batchId = next[key];
    if (typeof batchId !== 'string' || !batchId) continue;
    let mapped = maps.batchIdMap.get(batchId);
    if (!mapped) {
      mapped = crypto.randomUUID();
      maps.batchIdMap.set(batchId, mapped);
    }
    next[key] = mapped;
  }

  const supersededBy = asRecord(next.supersededBy);
  if (supersededBy) {
    next.supersededBy = {
      ...supersededBy,
      ...('memoryId' in supersededBy ? { memoryId: remapId(maps.memoryIdMap, supersededBy.memoryId) } : {}),
      ...('sourceMsgIds' in supersededBy ? { sourceMsgIds: remapList(maps.messageIdMap, supersededBy.sourceMsgIds) } : {}),
    };
  }
  const sourceInvalidation = asRecord(next.sourceInvalidation);
  if (sourceInvalidation) {
    next.sourceInvalidation = {
      ...sourceInvalidation,
      ...('messageId' in sourceInvalidation ? { messageId: remapId(maps.messageIdMap, sourceInvalidation.messageId) } : {}),
      ...('replacementMessageId' in sourceInvalidation
        ? { replacementMessageId: remapId(maps.messageIdMap, sourceInvalidation.replacementMessageId) }
        : {}),
    };
  }
  return next;
}

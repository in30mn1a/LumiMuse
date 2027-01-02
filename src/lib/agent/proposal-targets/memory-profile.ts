/**
 * 提案目标 · 角色记忆画像编辑与版本回滚（目标域 `memory_profile`）：
 * - op: 'update'：编辑画像 7 个业务字段的稀疏 patch，或为尚无画像的角色初始化画像。
 * - op: 'rollback'：回滚到指定历史版本 version_id（不新建版本，由 rollbackMemoryProfile 标 superseded）。
 * 创建时只写 agent_proposals / agent_proposal_items；批准与撤销都在显式 db 事务内核对快照后执行。
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { MAX_MEDIUM_TEXT } from '@/lib/schemas';
import {
  createMemoryProfileVersion,
  markProfileInitUndone,
  normalizeProfileSnapshotForRollback,
  patchMemoryProfile,
  readMemoryProfile,
  resolveNextManualProfileSource,
  rollbackMemoryProfile,
  type CharacterMemoryProfile,
  type MemoryProfilePatch,
} from '@/lib/memory-profile';
import {
  MAX_PROPOSAL_ITEMS,
  type CreateProposalOutcome,
  type MemoryProfileAfter,
  type MemoryProfileBusinessSnapshot,
  type ProposalBefore,
  type ProposalItemDescriptor,
  type ProposalRow,
} from '../proposal-descriptor';
import {
  MAX_REASON,
  MAX_SUMMARY,
  ProposalUndoConflict,
  checkEvidence,
  emptyApplyResult,
  evidenceSchema,
  resolveEvidenceMessages,
  savePreparedProposal,
  type ItemOutcome,
  type PreparedItem,
  type ProposalApplyResult,
  type ProposalCreateContext,
} from '../proposal-shared';

/** 文本长度上限与 schemas.ts 的 MAX_MEDIUM_TEXT 一致；非空 + trim 属于 Agent 提案自身的业务规则。 */
export const MAX_PROFILE_TEXT = MAX_MEDIUM_TEXT;
export const MAX_OPEN_THREADS = 100;
export const MAX_OPEN_THREAD_LENGTH = 500;

const profileFieldsSchema = z.strictObject({
  profile_name: z.string().optional().describe('画像名称，trim 后不超过 16384 字，传 "" 清空'),
  relationship_state: z.string().optional().describe('关系状态，trim 后不超过 16384 字，传 "" 清空'),
  recent_story_state: z.string().optional().describe('近期故事状态，trim 后不超过 16384 字，传 "" 清空'),
  emotional_baseline: z.string().optional().describe('情绪基线，trim 后不超过 16384 字，传 "" 清空'),
  open_threads: z.array(z.string()).optional()
    .describe(`进行中的话题完整列表：每项 trim 去空去重，最多 ${MAX_OPEN_THREADS} 项、单项不超过 ${MAX_OPEN_THREAD_LENGTH} 字；传 [] 清空`),
  user_profile_summary: z.string().optional().describe('用户画像摘要，trim 后不超过 16384 字，传 "" 清空'),
  pinned_summary: z.string().optional().describe('置顶摘要，trim 后不超过 16384 字，传 "" 清空'),
});

const memoryProfileItemSchema = z.strictObject({
  op: z.enum(['update', 'rollback']).describe('update 编辑或初始化画像字段；rollback 回滚到历史版本'),
  character_id: z.string().min(1).describe('目标角色 ID'),
  fields: profileFieldsSchema.optional().describe('仅 op=update：要修改的画像字段（至少 1 个有实际变化），rollback 禁止传入'),
  version_id: z.number().int().positive().optional().describe('仅 op=rollback 必填：目标历史版本 ID（来自 get_memory_profile 的 versions[].id）'),
  reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});

export const createMemoryProfileProposalSchema = z.strictObject({
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份记忆画像修改提案'),
  items: z.array(memoryProfileItemSchema).min(1).max(MAX_PROPOSAL_ITEMS)
    .describe(`画像修改项列表（1..${MAX_PROPOSAL_ITEMS} 项），同一角色在一份提案里只能出现一次`),
});
export type CreateMemoryProfileProposalInput = z.infer<typeof createMemoryProfileProposalSchema>;
type MemoryProfileItemInput = CreateMemoryProfileProposalInput['items'][number];
type MemoryProfileDescriptor = Extract<ProposalItemDescriptor, { target: 'memory_profile' }>;

const PROFILE_TEXT_FIELDS = [
  'profile_name',
  'relationship_state',
  'recent_story_state',
  'emotional_baseline',
  'user_profile_summary',
  'pinned_summary',
] as const;
const PROFILE_FIELDS = [
  'profile_name',
  'relationship_state',
  'recent_story_state',
  'emotional_baseline',
  'open_threads',
  'user_profile_summary',
  'pinned_summary',
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function emptyBusinessSnapshot(): MemoryProfileBusinessSnapshot {
  return {
    profile_name: '',
    relationship_state: '',
    recent_story_state: '',
    emotional_baseline: '',
    open_threads: [],
    user_profile_summary: '',
    pinned_summary: '',
  };
}

function toBusinessSnapshot(profile: CharacterMemoryProfile): MemoryProfileBusinessSnapshot {
  return {
    profile_name: profile.profile_name || '',
    relationship_state: profile.relationship_state || '',
    recent_story_state: profile.recent_story_state || '',
    emotional_baseline: profile.emotional_baseline || '',
    open_threads: [...profile.open_threads],
    user_profile_summary: profile.user_profile_summary || '',
    pinned_summary: profile.pinned_summary || '',
  };
}

/** 与 memory-profile.ts 的 hasProfileContent 一致：不含 profile_name。 */
function hasProfileContent(snapshot: MemoryProfileBusinessSnapshot): boolean {
  return (
    snapshot.relationship_state.trim().length > 0
    || snapshot.recent_story_state.trim().length > 0
    || snapshot.emotional_baseline.trim().length > 0
    || snapshot.open_threads.length > 0
    || snapshot.user_profile_summary.trim().length > 0
    || snapshot.pinned_summary.trim().length > 0
  );
}

function loadCharacterRow(db: Database.Database, characterId: string): { id: string; name: string } | undefined {
  return db.prepare('SELECT id, name FROM characters WHERE id = ?').get(characterId) as
    { id: string; name: string } | undefined;
}

interface RawProfileMeta {
  source_time: string | null;
  source_msg_ids: string | null;
  updated_at: string | null;
  rollback_revision: number;
  open_threads: string | null;
}

function loadRawProfileMeta(db: Database.Database, characterId: string): RawProfileMeta | undefined {
  return db.prepare('SELECT source_time, source_msg_ids, updated_at, rollback_revision, open_threads FROM character_memory_profiles WHERE character_id = ?')
    .get(characterId) as RawProfileMeta | undefined;
}

interface PrunedVersionRow {
  id: number;
  version_number: number;
  snapshot_json: string;
  reason: string;
  task_id: number | null;
  created_at: string;
  source_time: string | null;
  source_msg_ids: string | null;
  superseded: number;
}

/** 把批准时被 100 版上限裁掉的版本原样插回；若任一原 id 已被其它行占用，在写库前直接抛冲突。 */
function restorePrunedVersions(
  db: Database.Database,
  characterId: string,
  prunedVersions: readonly PrunedVersionRow[] | undefined,
): void {
  if (!Array.isArray(prunedVersions) || prunedVersions.length === 0) return;
  const occupiedStmt = db.prepare('SELECT id FROM character_memory_profile_versions WHERE id = ?');
  for (const row of prunedVersions) {
    if (occupiedStmt.get(row.id)) {
      throw new ProposalUndoConflict(`历史版本 id=${row.id} 已被新记录占用，不能安全恢复被裁剪的旧版本`);
    }
  }
  const insertPruned = db.prepare(`
    INSERT INTO character_memory_profile_versions (
      id, character_id, version_number, snapshot_json, reason, task_id, created_at, source_time, source_msg_ids, superseded
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of prunedVersions) {
    insertPruned.run(
      row.id, characterId, row.version_number, row.snapshot_json, row.reason, row.task_id,
      row.created_at, row.source_time, row.source_msg_ids, row.superseded,
    );
  }
}

function writeProfileSourceAndRevision(
  db: Database.Database,
  characterId: string,
  sourceTime: string | null,
  sourceMsgIds: string | null,
  bumpRevision: boolean,
): void {
  const revisionSql = bumpRevision ? ', rollback_revision = rollback_revision + 1' : '';
  db.prepare(`UPDATE character_memory_profiles SET source_time = ?, source_msg_ids = ?${revisionSql} WHERE character_id = ?`)
    .run(sourceTime, sourceMsgIds, characterId);
}

function loadMaxVersionId(db: Database.Database, characterId: string): number {
  const row = db.prepare('SELECT MAX(id) AS max_id FROM character_memory_profile_versions WHERE character_id = ?')
    .get(characterId) as { max_id: number | null };
  return row.max_id ?? 0;
}

function loadSupersededMap(db: Database.Database, characterId: string, minVersionNumber: number): Record<string, number> {
  const map: Record<string, number> = {};
  const rows = db.prepare(`
    SELECT id, superseded FROM character_memory_profile_versions
    WHERE character_id = ? AND version_number >= ? ORDER BY version_number ASC, id ASC
  `).all(characterId, minVersionNumber) as Array<{ id: number; superseded: number }>;
  for (const row of rows) {
    Object.defineProperty(map, String(row.id), {
      value: Number(row.superseded), enumerable: true, writable: true, configurable: true,
    });
  }
  return map;
}

function prepareUpdateItem(
  db: Database.Database,
  item: MemoryProfileItemInput,
  characterRow: { id: string; name: string },
  itemErrors: string[],
): { before: ProposalBefore; after: MemoryProfileAfter } | null {
  if (item.version_id !== undefined) itemErrors.push('update 项不能包含 version_id');
  if (!item.fields || typeof item.fields !== 'object') {
    itemErrors.push('update 项需要 fields（至少 1 个要修改的画像字段）');
    return null;
  }

  const current = readMemoryProfile(characterRow.id, db);
  const baseline = current ? toBusinessSnapshot(current) : emptyBusinessSnapshot();
  const after: MemoryProfileAfter = {};
  const rawFields = item.fields as Record<string, unknown>;

  for (const field of PROFILE_TEXT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(rawFields, field)) continue;
    const raw = rawFields[field];
    if (typeof raw !== 'string') {
      itemErrors.push(`${field} 必须是字符串`);
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed.length > MAX_PROFILE_TEXT) {
      itemErrors.push(`${field} 不能超过 ${MAX_PROFILE_TEXT} 字`);
      continue;
    }
    if (trimmed !== baseline[field]) after[field] = trimmed;
  }

  if (Object.prototype.hasOwnProperty.call(rawFields, 'open_threads')) {
    const raw = rawFields.open_threads;
    if (!Array.isArray(raw)) {
      itemErrors.push('open_threads 必须是字符串数组');
    } else {
      const trimmed = raw.map(v => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
      if (trimmed.some(v => v.length > MAX_OPEN_THREAD_LENGTH)) {
        itemErrors.push(`open_threads 单项不能超过 ${MAX_OPEN_THREAD_LENGTH} 字`);
      } else {
        const threads = [...new Set(trimmed)];
        if (threads.length > MAX_OPEN_THREADS) {
          itemErrors.push(`open_threads 去重去空后最多 ${MAX_OPEN_THREADS} 项`);
        } else if (!sameStringArray(threads, baseline.open_threads)) {
          after.open_threads = threads;
        }
      }
    }
  }

  if (itemErrors.length === 0 && Object.keys(after).length === 0) {
    itemErrors.push(current
      ? `对角色「${characterRow.name}」（${characterRow.id}）的记忆画像没有实际改动`
      : `角色「${characterRow.name}」尚无画像，传入字段全为空，没有实际改动`);
  }
  if (itemErrors.length > 0) return null;

  return {
    before: {
      memory_profile: {
        character_id: characterRow.id,
        character_name: characterRow.name,
        existed: current !== null,
        snapshot: current ? toBusinessSnapshot(current) : null,
      },
    },
    after,
  };
}

function prepareRollbackItem(
  db: Database.Database,
  item: MemoryProfileItemInput,
  characterRow: { id: string; name: string },
  itemErrors: string[],
): { before: ProposalBefore; after: { version_id: number } } | null {
  if (item.fields !== undefined) itemErrors.push('rollback 项不能包含 fields');
  if (item.version_id === undefined || !Number.isInteger(item.version_id) || item.version_id <= 0) {
    itemErrors.push('rollback 项需要正整数 version_id');
    return null;
  }

  const current = readMemoryProfile(characterRow.id, db);
  if (!current) {
    itemErrors.push(`角色「${characterRow.name}」（${characterRow.id}）尚无记忆画像，不能回滚版本`);
    return null;
  }

  const versionRow = db.prepare(`
    SELECT id, version_number, reason, created_at, snapshot_json
    FROM character_memory_profile_versions
    WHERE id = ? AND character_id = ?
  `).get(item.version_id, characterRow.id) as {
    id: number; version_number: number; reason: string; created_at: string; snapshot_json: string;
  } | undefined;
  if (!versionRow) {
    itemErrors.push(`目标版本 ${item.version_id} 不存在或不属于角色 ${characterRow.id}（请先用 get_memory_profile 传 include_versions: true 查询版本 ID）`);
    return null;
  }

  const targetSnapshot = normalizeProfileSnapshotForRollback(versionRow.snapshot_json) as MemoryProfileBusinessSnapshot;
  if (!hasProfileContent(targetSnapshot)) {
    itemErrors.push(`目标版本 v${versionRow.version_number}（id=${versionRow.id}）的内容为空，不能回滚到空画像版本`);
  }
  const currentSnapshot = toBusinessSnapshot(current);
  if (canonicalJson(targetSnapshot) === canonicalJson(currentSnapshot)) {
    itemErrors.push(`当前画像已与目标版本 v${versionRow.version_number}（id=${versionRow.id}）一致，没有实际改动`);
  }
  if (itemErrors.length > 0) return null;

  return {
    before: {
      memory_profile_rollback: {
        character_id: characterRow.id,
        character_name: characterRow.name,
        current: currentSnapshot,
        target_version: {
          id: versionRow.id,
          version_number: versionRow.version_number,
          reason: versionRow.reason,
          created_at: versionRow.created_at,
          snapshot: targetSnapshot,
        },
      },
    },
    after: { version_id: item.version_id },
  };
}

/** 创建角色记忆画像修改提案；整份属于同一角色时绑定该角色外键，跨角色则为 NULL。 */
export function createMemoryProfileProposal(
  db: Database.Database,
  input: CreateMemoryProfileProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  const claimedCharacters = new Map<string, number>();
  const prepared: PreparedItem[] = [];
  const ownerIds: Array<string | null> = [];

  input.items.forEach((item, index) => {
    const seq = index + 1;
    const itemErrors: string[] = [];
    const characterId = item.character_id.trim();
    if (!characterId) itemErrors.push('需要非空 character_id');
    const reason = item.reason.trim();
    if (!reason) itemErrors.push('缺少理由');

    const characterRow = characterId ? loadCharacterRow(db, characterId) : undefined;
    if (characterId && !characterRow) itemErrors.push(`角色不存在：${characterId}`);
    if (characterRow) {
      const claimedBy = claimedCharacters.get(characterRow.id);
      if (claimedBy !== undefined) {
        itemErrors.push(`角色「${characterRow.name}」已在第 ${claimedBy} 项中出现，同一份提案里同一角色只能出现一次`);
      } else {
        claimedCharacters.set(characterRow.id, seq);
      }
    }

    const resolvedEvidence = characterRow
      ? resolveEvidenceMessages(db, characterRow.id, item.evidence, itemErrors)
      : item.evidence;
    const evidence = checkEvidence(db, characterRow ? characterRow.id : null, resolvedEvidence, true, context.sessionId, itemErrors);

    let built: { before: ProposalBefore; after: unknown } | null = null;
    if (characterRow) {
      built = item.op === 'update'
        ? prepareUpdateItem(db, item, characterRow, itemErrors)
        : prepareRollbackItem(db, item, characterRow, itemErrors);
    }

    ownerIds.push(characterRow ? characterRow.id : null);
    if (itemErrors.length > 0 || !built || !characterRow) {
      for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
      return;
    }

    prepared.push({
      op: 'update',
      reason,
      evidence,
      confidence: item.confidence,
      before: built.before,
      after: built.after,
      state: 'pending',
      memoryTargets: [],
      candidateTarget: null,
      warning: null,
    });
  });

  if (errors.length > 0 || prepared.length !== input.items.length) {
    return { ok: false, errors: errors.length > 0 ? errors : ['提案项不完整'] };
  }

  const distinctOwners = new Set(ownerIds.filter((id): id is string => id !== null));
  const proposalCharacterId = ownerIds.every(id => id !== null) && distinctOwners.size === 1
    ? [...distinctOwners][0]
    : null;

  return savePreparedProposal(db, proposalCharacterId, summary, prepared, context);
}

// ─── 批准与撤销 ─────────────────────────────────────────────

function itemCharacterMismatch(proposal: ProposalRow, characterId: string): boolean {
  return proposal.character_id !== null && proposal.character_id !== characterId;
}

export function applyMemoryProfileItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: MemoryProfileDescriptor,
  now: string,
): ItemOutcome {
  if (descriptor.kind === 'memory_profile_update') {
    const target = descriptor.before;
    return db.transaction((): ItemOutcome => {
      if (itemCharacterMismatch(proposal, target.character_id)) {
        return { state: 'stale', detail: `画像角色 ${target.character_id} 与提案归属角色不一致，没有修改` };
      }
      if (!loadCharacterRow(db, target.character_id)) {
        return { state: 'stale', detail: `角色「${target.character_name}」（${target.character_id}）已删除，没有修改记忆画像` };
      }
      const current = readMemoryProfile(target.character_id, db);
      const currentSnapshot = current ? toBusinessSnapshot(current) : null;
      if (
        (current !== null) !== target.existed
        || canonicalJson(currentSnapshot) !== canonicalJson(target.snapshot)
      ) {
        return { state: 'stale', detail: `角色「${target.character_name}」的记忆画像在提案生成后已被改动，没有修改` };
      }

      const rawBefore = loadRawProfileMeta(db, target.character_id);
      const previousSourceTime = rawBefore?.source_time ?? null;
      const previousSourceMsgIds = rawBefore?.source_msg_ids ?? null;
      const previousUpdatedAt = rawBefore?.updated_at ?? null;
      const previousOpenThreadsRaw = rawBefore?.open_threads ?? null;

      // 必须在 patchMemoryProfile 覆盖 updated_at 之前计算信息时刻，legacy 画像才不会丢失原 updated_at 隐含的信息时刻。
      const nextSource = resolveNextManualProfileSource(target.character_id, now, db);
      patchMemoryProfile(target.character_id, descriptor.after as MemoryProfilePatch, db);
      writeProfileSourceAndRevision(db, target.character_id, nextSource.time, nextSource.messageIds ? JSON.stringify(nextSource.messageIds) : null, false);

      // createMemoryProfileVersion 满 100 版会裁掉最旧版本：先快照全部版本完整行，之后对比剩余 ID 精确记录被裁剪行以便撤销找回。
      const allVersionsBefore = db.prepare('SELECT * FROM character_memory_profile_versions WHERE character_id = ?')
        .all(target.character_id) as Array<{
        id: number; version_number: number; snapshot_json: string; reason: string;
        task_id: number | null; created_at: string; source_time: string | null;
        source_msg_ids: string | null; superseded: number;
      }>;
      const version = createMemoryProfileVersion(target.character_id, 'agent_proposal', undefined, db);
      const remainingIds = new Set(
        (db.prepare('SELECT id FROM character_memory_profile_versions WHERE character_id = ?').all(target.character_id) as Array<{ id: number }>)
          .map(r => Number(r.id)),
      );
      const capturedPrunedRows = allVersionsBefore
        .filter(row => !remainingIds.has(Number(row.id)))
        .map(row => ({
          id: Number(row.id),
          version_number: Number(row.version_number),
          snapshot_json: row.snapshot_json,
          reason: row.reason,
          task_id: row.task_id === null || row.task_id === undefined ? null : Number(row.task_id),
          created_at: row.created_at,
          source_time: row.source_time ?? null,
          source_msg_ids: row.source_msg_ids ?? null,
          superseded: Number(row.superseded ?? 0),
        }));

      const updated = readMemoryProfile(target.character_id, db)!;
      const rawAfter = loadRawProfileMeta(db, target.character_id)!;

      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          memory_profile: {
            character_id: target.character_id,
            existed_before: target.existed,
            snapshot: toBusinessSnapshot(updated),
            created_version_id: version.id,
            created_version_number: version.version_number,
            previous_source_time: previousSourceTime,
            previous_source_msg_ids: previousSourceMsgIds,
            previous_updated_at: previousUpdatedAt,
            previous_open_threads_raw: previousOpenThreadsRaw,
            applied_source_time: rawAfter.source_time,
            applied_source_msg_ids: rawAfter.source_msg_ids,
            applied_rollback_revision: rawAfter.rollback_revision,
            pruned_versions: capturedPrunedRows,
          },
        }),
      };
    }).immediate();
  }

  if (descriptor.kind === 'memory_profile_rollback') {
    const target = descriptor.before;
    const versionId = descriptor.after.version_id;
    return db.transaction((): ItemOutcome => {
      if (itemCharacterMismatch(proposal, target.character_id) || versionId !== target.target_version.id) {
        return { state: 'stale', detail: `画像回滚目标 ${target.character_id} 与提案记录不一致，没有回滚` };
      }
      if (!loadCharacterRow(db, target.character_id)) {
        return { state: 'stale', detail: `角色「${target.character_name}」（${target.character_id}）已删除，没有回滚画像` };
      }
      const current = readMemoryProfile(target.character_id, db);
      if (!current || canonicalJson(toBusinessSnapshot(current)) !== canonicalJson(target.current)) {
        return { state: 'stale', detail: `角色「${target.character_name}」的当前画像在提案生成后已被改动，没有回滚` };
      }
      const versionRow = db.prepare(`
        SELECT version_number, snapshot_json FROM character_memory_profile_versions WHERE id = ? AND character_id = ?
      `).get(versionId, target.character_id) as { version_number: number; snapshot_json: string } | undefined;
      if (
        !versionRow
        || versionRow.version_number !== target.target_version.version_number
        || canonicalJson(normalizeProfileSnapshotForRollback(versionRow.snapshot_json)) !== canonicalJson(target.target_version.snapshot)
      ) {
        return { state: 'stale', detail: `目标版本 ${versionId} 在提案生成后已被删除或改动，没有回滚` };
      }

      const rawBefore = loadRawProfileMeta(db, target.character_id);
      const previousSuperseded = loadSupersededMap(db, target.character_id, target.target_version.version_number);

      const restored = rollbackMemoryProfile(target.character_id, versionId, db);
      const rawAfter = loadRawProfileMeta(db, target.character_id)!;
      const appliedSuperseded = loadSupersededMap(db, target.character_id, target.target_version.version_number);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          memory_profile_rollback: {
            character_id: target.character_id,
            snapshot: toBusinessSnapshot(restored),
            previous_source_time: rawBefore?.source_time ?? null,
            previous_source_msg_ids: rawBefore?.source_msg_ids ?? null,
            previous_updated_at: rawBefore?.updated_at ?? null,
            previous_open_threads_raw: rawBefore?.open_threads ?? null,
            previous_superseded: previousSuperseded,
            applied_source_time: rawAfter.source_time,
            applied_source_msg_ids: rawAfter.source_msg_ids,
            applied_rollback_revision: rawAfter.rollback_revision,
            applied_max_version_id: loadMaxVersionId(db, target.character_id),
            applied_superseded: appliedSuperseded,
          },
        }),
      };
    }).immediate();
  }

  return { state: 'stale', detail: '未知画像提案类型' };
}

export function undoMemoryProfileItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: MemoryProfileDescriptor,
  result: ProposalApplyResult,
  onCommit?: (fn: () => void) => void,
): void {
  if (descriptor.kind === 'memory_profile_update') {
    const target = descriptor.before;
    let initUndoneCharacterId: string | null = null;
    db.transaction(() => {
      const applied = result.memory_profile;
      const current = readMemoryProfile(target.character_id, db);
      const rawNow = loadRawProfileMeta(db, target.character_id);
      if (
        itemCharacterMismatch(proposal, target.character_id)
        || !applied || applied.character_id !== target.character_id || !current || !rawNow
        || canonicalJson(toBusinessSnapshot(current)) !== canonicalJson(applied.snapshot)
        || (applied.applied_rollback_revision !== undefined && rawNow.rollback_revision !== applied.applied_rollback_revision)
        || (applied.applied_source_time !== undefined && rawNow.source_time !== applied.applied_source_time)
        || (applied.applied_source_msg_ids !== undefined && rawNow.source_msg_ids !== applied.applied_source_msg_ids)
      ) {
        throw new ProposalUndoConflict(`角色「${target.character_name}」的记忆画像在批准后又被改动或删除，不能撤销`);
      }

      // 已存在更新的版本（或更晚的后台更新）时拒绝撤销，避免抹掉后续画像演进。
      const laterVersion = db.prepare(`
        SELECT 1 FROM character_memory_profile_versions
        WHERE character_id = ? AND id <> ? AND (id > ? OR version_number > ?)
        LIMIT 1
      `).get(target.character_id, applied.created_version_id, applied.created_version_id, applied.created_version_number ?? applied.created_version_id);
      if (laterVersion) {
        throw new ProposalUndoConflict(`角色「${target.character_name}」在本次画像修改后又产生了新版本或更新，不能撤销`);
      }

      if (!applied.existed_before) {
        // 先完成全部 DB 删除与裁剪版本恢复校验，内部事务成功返回后才登记提交后递增撤销代数。
        // 这样一旦 restorePrunedVersions 等冲突导致回滚，内存代数绝不会脏增误伤在途任务。
        db.prepare('DELETE FROM character_memory_profile_versions WHERE id = ? AND character_id = ?')
          .run(applied.created_version_id, target.character_id);
        db.prepare('DELETE FROM character_memory_profiles WHERE character_id = ?').run(target.character_id);
        restorePrunedVersions(db, target.character_id, applied.pruned_versions);
        initUndoneCharacterId = target.character_id;
        return;
      }

      const beforeSnapshot = target.snapshot ?? emptyBusinessSnapshot();
      const restore: MemoryProfilePatch = {};
      for (const field of PROFILE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(descriptor.after, field)) {
          if (field === 'open_threads') restore.open_threads = [...beforeSnapshot.open_threads];
          else restore[field] = beforeSnapshot[field];
        }
      }
      patchMemoryProfile(target.character_id, restore, db);
      if ('open_threads' in descriptor.after && applied.previous_open_threads_raw !== undefined && applied.previous_open_threads_raw !== null) {
        db.prepare('UPDATE character_memory_profiles SET open_threads = ? WHERE character_id = ?')
          .run(applied.previous_open_threads_raw, target.character_id);
      }
      writeProfileSourceAndRevision(
        db,
        target.character_id,
        applied.previous_source_time ?? null,
        applied.previous_source_msg_ids ?? null,
        true,
      );
      if (applied.previous_updated_at) {
        db.prepare('UPDATE character_memory_profiles SET updated_at = ? WHERE character_id = ?')
          .run(applied.previous_updated_at, target.character_id);
      }
      db.prepare('DELETE FROM character_memory_profile_versions WHERE id = ? AND character_id = ?')
        .run(applied.created_version_id, target.character_id);
      restorePrunedVersions(db, target.character_id, applied.pruned_versions);
    }).immediate();
    if (initUndoneCharacterId !== null) {
      const characterId = initUndoneCharacterId as string;
      if (onCommit) onCommit(() => markProfileInitUndone(characterId, db));
      else markProfileInitUndone(characterId, db);
    }
    return;
  }

  if (descriptor.kind === 'memory_profile_rollback') {
    const target = descriptor.before;
    db.transaction(() => {
      const applied = result.memory_profile_rollback;
      const current = readMemoryProfile(target.character_id, db);
      const rawNow = loadRawProfileMeta(db, target.character_id);
      const targetVersionNumber = target.target_version.version_number;
      const supersededMatch = !applied || !applied.applied_superseded
        ? true
        : canonicalJson(loadSupersededMap(db, target.character_id, targetVersionNumber)) === canonicalJson(applied.applied_superseded);
      const maxVersionMatch = !applied || applied.applied_max_version_id === undefined
        ? true
        : loadMaxVersionId(db, target.character_id) === applied.applied_max_version_id;

      if (
        itemCharacterMismatch(proposal, target.character_id)
        || !applied || applied.character_id !== target.character_id || !current || !rawNow
        || canonicalJson(toBusinessSnapshot(current)) !== canonicalJson(applied.snapshot)
        || (applied.applied_rollback_revision !== undefined && rawNow.rollback_revision !== applied.applied_rollback_revision)
        || (applied.applied_source_time !== undefined && rawNow.source_time !== applied.applied_source_time)
        || (applied.applied_source_msg_ids !== undefined && rawNow.source_msg_ids !== applied.applied_source_msg_ids)
        || !supersededMatch
        || !maxVersionMatch
      ) {
        throw new ProposalUndoConflict(`角色「${target.character_name}」的记忆画像在回滚后又被改动或回滚，不能撤销本次回滚`);
      }

      patchMemoryProfile(target.character_id, { ...target.current, open_threads: [...target.current.open_threads] }, db);
      if (applied.previous_open_threads_raw !== undefined && applied.previous_open_threads_raw !== null) {
        db.prepare('UPDATE character_memory_profiles SET open_threads = ? WHERE character_id = ?')
          .run(applied.previous_open_threads_raw, target.character_id);
      }
      writeProfileSourceAndRevision(
        db,
        target.character_id,
        applied.previous_source_time ?? null,
        applied.previous_source_msg_ids ?? null,
        true,
      );
      if (applied.previous_updated_at) {
        db.prepare('UPDATE character_memory_profiles SET updated_at = ? WHERE character_id = ?')
          .run(applied.previous_updated_at, target.character_id);
      }
      const updateSuperseded = db.prepare(
        'UPDATE character_memory_profile_versions SET superseded = ? WHERE id = ? AND character_id = ?',
      );
      for (const [rawId, value] of Object.entries(applied.previous_superseded ?? {})) {
        const id = Number(rawId);
        if (Number.isInteger(id) && id > 0 && Number.isInteger(value)) updateSuperseded.run(value, id, target.character_id);
      }
    }).immediate();
    return;
  }

  throw new ProposalUndoConflict('未知的画像提案类型，不能撤销');
}

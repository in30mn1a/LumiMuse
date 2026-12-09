/**
 * 提案目标 · 角色卡修改 & 新建角色：
 * 集中管理创建校验、批准写入与冲突撤销。
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { LEGACY_CHARACTER_PROMPT_COLUMNS } from '@/lib/character-task-settings-migration';
import {
  applyCharacterCardCreate,
  applyCharacterCardUpdate,
  characterCardCreateSchema,
  characterCardUpdateSchema,
  completeCharacterCard,
  loadCharacterCard,
} from '../character-card';
import {
  CHARACTER_CARD_FIELDS,
  type CreatedCharacterSnapshot,
  type CreateProposalOutcome,
  type ProposalCharacterFields,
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
  requireCharacterId,
  requireCharacterIdForUndo,
  resolveEvidenceMessages,
  savePreparedProposal,
  type ItemOutcome,
  type ProposalApplyResult,
  type ProposalCreateContext,
} from '../proposal-shared';

export const createCharacterProposalSchema = z.strictObject({
  character_id: z.string().min(1).describe('要修改的角色 ID，先用 get_character 读取当前角色卡'),
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份角色卡提案'),
  fields: characterCardUpdateSchema.describe('只写需要修改的角色卡文本字段；空字符串清空，未提供的字段保持原值'),
  reason: z.string().max(MAX_REASON).describe('说明为什么这样修改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});
export type CreateCharacterProposalInput = z.infer<typeof createCharacterProposalSchema>;

export const createCharacterSchema = createCharacterProposalSchema.omit({ character_id: true }).extend({
  fields: characterCardCreateSchema.describe('新角色卡文本设定，name 必填；未提供的可选文本为空，不接受运行配置或头像'),
});
export type CreateCharacterInput = z.infer<typeof createCharacterSchema>;

type CharacterDescriptor = Extract<ProposalItemDescriptor, { target: 'character' }>;

/** 创建一项角色卡修改建议，沿用提案批准流程，创建时不写 characters。 */
export function createCharacterProposal(
  db: Database.Database,
  input: CreateCharacterProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const snapshot = loadCharacterCard(db, input.character_id);
  if (!snapshot) return { ok: false, errors: [`角色 ${input.character_id} 不存在`] };
  const errors: string[] = [];
  const summary = input.summary.trim();
  const reason = input.reason.trim();
  if (!summary) errors.push('缺少提案概述（summary）');
  if (!reason) errors.push('缺少理由');
  const changes = Object.fromEntries(CHARACTER_CARD_FIELDS
    .filter(field => input.fields[field] !== undefined && input.fields[field] !== snapshot[field])
    .map(field => [field, input.fields[field]]));
  if (Object.keys(changes).length === 0) errors.push(`对角色 ${input.character_id} 没有实际改动`);
  const resolvedEvidence = resolveEvidenceMessages(db, input.character_id, input.evidence, errors);
  const evidence = checkEvidence(db, input.character_id, resolvedEvidence, true, context.sessionId, errors);
  if (errors.length > 0) return { ok: false, errors };
  return savePreparedProposal(db, input.character_id, summary, [{
    op: 'update', reason, evidence, confidence: input.confidence,
    before: { character: { id: input.character_id, snapshot } }, after: changes,
    state: 'pending', memoryTargets: [], candidateTarget: null, warning: null,
  }], context);
}

/** 新角色在批准前不存在，创建提案不绑定角色外键，撤销后仍保留历史。 */
export function createCharacter(
  db: Database.Database,
  input: CreateCharacterInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const errors: string[] = [];
  const summary = input.summary.trim();
  const reason = input.reason.trim();
  if (!summary) errors.push('缺少提案概述（summary）');
  if (!reason) errors.push('缺少理由');
  const evidence = checkEvidence(db, null, input.evidence, true, context.sessionId, errors);
  if (errors.length > 0) return { ok: false, errors };
  return savePreparedProposal(db, null, summary, [{
    op: 'create', reason, evidence, confidence: input.confidence,
    before: { character_creation: { id: randomUUID().slice(0, 12) } }, after: completeCharacterCard(input.fields),
    state: 'pending', memoryTargets: [], candidateTarget: null, warning: null,
  }], context);
}

/**
 * 排序不算改动：在侧边栏拖动任意角色都会重写全部角色的 sort_order。
 * 兼容已迁出的提示词列。早于分组功能的快照按未分组处理。
 */
function isCreatedCharacterUnchanged(current: CreatedCharacterSnapshot, created: CreatedCharacterSnapshot): boolean {
  if (created.group_id === undefined && current.group_id != null) return false;
  return Object.entries(created).every(([key, value]) =>
    key === 'sort_order'
    || current[key] === value
    || (!Object.hasOwn(current, key) && LEGACY_CHARACTER_PROMPT_COLUMNS.some(column => column === key)));
}

export function applyCharacterItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: CharacterDescriptor,
  now: string,
): ItemOutcome {
  if (descriptor.kind === 'character_create') {
    if (proposal.character_id !== null) throw new Error('角色创建提案格式不正确');
    const id = descriptor.id;
    if (db.prepare('SELECT 1 FROM characters WHERE id = ?').get(id)) {
      return { state: 'stale', detail: `角色 ID ${id} 已被使用，没有创建` };
    }
    const fields = completeCharacterCard(characterCardCreateSchema.parse(descriptor.after));
    const created = applyCharacterCardCreate(db, id, fields, now);
    return {
      state: 'applied',
      indexIds: [],
      result: emptyApplyResult({ character: { id, snapshot: fields }, created_character: created }),
    };
  }

  const characterId = requireCharacterId(proposal);
  const target = descriptor.character;
  const current = loadCharacterCard(db, characterId);
  if (target.id !== characterId || !current || JSON.stringify(current) !== JSON.stringify(target.snapshot)) {
    return { state: 'stale', detail: `角色卡 ${target.id} 在提案生成后已被改动或删除，没有修改` };
  }
  applyCharacterCardUpdate(db, characterId, descriptor.after, now);
  return {
    state: 'applied',
    indexIds: [],
    result: emptyApplyResult({ character: { id: characterId, snapshot: loadCharacterCard(db, characterId)! } }),
  };
}

export function undoCharacterItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: CharacterDescriptor,
  result: ProposalApplyResult,
  now: string,
): void {
  if (descriptor.kind === 'character_create') {
    const id = descriptor.id;
    const current = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as CreatedCharacterSnapshot | undefined;
    if (proposal.character_id !== null || !result.created_character || result.created_character.id !== id
      || !current || !isCreatedCharacterUnchanged(current, result.created_character)) {
      throw new ProposalUndoConflict(`角色卡 ${id} 在创建后已被改动或删除，不能撤销`);
    }
    // 在删除事务内检查全部角色关联表；未来新增的数据也默认保留。
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    for (const { name } of tables) {
      const quotedName = `"${name.replaceAll('"', '""')}"`;
      const columns = db.prepare(`PRAGMA table_info(${quotedName})`).all() as { name: string }[];
      if (columns.some(column => column.name === 'character_id')
        && db.prepare(`SELECT 1 FROM ${quotedName} WHERE character_id = ? LIMIT 1`).get(id)) {
        throw new ProposalUndoConflict(`角色 ${id} 已有关联数据，不能撤销创建`);
      }
    }
    db.prepare('DELETE FROM characters WHERE id = ?').run(id);
    return;
  }

  const characterId = requireCharacterIdForUndo(proposal);
  const applied = result.character;
  const current = loadCharacterCard(db, characterId);
  if (!applied || descriptor.character.id !== characterId || applied.id !== characterId
    || !current || JSON.stringify(current) !== JSON.stringify(applied.snapshot)) {
    throw new ProposalUndoConflict(`角色卡 ${characterId} 在批准后又被改动或删除，不能撤销`);
  }
  const changedKeys = Object.keys(descriptor.after);
  const restore = Object.fromEntries(
    changedKeys.map(key => [key, descriptor.character.snapshot[key as keyof ProposalCharacterFields]]),
  );
  applyCharacterCardUpdate(db, characterId, restore, now);
}

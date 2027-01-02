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
  CHARACTER_CARD_COLUMNS,
  characterCardCreateSchema,
  characterCardUpdateSchema,
  completeCharacterCard,
  loadCharacterCard,
  matchesCharacterCardSnapshot,
} from '../character-card';
import {
  ALTERNATE_GREETINGS_FIELD,
  MAX_PROPOSAL_ITEMS,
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
  resolveEvidenceMessages,
  savePreparedProposal,
  type ItemOutcome,
  type PreparedItem,
  type ProposalApplyResult,
  type ProposalCreateContext,
} from '../proposal-shared';

const summarySchema = z.string().max(MAX_SUMMARY).describe('一句话概括这份角色卡提案');

const characterChangeSchema = z.strictObject({
  character_id: z.string().min(1).describe('要修改的角色 ID，先用 get_character 读取当前角色卡'),
  fields: characterCardUpdateSchema.describe('只写需要修改的角色卡文本字段；空字符串清空，未提供的字段保持原值'),
  reason: z.string().max(MAX_REASON).describe('说明为什么这样修改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});
type CharacterChange = z.infer<typeof characterChangeSchema>;

/** 单个角色沿用顶层字段，多个角色用 items。根节点保持普通对象：部分上游不接受顶层 anyOf。 */
export const createCharacterProposalSchema = z.strictObject({
  summary: summarySchema,
  items: z.array(characterChangeSchema).min(1).max(MAX_PROPOSAL_ITEMS).optional()
    .describe('批量修改多个角色时使用，每项一个角色；此时不要再写下面的单角色字段'),
  ...characterChangeSchema.partial().shape,
});
export type CreateCharacterProposalInput = z.infer<typeof createCharacterProposalSchema>;

export const createCharacterSchema = z.strictObject({
  summary: summarySchema,
  ...characterChangeSchema.omit({ character_id: true }).shape,
  fields: characterCardCreateSchema.describe('新角色卡文本设定，name 必填；未提供的可选文本为空，不接受运行配置或头像'),
});
export type CreateCharacterInput = z.infer<typeof createCharacterSchema>;

type CharacterDescriptor = Extract<ProposalItemDescriptor, { target: 'character' }>;

/** 两种写法统一成修改列表；混用或缺字段时返回错误说明。 */
function characterChanges(input: CreateCharacterProposalInput): CharacterChange[] | string {
  const { items, character_id, fields, reason, evidence, confidence } = input;
  if (items) {
    return [character_id, fields, reason, evidence, confidence].some(value => value !== undefined)
      ? '使用 items 时，character_id、fields、reason、evidence、confidence 要写进每一项，不能同时写在顶层'
      : items;
  }
  if (character_id === undefined || fields === undefined || reason === undefined || confidence === undefined) {
    return '修改一个角色时 character_id、fields、reason、confidence 都必填；修改多个角色时写进 items';
  }
  return [{ character_id, fields, reason, evidence, confidence }];
}

/** 校验一个角色的修改并读取修改前快照，不写 characters。 */
function prepareCharacterChange(
  db: Database.Database,
  change: CharacterChange,
  sessionId: string | null,
  errors: string[],
): PreparedItem | null {
  const { character_id: id, fields } = change;
  const snapshot = loadCharacterCard(db, id);
  if (!snapshot) {
    errors.push(`角色 ${id} 不存在`);
    return null;
  }
  const reason = change.reason.trim();
  if (!reason) errors.push('缺少理由');
  const changes = Object.fromEntries(CHARACTER_CARD_COLUMNS
    .filter(field => {
      if (fields[field] === undefined) return false;
      if (field === ALTERNATE_GREETINGS_FIELD) {
        return JSON.stringify(fields.alternate_greetings) !== JSON.stringify(snapshot.alternate_greetings ?? []);
      }
      return fields[field] !== snapshot[field];
    })
    .map(field => [field, fields[field]]));
  if (Object.keys(changes).length === 0) errors.push(`对角色 ${id} 没有实际改动`);
  const resolvedEvidence = resolveEvidenceMessages(db, id, change.evidence, errors);
  const evidence = checkEvidence(db, id, resolvedEvidence, true, sessionId, errors);
  return {
    op: 'update', reason, evidence, confidence: change.confidence,
    before: { character: { id, snapshot } }, after: changes,
    state: 'pending', memoryTargets: [], candidateTarget: null, warning: null,
  };
}

/**
 * 创建角色卡修改建议，每项一个角色，沿用提案批准流程，创建时不写 characters。
 * 任何一项不合法时整份不创建。多角色提案不绑定角色外键，删除其中一个角色不会连带删掉其他角色的修改历史。
 */
export function createCharacterProposal(
  db: Database.Database,
  input: CreateCharacterProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const changes = characterChanges(input);
  if (typeof changes === 'string') return { ok: false, errors: [changes] };
  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');
  const claims = new Map<string, number>();
  const prepared: PreparedItem[] = [];
  changes.forEach((change, index) => {
    const seq = index + 1;
    const itemErrors: string[] = [];
    // 批准和撤销都比较整张角色卡，同一角色拆成两项时后一项必然过期
    const claimedBy = claims.get(change.character_id);
    if (claimedBy !== undefined) itemErrors.push(`角色 ${change.character_id} 已在第 ${claimedBy} 项中修改，请合并成一项`);
    else claims.set(change.character_id, seq);
    const item = prepareCharacterChange(db, change, context.sessionId, itemErrors);
    if (item) prepared.push(item);
    errors.push(...itemErrors.map(message => (input.items ? `第 ${seq} 项：${message}` : message)));
  });
  if (errors.length > 0) return { ok: false, errors };
  return savePreparedProposal(db, changes.length === 1 ? changes[0].character_id : null, summary, prepared, context);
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

  // 多角色提案没有绑定角色，以每项快照里的角色为准
  const target = descriptor.character;
  const characterId = proposal.character_id ?? target.id;
  const current = loadCharacterCard(db, characterId);
  if (target.id !== characterId || !current || !matchesCharacterCardSnapshot(current, target.snapshot)) {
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

  const characterId = proposal.character_id ?? descriptor.character.id;
  const applied = result.character;
  const current = loadCharacterCard(db, characterId);
  if (!applied || descriptor.character.id !== characterId || applied.id !== characterId
    || !current || !matchesCharacterCardSnapshot(current, applied.snapshot)) {
    throw new ProposalUndoConflict(`角色卡 ${characterId} 在批准后又被改动或删除，不能撤销`);
  }
  const restore = Object.fromEntries(
    Object.keys(descriptor.after).map(key => {
      const field = key as keyof ProposalCharacterFields;
      // 旧版快照没有 alternate_greetings：撤销时还原为该列未改动的原值（当前值在字段未改时未变）
      const fallback = field === ALTERNATE_GREETINGS_FIELD ? (current.alternate_greetings ?? []) : current[field];
      const original = descriptor.character.snapshot[field];
      return [field, original !== undefined ? original : fallback];
    }),
  ) as ProposalCharacterFields;
  applyCharacterCardUpdate(db, characterId, restore, now);
}

import type Database from 'better-sqlite3';
import { characterUpdateSchema } from '@/lib/schemas';
import { normalizeAlternateGreetings, serializeAlternateGreetings } from '@/lib/alternate-greetings';
import { PRESET_ID_NONE } from '@/lib/prompt-presets';
import { nextTopLevelSortOrder } from '@/lib/character-group-store';
import {
  ALTERNATE_GREETINGS_FIELD,
  CHARACTER_CARD_FIELDS,
  type CharacterCardField,
  type CharacterCardSnapshot,
  type CreatedCharacterSnapshot,
  type ProposalCharacterFields,
} from './proposal-descriptor';

export { ALTERNATE_GREETINGS_FIELD, CHARACTER_CARD_FIELDS };
export type { CharacterCardField, CharacterCardSnapshot, CreatedCharacterSnapshot, ProposalCharacterFields };

/** 角色卡全部可编辑字段（11 个文本列 + 备用开场白 JSON 列）的固定列名与顺序。 */
export const CHARACTER_CARD_COLUMNS: readonly CharacterCardField[] = [...CHARACTER_CARD_FIELDS, ALTERNATE_GREETINGS_FIELD];

/** 与手动编辑使用相同的校验，未知字段直接拒绝，不补填未提供的字段。 */
export const characterCardUpdateSchema = characterUpdateSchema.pick({
  name: true, basic_info: true, personality: true, scenario: true, greeting: true,
  example_dialogue: true, system_prompt: true, other_info: true, image_tags: true,
  user_image_tags: true, image_prompt_other_requirements: true, alternate_greetings: true,
}).strict();

/** 创建必须有名称，其余文本沿用现有校验，完整保留输入。 */
export const characterCardCreateSchema = characterCardUpdateSchema.extend({
  name: characterUpdateSchema.shape.name.unwrap().refine(name => name.trim().length > 0, '角色名称不能为空'),
});

function encodeField(field: CharacterCardField, value: string | string[]): string {
  return field === ALTERNATE_GREETINGS_FIELD ? serializeAlternateGreetings(value) : String(value);
}

export function completeCharacterCard(fields: ProposalCharacterFields): CharacterCardSnapshot {
  const text = Object.fromEntries(CHARACTER_CARD_FIELDS.map(field => [field, fields[field] ?? '']));
  return { ...text, alternate_greetings: normalizeAlternateGreetings(fields.alternate_greetings) } as CharacterCardSnapshot;
}

/** 批准时创建，运行配置使用手动新建的默认值，排序依据批准时的列表。 */
export function applyCharacterCardCreate(
  db: Database.Database,
  id: string,
  fields: CharacterCardSnapshot,
  now: string,
): CreatedCharacterSnapshot {
  const nextSort = nextTopLevelSortOrder(db);
  const snapshot = completeCharacterCard(fields);
  db.prepare(`
    INSERT INTO characters (
      id, ${CHARACTER_CARD_COLUMNS.join(', ')}, active_preset_id, memory_chat_injection_mode,
      sort_order, created_at, updated_at
    ) VALUES (?, ${CHARACTER_CARD_COLUMNS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?)
  `).run(
    id,
    ...CHARACTER_CARD_COLUMNS.map(field => encodeField(field, snapshot[field] as string | string[])),
    PRESET_ID_NONE,
    'full',
    nextSort,
    now,
    now,
  );
  return db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as CreatedCharacterSnapshot;
}

/** 固定字段顺序，快照比较包含完整角色卡（含备用开场白数组），排除排序、时间及运行配置。 */
export function loadCharacterCard(db: Database.Database, id: string): CharacterCardSnapshot | null {
  const row = db.prepare(`SELECT ${CHARACTER_CARD_COLUMNS.join(', ')} FROM characters WHERE id = ?`)
    .get(id) as (Record<string, unknown> & { alternate_greetings?: unknown }) | undefined;
  if (!row) return null;
  const text = Object.fromEntries(CHARACTER_CARD_FIELDS.map(field => [field, row[field]]));
  return { ...text, alternate_greetings: normalizeAlternateGreetings(row.alternate_greetings) } as CharacterCardSnapshot;
}

/** 向后兼容旧版快照：snapshot.alternate_greetings 为 undefined 时跳过该字段比对。 */
export function matchesCharacterCardSnapshot(
  current: CharacterCardSnapshot,
  snapshot: CharacterCardSnapshot,
): boolean {
  for (const field of CHARACTER_CARD_FIELDS) {
    if (current[field] !== snapshot[field]) return false;
  }
  if (snapshot.alternate_greetings !== undefined) {
    if (JSON.stringify(current.alternate_greetings ?? []) !== JSON.stringify(snapshot.alternate_greetings)) return false;
  }
  return true;
}

/** 只写白名单里的指定字段；调用方在同一事务内完成快照检查。 */
export function applyCharacterCardUpdate(
  db: Database.Database,
  id: string,
  fields: ProposalCharacterFields,
  now: string,
): void {
  const keys = CHARACTER_CARD_COLUMNS.filter(field => fields[field] !== undefined);
  if (keys.length === 0) throw new Error('角色卡没有实际修改字段');
  const row = db.prepare('SELECT updated_at FROM characters WHERE id = ?').get(id) as { updated_at: string } | undefined;
  if (!row) throw new Error(`角色 ${id} 不存在`);
  // 与角色 PUT 相同：同毫秒保存也要推进时间，避免被当作未保存的空白草稿。
  const updatedAt = new Date(Math.max(Date.parse(now), Date.parse(row.updated_at) + 1)).toISOString();
  const values = keys.map(field => encodeField(field, fields[field]!));
  db.prepare(`UPDATE characters SET ${keys.map(field => `${field} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...values, updatedAt, id);
}

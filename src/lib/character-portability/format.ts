import { EMPTY_CHARACTER_STORED_TASK_MODELS, normalizeCharacterStoredTaskModels } from '@/lib/character-task-models';
import { parseSillyTavernWorldInfo, type ParsedLorebookDraft } from '@/lib/lorebook-portability';
import type { Character } from '@/types';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';

/**
 * 导出文件版本号集中维护点。
 *
 * 约定：
 *   - 当 export payload 的 schema 出现"新版本能读、旧代码读不了"的破坏性变更时，
 *     必须递增 EXPORT_VERSION，并在 CHANGELOG 里记录。
 *   - 兼容性扩展（仅新增可选字段、不改字段含义）不需要升级版本号。
 *   - import 端会拒绝 version > EXPORT_VERSION 的文件，提示用户升级应用，
 *     避免读到不认识的字段后写出半成品数据。
 *
 * 历史：
 *   - v4（当前）：每份导出带 `works`（作品片单，含已移除条目，跟随记忆导出）；旧版本会静默丢掉片单
 *     和主人移除的墓碑，必须拒绝降级导入。v1~v3 的备份照常导入，缺 `works` 时片单为空
 *   - v3：包含预设和条目，完整恢复默认选择与模型绑定；旧版本会忽略这些角色指令，必须拒绝降级导入
 *   - v2：包含 characters / memories / conversations / version / exported_at
 *   - v1（已淘汰，仍可被 import 兼容读取）：早期单角色格式
 */
export const EXPORT_VERSION = 4;

export type BackupParts = {
  includeCharacter: boolean;
  includeMemories: boolean;
  includeConversations: boolean;
  includeProfiles: boolean;
  includeEmbeddings: boolean;
};

/**
 * 安全提取字符串字段：拒绝非字符串值，避免 JSON 中注入对象 / 数组导致后续
 * 直接绑定到 SQLite 参数时抛出 TypeError 或写入异常数据。
 */
export function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

/**
 * 安全提取数组字段：非数组一律视为空数组。
 */
export function asArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? v as Record<string, unknown>
    : undefined;
}

/**
 * 安全提取对象数组字段：非数组视为空数组，并跳过 null / 非对象元素，
 * 避免后续按字段读取这些元素时抛出未捕获的 TypeError。
 */
export function asRecordArray<T>(v: unknown): T[] {
  return asArray<T>(v).filter(item => asRecord(item) !== undefined);
}

export function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export type CharacterDraft = Pick<Character,
  'name' |
  'avatar_url' |
  'basic_info' |
  'personality' |
  'scenario' |
  'greeting' |
  'example_dialogue' |
  'system_prompt' |
  'other_info' |
  'image_tags' |
  'user_image_tags' |
  'image_prompt_other_requirements' |
  'model_preset_bindings' |
  'lorebook_ids' |
  'memory_chat_injection_mode' |
  'reply_suggestions_enabled' |
  'background_provider_id' |
  'background_model' |
  'image_prompt_model' |
  'background_reasoning_by_model' |
  'image_prompt_reasoning_by_model'
>;

/**
 * 从 SillyTavern V2 / V3 角色卡提取内嵌的 `data.character_book`。
 * 非角色卡或未包含有效 character_book 时返回 null。
 */
export function extractEmbeddedCharacterBook(payload: unknown): ParsedLorebookDraft | null {
  const root = asRecord(payload);
  if (!root) return null;
  const data = asRecord(root.data);
  if (!data || !asRecord(data.character_book)) return null;
  const charName = asString(data.name).trim();
  const fallbackName = charName ? `${charName} Lorebook` : 'Imported Lorebook';
  return parseSillyTavernWorldInfo(data.character_book, fallbackName);
}

function firstText(...values: unknown[]): string {
  return values.map(value => asString(value)).find(value => value.trim()) ?? '';
}

/** 备份沿用 SQLite 的 0/1，角色编辑器使用布尔值。 */
export function readReplySuggestionsEnabled(value: unknown): boolean {
  return value === true || value === 1;
}

function tagsToText(value: unknown): string {
  return Array.isArray(value)
    ? value.filter(item => typeof item === 'string' && item.trim()).join(', ')
    : asString(value);
}

function joinSections(sections: Array<[string, string]>): string {
  return sections
    .filter(([, content]) => content.trim())
    .map(([title, content]) => `【${title}】\n${content.trim()}`)
    .join('\n\n');
}

export function normalizeCharacterCard(payload: unknown): CharacterDraft | null {
  const root = asRecord(payload);
  if (!root) return null;

  // V2 角色卡常在顶层同时携带旧版 name，优先采用 data 中的完整字段。
  const data = asRecord(root.data);
  const lumimuseCharacter = asRecord(root.character) ?? (asString(data?.name) ? undefined : root);
  if (lumimuseCharacter && asString(lumimuseCharacter.name)) {
    return {
      name: asString(lumimuseCharacter.name),
      avatar_url: firstText(lumimuseCharacter.avatar_url, lumimuseCharacter.avatar),
      basic_info: asString(lumimuseCharacter.basic_info),
      personality: asString(lumimuseCharacter.personality),
      scenario: asString(lumimuseCharacter.scenario),
      greeting: asString(lumimuseCharacter.greeting),
      example_dialogue: asString(lumimuseCharacter.example_dialogue),
      system_prompt: asString(lumimuseCharacter.system_prompt),
      other_info: asString(lumimuseCharacter.other_info),
      image_tags: asString(lumimuseCharacter.image_tags),
      user_image_tags: asString(lumimuseCharacter.user_image_tags),
      image_prompt_other_requirements: asString(lumimuseCharacter.image_prompt_other_requirements),
      reply_suggestions_enabled: readReplySuggestionsEnabled(lumimuseCharacter.reply_suggestions_enabled),
      memory_chat_injection_mode: normalizeCharacterMemoryChatInjectionMode(
        lumimuseCharacter.memory_chat_injection_mode,
      ),
      ...normalizeCharacterStoredTaskModels(lumimuseCharacter),
    };
  }

  if (!data || !asString(data.name)) return null;

  return {
    name: asString(data.name),
    avatar_url: firstText(data.avatar, data.avatar_url),
    basic_info: joinSections([
      ['角色描述', asString(data.description)],
      ['创作者', asString(data.creator)],
      ['版本', asString(data.character_version)],
    ]),
    personality: asString(data.personality),
    scenario: asString(data.scenario),
    greeting: firstText(data.first_mes, data.greeting),
    example_dialogue: firstText(data.mes_example, data.example_dialogue),
    system_prompt: asString(data.system_prompt),
    other_info: joinSections([
      ['历史后置指令', asString(data.post_history_instructions)],
      ['作者备注', asString(data.creator_notes)],
    ]),
    image_tags: tagsToText(data.tags),
    user_image_tags: '',
    image_prompt_other_requirements: '',
    memory_chat_injection_mode: 'full',
    reply_suggestions_enabled: false,
    ...EMPTY_CHARACTER_STORED_TASK_MODELS,
  };
}

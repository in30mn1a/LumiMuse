import { normalizeAlternateGreetings } from '@/lib/alternate-greetings';
import { EMPTY_CHARACTER_STORED_TASK_MODELS, normalizeCharacterStoredTaskModels } from '@/lib/character-task-models';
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
  'alternate_greetings' |
  'example_dialogue' |
  'system_prompt' |
  'other_info' |
  'image_tags' |
  'user_image_tags' |
  'image_prompt_other_requirements' |
  'model_preset_bindings' |
  'memory_chat_injection_mode' |
  'reply_suggestions_enabled' |
  'voice_id' |
  'voice_speed' |
  'voice_auto_play' |
  'background_provider_id' |
  'background_model' |
  'image_prompt_model' |
  'background_reasoning_by_model' |
  'image_prompt_reasoning_by_model'
>;

function firstText(...values: unknown[]): string {
  return values.map(value => asString(value)).find(value => value.trim()) ?? '';
}

/**
 * 角色卡里的 avatar 字段：只有可访问的 URL（http(s)://、data:image/、站内 / 路径）才直接引用；
 * SillyTavern 导出卡常见的 './avatar.png'、'avatar.png' 只是占位字符串，指向真实 PNG 文件本身，
 * 返回 '' 让导入逻辑保存 PNG 里的图片数据，避免角色头像变成不存在的相对路径。
 */
function firstAvatar(...values: unknown[]): string {
  return values
    .map(value => asString(value).trim())
    .find(value => (
      value.length > 0
      && value.toLowerCase() !== 'none'
      && (/^https?:\/\//i.test(value) || /^data:image\//i.test(value) || value.startsWith('/'))
    )) ?? '';
}

/** 备份沿用 SQLite 的 0/1，角色编辑器使用布尔值。 */
export function readReplySuggestionsEnabled(value: unknown): boolean {
  return value === true || value === 1;
}

export function readVoiceSpeed(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return 1.0;
  return Math.min(4, Math.max(0.25, Math.round(num * 100) / 100));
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
      avatar_url: firstAvatar(lumimuseCharacter.avatar_url, lumimuseCharacter.avatar),
      // V1 平铺卡或部分外部 JSON 没有 basic_info 而有 description：保留描述，不静默丢弃
      basic_info: 'basic_info' in lumimuseCharacter
        ? asString(lumimuseCharacter.basic_info)
        : asString(lumimuseCharacter.description),
      personality: asString(lumimuseCharacter.personality),
      scenario: asString(lumimuseCharacter.scenario),
      greeting: firstText(lumimuseCharacter.greeting, lumimuseCharacter.first_mes),
      alternate_greetings: normalizeAlternateGreetings(lumimuseCharacter.alternate_greetings),
      example_dialogue: firstText(lumimuseCharacter.example_dialogue, lumimuseCharacter.mes_example),
      system_prompt: asString(lumimuseCharacter.system_prompt),
      other_info: asString(lumimuseCharacter.other_info),
      image_tags: asString(lumimuseCharacter.image_tags),
      user_image_tags: asString(lumimuseCharacter.user_image_tags),
      image_prompt_other_requirements: asString(lumimuseCharacter.image_prompt_other_requirements),
      reply_suggestions_enabled: readReplySuggestionsEnabled(lumimuseCharacter.reply_suggestions_enabled),
      voice_id: asString(lumimuseCharacter.voice_id),
      voice_speed: readVoiceSpeed(lumimuseCharacter.voice_speed),
      voice_auto_play: readReplySuggestionsEnabled(lumimuseCharacter.voice_auto_play),
      memory_chat_injection_mode: normalizeCharacterMemoryChatInjectionMode(
        lumimuseCharacter.memory_chat_injection_mode,
      ),
      ...normalizeCharacterStoredTaskModels(lumimuseCharacter),
    };
  }

  // V1 平铺角色卡：没有 data 包装，字段直接在顶层（name / description / personality / first_mes / mes_example）。
  // 旧代码直接 return null 导致整张 V1 卡 description 等字段静默丢失。
  if (!data || !asString(data.name)) {
    if (asString(root.name)) {
      return {
        name: asString(root.name),
        avatar_url: firstAvatar(root.avatar, root.avatar_url),
        basic_info: asString(root.description),
        personality: asString(root.personality),
        scenario: asString(root.scenario),
        greeting: firstText(root.first_mes, root.greeting),
        alternate_greetings: normalizeAlternateGreetings(root.alternate_greetings),
        example_dialogue: firstText(root.mes_example, root.example_dialogue),
        system_prompt: asString(root.system_prompt),
        other_info: joinSections([
          ['历史后置指令', asString(root.post_history_instructions)],
          ['作者备注', asString(root.creator_notes)],
        ]),
        image_tags: tagsToText(root.tags),
        user_image_tags: '',
        image_prompt_other_requirements: '',
        memory_chat_injection_mode: 'full',
        reply_suggestions_enabled: false,
        ...EMPTY_CHARACTER_STORED_TASK_MODELS,
      };
    }
    return null;
  }

  const lumimuseExt = asRecord(asRecord(data.extensions)?.lumimuse);

  return {
    name: asString(data.name),
    avatar_url: firstAvatar(data.avatar, data.avatar_url),
    basic_info: lumimuseExt && typeof lumimuseExt.basic_info === 'string'
      ? lumimuseExt.basic_info
      : joinSections([
          ['角色描述', asString(data.description)],
          ['创作者', asString(data.creator)],
          ['版本', asString(data.character_version)],
        ]),
    personality: asString(data.personality),
    scenario: asString(data.scenario),
    greeting: firstText(data.first_mes, data.greeting),
    alternate_greetings: normalizeAlternateGreetings(data.alternate_greetings),
    example_dialogue: firstText(data.mes_example, data.example_dialogue),
    system_prompt: asString(data.system_prompt),
    other_info: lumimuseExt && typeof lumimuseExt.other_info === 'string'
      ? lumimuseExt.other_info
      : joinSections([
          ['历史后置指令', asString(data.post_history_instructions)],
          ['作者备注', asString(data.creator_notes)],
        ]),
    image_tags: lumimuseExt && typeof lumimuseExt.image_tags === 'string'
      ? lumimuseExt.image_tags
      : tagsToText(data.tags),
    user_image_tags: lumimuseExt ? asString(lumimuseExt.user_image_tags) : '',
    image_prompt_other_requirements: lumimuseExt ? asString(lumimuseExt.image_prompt_other_requirements) : '',
    memory_chat_injection_mode: lumimuseExt
      ? normalizeCharacterMemoryChatInjectionMode(lumimuseExt.memory_chat_injection_mode)
      : 'full',
    reply_suggestions_enabled: lumimuseExt
      ? readReplySuggestionsEnabled(lumimuseExt.reply_suggestions_enabled)
      : false,
    voice_id: lumimuseExt ? asString(lumimuseExt.voice_id) : '',
    voice_speed: lumimuseExt ? readVoiceSpeed(lumimuseExt.voice_speed) : 1.0,
    voice_auto_play: lumimuseExt ? readReplySuggestionsEnabled(lumimuseExt.voice_auto_play) : false,
    ...EMPTY_CHARACTER_STORED_TASK_MODELS,
  };
}

/** SillyTavern 角色卡中存在、但 LumiMuse 角色卡导入不会写入数据库的扩展字段清单。 */
const DROPPED_ST_FIELD_CHECKS: Array<{ key: string; present: (data: Record<string, unknown>) => boolean }> = [
  {
    key: 'character_book',
    present: data => asRecord(data.character_book) !== undefined || (Array.isArray(data.character_book) && data.character_book.length > 0),
  },
  {
    key: 'nickname',
    present: data => Boolean(asString(data.nickname).trim()),
  },
  {
    key: 'group_only_greetings',
    present: data => asArray(data.group_only_greetings).some(item => Boolean(asString(item).trim())),
  },
  {
    key: 'creator_notes_multilingual',
    present: data => {
      const record = asRecord(data.creator_notes_multilingual);
      return Boolean(record && Object.keys(record).length > 0);
    },
  },
  {
    key: 'regex_scripts',
    present: data => {
      const scripts = asRecord(data.extensions)?.regex_scripts;
      return Array.isArray(scripts) && scripts.length > 0;
    },
  },
];

/**
 * 检测外部角色卡（SillyTavern JSON 或从 PNG 提取的卡）里会被 LumiMuse 丢弃的字段。
 * LumiMuse 自身的备份格式（带 character / characters 键且无酒馆 spec）不报告，
 * 只对带有酒馆特征字段（data 对象 / spec / character_book 等）的卡做提示，避免误报自家备份。
 */
export function findDroppedSillyTavernCardFields(payload: unknown): string[] {
  const root = asRecord(payload);
  if (!root) return [];
  const data = asRecord(root.data);
  if (!data) return [];
  // 非酒馆卡（纯 LumiMuse 单角色导出也走 { character: ... }）时不提示
  const hasStMarker = typeof root.spec === 'string' || 'first_mes' in data || 'description' in data;
  if (!hasStMarker) return [];
  return DROPPED_ST_FIELD_CHECKS
    .filter(entry => entry.present(data))
    .map(entry => entry.key);
}

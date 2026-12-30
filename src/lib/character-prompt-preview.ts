import { estimateClientTokens } from '@/lib/token-counter-client';
import { hasSpresetRuntime, parseSpresetConfig } from '@/lib/spreset/config';
import type { Character, PresetEntry, PresetMarkerKey, PresetRole, PromptPreset } from '@/types';

export type PersonaPromptFieldKey =
  | 'system_prompt'
  | 'basic_info'
  | 'personality'
  | 'scenario'
  | 'other_info'
  | 'example_dialogue';

export type PersonaFieldKey = PersonaPromptFieldKey | 'greeting';

export interface PersonaTokenField {
  key: PersonaPromptFieldKey;
  labelKey: string;
  tokens: number;
}

export interface PersonaTokenBreakdown {
  systemPrompt: number;
  basicInfo: number;
  personality: number;
  scenario: number;
  otherInfo: number;
  exampleDialogue: number;
  /** First-turn opening message overhead (not recurring system prompt cost). */
  greeting: number;
  /** Sum of recurring persona prompt fields (excludes greeting). */
  personaTotal: number;
  fields: PersonaTokenField[];
  largestField: PersonaTokenField | null;
}

export type PersonaTokenInput = Partial<Pick<
  Character,
  'system_prompt' | 'basic_info' | 'personality' | 'scenario' | 'other_info' | 'example_dialogue' | 'greeting'
>>;

/**
 * Compute client-side token estimates for all persona fields without any server round trip.
 * Matches the recurring 6-field breakdown in ChatView / TokenBreakdownModal and tracks
 * `greeting` separately as first-turn overhead.
 */
export function estimatePersonaTokens(character: PersonaTokenInput | null | undefined): PersonaTokenBreakdown {
  const systemPrompt = character?.system_prompt ? estimateClientTokens(character.system_prompt) : 0;
  const basicInfo = character?.basic_info ? estimateClientTokens(character.basic_info) : 0;
  const personality = character?.personality ? estimateClientTokens(character.personality) : 0;
  const scenario = character?.scenario ? estimateClientTokens(character.scenario) : 0;
  const otherInfo = character?.other_info ? estimateClientTokens(character.other_info) : 0;
  const exampleDialogue = character?.example_dialogue ? estimateClientTokens(character.example_dialogue) : 0;
  const greeting = character?.greeting ? estimateClientTokens(character.greeting) : 0;

  const fields: PersonaTokenField[] = [
    { key: 'system_prompt', labelKey: 'editor.systemPrompt', tokens: systemPrompt },
    { key: 'basic_info', labelKey: 'editor.basicInfo', tokens: basicInfo },
    { key: 'personality', labelKey: 'editor.personality', tokens: personality },
    { key: 'scenario', labelKey: 'editor.scenario', tokens: scenario },
    { key: 'other_info', labelKey: 'editor.other', tokens: otherInfo },
    { key: 'example_dialogue', labelKey: 'editor.exampleDialogue', tokens: exampleDialogue },
  ];

  const personaTotal =
    systemPrompt
    + basicInfo
    + personality
    + scenario
    + otherInfo
    + exampleDialogue;

  let largestField: PersonaTokenField | null = null;
  for (const field of fields) {
    if (field.tokens > 0 && (!largestField || field.tokens > largestField.tokens)) {
      largestField = field;
    }
  }

  return {
    systemPrompt,
    basicInfo,
    personality,
    scenario,
    otherInfo,
    exampleDialogue,
    greeting,
    personaTotal,
    fields,
    largestField,
  };
}

export const PRESET_ID_NONE = '__none__';

export interface EffectivePresetResolution {
  presetId: string | null;
  source: 'modelBinding' | 'characterDefault';
  matchedModel: string | null;
}

function normalizePresetId(presetId: string | null | undefined): string | null {
  if (presetId == null || presetId === '' || presetId === PRESET_ID_NONE) {
    return null;
  }
  return presetId;
}

/**
 * Resolve the effective preset ID for a character + active model, mirroring
 * `resolveActivePreset` in `src/lib/prompt-presets.ts`.
 */
export function resolveEffectivePresetId(
  character: Pick<Character, 'active_preset_id' | 'model_preset_bindings'>,
  activeModel?: string | null,
): EffectivePresetResolution {
  const trimmedModel = typeof activeModel === 'string' ? activeModel.trim() : '';
  if (trimmedModel) {
    const bindings = character.model_preset_bindings ?? [];
    const matched = bindings.find(binding => binding.model.trim() === trimmedModel);
    if (matched) {
      return {
        presetId: normalizePresetId(matched.preset_id),
        source: 'modelBinding',
        matchedModel: trimmedModel,
      };
    }
  }

  return {
    presetId: normalizePresetId(character.active_preset_id),
    source: 'characterDefault',
    matchedModel: null,
  };
}

const EXAMPLE_MACRO_RE = /\{\{(user|char)\}\}/gi;
const EXAMPLE_START_LINE_RE = /^\s*<START>\s*$/i;

function substituteMacros(text: string, charName: string, userName = '用户'): string {
  const speakerChar = charName.trim() || '角色';
  return text.replace(EXAMPLE_MACRO_RE, (_, name: string) => (
    name.toLowerCase() === 'char' ? speakerChar : userName
  ));
}

/**
 * Client-side mirror of `renderExampleDialogue` in `src/lib/chat-prompt.ts:L182-L199`.
 */
export function renderExampleDialogueClient(raw: string, charName: string): string {
  const speakerChar = charName.trim() || '角色';
  const body = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => (EXAMPLE_START_LINE_RE.test(line) ? '' : line.trimEnd()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replace(EXAMPLE_MACRO_RE, (_, name: string) => (name.toLowerCase() === 'char' ? speakerChar : '用户'));
  if (!body) return '';

  return [
    '## 示例对话',
    `以下示例只用于示范${speakerChar}的说话风格和互动方式，各组相互独立，不是本次对话中已经发生的内容。示例里的事件、动作和用户说过的话都不能当作真实经历或已知信息，回复时也不要照搬原句。`,
    `<example_dialogue>\n${body}\n</example_dialogue>`,
  ].join('\n\n');
}

export interface CompiledPromptBlock {
  id: string;
  role: PresetRole;
  name: string;
  content: string;
  tokens: number;
  markerKey?: PresetMarkerKey | null;
  isPlaceholder?: boolean;
  inChatDepth?: number;
}

export interface CompiledPromptPreview {
  mode: 'standard' | 'preset';
  blocks: CompiledPromptBlock[];
  totalTokens: number;
  hasSpresetRuntime: boolean;
}

/**
 * Build standard mode compiled prompt preview matching `buildSystemPrompt` and
 * `renderExampleDialogue` in `src/lib/chat-prompt.ts:L120-L199`.
 */
export function buildStandardPromptPreview(
  character: Pick<
    Character,
    'name' | 'system_prompt' | 'basic_info' | 'personality' | 'scenario' | 'other_info' | 'example_dialogue'
  >,
  options?: { includeExampleDialogue?: boolean },
): CompiledPromptPreview {
  const includeExampleDialogue = options?.includeExampleDialogue !== false;
  let prompt = '';

  if (character.name) {
    prompt += `## 角色名称\n${character.name}\n\n`;
  }

  if (character.system_prompt) {
    prompt += `${character.system_prompt}\n\n`;
  }

  if (character.basic_info) {
    prompt += `## 基本信息\n${character.basic_info}\n\n`;
  }

  if (character.personality) {
    prompt += `## 角色性格\n${character.personality}\n\n`;
  }

  if (character.scenario) {
    prompt += `## 场景设定\n${character.scenario}\n\n`;
  }

  if (character.other_info) {
    prompt += `## 其他补充信息\n${character.other_info}\n\n`;
  }

  if (includeExampleDialogue && character.example_dialogue) {
    const rendered = renderExampleDialogueClient(character.example_dialogue, character.name);
    if (rendered) {
      prompt += `${rendered}\n\n`;
    }
  }

  const trimmed = prompt.trim();
  const blocks: CompiledPromptBlock[] = trimmed
    ? [
      {
        id: 'standard-system',
        role: 'system',
        name: 'System Prompt',
        content: trimmed,
        tokens: estimateClientTokens(trimmed),
      },
    ]
    : [];

  return {
    mode: 'standard',
    blocks,
    totalTokens: blocks.reduce((sum, block) => sum + block.tokens, 0),
    hasSpresetRuntime: false,
  };
}

function renderPresetEntryBlock(
  entry: PresetEntry,
  character: Pick<
    Character,
    'name' | 'system_prompt' | 'basic_info' | 'personality' | 'scenario' | 'other_info' | 'example_dialogue'
  >,
  userName: string,
): CompiledPromptBlock | null {
  const base = {
    id: entry.id,
    role: entry.role,
    name: entry.name || entry.marker_key || entry.role,
    markerKey: entry.marker_key ?? null,
    ...(entry.injection_position === 1 ? { inChatDepth: entry.injection_depth } : {}),
  };

  switch (entry.marker_key) {
    case null:
    case undefined: {
      const text = substituteMacros(entry.content, character.name, userName).trim();
      if (!text) return null;
      return { ...base, content: text, tokens: estimateClientTokens(text) };
    }
    case 'charDescription': {
      const parts = [character.system_prompt, character.basic_info].filter(s => s && s.trim());
      if (parts.length === 0) return null;
      const content = parts.join('\n\n');
      return { ...base, content, tokens: estimateClientTokens(content) };
    }
    case 'charPersonality': {
      const text = character.personality?.trim();
      if (!text) return null;
      const content = `## 角色性格\n${text}`;
      return { ...base, content, tokens: estimateClientTokens(content) };
    }
    case 'scenario': {
      const text = character.scenario?.trim();
      if (!text) return null;
      const content = `## 场景设定\n${text}`;
      return { ...base, content, tokens: estimateClientTokens(content) };
    }
    case 'dialogueExamples': {
      const raw = character.example_dialogue?.trim();
      if (!raw) return null;
      const body = substituteMacros(raw, character.name, userName);
      const content = `## 示例对话\n\n${body}`;
      return { ...base, content, tokens: estimateClientTokens(content) };
    }
    case 'chatHistory':
    case 'memoryPackage': {
      return {
        ...base,
        content: '',
        tokens: 0,
        isPlaceholder: true,
      };
    }
    default: {
      const text = substituteMacros(entry.content, character.name, userName).trim();
      if (!text) return null;
      return { ...base, content: text, tokens: estimateClientTokens(text) };
    }
  }
}

/**
 * Build preset mode compiled prompt preview matching marker rendering in
 * `src/lib/prompt-preset-assembler.ts:L122-L160`.
 */
export function buildPresetPromptPreview(
  character: Pick<
    Character,
    'name' | 'system_prompt' | 'basic_info' | 'personality' | 'scenario' | 'other_info' | 'example_dialogue'
  >,
  preset: Pick<PromptPreset, 'extensions'>,
  entries: PresetEntry[],
  options?: { userName?: string },
): CompiledPromptPreview {
  const userName = options?.userName ?? '用户';
  const enabledEntries = entries
    .filter(entry => entry.enabled)
    .sort((a, b) => a.sort_order - b.sort_order);

  const relativeEntries = enabledEntries.filter(entry => entry.injection_position !== 1);
  const inChatEntries = enabledEntries
    .filter(entry => entry.injection_position === 1)
    .sort((a, b) => b.injection_depth - a.injection_depth || a.injection_order - b.injection_order);

  const blocks: CompiledPromptBlock[] = [];
  let insertedInChat = false;

  for (const entry of relativeEntries) {
    const rendered = renderPresetEntryBlock(entry, character, userName);
    if (rendered) blocks.push(rendered);
    if (entry.marker_key === 'chatHistory' && inChatEntries.length > 0) {
      for (const inChat of inChatEntries) {
        const renderedInChat = renderPresetEntryBlock(inChat, character, userName);
        if (renderedInChat) blocks.push(renderedInChat);
      }
      insertedInChat = true;
    }
  }

  if (!insertedInChat && inChatEntries.length > 0) {
    for (const inChat of inChatEntries) {
      const renderedInChat = renderPresetEntryBlock(inChat, character, userName);
      if (renderedInChat) blocks.push(renderedInChat);
    }
  }

  return {
    mode: 'preset',
    blocks,
    totalTokens: blocks.reduce((sum, block) => sum + block.tokens, 0),
    hasSpresetRuntime: hasSpresetRuntime(parseSpresetConfig(preset.extensions)),
  };
}

import type { Character, Message, Settings } from '@/types';
import type { ChatMessage } from '@/lib/api-client';
import { buildCurrentTimeInstruction, buildTimestampAnchoredTimeInstruction, type ChatTimeContext } from '@/lib/chat-time';
import { renderBehaviorPill } from '@/lib/behavior-pill';
import { replySuggestionInstruction } from '@/lib/reply-suggestions';
import { DEFAULT_MEMORY_PACKAGE_TOKEN_BUDGET } from '@/lib/memory-prompt-contract';
import {
  buildUserNameMappingInstruction,
  OTHER_INFO_SECTION_TITLE,
  renderExampleDialogue,
} from '@/lib/character-prompt-sections';
import { buildHistoryMessages, buildPromptInstructions, finishPrompt, normalizeMemoryContextText } from '@/lib/prompt-messages';
import { assemblePresetPrompt } from '@/lib/prompt-preset-assembler';
import { hasSpresetRuntime, parseSpresetConfig } from '@/lib/spreset/config';
import type { RunPresetChatParams } from '@/lib/spreset/runtime';
import {
  buildCharacterMacroContext,
  createStMacroState,
  renderStMacros,
  resolveUserName,
} from '@/lib/st-macros';
import { estimateTokens } from '@/lib/token-counter';

interface ChatPromptInput {
  character: Character;
  messages: Message[];
  settings: Settings;
  memories: string[] | string;
  memoryIsStable: boolean;
  worksCatalogText: string;
  timeContext?: ChatTimeContext;
  behaviorPill?: string;
  generationType: 'normal' | 'regenerate';
  signal?: AbortSignal;
  /**
   * 派生请求（如快捷回复刷新）覆盖 SPreset 的附加指令，并让预设正文组装不重复携带角色自带建议指令；
   * 主聊天不传此字段，行为与之前逐字节一致。
   */
  spresetReplyInstructionOverride?: string;
}

/** 回合只提供原始上下文。预设选择、脚本指令及失败后的重新组装都在这里完成。 */
export async function assembleChatPrompt(input: ChatPromptInput) {
  const { character, messages, settings, timeContext, worksCatalogText, generationType } = input;
  const userName = resolveUserName(settings.user_name);
  // 到组装前才渲染，检索、联网和落库都拿不到行为药丸。
  const behaviorPillText = renderBehaviorPill(input.behaviorPill ?? '', { charName: character.name, userName });
  const { resolveActivePreset, listEntries } = await import('@/lib/prompt-presets');
  const preset = resolveActivePreset(character, settings.model);
  const strip = {
    storyPlotStrip: preset?.story_plot_strip === true,
    stripTags: preset?.strip_tags ?? [],
  };
  if (!preset) {
    const standard = await assemblePrompt(
      character, messages, settings, input.memories, timeContext, input.memoryIsStable, worksCatalogText, behaviorPillText,
    );
    return { ...strip, messages: standard, runPlugin: null };
  }

  // 传入完整条目列表（含已禁用条目），以便组装器区分「无 charOtherInfo 标记（走兜底）」与「显式禁用 charOtherInfo 标记（不注入）」。
  const entries = listEntries(preset.id);
  const memoryText = resolveMemoryText(input.memories, settings);
  const useRuntime = hasSpresetRuntime(parseSpresetConfig(preset.extensions));
  const replyInstructionOverride = input.spresetReplyInstructionOverride;
  const replyInstruction = replyInstructionOverride !== undefined
    ? (useRuntime ? replyInstructionOverride : '')
    : useRuntime && character.reply_suggestions_enabled
      ? replySuggestionInstruction(Boolean(settings.image_gen?.enabled && settings.image_gen.inline_prompt))
      : '';
  let staleUser: ChatMessage | undefined;
  const assemble = (ignoreRequestProcessor: boolean, deferredReplyInstruction = replyInstruction) => assemblePresetPrompt(
    replyInstructionOverride !== undefined ? { ...character, reply_suggestions_enabled: false } : character,
    messages, settings, memoryText, timeContext, preset, entries,
    {
      userName, generationType, ignoreRequestProcessor, worksCatalogText, behaviorPillText, deferredReplyInstruction,
      onStaleUser: user => { staleUser = user; },
    },
  );
  const assembled = await assemble(false);
  if (!useRuntime) {
    return { ...strip, messages: assembled, runPlugin: null };
  }

  const { initializeSandbox } = await import('@/lib/spreset/sandbox');
  await initializeSandbox();
  const { createPresetRuntime, restoreDroppedImages, runPresetChat } = await import('@/lib/spreset/runtime');
  if (input.signal?.aborted) return null;
  const runtime = createPresetRuntime(preset, entries, { userName, charName: character.name });
  if (!runtime) return { ...strip, messages: replyInstruction ? await assemble(true, '') : assembled, runPlugin: null };
  try {
    const result = runtime.buildRequest(assembled, settings);
    let request = result.request;
    if (result.error) {
      // 只在请求脚本失败时按无脚本语义重装；不再压缩，保留原工具、采样参数及图片。
      console.warn('[spreset] FinalRequestProcessing 失败，使用未改写请求:', result.error);
      request = restoreDroppedImages({ ...request, messages: await assemble(true) }, assembled);
    }
    // 含协议控制符的中间消息不暴露给回合层，只交付一次性工具循环。
    const runPlugin = (params: Pick<RunPresetChatParams, 'settings' | 'callbacks' | 'complete' | 'onRawReply' | 'executeNonReplyTools'>) =>
      runPresetChat({ runtime, request, replyInstruction, staleUser, ...params });
    return { ...strip, runPlugin };
  } catch (error) {
    // 正常返回后由工具循环负责释放；组装中断时仍由这里持有沙箱。
    runtime.dispose();
    if (input.signal?.aborted) return null;
    throw error;
  }
}

function resolveMemoryText(memories: string[] | string, settings: Settings): string {
  if (!settings.memory_inject) return '';
  return typeof memories === 'string' ? memories.trim() : renderLegacyMemoryContext(memories, settings);
}

function memoryPackageTokenBudget(settings: Settings): number {
  const budget = Number(settings.memory_engine?.memory_package_token_budget);
  return Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_MEMORY_PACKAGE_TOKEN_BUDGET;
}

function renderLegacyMemoryContext(memories: string[], settings: Settings): string {
  const selected: string[] = [];
  const budget = memoryPackageTokenBudget(settings);

  for (const memory of memories) {
    const content = memory.trim();
    if (!content) continue;

    const next = [...selected, content];
    const candidateText = normalizeMemoryContextText(
      `### 本轮相关回忆\n${next.map(item => `- ${item}`).join('\n')}`,
    );
    if (estimateTokens(candidateText) <= budget) {
      selected.push(content);
    }
  }

  if (selected.length === 0) return '';
  return `### 本轮相关回忆\n${selected.map(item => `- ${item}`).join('\n')}`;
}

function buildSystemPrompt(
  character: Character,
  exampleDialogue: string,
  memoryText: string,
  worksCatalogText: string,
  instructions: string,
  expandField: (raw: string, slot: string) => string,
  userNameMappingNote: string,
): string {
  let prompt = '';

  if (character.name) {
    prompt += `## 角色名称\n${character.name}\n\n`;
  }

  if (character.system_prompt) {
    prompt += `${expandField(character.system_prompt, 'system_prompt')}\n\n`;
  }

  if (character.basic_info) {
    prompt += `## 基本信息\n${expandField(character.basic_info, 'basic_info')}\n\n`;
  }

  if (character.personality) {
    prompt += `## 角色性格\n${expandField(character.personality, 'personality')}\n\n`;
  }

  if (character.scenario) {
    prompt += `## 场景设定\n${expandField(character.scenario, 'scenario')}\n\n`;
  }

  if (character.other_info) {
    prompt += `${OTHER_INFO_SECTION_TITLE}\n${expandField(character.other_info, 'other_info')}\n\n`;
  }

  if (exampleDialogue) {
    prompt += `${exampleDialogue}\n\n`;
  }

  if (memoryText) {
    prompt += `${normalizeMemoryContextText(memoryText)}\n\n`;
  }

  // 作品片单固定跟在记忆槽位之后：片单变化时不会让前面的全量记忆缓存失效。
  // 检索模式下记忆移到尾部块，片单仍留在这里，所以它始终在稳定前缀里。
  if (worksCatalogText) {
    prompt += `${worksCatalogText}\n\n`;
  }

  return prompt + instructions + (userNameMappingNote ? `\n\n${userNameMappingNote}` : '');
}

export { renderExampleDialogue } from '@/lib/character-prompt-sections';

export interface StaticContextBudget {
  availableBudget: number;
  baseSystemTokens: number;
  reservedHistoryFloor: number;
  staticContextBudget: number;
}

const HISTORY_FLOOR_RATIO = 0.35;
const HISTORY_FLOOR_MIN_TARGET = 4096;
const HISTORY_FLOOR_SMALL_WINDOW_RATIO = 0.5;
const STATIC_CONTEXT_SEPARATOR_MARGIN = 16;

/**
 * 计算静态上下文（记忆包 + 作品片单）的安全预算：
 * 从 availableBudget 中扣除基础系统提示词和保底对话历史空间，
 * 确保长会话中最近几轮对话不会被全量记忆或片单挤出上下文。
 */
export function computeStaticContextBudget(
  availableBudget: number,
  baseSystemTokens: number,
): StaticContextBudget {
  const safeAvailable = Math.max(0, Math.floor(availableBudget));
  const safeBase = Math.max(0, Math.floor(baseSystemTokens));
  const remainingAfterSystem = Math.max(0, safeAvailable - safeBase);
  const reservedHistoryFloor = Math.min(
    remainingAfterSystem,
    Math.max(
      Math.min(HISTORY_FLOOR_MIN_TARGET, Math.floor(remainingAfterSystem * HISTORY_FLOOR_SMALL_WINDOW_RATIO)),
      Math.floor(safeAvailable * HISTORY_FLOOR_RATIO),
    ),
  );
  const rawStaticBudget = Math.max(0, remainingAfterSystem - reservedHistoryFloor);
  const staticContextBudget = rawStaticBudget > STATIC_CONTEXT_SEPARATOR_MARGIN
    ? rawStaticBudget - STATIC_CONTEXT_SEPARATOR_MARGIN
    : rawStaticBudget;

  return {
    availableBudget: safeAvailable,
    baseSystemTokens: safeBase,
    reservedHistoryFloor,
    staticContextBudget,
  };
}

/**
 * 估算不含记忆包和作品片单时的基础提示词 token 占用，
 * 与 assemblePrompt 的 baseTokens 口径一致，用于在组装前评估静态上下文预算。
 */
export function estimateBaseSystemPromptTokens(
  character: Character,
  settings: Settings,
  timeContext?: ChatTimeContext,
  behaviorPillText = '',
  seedBase = character.id,
): number {
  const useStableTimeInstruction = Boolean(timeContext) && settings.show_timestamps;
  const instructions = buildPromptInstructions(
    character,
    settings,
    useStableTimeInstruction ? buildTimestampAnchoredTimeInstruction(timeContext) : '',
    behaviorPillText,
  );
  const userName = resolveUserName(settings.user_name);
  const timeZone = timeContext?.timeZone || settings.client_timezone || undefined;
  const macroContext = buildCharacterMacroContext(character, {
    userName,
    timeZone,
    utcOffsetMinutes: timeContext?.utcOffsetMinutes,
    now: timeContext?.clientNowIso,
    seedBase,
  });
  const expandField = (raw: string, slot: string) => renderStMacros(raw, createStMacroState(), {
    ...macroContext,
    pickSeed: `${seedBase}:${slot}`,
  }).content;
  const systemPrompt = buildSystemPrompt(
    character,
    settings.example_dialogue && character.example_dialogue
      ? renderExampleDialogue(character.example_dialogue, character.name, { userName, macroContext, seedBase })
      : '',
    '',
    '',
    instructions.system,
    expandField,
    buildUserNameMappingInstruction(settings.user_name),
  );
  const timeTail = timeContext && !useStableTimeInstruction
    ? `## Current Time\n${buildCurrentTimeInstruction(timeContext)}`
    : '';
  return estimateTokens(systemPrompt)
    + instructions.tailTokens
    + (timeTail ? estimateTokens(timeTail) : 0);
}

export async function assemblePrompt(
  character: Character,
  messages: Message[],
  settings: Settings,
  memories: string[] | string,
  timeContext?: ChatTimeContext,
  memoryIsStable = true,
  /** 已渲染的作品片单；调用方按 memory_inject 决定是否读取，不注入时传空串。 */
  worksCatalogText = '',
  /** 已渲染的行为药丸；不挂时为空串，请求与没有药丸时逐字节相同。 */
  behaviorPillText = '',
): Promise<ChatMessage[]> {
  const memoryText = resolveMemoryText(memories, settings);

  // 上游按顺序匹配前缀缓存。续聊要命中，第 N 轮请求必须是第 N+1 轮的严格前缀。
  // 据此分配：
  //   - 时间说明：静态文本 → 进 system；具体时刻由消息 [时间戳] 前缀承载
  //   - 完整生图指令：按 inline_prompt_position 决定——'last_user'（默认）挂最后一条
  //     user（约束力最强，模型最难忽略；代价是续聊会改写上一轮 last user，缓存命中下降）；
  //     'system' 进 system（字节稳定、利于前缀缓存；约束力较弱，部分模型会被角色人设压掉）
  //   - full 记忆包：不看 query，本轮字节稳定，必须留在 system
  //   - 检索模式记忆包逐轮变 → 进尾部块
  //   - 作品片单：确定性渲染，片单不变时逐字节相同 → 两种模式都留在 system
  const useStableTimeInstruction = Boolean(timeContext) && settings.show_timestamps;
  const instructions = buildPromptInstructions(
    character,
    settings,
    useStableTimeInstruction ? buildTimestampAnchoredTimeInstruction(timeContext) : '',
    behaviorPillText,
  );

  const userName = resolveUserName(settings.user_name);
  const timeZone = timeContext?.timeZone || settings.client_timezone || undefined;
  const seedBase = messages[0]?.conversation_id || character.id;
  const macroContext = buildCharacterMacroContext(character, {
    userName,
    timeZone,
    utcOffsetMinutes: timeContext?.utcOffsetMinutes,
    now: timeContext?.clientNowIso,
    seedBase,
  });
  const expandField = (raw: string, slot: string) => renderStMacros(raw, createStMacroState(), {
    ...macroContext,
    pickSeed: `${seedBase}:${slot}`,
  }).content;

  const systemPrompt = buildSystemPrompt(
    character,
    settings.example_dialogue && character.example_dialogue
      ? renderExampleDialogue(character.example_dialogue, character.name, { userName, macroContext, seedBase })
      : '',
    memoryIsStable ? memoryText : '',
    worksCatalogText,
    instructions.system,
    expandField,
    buildUserNameMappingInstruction(settings.user_name),
  );
  const result: ChatMessage[] = [{ role: 'system', content: systemPrompt }];

  const tailBlock = [
    memoryIsStable ? '' : (memoryText ? normalizeMemoryContextText(memoryText) : ''),
    timeContext && !useStableTimeInstruction
      ? `## Current Time\n${buildCurrentTimeInstruction(timeContext)}`
      : '',
  ].filter(Boolean).join('\n\n');

  const baseTokens = estimateTokens(systemPrompt) + instructions.tailTokens
    + (tailBlock ? estimateTokens(tailBlock) : 0);
  const { history } = await buildHistoryMessages(messages, settings, timeContext, baseTokens);
  result.push(...history);
  return finishPrompt(result, instructions, { kind: 'standard', tailBlock });
}

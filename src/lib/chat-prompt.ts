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
import {
  EMPTY_LOREBOOK_EVALUATION,
  evaluateLorebooks,
  toLorebookInjectionInfo,
  type LorebookEvaluationResult,
  type LorebookInChatInjection,
} from '@/lib/lorebooks-engine';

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

  // 仅当角色绑定了已启用世界书时才扫描，确保无世界书角色零额外开销且提示词逐字节不变。
  const { loadActiveLorebooksForCharacter } = await import('@/lib/lorebooks');
  const activeLorebooks = loadActiveLorebooksForCharacter(character.id);
  const remainingContextTokens = Math.max(
    0,
    (settings.context_window ?? 128000) - (settings.max_tokens ?? 4096) - estimateStaticCharacterTokens(character),
  );
  const lorebookResult = activeLorebooks.length > 0
    ? evaluateLorebooks(activeLorebooks, messages, { remainingContextTokens })
    : EMPTY_LOREBOOK_EVALUATION;
  const lorebookInjection = toLorebookInjectionInfo(lorebookResult);

  if (!preset) {
    const standard = await assemblePrompt(
      character, messages, settings, input.memories, timeContext, input.memoryIsStable,
      worksCatalogText, behaviorPillText, lorebookResult,
    );
    return { ...strip, messages: standard, runPlugin: null, lorebookInjection };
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
      lorebookResult,
      onStaleUser: user => { staleUser = user; },
    },
  );
  const assembled = await assemble(false);
  if (!useRuntime) {
    return { ...strip, messages: assembled, runPlugin: null, lorebookInjection };
  }

  const { initializeSandbox } = await import('@/lib/spreset/sandbox');
  await initializeSandbox();
  const { createPresetRuntime, restoreDroppedImages, runPresetChat } = await import('@/lib/spreset/runtime');
  if (input.signal?.aborted) return null;
  const runtime = createPresetRuntime(preset, entries, { userName, charName: character.name });
  if (!runtime) return { ...strip, messages: replyInstruction ? await assemble(true, '') : assembled, runPlugin: null, lorebookInjection };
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
    return { ...strip, runPlugin, lorebookInjection };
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

function estimateStaticCharacterTokens(character: Character): number {
  const staticText = [
    character.name,
    character.system_prompt,
    character.basic_info,
    character.personality,
    character.scenario,
    character.other_info,
    character.example_dialogue,
  ].filter(Boolean).join('\n');
  return staticText ? estimateTokens(staticText) : 0;
}

function injectLorebookInChat(history: ChatMessage[], inChat: LorebookInChatInjection[]): ChatMessage[] {
  if (inChat.length === 0) return history;
  const depths = Array.from(new Set(inChat.map(item => Math.max(0, item.depth)))).sort((a, b) => a - b);
  const reversed = [...history].reverse();
  let totalInserted = 0;

  for (const depth of depths) {
    const atDepth = inChat.filter(item => Math.max(0, item.depth) === depth);
    const orders = Array.from(new Set(atDepth.map(item => item.order))).sort((a, b) => b - a);
    const messagesToInsert: ChatMessage[] = [];
    for (const order of orders) {
      const group = atDepth.filter(item => item.order === order);
      for (const role of ['system', 'user', 'assistant'] as const) {
        const byRole = group.filter(item => item.role === role);
        if (byRole.length === 0) continue;
        const body = byRole.map(item => item.content.trim()).filter(Boolean).join('\n');
        if (body) messagesToInsert.push({ role, content: body });
      }
    }
    if (messagesToInsert.length > 0) {
      reversed.splice(depth + totalInserted, 0, ...messagesToInsert);
      totalInserted += messagesToInsert.length;
    }
  }

  return reversed.reverse();
}

function buildSystemPrompt(
  character: Character,
  exampleDialogue: string,
  memoryText: string,
  worksCatalogText: string,
  instructions: string,
  expandField: (raw: string, slot: string) => string,
  userNameMappingNote: string,
  worldInfoBefore = '',
  worldInfoAfter = '',
): string {
  let prompt = '';

  if (worldInfoBefore) {
    prompt += `${worldInfoBefore}\n\n`;
  }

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

  if (worldInfoAfter) {
    prompt += `${worldInfoAfter}\n\n`;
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
  /** 世界书评估结果；缺省或无命中时请求与没有世界书时逐字节相同。 */
  lorebookResult?: LorebookEvaluationResult,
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
    lorebookResult?.beforeChar ?? '',
    lorebookResult?.afterChar ?? '',
  );
  const result: ChatMessage[] = [{ role: 'system', content: systemPrompt }];

  const tailBlock = [
    memoryIsStable ? '' : (memoryText ? normalizeMemoryContextText(memoryText) : ''),
    timeContext && !useStableTimeInstruction
      ? `## Current Time\n${buildCurrentTimeInstruction(timeContext)}`
      : '',
  ].filter(Boolean).join('\n\n');

  const inChatLorebook = lorebookResult?.inChat ?? [];
  const inChatLorebookTokens = inChatLorebook.reduce((sum, item) => sum + estimateTokens(item.content), 0);
  const baseTokens = estimateTokens(systemPrompt) + instructions.tailTokens
    + (tailBlock ? estimateTokens(tailBlock) : 0)
    + inChatLorebookTokens;
  const { history } = await buildHistoryMessages(messages, settings, timeContext, baseTokens);
  const finalHistory = inChatLorebook.length > 0 ? injectLorebookInChat(history, inChatLorebook) : history;
  result.push(...finalHistory);
  return finishPrompt(result, instructions, { kind: 'standard', tailBlock });
}

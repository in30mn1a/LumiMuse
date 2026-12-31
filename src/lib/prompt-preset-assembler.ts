/**
 * 预设提示词组装管线（SillyTavern preset prompts 移植核心）。
 *
 * 设计对齐 Q1-Q7：
 *   - 单层启用（Q2）：`PresetsEntry.enabled` 直接决定启用。
 *   - 6 条核心 marker（Q3）：charDescription/charPersonality/scenario/dialogueExamples/chatHistory/memoryPackage。
 *   - 完全按酒馆模型组装（Q5）+ 末尾强制追加隐藏 system 行为/时间条目。
 *   - 完全按酒馆语义实现 in-chat 深度注入（Q7）。
 *
 * 标准提示词与预设共用历史、附件、行为与生图指令的渲染和预算。
 */

import type { ChatMessage } from '@/lib/api-client';
import {
  buildUserNameMappingInstruction,
  OTHER_INFO_SECTION_TITLE,
  renderExampleDialogue,
} from '@/lib/character-prompt-sections';
import {
  buildHistoryMessages,
  buildPromptInstructions,
  finishPrompt,
  type HistoryMessageMetadata,
  normalizeMemoryContextText,
} from '@/lib/prompt-messages';
import { buildCurrentTimeInstruction, ChatTimeContext } from '@/lib/chat-time';
import { estimateTokens } from '@/lib/token-counter';
import { buildMessageTokenCountContent } from '@/lib/message-token-provenance';
import {
  buildCharacterMacroContext,
  createStMacroState,
  renderStMacros,
  resolveUserName,
  StMacroContext,
} from '@/lib/st-macros';
import { stripSpresetControl } from '@/lib/spreset-protocol';
import { parseSpresetConfig } from '@/lib/spreset/config';
import type { LorebookEvaluationResult } from '@/lib/lorebooks-engine';
import {
  Character,
  Message,
  PresetEntry,
  PresetRole,
  PromptPreset,
  Settings,
} from '@/types';

const MACRO_NAME_RE = /\{\{(user|char)\}\}/gi;

/** Gemini 不允许连续同 role；用零宽 system 隔开不同语义段，避免文风/记忆/示例/当前输入粘成一条 user。 */
export const PRESET_SEGMENT_SEAM = '\u200b';

function appendSegment(target: ChatMessage[], next: ChatMessage[]): void {
  if (next.length === 0) return;
  const last = target[target.length - 1];
  const first = next[0];
  if (last && first && last.role === first.role && last.role !== 'system') {
    target.push({ role: 'system', content: PRESET_SEGMENT_SEAM });
  }
  target.push(...next);
}

function stripMacroUser(
  history: ChatMessage[],
  target: ChatMessage,
  historyMetadata: ReadonlyMap<ChatMessage, HistoryMessageMetadata>,
): ChatMessage[] {
  const metadata = historyMetadata.get(target);
  if (!metadata) return history;

  const preservedText = [
    metadata.webSearchBlock,
    ...metadata.unreadableImageNotes,
  ]
    .map(block => block.trim())
    .filter(Boolean)
    .join('\n\n');

  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i] !== target) continue;
    const content = history[i].content;
    if (typeof content !== 'string') {
      const imageParts = content.filter(part => part.type !== 'text');
      const rebuiltParts = preservedText
        ? [{ type: 'text' as const, text: preservedText }, ...imageParts]
        : imageParts;
      return rebuiltParts.length > 0
        ? history.map((message, index) => index === i ? { role: message.role, content: rebuiltParts } : message)
        : history.filter((_, index) => index !== i);
    }
    return preservedText
      ? history.map((message, index) => index === i ? { role: message.role, content: preservedText } : message)
      : history.filter((_, index) => index !== i);
  }
  return history;
}

export interface MacroContext {
  userName: string;
  charName: string;
  values?: StMacroContext;
}

export function substitutePresetMacros(content: string, ctx: MacroContext): string {
  return content.replace(MACRO_NAME_RE, (_, name: string) => name.toLowerCase() === 'char' ? ctx.charName : ctx.userName);
}

/**
 * 渲染单条启用条目为 0..N 条 ChatMessage。
 *  - 非 marker：单条 message（保留 role，做宏替换；空 content 跳过）。
 *  - chatHistory marker：返回 []（由调用方在主循环里处理占位）。
 *  - 其余 marker：按当前角色字段渲染（dialogueExamples 渲染为一整段，不拆 user/assistant）。
 */
/** 把对话历史渲染成 chatHistory marker 的内容（**只含历史正文本身**，不带 <story_history> 容器 tag）。
 *
 * 酒馆 RONG 风格：`<story_history>` 与 `</story_history>` 是「对话历史开始 / 对话历史结束」
 * 两条独立 enabled user 条目的 content。单块兼容模式会由调用方移除这两个独立消息，
 * 再把标签与本函数返回的正文一起放进 chatHistory marker 对应的 system 消息，避免标签
 * 跨越多个 role。
 *
 * 排除"当前最新一条 user 输入"：那是 {{lastUserMessage}} 宏该去的地方，
 * 不属于历史 —— history 应该**截止于最新 user 之前**。
 */
function renderHistoryForChatHistoryMarker(
  history: ChatMessage[],
  speakers: { userName: string; charName: string },
): string {
  const lines: string[] = [];
  // RONG 单块兼容：把当前 user 留给 {{lastUserMessage}}，这里只渲染它之前的纯文本历史。
  let latestUserIdx = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].role === 'user') {
      latestUserIdx = i;
      break;
    }
  }

  const resolvedChar = speakers.charName.trim() || '角色';
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (i === latestUserIdx) continue; // 跳过当前 user 输入
    if (m.role === 'system') continue;
    if (typeof m.content !== 'string' || !m.content.trim()) continue;
    const speaker = m.role === 'user' ? speakers.userName : resolvedChar;
    lines.push(`${speaker}: ${m.content}`);
  }
  if (lines.length === 0) return '';
  return lines.join('\n');
}

function renderEntry(
  entry: PresetEntry,
  ctx: {
    character: Character;
    /** 记忆槽位的最终文本：规范化后的记忆包 + 作品片单，均为空时为 ''。 */
    memorySlotText: string;
    /** 世界书 before_char 注入文本；未命中时为 ''。 */
    worldInfoBeforeText: string;
    /** 世界书 after_char 注入文本；未命中时为 ''。 */
    worldInfoAfterText: string;
    /** 渲染后的其他补充信息槽位文本；为空时为 ''。 */
    otherInfoSlotText: string;
    /** 渲染后的示例对话段落（已剥离 <START> 并带防泄露说明）；为空时为 ''。 */
    exampleDialogueText: string;
    /** 把角色字段正文展开一次（非递归、统一字段种子），不拼接 marker 自己的标题。 */
    expandField: (content: string, slot: string) => string;
    renderContent: (content: string, slotId?: string) => string;
  },
): ChatMessage[] {
  const c = ctx.character;

  switch (entry.marker_key) {
    case null:
    case undefined: {
      const text = ctx.renderContent(entry.content, entry.id).trim();
      if (!text) return [];
      return [{ role: entry.role, content: text }];
    }
    case 'charDescription': {
      // 等价于酒馆 charDescription：角色 system_prompt + basic_info 合并
      // 槽位种子使用 'description'，与宏上下文里预计算的 description 完全相同，
      // 保证同一段人设经 marker 引用和经 {{description}} 引用时 {{pick}} 选出同一结果。
      const parts = [c.system_prompt, c.basic_info].filter(s => s && s.trim());
      if (parts.length === 0) return [];
      const text = ctx.expandField(parts.join('\n\n'), 'description').trim();
      return text ? [{ role: entry.role, content: text }] : [];
    }
    case 'charPersonality': {
      const raw = c.personality?.trim();
      if (!raw) return [];
      const text = ctx.expandField(raw, 'personality').trim();
      return text ? [{ role: entry.role, content: `## 角色性格\n${text}` }] : [];
    }
    case 'scenario': {
      const raw = c.scenario?.trim();
      if (!raw) return [];
      const text = ctx.expandField(raw, 'scenario').trim();
      return text ? [{ role: entry.role, content: `## 场景设定\n${text}` }] : [];
    }
    case 'dialogueExamples': {
      // 包装与宏展开都在 exampleDialogueText 里完成（复用 macroContext.mesExamples，不二次解析）。
      if (!ctx.exampleDialogueText) return [];
      return [{ role: entry.role, content: ctx.exampleDialogueText }];
    }
    case 'charOtherInfo': {
      if (!ctx.otherInfoSlotText) return [];
      return [{ role: entry.role, content: ctx.otherInfoSlotText }];
    }
    case 'memoryPackage': {
      const text = ctx.memorySlotText;
      if (!text) return [];
      return [{ role: entry.role, content: text }];
    }
    case 'worldInfoBefore': {
      const text = ctx.worldInfoBeforeText ? ctx.renderContent(ctx.worldInfoBeforeText).trim() : '';
      if (!text) return [];
      return [{ role: entry.role, content: text }];
    }
    case 'worldInfoAfter': {
      const text = ctx.worldInfoAfterText ? ctx.renderContent(ctx.worldInfoAfterText).trim() : '';
      if (!text) return [];
      return [{ role: entry.role, content: text }];
    }
    case 'chatHistory': {
      // 由 assemblePresetPrompt 在拿到实际 buildHistoryMessages 结果后处理。
      return [];
    }
    default: {
      // 未识别 marker_key：当作普通文本条目渲染（碑记模式）
      const text = ctx.renderContent(entry.content, entry.id).trim();
      if (!text) return [];
      return [{ role: entry.role, content: text }];
    }
  }
}

/**
 * 酒馆 `populateInjectionPrompts`（openai.js:801-866）的 1:1 移植。
 *
 * 在 chatHistory 已就位的 result 数组上执行：
 *   1. 反转数组（最新在前）
 *   2. 对每个 depth 升序遍历
 *   3. 同 depth 内按 order 降序；同 order 内按 role 优先级 system>user>assistant 合组
 *   4. splice 到 `i + totalInserted`
 *   5. 处理完后反转回原顺序
 *
 * 注意：传入数组将被作为不可变输入处理，函数返回新数组。
 */
interface PreparedInjectionGroup {
  depth: number;
  messages: ChatMessage[];
}

function prepareInjectionGroups(
  inChatEntries: PresetEntry[],
  getContent: (entry: PresetEntry) => string,
  onGroupMessage?: (message: ChatMessage, sourceEntries: PresetEntry[]) => void,
): PreparedInjectionGroup[] {
  const groups: PreparedInjectionGroup[] = [];
  const depths = Array.from(new Set(inChatEntries.map(e => e.injection_depth))).sort((a, b) => a - b);

  for (const depth of depths) {
    const atDepth = inChatEntries.filter(e => e.injection_depth === depth);

    // 酒馆 openai.js:833 排序 `(+b) - (+a)` 是**降序**（order 大值先被收集）。结合同 depth
    // 一次 splice 到 `i + totalInserted` 后再统一 reverse 的语义，等价于：
    //   - roleMessages 数组在反转前 = [order 大值 role 组, order 小值 role 组]（反转数组中顺序如此）
    //   - reverse 回原 = [order 小值 role 组, order 大值 role 组]
    // 即：**同 depth 同 order 内 role 优先级 system>user>assistant；不同 order 之间小值在前（更靠 chat 末尾离 latest 更近），大值在后（离 latest 更远）**。
    // 注意 Q7 在初步梳理里把"order 大离 latest 近"和"order 小离 latest 近"写反了——以本实现（与酒馆一致）为准。
    const orders = Array.from(new Set(atDepth.map(e => e.injection_order))).sort((a, b) => b - a);
    const roleMessages: ChatMessage[] = [];

    for (const order of orders) {
      const group = atDepth.filter(e => e.injection_order === order);
      // role 优先级（酒馆 openai.js:838 注 "most important go lower"）：system > user > assistant。
      // 收集顺序与最终 prompt 顺序一致（同 order 内 system 在 user 之前，user 在 assistant 之前）。
      for (const role of ['system', 'user', 'assistant'] as PresetRole[]) {
        const byRole = group.filter(e => e.role === role);
        if (byRole.length === 0) continue;
        const body = byRole
          .map(e => getContent(e).trim())
          .filter(Boolean)
          .join('\n');
        if (body) {
          const message: ChatMessage = { role, content: body };
          roleMessages.push(message);
          onGroupMessage?.(message, byRole);
        }
      }
    }

    if (roleMessages.length > 0) groups.push({ depth: Math.max(0, depth), messages: roleMessages });
  }

  return groups;
}

function populateInjectionPrompts(
  input: ChatMessage[],
  injectionGroups: PreparedInjectionGroup[],
): ChatMessage[] {
  if (injectionGroups.length === 0) return input;

  const reversed = [...input].reverse();
  let totalInserted = 0;
  for (const group of injectionGroups) {
    reversed.splice(group.depth + totalInserted, 0, ...group.messages);
    totalInserted += group.messages.length;
  }
  return reversed.reverse();
}

export interface AssemblePresetPromptOptions {
  /** 用户显示名（用于 {{user}} 替换）。MVP 默认 "用户"。 */
  userName?: string;
  generationType?: 'normal' | 'regenerate';
  /** 按请求脚本不存在来组装：脚本运行失败时的回退，控制指令不能留给上游。 */
  ignoreRequestProcessor?: boolean;
  /** 已渲染的作品片单，跟在记忆包后面占同一个位置；不注入时为空。 */
  worksCatalogText?: string;
  /** 已渲染的行为药丸，只进本轮请求副本；不挂时为空。 */
  behaviorPillText?: string;
  /** 预设脚本执行后才附加的建议指令，这里只计入上下文用量。 */
  deferredReplyInstruction?: string;
  /** 世界书评估结果；缺省或无命中时与改造前逐字节一致。 */
  lorebookResult?: LorebookEvaluationResult;
  /** 把宏搬移后留下的旧 user 交给请求层辨认，不向脚本传入内部标记。 */
  onStaleUser?: (user: ChatMessage | undefined) => void;
}

function hasAttachments(messages: Message[]): boolean {
  return messages.some(message => (message.metadata?.attachments?.length ?? 0) > 0);
}

function estimateMessageContentTokens(message: ChatMessage): number {
  if (typeof message.content === 'string') return estimateTokens(message.content);
  return message.content.reduce(
    (sum, part) => sum + (part.type === 'text' ? estimateTokens(part.text) : 0),
    0,
  );
}

type RelativeSegment =
  | { kind: 'messages'; messages: ChatMessage[]; isStoryHistoryBoundary: boolean; isolate: boolean }
  | { kind: 'history'; role: PresetRole };

/**
 * 预设组装主入口。
 *
 * 步骤：
 *   1. 过滤 enabled && relative（injection_position=0）条目，按 sort_order 升序
 *   2. 用 buildHistoryMessages 构建真实历史（含当前 user、附件与既有预算语义）
 *   3. 仅在无附件、无 in-chat 且显式使用 {{lastUserMessage}} 时保留 RONG 单块历史兼容
 *   4. in-chat 只在真实 history 数组内按 depth/order 注入
 *   5. 顺序扫描 relative；chatHistory marker 处把处理后的 history 整段 splice 进来
 *   3. 若扫完未见启用的 chatHistory marker，强制把 history 追加到末尾（兜底）
 *   6. 末尾追加隐藏 system: BEHAVIOR_INSTRUCTION + CurrentTime
 *   7. 合并连续同 role，并追加 inline image 指令
 */
export async function assemblePresetPrompt(
  character: Character,
  messages: Message[],
  settings: Settings,
  memoryText: string,
  timeContext: ChatTimeContext | undefined,
  preset: PromptPreset,
  entries: PresetEntry[],
  options?: AssemblePresetPromptOptions,
): Promise<ChatMessage[]> {
  const userNameSetting = options?.userName ?? settings.user_name;
  const userName = resolveUserName(userNameSetting);
  const macro: MacroContext = { userName, charName: character.name };
  const timeZone = timeContext?.timeZone || settings.client_timezone || undefined;
  const seedBase = messages[0]?.conversation_id || character.id;
  const generationType = options?.generationType ?? 'normal';
  const enabledEntries = entries.filter(e => e.enabled
    && (!e.injection_trigger?.length || e.injection_trigger.includes(generationType)));
  const relativeEntries = enabledEntries
    .filter(e => e.injection_position === 0)
    .sort((a, b) => a.sort_order - b.sort_order);
  const inChatEntries = enabledEntries.filter(e => e.injection_position === 1);
  // SPreset（类脑）预设把「工具调用」当输出通道，控制指令 `<<<|catgodml|...>>>` 与
  // `<|sep|>` / `<|merge|>` / `<run_tool_replacement>` 都是插件语法。
  //   - 有 FinalRequestProcessing 时必须原样保留：
  //     脚本要靠这些指令解析 registerPart、判断要不要走工具改写；
  //   - 输出过滤器或工具绑定不解析请求指令，仍须在渲染期剥掉，否则它们会进入 system prompt，而且
  //     `setLastMessage:{{lastUserMessage}}` 会让「宏已提供当前输入」成立，
  //     stripMacroUser 把真正的 user 消息从历史里摘掉（模型收到 0 条 user，只能拒答）。
  const usesRequestProcessor = !options?.ignoreRequestProcessor
    && Boolean(parseSpresetConfig(preset.extensions)?.finalRequest);
  const usesSpresetProtocol = !usesRequestProcessor
    && enabledEntries.some(entry => entry.content.includes('<<<|catgodml|'));
  const sanitizePresetText = (content: string): string => (
    usesSpresetProtocol ? stripSpresetControl(content) : content
  );

  // 记忆槽位 = 记忆包 + 作品片单（片单在后）。记忆为空时片单单独占这个位置；
  // 两者都为空时为 ''，不产生任何消息，请求与没有片单时逐字节相同。
  const memorySlotText = [normalizeMemoryContextText(memoryText), options?.worksCatalogText ?? '']
    .filter(Boolean)
    .join('\n\n');
  const hasMemoryPackageMarker = relativeEntries.some(e => e.marker_key === 'memoryPackage');
  const memoryMessages: ChatMessage[] = !hasMemoryPackageMarker && memorySlotText
    ? [{ role: 'system', content: memorySlotText }]
    : [];

  // 检查全部条目（含已禁用）：用户显式禁用 charOtherInfo 标记时不触发兜底注入。
  // 兜底时并入末尾已有的 system 指令块，不单独生成 system 消息，避免把 user 人设段劈开、改变 ChatSquash 分块。
  const hasCharOtherInfoMarker = entries.some(e => e.marker_key === 'charOtherInfo');

  // 取当前 user 正文及文本附件供 {{lastUserMessage}} 替换，不含展示层时间戳。
  const lastUserRaw = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role === 'user') {
        return buildMessageTokenCountContent(m.content, m.role, m.metadata.attachments).trim();
      }
    }
    return '';
  })();
  // 统一宏管线：字段先用基础上下文（user/char/时间/字段种子）展开一次，再作为数据挂进宏上下文，
  // 不二次解析；marker 与同名内容宏复用同一份展开结果（种子一致），{{pick}} 选择自然一致。
  const sanitizedCharacterForMacros: Character = {
    ...character,
    system_prompt: sanitizePresetText(character.system_prompt ?? ''),
    basic_info: sanitizePresetText(character.basic_info ?? ''),
    personality: sanitizePresetText(character.personality ?? ''),
    scenario: sanitizePresetText(character.scenario ?? ''),
    example_dialogue: sanitizePresetText(character.example_dialogue ?? ''),
  };
  const characterMacros = buildCharacterMacroContext(sanitizedCharacterForMacros, {
    userName,
    timeZone,
    utcOffsetMinutes: timeContext?.utcOffsetMinutes,
    now: timeContext?.clientNowIso,
    seedBase,
  });
  const exampleDialogueText = renderExampleDialogue(sanitizedCharacterForMacros.example_dialogue ?? '', character.name, {
    userName,
    macroContext: characterMacros,
  });
  const expandField = (content: string, slot: string): string => renderStMacros(
    content,
    createStMacroState(),
    {
      // 上下文与 buildCharacterMacroContext 的 base 保持完全一致：只含 user/char/时间，
      // 不预填已展开的 description/personality，确保嵌套引用与 pick 结果和 {{description}} 宏逐字节相同。
      user: userName,
      char: character.name,
      timeZone,
      utcOffsetMinutes: timeContext?.utcOffsetMinutes,
      now: timeContext?.clientNowIso,
      pickSeed: `${seedBase}:${slot}`,
    },
  ).content;
  const otherInfoBody = expandField(sanitizePresetText(character.other_info ?? ''), 'other_info').trim();
  const otherInfoSlotText = otherInfoBody ? `${OTHER_INFO_SECTION_TITLE}\n${otherInfoBody}` : '';
  const otherInfoFallbackText = !hasCharOtherInfoMarker ? otherInfoSlotText : '';
  const macroValues: StMacroContext = {
    ...characterMacros,
    lastUserMessage: lastUserRaw,
    lastCharMessage: messages.findLast(message => message.role === 'assistant')?.content ?? '',
    lastMessage: messages.at(-1)?.content ?? '',
  };

  // 先渲染固定 preset 上下文，再把其真实 token 占用交给 buildHistoryMessages。
  // 这样 setvar 等不输出内容的宏不会被重复计费，in-chat、行为/时间和 inline 指令也不会漏记。
  const stMacroState = createStMacroState();
  let usesLastUserMessageMacro = false;
  let currentEntryCarriesLastUser = false;
  const macroUserCarriers = new Set<ChatMessage>();
  const inChatLastUserEntries = new Set<string>();
  const behaviorPillText = sanitizePresetText(options?.behaviorPillText ?? '');
  const renderContent = (content: string, slotId?: string): string => {
    const rendered = renderStMacros(
      sanitizePresetText(content),
      stMacroState,
      { ...macroValues, pickSeed: `${seedBase}:${slotId ?? 'entry'}` },
    );
    if (rendered.usesLastUserMessage && Boolean(lastUserRaw) && rendered.content.includes(lastUserRaw)) {
      usesLastUserMessageMacro = true;
      currentEntryCarriesLastUser = true;
    }
    return rendered.content;
  };
  const segments: RelativeSegment[] = [];
  const lorebookResult = options?.lorebookResult;
  const worldInfoBeforeText = lorebookResult?.beforeChar ?? '';
  const worldInfoAfterText = lorebookResult?.afterChar ?? '';
  const renderCtx = {
    character: sanitizedCharacterForMacros,
    memorySlotText,
    worldInfoBeforeText,
    worldInfoAfterText,
    otherInfoSlotText,
    exampleDialogueText,
    expandField,
    renderContent,
  };
  const relativeContent = new Map<string, ChatMessage[]>();
  const inChatContent = new Map<string, string>();
  // Prompt Manager 按全部 prompt_order 求值；布局阶段只读缓存，不重复执行变量指令。
  for (const entry of [...enabledEntries].sort((a, b) => a.sort_order - b.sort_order)) {
    currentEntryCarriesLastUser = false;
    if (entry.injection_position === 0) {
      const rendered = renderEntry(entry, renderCtx);
      relativeContent.set(entry.id, rendered);
      if (currentEntryCarriesLastUser) {
        for (const message of rendered) macroUserCarriers.add(message);
      }
    } else {
      inChatContent.set(entry.id, renderContent(entry.content, entry.id));
      if (currentEntryCarriesLastUser) inChatLastUserEntries.add(entry.id);
    }
  }
  const hasWorldInfoBeforeMarker = relativeEntries.some(e => e.marker_key === 'worldInfoBefore');
  const hasWorldInfoAfterMarker = relativeEntries.some(e => e.marker_key === 'worldInfoAfter');
  const fallbackBeforeMsg: ChatMessage | null = !hasWorldInfoBeforeMarker && worldInfoBeforeText
    ? (() => {
        const text = renderContent(worldInfoBeforeText).trim();
        return text ? { role: 'system', content: text } : null;
      })()
    : null;
  const fallbackAfterMsg: ChatMessage | null = !hasWorldInfoAfterMarker && worldInfoAfterText
    ? (() => {
        const text = renderContent(worldInfoAfterText).trim();
        return text ? { role: 'system', content: text } : null;
      })()
    : null;
  let fallbackBeforeInserted = false;
  let fallbackAfterInserted = false;
  const lastCharMarkerIndex = (() => {
    const charKeys = new Set(['charDescription', 'charPersonality', 'scenario', 'dialogueExamples', 'charOtherInfo']);
    for (let i = relativeEntries.length - 1; i >= 0; i -= 1) {
      if (relativeEntries[i].marker_key && charKeys.has(relativeEntries[i].marker_key!)) return i;
    }
    return -1;
  })();

  for (let i = 0; i < relativeEntries.length; i += 1) {
    const entry = relativeEntries[i];
    if (fallbackBeforeMsg && !fallbackBeforeInserted && entry.marker_key === 'charDescription') {
      segments.push({ kind: 'messages', messages: [fallbackBeforeMsg], isStoryHistoryBoundary: false, isolate: false });
      fallbackBeforeInserted = true;
    }
    if (entry.marker_key === 'chatHistory') {
      if (fallbackBeforeMsg && !fallbackBeforeInserted) {
        segments.push({ kind: 'messages', messages: [fallbackBeforeMsg], isStoryHistoryBoundary: false, isolate: false });
        fallbackBeforeInserted = true;
      }
      if (fallbackAfterMsg && !fallbackAfterInserted) {
        segments.push({ kind: 'messages', messages: [fallbackAfterMsg], isStoryHistoryBoundary: false, isolate: false });
        fallbackAfterInserted = true;
      }
      segments.push({ kind: 'history', role: entry.role });
      continue;
    }
    const rendered = relativeContent.get(entry.id) ?? [];
    if (rendered.length > 0) {
      const trimmedContent = entry.content.trim();
      segments.push({
        kind: 'messages',
        messages: rendered,
        isStoryHistoryBoundary: entry.marker_key == null
          && (trimmedContent === '<story_history>' || trimmedContent === '</story_history>'),
        isolate: entry.marker_key === 'dialogueExamples',
      });
    }
    if (fallbackAfterMsg && !fallbackAfterInserted && i === lastCharMarkerIndex) {
      segments.push({ kind: 'messages', messages: [fallbackAfterMsg], isStoryHistoryBoundary: false, isolate: false });
      fallbackAfterInserted = true;
    }
  }
  if (fallbackBeforeMsg && !fallbackBeforeInserted) {
    segments.unshift({ kind: 'messages', messages: [fallbackBeforeMsg], isStoryHistoryBoundary: false, isolate: false });
  }
  if (fallbackAfterMsg && !fallbackAfterInserted) {
    segments.push({ kind: 'messages', messages: [fallbackAfterMsg], isStoryHistoryBoundary: false, isolate: false });
  }

  const lorebookInChatEntries: PresetEntry[] = (lorebookResult?.inChat ?? []).map((item, index) => ({
    id: `__lorebook_in_chat_${index}`,
    preset_id: preset.id,
    name: `Lorebook in-chat #${index}`,
    role: item.role,
    content: item.content,
    is_marker: false,
    marker_key: null,
    is_system_prompt: false,
    injection_position: 1,
    injection_depth: item.depth,
    injection_order: item.order,
    forbid_overrides: false,
    injection_trigger: [],
    enabled: true,
    sort_order: index,
    created_at: '',
    updated_at: '',
  }));
  for (const lbEntry of lorebookInChatEntries) {
    inChatContent.set(lbEntry.id, renderContent(lbEntry.content));
  }
  const allInChatEntries = lorebookInChatEntries.length > 0
    ? [...inChatEntries, ...lorebookInChatEntries]
    : inChatEntries;
  const injectionGroups = prepareInjectionGroups(
    allInChatEntries,
    entry => inChatContent.get(entry.id) ?? '',
    (message, sourceEntries) => {
      if (sourceEntries.some(entry => inChatLastUserEntries.has(entry.id))) {
        macroUserCarriers.add(message);
      }
    },
  );
  const instructions = buildPromptInstructions(
    options?.deferredReplyInstruction ? { ...character, reply_suggestions_enabled: false } : character,
    settings,
    timeContext ? buildCurrentTimeInstruction(timeContext) : '',
    behaviorPillText,
  );
  let baseTokens = estimateTokens(instructions.system) + instructions.tailTokens;
  if (options?.deferredReplyInstruction) baseTokens += estimateTokens(options.deferredReplyInstruction);
  for (const segment of segments) {
    if (segment.kind === 'messages') {
      baseTokens += segment.messages.reduce(
        (sum, message) => sum + estimateMessageContentTokens(message),
        0,
      );
    }
  }
  for (const group of injectionGroups) {
    baseTokens += group.messages.reduce(
      (sum, message) => sum + estimateMessageContentTokens(message),
      0,
    );
  }
  // memoryPackage 标记处的槽位已在上面的 segments 里计入；这里只补无标记时的独立 system。
  if (memoryMessages.length > 0) baseTokens += estimateTokens(memorySlotText);
  // charOtherInfo 标记处的槽位已在上面的 segments 里计入；兜底文本并入末尾 system，单独补计一次。
  if (otherInfoFallbackText) baseTokens += estimateTokens(otherInfoFallbackText);

  const { history, metadata: historyMetadata } = await buildHistoryMessages(messages, settings, timeContext, baseTokens);

  const hasChatHistoryMarker = relativeEntries.some(e => e.marker_key === 'chatHistory');
  const hasStoryHistoryOpen = relativeEntries.some(
    e => e.marker_key == null && e.content.trim() === '<story_history>',
  );
  const hasStoryHistoryClose = relativeEntries.some(
    e => e.marker_key == null && e.content.trim() === '</story_history>',
  );
  const useRongSingleBlockHistory = hasChatHistoryMarker
    && hasStoryHistoryOpen
    && hasStoryHistoryClose
    && usesLastUserMessageMacro
    && allInChatEntries.length === 0
    && !hasAttachments(messages)
    && history.every(message => typeof message.content === 'string')
    && history.at(-1)?.role === 'user';

  // 按完整真实历史定位 depth，再基于结构化元数据去除被宏替代的原消息正文与时间戳，避免位置偏移或误删 user 注入。
  const macroUser = history.findLast(message => message.role === 'user');
  const injectedHistory = populateInjectionPrompts(history, injectionGroups);
  const historyForPrompt = usesLastUserMessageMacro && lastUserRaw && macroUser
    ? stripMacroUser(injectedHistory, macroUser, historyMetadata)
    : injectedHistory;

  const result: ChatMessage[] = [];
  let chatHistoryInserted = false;
  for (const segment of segments) {
    if (segment.kind === 'messages') {
      if (useRongSingleBlockHistory && segment.isStoryHistoryBoundary) continue;
      if (segment.isolate) appendSegment(result, segment.messages);
      else result.push(...segment.messages);
      continue;
    }
    if (chatHistoryInserted) continue;
    chatHistoryInserted = true;
    appendSegment(result, memoryMessages);
    if (useRongSingleBlockHistory) {
      const block = renderHistoryForChatHistoryMarker(history, { userName, charName: character.name });
      appendSegment(result, [{
        role: segment.role,
        content: block ? `<story_history>\n${block}\n</story_history>` : '<story_history>\n</story_history>',
      }]);
    } else {
      appendSegment(result, historyForPrompt);
    }
  }

  if (!chatHistoryInserted) {
    appendSegment(result, memoryMessages);
    appendSegment(result, historyForPrompt);
  }

  // {{lastUserMessage}} 会把原话搬进别的条目，历史里的原消息随之被摘掉。最后一条 user 之后若还有
  // 承载原话的宏条目或更早的历史，它就不属于本轮，本轮药丸/生图指令不能挂上去（否则会变成对旧消息的要求）。
  // 这里按渲染期精确追踪的消息对象判断，不用子串 includes：否则主人发「好」「继续」等短词时，
  // 后续无关的 system/assistant 条目恰好包含该字会被误判；也不依赖残留的孤儿时间戳充当 user。
  const lastUserIndex = result.findLastIndex(message => message.role === 'user');
  const lastUser = lastUserIndex >= 0 ? result[lastUserIndex] : undefined;
  // stripMacroUser 对当前轮原消息要么整条删除、要么换成只含图片/资料的残余对象，不会保留 history 中的原引用；
  // 所以结果里最后一条 user 若仍是 history 原对象，一定是更早的历史轮次。
  const lastUserIsStale = Boolean(usesLastUserMessageMacro && lastUserRaw)
    && (!lastUser
      || history.includes(lastUser)
      || lastUserIndex < result.findLastIndex(message => (
        history.includes(message) || macroUserCarriers.has(message)
      )));

  const tailSystem = [
    otherInfoFallbackText,
    instructions.system,
    buildUserNameMappingInstruction(userNameSetting),
  ].filter(Boolean).join('\n\n');
  result.push({ role: 'system', content: tailSystem });
  const assembled = finishPrompt(result, instructions, { kind: 'preset', lastUserIsStale });
  // 新建了本轮 user（药丸或生图指令）时回复提醒跟它一起；只有旧 user 时报告给运行时避开。
  const createsCurrentTurnUser = lastUserIsStale && Boolean(behaviorPillText || instructions.userImage);
  options?.onStaleUser?.(
    lastUserIsStale && !createsCurrentTurnUser ? assembled.findLast(m => m.role === 'user') : undefined,
  );
  return assembled;
}

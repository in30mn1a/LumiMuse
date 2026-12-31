import { getDb } from '@/lib/db';
import type { Character, Message, Settings } from '@/types';
import * as apiClient from '@/lib/api-client';
import { prepareBackgroundTask } from '@/lib/background-llm';
import {
  buildUserNameMappingInstruction,
  OTHER_INFO_SECTION_TITLE,
  renderExampleDialogue,
} from '@/lib/character-prompt-sections';
import {
  buildCurrentTimeInstruction,
  buildTimestampAnchoredTimeInstruction,
  formatChatTimestamp,
  resolveCurrentTimeContext,
  type ChatTimeContext,
} from '@/lib/chat-time';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import { retrieveRelevantMemories } from '@/lib/memory-engine';
import { retrieveWorkingMemoryPackage } from '@/lib/memory-retrieval';
import { buildMessageTokenCountContent } from '@/lib/message-token-provenance';
import { serializeTypedMessages } from '@/lib/messages';
import { normalizeMemoryContextText } from '@/lib/prompt-messages';
import {
  extractReplySuggestions,
  hasReplySuggestionMarker,
  refreshReplySuggestionInstruction,
  type ReplySuggestions,
} from '@/lib/reply-suggestions';
import { renderWebSearchBlock } from '@/lib/search/web-search-context';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';
import {
  buildCharacterMacroContext,
  createStMacroState,
  renderStMacros,
  resolveUserName,
} from '@/lib/st-macros';
import { structuredLog } from '@/lib/structured-log';
import { getSummaryCoverageIds } from '@/lib/summary-context-tokens';
import { estimateTokens } from '@/lib/token-counter';
import { loadWorksCatalogText } from '@/lib/works-catalog';

export class ReplySuggestionRefreshError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReplySuggestionRefreshError';
    this.status = status;
  }
}

type RefreshModel = {
  chatCompletion: typeof apiClient.chatCompletion;
};

function buildRefreshSystemPrompt(userName: string): string {
  return `你是一个回复建议助手。请结合提供的角色设定参考、记忆、作品片单与对话记录，站在用户的视角，为用户生成下一轮可以直接发送给角色的三条回复建议。

要求：
- 只参考给定设定与对话上下文，不要扮演角色续写剧情，也不要输出任何解释、开场白或思考说明。
- 每条建议只写用户要发送的正文，不要照抄对话记录里的说话人前缀（如「${userName}：」）或 [时间戳]。
- 严格把三条建议包裹在 [REPLIES] 和 [/REPLIES] 之间。`;
}

/** 额外消息封装开销预留（token）。 */
const REQUEST_FRAMING_OVERHEAD_TOKENS = 64;

/**
 * 剥离推理模型内联输出的 <think>/<thinking>/<thought> 思考块。
 * 不用预设 XML 扫描器（其遇到思考里的 `<3`、`a < 30` 等裸 `<` 会吞掉闭标签并丢弃后面的 [REPLIES]）：
 * 取最后一个思考闭标签之后的文本；无闭标签且以思考开标签起头时整段丢弃。
 */
function stripInlineThinking(raw: string): string {
  const last = [...raw.matchAll(/<\/(?:think|thinking|thought)\s*>/gi)].at(-1);
  const after = last ? raw.slice(last.index + last[0].length) : raw;
  return after.replace(/^\s*<(?:think|thinking|thought)(?:\s[^>]*)?>[\s\S]*$/i, '');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 模型若把对话记录里的 [时间戳] 或说话人前缀照抄进了建议行首，按已知前缀剥离。 */
function stripEchoedSpeakerPrefix(item: string, userName: string): string {
  const cleaned = item
    .replace(/^(?:\[\d{4}-\d{2}-\d{2}[^\]]*\]\s*)+/, '')
    .replace(new RegExp(`^${escapeRegExp(userName)}\\s*[:：]\\s*`), '')
    .trim();
  return cleaned || item;
}

function selectActiveHistory(allMessages: Message[], latestAssistant: Message): Message[] {
  const lastSummaryIdx = allMessages.findLastIndex(message => message.metadata.isSummary === true);
  let selected: Message[];
  if (lastSummaryIdx < 0) {
    selected = allMessages;
  } else {
    const lastSummary = allMessages[lastSummaryIdx];
    const coveredIds = getSummaryCoverageIds(lastSummary.metadata);
    if (!coveredIds) {
      // 无覆盖列表的旧总结按 seq 截断，与主聊天保持一致
      const summarySeq = typeof lastSummary.seq === 'number' ? lastSummary.seq : Number.NaN;
      selected = Number.isFinite(summarySeq)
        ? allMessages.filter(message => typeof message.seq === 'number' && message.seq >= summarySeq)
        : allMessages.slice(lastSummaryIdx);
    } else {
      const coveredSet = new Set(coveredIds);
      const uncovered = allMessages.filter(message => (
        message.id !== lastSummary.id
        && !message.metadata.isSummary
        && !coveredSet.has(message.id)
      ));
      selected = [lastSummary, ...uncovered];
    }
  }

  // 刚总结完立即刷新时，目标回复可能已被总结覆盖；至少补回最后一条用户消息到目标回复这一段原文。
  if (!selected.some(message => message.id === latestAssistant.id)) {
    const targetIdx = allMessages.findIndex(message => message.id === latestAssistant.id);
    if (targetIdx >= 0) {
      let startIdx = targetIdx;
      for (let i = targetIdx - 1; i >= 0; i -= 1) {
        if (allMessages[i].role === 'user') {
          startIdx = i;
          break;
        }
      }
      const existingIds = new Set(selected.map(message => message.id));
      const tailContext = allMessages
        .slice(startIdx, targetIdx + 1)
        .filter(message => !message.metadata.isSummary && message.role !== 'system' && !existingIds.has(message.id));
      selected = [...selected, ...tailContext];
    }
  }
  return selected;
}

function buildCharacterReference(
  character: Character,
  settings: Settings,
  seedBase: string,
  userName: string,
  timeContext: ChatTimeContext | undefined,
): string {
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

  const sections: string[] = [];
  if (character.name) sections.push(`角色名：${character.name}`);
  if (character.system_prompt) sections.push(`### 角色系统设定\n${expandField(character.system_prompt, 'system_prompt')}`);
  if (character.basic_info) sections.push(`### 基本信息\n${expandField(character.basic_info, 'basic_info')}`);
  if (character.personality) sections.push(`### 角色性格\n${expandField(character.personality, 'personality')}`);
  if (character.scenario) sections.push(`### 场景设定\n${expandField(character.scenario, 'scenario')}`);
  if (character.other_info) sections.push(`${OTHER_INFO_SECTION_TITLE}\n${expandField(character.other_info, 'other_info')}`);
  if (settings.example_dialogue && character.example_dialogue) {
    const dialogue = renderExampleDialogue(character.example_dialogue, character.name, {
      userName,
      macroContext,
      seedBase,
    });
    if (dialogue) sections.push(dialogue);
  }
  return sections.length > 0 ? `## 角色设定参考\n${sections.join('\n\n')}` : '';
}

function formatHistoryEntry(
  message: Message,
  characterName: string,
  userName: string,
  settings: Settings,
  timeContext: ChatTimeContext | undefined,
): string | null {
  const meta = message.metadata;
  if (!message.content && !meta.attachments?.[0]) return null;
  if (message.role === 'system' && !meta.isSummary) return null;

  if (meta.isSummary) {
    return `[对话总结]\n${message.content}`;
  }

  const timestampPrefix = settings.show_timestamps && message.created_at
    ? `[${formatChatTimestamp(message.created_at, timeContext)}] `
    : '';
  const speaker = message.role === 'user' ? userName : (characterName || 'AI');

  if (message.role === 'user') {
    const attachments = meta.attachments;
    let body = buildMessageTokenCountContent(message.content, 'user', attachments);
    if (attachments && attachments.length > 0) {
      const imageNotes = attachments
        .filter(att => att.type === 'image')
        .map(att => `[图片附件: ${att.name}]`);
      if (imageNotes.length > 0) {
        body = [body, ...imageNotes].filter(Boolean).join('\n\n');
      }
    }
    const webSearchBlock = renderWebSearchBlock(meta);
    if (webSearchBlock) {
      body = [body, webSearchBlock].filter(Boolean).join('\n\n');
    }
    if (!body.trim()) return null;
    return `${timestampPrefix}${speaker}：${body}`;
  }

  if (!message.content.trim()) return null;
  return `${timestampPrefix}${speaker}：${message.content}`;
}

/**
 * 手动刷新快捷回复：
 * - 不走聊天预设与 SPreset 运行时（避免角色扮演预设/强制工具干扰），像生图提示词一样直接拼装纯文本请求交给后台任务模型；
 * - 完整保留角色设定、记忆（不改 usage_count）、作品片单、对话总结与窗口预算内的未总结历史（不设消息条数或场景字数上限）；
 * - 不写聊天记录、不修复消息 metadata，也不触发记忆提取。
 */
export async function refreshConversationReplySuggestions(
  conversationId: string,
  settings: Settings,
  options?: {
    messageId?: string;
    signal?: AbortSignal;
    timeContext?: ChatTimeContext;
  },
  llm: RefreshModel = apiClient,
): Promise<ReplySuggestions> {
  const db = getDb();

  const conversation = db.prepare('SELECT id, character_id FROM conversations WHERE id = ?')
    .get(conversationId) as { id: string; character_id: string } | undefined;
  if (!conversation) {
    throw new ReplySuggestionRefreshError(404, 'Conversation not found');
  }

  const character = db.prepare('SELECT * FROM characters WHERE id = ?')
    .get(conversation.character_id) as Character | undefined;
  if (!character) {
    throw new ReplySuggestionRefreshError(404, 'Character not found');
  }

  if (!character.reply_suggestions_enabled) {
    throw new ReplySuggestionRefreshError(400, 'Reply suggestions are disabled for this character');
  }

  const task = prepareBackgroundTask(
    { db, settings, characterRow: character, task: 'reply_suggestions' },
    { chatCompletion: llm.chatCompletion },
  );
  if (!task) {
    throw new ReplySuggestionRefreshError(400, 'LLM API is not configured');
  }

  const chain = resolveConversationChain(db, conversationId);
  const scope = buildChainMessageScope(chain);
  const allMessages = serializeTypedMessages(
    db.prepare(
      `SELECT * FROM messages WHERE ${scope.sql} ORDER BY ${ascendingMessageOrderSqlForChain(chain)}`,
    ).all(...scope.params) as Message[],
  );

  const latestNonSystem = allMessages.findLast(message => message.role !== 'system');
  if (!latestNonSystem || latestNonSystem.role !== 'assistant') {
    throw new ReplySuggestionRefreshError(409, 'Latest message is not an assistant message');
  }

  if (options?.messageId && latestNonSystem.id !== options.messageId) {
    throw new ReplySuggestionRefreshError(409, 'Target message is not the latest message');
  }

  const activeHistory = selectActiveHistory(allMessages, latestNonSystem);
  const effectiveTimeContext = resolveCurrentTimeContext(options?.timeContext);
  const userName = resolveUserName(settings.user_name);
  const seedBase = activeHistory[0]?.conversation_id || character.id;
  const hasContextWindow = Number.isFinite(settings.context_window) && settings.context_window > 0;
  const promptBudget = hasContextWindow
    ? Math.max(0, settings.context_window - task.maxTokens)
    : Number.POSITIVE_INFINITY;

  // 只读获取记忆包与作品片单（绝不更新 usage_count / last_used_at）
  let memoryText = '';
  if (settings.memory_inject) {
    const queryText = activeHistory.slice(-4).map(m => m.content).join(' ');
    const chatSettings: Settings = {
      ...settings,
      memory_engine: {
        ...settings.memory_engine,
        chat_injection_mode: normalizeCharacterMemoryChatInjectionMode(character.memory_chat_injection_mode),
      },
    };
    try {
      const memoryBudgetCap = hasContextWindow ? Math.floor(promptBudget / 2) : 0;
      const configuredBudget = chatSettings.memory_engine?.memory_package_token_budget;
      const retrievalSettings = chatSettings.limit_inject
        && memoryBudgetCap > 0
        && typeof configuredBudget === 'number'
        && memoryBudgetCap < configuredBudget
        ? { ...chatSettings, memory_engine: { ...chatSettings.memory_engine, memory_package_token_budget: memoryBudgetCap } }
        : chatSettings;
      const workingMemoryPackage = await retrieveWorkingMemoryPackage({
        characterId: character.id,
        queryText,
        settings: retrievalSettings,
        deps: { markMemoriesUsed: () => {} },
      });
      memoryText = normalizeMemoryContextText(workingMemoryPackage.text);
    } catch (error) {
      structuredLog('warn', 'chat.reply_suggestions.context_degraded', {
        conversationId,
        characterId: character.id,
        operation: 'memory_retrieval',
      }, error);
      try {
        const relevantMemories = retrieveRelevantMemories(
          queryText,
          character.id,
          chatSettings.memory_max_inject || 30,
        );
        if (relevantMemories.length > 0) {
          memoryText = normalizeMemoryContextText(
            `### 本轮相关回忆\n${relevantMemories.map(memory => `- ${memory.content}`).join('\n')}`,
          );
        }
      } catch (fallbackError) {
        structuredLog('warn', 'chat.reply_suggestions.context_degraded', {
          conversationId,
          characterId: character.id,
          operation: 'memory_fallback',
        }, fallbackError);
        memoryText = '';
      }
    }
  }

  let worksCatalogText = '';
  if (settings.memory_inject) {
    try {
      const catalog = loadWorksCatalogText(db, character.id);
      if (catalog.count > 0 && catalog.text) {
        worksCatalogText = catalog.text;
      }
    } catch (error) {
      structuredLog('warn', 'chat.reply_suggestions.context_degraded', {
        conversationId,
        characterId: character.id,
        operation: 'works_catalog',
      }, error);
      worksCatalogText = '';
    }
  }

  if (options?.signal?.aborted) {
    throw new ReplySuggestionRefreshError(499, 'Request aborted');
  }

  const refreshSystemPrompt = buildRefreshSystemPrompt(userName);
  const refreshInstruction = refreshReplySuggestionInstruction();
  const userNameMappingNote = buildUserNameMappingInstruction(settings.user_name);
  const timeInstruction = effectiveTimeContext
    ? (settings.show_timestamps
        ? `## Current Time\n${buildTimestampAnchoredTimeInstruction(effectiveTimeContext)}`
        : `## Current Time\n${buildCurrentTimeInstruction(effectiveTimeContext)}`)
    : '';
  const prefixBlocks = [
    buildCharacterReference(character, settings, seedBase, userName, effectiveTimeContext),
    userNameMappingNote,
    timeInstruction,
    memoryText,
    worksCatalogText,
    '## 对话记录',
  ].filter(Boolean);
  const staticPrefix = prefixBlocks.join('\n\n');

  const formattedEntries: string[] = [];
  for (const message of activeHistory) {
    const entry = formatHistoryEntry(message, character.name, userName, settings, effectiveTimeContext);
    if (entry) formattedEntries.push(entry);
  }

  const fixedTokens = estimateTokens(refreshSystemPrompt)
    + (task.systemPrompt ? estimateTokens(`${task.systemPrompt}\n\n`) : 0)
    + estimateTokens(staticPrefix)
    + estimateTokens(refreshInstruction)
    + REQUEST_FRAMING_OVERHEAD_TOKENS;

  let usedTokens = fixedTokens;
  const selectedEntries: string[] = [];
  for (let i = formattedEntries.length - 1; i >= 0; i -= 1) {
    const entry = formattedEntries[i];
    const entryTokens = estimateTokens(entry) + 2;
    if (selectedEntries.length > 0 && usedTokens + entryTokens > promptBudget) break;
    usedTokens += entryTokens;
    selectedEntries.unshift(entry);
  }

  const userContent = [
    staticPrefix,
    selectedEntries.join('\n\n'),
    refreshInstruction,
  ].filter(Boolean).join('\n\n');

  const messages: apiClient.ChatMessage[] = [
    { role: 'system', content: refreshSystemPrompt },
    { role: 'user', content: userContent },
  ];

  const rawText = await task.complete(messages, options?.signal);
  // 推理模型若把思考内容内联输出在 <think>/<thinking>/<thought> 中，先剥离再解析 [REPLIES]
  const cleaned = stripInlineThinking(rawText);
  const extracted = extractReplySuggestions(cleaned);
  const items = extracted.items
    ? [...new Set(extracted.items.map(item => stripEchoedSpeakerPrefix(item, userName)).filter(Boolean))]
    : undefined;

  if (!items || items.length === 0) {
    const status = !hasReplySuggestionMarker(cleaned) ? 'missing_marker' : 'invalid_format';
    structuredLog('info', 'chat.reply_suggestions', {
      conversationId,
      messageId: latestNonSystem.id,
      status,
      operation: 'refresh',
      engine: 'background',
      model: task.model,
    });
    throw new ReplySuggestionRefreshError(422, 'Failed to parse reply suggestions');
  }

  const version = typeof latestNonSystem.metadata.activeVersion === 'number'
    ? latestNonSystem.metadata.activeVersion
    : 0;

  structuredLog('info', 'chat.reply_suggestions', {
    conversationId,
    messageId: latestNonSystem.id,
    status: 'parsed',
    operation: 'refresh',
    engine: 'background',
    model: task.model,
  });

  return {
    messageId: latestNonSystem.id,
    version,
    items,
  };
}

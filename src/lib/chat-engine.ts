import * as crypto from 'crypto';
import { getDb } from '@/lib/db';
import { Character, GenerationStopReason, Message, MessageVersion, Settings, MessageAttachment, WebSearchSource } from '@/types';
import { usableWebSearch } from '@/lib/search/web-search-context';
import * as apiClient from '@/lib/api-client';
import type { LlmUsage } from '@/lib/api-client';
import { assembleChatPrompt } from '@/lib/chat-prompt';
import { scheduleChatMemoryExtraction } from '@/lib/memory-chat-trigger';
import { estimateTokens } from '@/lib/token-counter';
import { retrieveRelevantMemories } from '@/lib/memory-engine';
import { retrieveWorkingMemoryPackage } from '@/lib/memory-retrieval';
import { createMemoryTimeCutoffFilter, type MemorySourceMessage } from '@/lib/memory-time-cutoff';
import { loadWorksCatalogText } from '@/lib/works-catalog';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';
import { type ChatTimeContext, resolveCurrentTimeContext } from '@/lib/chat-time';
import { serializeTypedMessages, parseMessageMetadata } from '@/lib/messages';
import { getSummaryCoverageIds } from '@/lib/summary-context-tokens';
import { extractInlinePrompt, stripInlinePrompt } from '@/lib/inline-image-prompt';
import { extractReplySuggestions, hasReplySuggestionMarker, hideReplySuggestionTail, type ReplySuggestions } from '@/lib/reply-suggestions';
import { stripGeneratedUndesiredContent } from '@/lib/nai-image';
import {
  createMessageTokenCount,
  metadataWithTokenCountProvenance,
  resolveMessageTokenCount,
} from '@/lib/message-token-provenance';
import { allocateAssistantInsertAfterUser } from '@/lib/message-seq-insert';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  nextChainSeq,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import { structuredLog } from '@/lib/structured-log';
import { publicErrorMessage } from '@/lib/public-error';
import { restoreSensitiveImageTagsToPrompt } from '@/lib/image-prompt-sensitive-tags';
import {
  collapseDropBlocks,
  stripByPresetRules,
  stripByPresetRulesForStreamingChunk,
} from '@/lib/story-plot-strip';

/** 清理 AI 回复中可能残留的时间戳前缀 */
function stripTimestampPrefix(text: string, streaming = false): string {
  // 分片可能停在左括号、日期或时间中间。只暂存疑似前缀，结束时按完整格式判断。
  if (streaming && /^\s*(?:\[(?:\d{0,4}|\d{4}[-/][\d/:\sA-Za-z-]*))?$/.test(text)) return '';
  // 匹配开头的 [2026-05-13 14:30] 或 [2026/05/13 14:30] 等格式。
  // 日期后可带可选的英文星期缩写（[2026-08-02 Sun 14:30]）——消息时间戳已含星期，
  // 模型照历史消息的样子误输出时，只匹配不带星期会漏掉。
  return text.replace(/^\s*\[\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+[A-Za-z]{3})?\s+\d{1,2}:\d{2}(?::\d{2})?\]\s*/, '');
}

/** 工具可能把时间戳放进 <game>。外层已清理过时，保留正文自己的日期。 */
function unwrapPresetBody(text: string, tags: string[], hadOuterTimestamp: boolean, streaming = false): string {
  const strip = streaming ? stripByPresetRulesForStreamingChunk : stripByPresetRules;
  const body = strip(text, tags);
  return hadOuterTimestamp ? body : stripTimestampPrefix(body, streaming);
}

/**
 * 把上游原始回复整理为可落库正文和一次性生图提示词。
 *
 * 必须先从原始回复提取并剥离 [IMG]，再处理 story_plot XML。否则当 [IMG] 位于
 * </story_plot> 之后时，story stripper 会先丢掉它，导致提示词永久丢失。
 *
 * 但「整块丢弃」的容器（`#tag`，如思考块）要更早一步收起：模型经常在思考里提到 `[IMG]`
 * （"最后要补上 [IMG]…"），它会与回复末尾真正的 `[/IMG]` 配对，整段正文被当生图提示词剥走；
 * 剩下的思考块又被整块丢弃，正文变空，整条回复会被判成「未返回有效正文」而丢弃。
 */
export function finalizeAssistantResponse(
  rawText: string,
  options: {
    storyPlotStrip: boolean;
    stripTags: string[];
    characterImageTags: string;
    userImageTags?: string;
    replySuggestionsEnabled?: boolean;
  },
): { fullText: string; inlinePrompt: string; suggestions?: string[] } {
  const withoutTimestamp = stripTimestampPrefix(rawText);
  const withoutDropped = options.storyPlotStrip
    ? collapseDropBlocks(withoutTimestamp, options.stripTags)
    : withoutTimestamp;
  const { body, items } = options.replySuggestionsEnabled
    ? extractReplySuggestions(withoutDropped)
    : { body: withoutDropped, items: undefined };
  const rawInlinePrompt = extractInlinePrompt(body);
  const inlinePrompt = rawInlinePrompt
    ? stripGeneratedUndesiredContent(restoreSensitiveImageTagsToPrompt(
        rawInlinePrompt,
        options.characterImageTags,
        options.userImageTags,
      ))
    : '';
  // 未闭合或空的 IMG 块也要清理；无标记时保留正文原有的尾部空白。
  const withoutInlinePrompt = /\[IMG\b/i.test(body)
    ? stripInlinePrompt(body)
    : body;
  const fullText = options.storyPlotStrip && options.stripTags.length > 0
    ? unwrapPresetBody(withoutInlinePrompt, options.stripTags, withoutTimestamp !== rawText)
    : withoutInlinePrompt;

  return { fullText, inlinePrompt, ...(items && { suggestions: items }) };
}

export interface ChatEngineCallbacks {
  onChunk: (text: string) => void;
  onDone: (fullText: string, tokenCount: number, suggestions?: ReplySuggestions) => Promise<void> | void;
  onError: (error: Error) => void;
  /**
   * 上游返回真实 usage 时触发（流式在最后一个 chunk，非流式在响应 body）。
   * 上游未返回 usage 时不调用，调用方应保留估算逻辑作为 fallback。
   */
  onUsage?: (usage: LlmUsage) => void;
  /** 联网搜索进度：开始、完成（带来源）、失败（聊天照常继续）。未开启联网时不调用。 */
  onSearch?: (event: WebSearchProgress) => void;
  /** 提供此回调时，回复保存后评估记忆触发条件，成功入队才通知。 */
  onMemory?: () => void;
}

export type WebSearchProgress =
  | { status: 'searching' }
  | { status: 'done'; sources: WebSearchSource[] }
  | { status: 'failed'; error: unknown };

type ChatModel = Pick<typeof apiClient, 'chatCompletion' | 'chatCompletionStream' | 'completeRequest'>;

export async function runChat(
  conversationId: string,
  userContent: string,
  settings: Settings,
  callbacks: ChatEngineCallbacks,
  options?: {
    regenerateAssistantId?: string;
    continueAssistantId?: string;
    insertAssistantAfterUserId?: string;
    skipUserInsert?: boolean;
    attachments?: MessageAttachment[];
    signal?: AbortSignal;
    timeContext?: ChatTimeContext;
    /** 手动联网开关：回复前先搜索，资料存到触发本轮回复的那条用户消息上。 */
    webSearch?: boolean;
    /** 行为药丸原文：只进本轮请求副本，不落库，也不参与记忆检索和联网搜索。 */
    behaviorPill?: string;
  },
  llm: ChatModel = apiClient,
): Promise<void> {
  const db = getDb();

  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId) as { character_id: string } | undefined;
  if (!conversation) {
    callbacks.onError(new Error('Conversation not found'));
    return;
  }

  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(conversation.character_id) as Character | undefined;
  if (!character) {
    callbacks.onError(new Error('Character not found'));
    return;
  }

  // 聊天模式已迁到角色。这里只构造本轮不可变副本，不改调用方的全局 settings；
  // 旧库/损坏导入缺字段时按产品默认 full 兜底。
  const chatSettings: Settings = {
    ...settings,
    memory_engine: {
      ...settings.memory_engine,
      chat_injection_mode: normalizeCharacterMemoryChatInjectionMode(character.memory_chat_injection_mode),
    },
  };

  // 链式子对话的历史消息物理存放在父对话里：定位消息、读历史、分配 seq 都要沿链展开。
  // 无父对话时 scope 退化为 `conversation_id = ?`，与改造前等价。
  const chain = resolveConversationChain(db, conversationId);
  const scope = buildChainMessageScope(chain);
  const ascendingMessageOrder = ascendingMessageOrderSqlForChain(chain);

  // 本轮含「无 URL 的 base64 图片」时记下新 user 消息与原始附件：这类图片不落库，
  // 而上下文是从 DB 重新读出来的，不从内存补回就永远到不了模型。
  let inlinePromptAttachments: { messageId: string; attachments: MessageAttachment[] } | undefined;

  if (!options?.regenerateAssistantId && !options?.continueAssistantId && !options?.skipUserInsert) {
    const userMsgId = crypto.randomUUID().slice(0, 12);
    const now = new Date().toISOString();
    const promptAttachments = options?.attachments || [];
    // 落库时要求 image 必须有 URL；无 URL 的 base64 仅作为内存中的 prompt 多模态输入，
    // 不写入 messages.metadata，避免 DB 体积爆炸 + 后续 SELECT * 拖慢。
    const storedAttachments: MessageAttachment[] = [];
    for (const att of promptAttachments) {
      if (att.type === 'image') {
        if (!att.url) {
          console.warn(`[chat-engine] 丢弃无 URL 的 image 附件（仅 base64），不入库: ${att.name}`);
          continue;
        }
        storedAttachments.push({ type: att.type, name: att.name, url: att.url, mimeType: att.mimeType });
      } else {
        storedAttachments.push(att);
      }
    }
    if (storedAttachments.length !== promptAttachments.length) {
      inlinePromptAttachments = { messageId: userMsgId, attachments: promptAttachments };
    }
    const userTokenResult = createMessageTokenCount(userContent, 'user', storedAttachments);
    const userMeta = JSON.stringify(metadataWithTokenCountProvenance(
      storedAttachments.length > 0 ? { attachments: storedAttachments } : {},
      userTokenResult.provenance,
    ));
    // 用事务包裹 SELECT MAX(seq) + INSERT，避免并发写入产生重复 seq
    db.transaction(() => {
      const nextSeq = nextChainSeq(db, conversationId);
      db.prepare(`
        INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
        VALUES (?, ?, 'user', ?, ?, ?, ?, ?)
      `).run(userMsgId, conversationId, userContent, userTokenResult.tokenCount, now, nextSeq, userMeta);
    })();
  }

  const regenerateTargetMessage = options?.regenerateAssistantId
    ? db.prepare(`SELECT created_at, seq FROM messages WHERE id = ? AND ${scope.sql} AND role = ?`)
        .get(options.regenerateAssistantId, ...scope.params, 'assistant') as { created_at: string; seq: number } | undefined
    : undefined;
  // 目标不在本对话链内或不是 assistant 时，必须在调用 LLM 之前拒绝：
  // 否则会拿无上界的全量历史生成，落库时再覆盖别的消息或静默丢掉回复。
  if (options?.regenerateAssistantId && !regenerateTargetMessage) {
    callbacks.onError(new Error('Regenerate target message not found'));
    return;
  }

  const continueTargetMessage = options?.continueAssistantId
    ? db.prepare(`SELECT content, created_at, seq FROM messages WHERE id = ? AND ${scope.sql} AND role = ?`)
        .get(options.continueAssistantId, ...scope.params, 'assistant') as { content: string; created_at: string; seq: number } | undefined
    : undefined;
  if (options?.continueAssistantId && !continueTargetMessage) {
    callbacks.onError(new Error('Continue target message not found'));
    return;
  }

  const insertAfterUserMessage = options?.insertAssistantAfterUserId
    ? db.prepare(`SELECT created_at, seq FROM messages WHERE id = ? AND ${scope.sql} AND role = ?`)
        .get(options.insertAssistantAfterUserId, ...scope.params, 'user') as { created_at: string; seq: number } | undefined
    : undefined;
  // 同上：锚点失效时落库必然失败，不能先白跑一次无上界历史的 LLM 请求。
  if (options?.insertAssistantAfterUserId && !insertAfterUserMessage) {
    callbacks.onError(new Error('Insert anchor user message not found'));
    return;
  }

  const historyUpperBound = regenerateTargetMessage
    ? { seq: regenerateTargetMessage.seq, inclusive: false as const }
    : continueTargetMessage
      ? { seq: continueTargetMessage.seq, inclusive: false as const }
      : insertAfterUserMessage
        ? { seq: insertAfterUserMessage.seq, inclusive: true as const }
        : undefined;
  const historyUpperSql = historyUpperBound
    ? (historyUpperBound.inclusive ? 'AND seq <= ?' : 'AND seq < ?')
    : '';
  const summaryUpperSql = historyUpperBound
    ? (historyUpperBound.inclusive ? 'AND seq <= ?' : 'AND seq < ?')
    : '';

  // 正常聊天定位全局最后一条 summary；分支生成则只取锚点之前的 summary，且不把锚点之后的消息送入上下文。
  const summarySql = `
    SELECT id, seq, metadata
    FROM messages
    WHERE ${scope.sql}
      ${summaryUpperSql}
      AND CASE WHEN json_valid(metadata)
               THEN json_extract(metadata, '$.isSummary') = 1
               ELSE 0 END
    ORDER BY seq DESC
    LIMIT 1
  `;
  const lastSummary = (historyUpperBound
    ? db.prepare(summarySql).get(...scope.params, historyUpperBound.seq)
    : db.prepare(summarySql).get(...scope.params)) as { id: string; seq: number; metadata: string } | undefined;
  const coveredIds = lastSummary ? getSummaryCoverageIds(lastSummary.metadata) : undefined;
  const historyFilterSql = lastSummary && coveredIds
    ? `AND (
        id = ?
        OR (
          COALESCE(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.isSummary') END, 0) != 1
          AND id NOT IN (SELECT value FROM json_each(?))
        )
      )`
    : lastSummary
      ? 'AND seq >= ?'
      : '';
  const historySql = [
    `SELECT * FROM messages WHERE ${scope.sql}`,
    historyFilterSql,
    historyUpperSql,
    `ORDER BY ${ascendingMessageOrder}`,
  ].filter(Boolean).join(' ');
  const historyParams: Array<string | number> = [...scope.params];
  if (lastSummary && coveredIds) {
    historyParams.push(lastSummary.id, JSON.stringify(coveredIds));
  } else if (lastSummary) {
    historyParams.push(lastSummary.seq);
  }
  if (historyUpperBound) historyParams.push(historyUpperBound.seq);
  let history = serializeTypedMessages(
    db.prepare(historySql).all(...historyParams) as Message[]
  );
  if (coveredIds && lastSummary) {
    // 总结在等待期间可能被尾插；按实际覆盖ID保留并发消息，且把总结放在未覆盖历史之前。
    const summary = history.find(message => message.id === lastSummary.id);
    const uncovered = history.filter(message => message.id !== lastSummary.id && !message.metadata.isSummary);
    history = summary ? [summary, ...uncovered] : uncovered;
  }
  const tokenRepairs: Array<{ id: string; tokenCount: number; metadataJson: string }> = [];
  const storedContextMessages = history.map(message => {
    const resolved = resolveMessageTokenCount(message);
    if (resolved.reused) return message;
    const metadata = metadataWithTokenCountProvenance(message.metadata, resolved.provenance);
    tokenRepairs.push({
      id: message.id,
      tokenCount: resolved.tokenCount,
      metadataJson: JSON.stringify(metadata),
    });
    return { ...message, token_count: resolved.tokenCount, metadata };
  });
  if (tokenRepairs.length > 0) {
    const repairTokenCount = db.prepare(
      'UPDATE messages SET token_count = ?, metadata = ? WHERE id = ?',
    );
    db.transaction(() => {
      for (const repair of tokenRepairs) {
        repairTokenCount.run(repair.tokenCount, repair.metadataJson, repair.id);
      }
    })();
  }
  // 只改内存里送去组装 prompt 的副本，必须在上面的 token 修复写库之后，base64 不得进 DB。
  const inlineAttachments = inlinePromptAttachments;
  let contextMessages = inlineAttachments
    ? storedContextMessages.map(message => message.id === inlineAttachments.messageId
        ? { ...message, metadata: { ...message.metadata, attachments: inlineAttachments.attachments } }
        : message)
    : storedContextMessages;

  const effectiveTimeContext = resolveCurrentTimeContext(
    options?.timeContext,
    regenerateTargetMessage?.created_at ?? continueTargetMessage?.created_at ?? insertAfterUserMessage?.created_at,
  );

  // 触发本轮回复的用户消息：新消息、或重新生成/插入回复所对应的那条。联网资料挂在它上面。
  const replyTargetUserId = contextMessages.findLast(message => message.role === 'user')?.id;
  if (options?.webSearch && replyTargetUserId) {
    callbacks.onSearch?.({ status: 'searching' });
    try {
      // 惰性导入：未开启联网的聊天不加载搜索模块。
      const { runWebSearchForChat } = await import('@/lib/search/web-search-loop');
      const searchResult = await runWebSearchForChat({
        settings,
        characterId: conversation.character_id,
        characterName: character.name,
        messages: contextMessages,
        timeContext: effectiveTimeContext,
        signal: options.signal,
      });
      const webSearch = { ...searchResult, search_id: crypto.randomUUID() };
      // 搜索要等很久，期间这条消息可能被改过；重读一次再写，且不能把内存里的 base64 附件写回库。
      const row = db.prepare('SELECT metadata FROM messages WHERE id = ?').get(replyTargetUserId) as { metadata: string } | undefined;
      if (row) {
        db.prepare('UPDATE messages SET metadata = ? WHERE id = ?')
          .run(JSON.stringify({ ...parseMessageMetadata(row.metadata), web_search: webSearch }), replyTargetUserId);
      }
      contextMessages = contextMessages.map(message => message.id === replyTargetUserId
        ? { ...message, metadata: { ...message.metadata, web_search: webSearch } }
        : message);
      callbacks.onSearch?.({ status: 'done', sources: webSearch.sources });
    } catch (error) {
      // 主人停止生成：和停在正文之前一样，直接结束本轮。
      if (options.signal?.aborted) return;
      // 搜索失败不阻塞聊天：本轮不带新资料照常回复（重新生成时沿用已保存的旧资料）。
      structuredLog('warn', 'chat.web_search_failed', {
        conversationId,
        characterId: conversation.character_id,
        // 结构化日志会抹掉错误详情；这里记下与前端提示相同的已脱敏文案，排查时才知道是哪一环失败。
        reason: publicErrorMessage(error, 'unknown'),
      }, error);
      callbacks.onSearch?.({ status: 'failed', error });
    }
  }
  const replyWebSearch = usableWebSearch(contextMessages
    .find(message => message.id === replyTargetUserId)?.metadata.web_search);
  const webSearchSources = replyWebSearch?.sources;
  const webSearchId = replyWebSearch?.search_id;

  let memoryContents: string[] | string = [];
  // 上一轮记忆注入统计：注入条数 + 实际 token 数（来自 workingMemoryPackage 或 fallback）
  // 存入 assistant 消息 metadata.last_memory_injection，供前端 TokenBreakdownModal 展示
  let lastMemoryInjection: { count: number; tokens: number; mode?: string } | undefined;
  // 重新生成 / 插入历史回复：只注入那一刻之前就有的记忆，记忆画像也换成那一刻之前的版本，
  // 避免角色在过去的场景里「预知未来」。
  // 正常聊天两者都为空，memoryFilter / memoryCutoff 为 undefined，检索行为与之前逐字节一致。
  const historicalMessage = regenerateTargetMessage ?? continueTargetMessage ?? insertAfterUserMessage;
  const memoryCutoff = historicalMessage && historyUpperBound
    ? { cutoff: historicalMessage.created_at, ...historyUpperBound }
    : undefined;
  const sourceMessageQuery = memoryCutoff
    ? db.prepare(`SELECT created_at, CASE WHEN ${scope.sql} THEN seq END AS seq FROM messages WHERE id = ?`)
    : undefined;
  const lookupSourceMessage = sourceMessageQuery
    ? (messageId: string) => sourceMessageQuery.get(...scope.params, messageId) as MemorySourceMessage | undefined
    : undefined;
  const memoryFilter = memoryCutoff && lookupSourceMessage
    ? createMemoryTimeCutoffFilter(memoryCutoff, lookupSourceMessage)
    : undefined;
  if (chatSettings.memory_inject) {
    // 重新生成时 userContent 为空，改用最近几条消息内容作为相关性查询
    const queryText = userContent || contextMessages.slice(-4).map(m => m.content).join(' ');
    try {
      // 记忆包预算额外受当前 context_window 钳制:不超过「可用预算(context_window - max_tokens)」的一半,
      // 为系统提示、对话历史和当前用户消息留出空间,避免记忆包撑爆上下文、挤掉当前对话。
      // 正常大窗口配置(默认 context_window=131072)下该上限远大于记忆预算,不产生影响;仅在窗口调得很小时收紧。
      // 例外:limit_inject=false（全量注入）不允许任何上限（产品决策 2026-08-03），跳过钳制、超限时仅打预警日志。
      const availableBudget = Math.max(0, chatSettings.context_window - chatSettings.max_tokens);
      const memoryBudgetCap = Math.floor(availableBudget / 2);
      const retrievalSettings = chatSettings.limit_inject && memoryBudgetCap > 0 && memoryBudgetCap < chatSettings.memory_engine.memory_package_token_budget
        ? { ...chatSettings, memory_engine: { ...chatSettings.memory_engine, memory_package_token_budget: memoryBudgetCap } }
        : chatSettings;
      const workingMemoryPackage = await retrieveWorkingMemoryPackage({
        characterId: conversation.character_id,
        queryText,
        settings: retrievalSettings,
        memoryFilter,
        profileCutoff: memoryCutoff && { ...memoryCutoff, lookupSourceMessage },
      });
      if (workingMemoryPackage.mode === 'full' && memoryBudgetCap > 0 && workingMemoryPackage.tokenCount > memoryBudgetCap) {
        structuredLog('warn', 'memory.full_inject_oversize', {
          characterId: conversation.character_id,
          tokenCount: workingMemoryPackage.tokenCount,
          budgetCap: memoryBudgetCap,
        });
      }
      memoryContents = workingMemoryPackage.text;
      lastMemoryInjection = {
        count: workingMemoryPackage.selectedMemories.length,
        tokens: workingMemoryPackage.tokenCount,
        mode: workingMemoryPackage.mode,
      };
    } catch (error) {
      console.warn('[chat-engine] 工作记忆包检索失败，回退旧记忆检索:', error);
      try {
        const relevantMemories = retrieveRelevantMemories(
          queryText,
          conversation.character_id,
          chatSettings.memory_max_inject || 30,
          memoryFilter,
        );
        memoryContents = relevantMemories.map(memory => memory.content);
        // fallback 路径没有精确 tokenCount，用 0 表示未知（前端不展示 token 数，只展示条数）
        lastMemoryInjection = { count: relevantMemories.length, tokens: 0, mode: 'legacy-fallback' };
      } catch (fallbackError) {
        console.warn('[chat-engine] 旧记忆检索回退也失败，本轮不注入记忆:', fallbackError);
        memoryContents = [];
        lastMemoryInjection = { count: 0, tokens: 0, mode: 'failed' };
      }
    }
  }

  // 作品片单：与记忆同受 memory_inject 控制，每轮整份注入。它不经过记忆检索，
  // 不占 memory_package_token_budget，也不影响记忆的入选集合。
  // 重新生成 / 插入历史回复时与记忆共用同一段可见对话，只给那一刻之前就有的作品。
  let worksCatalogText = '';
  let lastWorksCatalogInjection: { count: number; tokens: number } | undefined;
  if (chatSettings.memory_inject) {
    try {
      const catalog = loadWorksCatalogText(
        db,
        conversation.character_id,
        memoryCutoff ? { ...memoryCutoff, lookupSourceMessage } : {},
      );
      if (catalog.count > 0 && catalog.text) {
        worksCatalogText = catalog.text;
        lastWorksCatalogInjection = { count: catalog.count, tokens: estimateTokens(catalog.text) };
      }
    } catch (error) {
      // 片单读取失败不阻塞聊天：本轮不带片单照常回复。
      structuredLog('warn', 'works_catalog.inject_failed', {
        conversationId,
        characterId: conversation.character_id,
      }, error);
    }
  }

  // full 不看 queryText，本轮可留在 system 前缀里；检索/legacy-fallback 逐轮会变，必须挂最后一条 user。
  // memory_inject 关闭时没有 lastMemoryInjection，记忆包为空，走哪条都一样。
  const memoryIsStable = !lastMemoryInjection || lastMemoryInjection.mode === 'full';

  // 与分页列表一样按对话链的 seq 判断末条。系统备注不算后续发言。
  const requestSuggestions = Boolean(character.reply_suggestions_enabled) && (!historicalMessage
    || !db.prepare(`SELECT 1 FROM messages WHERE ${scope.sql} AND seq > ? AND role IN ('user', 'assistant') LIMIT 1`)
      .get(...scope.params, historicalMessage.seq));
  const prompt = await assembleChatPrompt({
    character: { ...character, reply_suggestions_enabled: requestSuggestions },
    messages: contextMessages,
    settings: chatSettings,
    memories: memoryContents,
    memoryIsStable,
    timeContext: effectiveTimeContext,
    worksCatalogText,
    behaviorPill: options?.behaviorPill,
    continuationPrefix: continueTargetMessage?.content,
    generationType: options?.continueAssistantId ? 'continue' : options?.regenerateAssistantId ? 'regenerate' : 'normal',
    signal: options?.signal,
  });
  if (!prompt) return;
  const { storyPlotStrip, stripTags, runPlugin } = prompt;
  let upstreamMarker = false;
  const logSuggestions = (status: string, messageId?: string) => {
    structuredLog('info', 'chat.reply_suggestions', {
      conversationId, messageId, status,
      operation: options?.continueAssistantId ? 'continue' : options?.regenerateAssistantId ? 'regenerate' : 'normal',
      engine: runPlugin ? 'spreset' : 'chat',
    });
  };
  const checkUpstreamMarker = (text: string) => {
    if (upstreamMarker || !hasReplySuggestionMarker(text)) return;
    upstreamMarker = true;
    // 输出脚本可能丢弃整段模型回复，导致后续根本不会进入保存流程。
    logSuggestions('upstream_marker');
  };
  const missingSuggestionStatus = (text: string) => {
    if (!hasReplySuggestionMarker(text)) return upstreamMarker ? 'filtered' : 'missing_marker';
    // 预设还可以通过丢弃区块剥离标记。只在解析失败时复核，正常回复不重复扫描。
    if (storyPlotStrip && !hasReplySuggestionMarker(collapseDropBlocks(stripTimestampPrefix(text), stripTags))) {
      return 'filtered';
    }
    return 'invalid_format';
  };
  if (requestSuggestions) logSuggestions('requested');

  // 捕获上游返回的真实 usage（流式在最后一个 chunk，非流式在响应 body）。
  // abort 场景下可能未捕获到（usage 在流末尾），此时 metadata 不写入 last_usage。
  let capturedUsage: LlmUsage | undefined;

  const saveAssistantMessage = async (rawText: string, failed = false) => {
    const { fullText, inlinePrompt, suggestions } = finalizeAssistantResponse(rawText, {
      storyPlotStrip,
      stripTags,
      replySuggestionsEnabled: character.reply_suggestions_enabled,
      characterImageTags: character.image_tags,
      userImageTags: character.user_image_tags,
    });
    if (!fullText.trim()) {
      if (failed || options?.signal?.aborted) return;
      if (requestSuggestions) logSuggestions(suggestions ? 'suggestions_without_body' : missingSuggestionStatus(rawText));
      throw new Error('API 未返回有效正文');
    }
    const tokenResult = createMessageTokenCount(fullText, 'assistant');
    let savedText = fullText;
    let savedTokenCount = tokenResult.tokenCount;
    const asstNow = new Date().toISOString();
    const wasStopped = options?.signal?.aborted === true;
    const isInterrupted = wasStopped || failed;
    const stopReason: GenerationStopReason | undefined = isInterrupted ? (failed ? 'error' : 'abort') : undefined;
    const stopFields: Pick<MessageVersion, 'generation_stopped' | 'generation_stop_reason'> = isInterrupted
      ? { generation_stopped: true, generation_stop_reason: stopReason }
      : {};
    const asstId = options?.regenerateAssistantId || options?.continueAssistantId || crypto.randomUUID().slice(0, 12);
    let version = 0;

    // 上报真实 usage 给上层（chat/route.ts 会通过 SSE 传给前端）
    if (capturedUsage && callbacks.onUsage) {
      try {
        callbacks.onUsage(capturedUsage);
      } catch {
        // 上报失败不影响保存
      }
    }

    if (options?.continueAssistantId) {
      const saveScope = buildChainMessageScope(resolveConversationChain(db, conversationId));
      const existing = db.prepare(`SELECT content, token_count, metadata FROM messages WHERE id = ? AND ${saveScope.sql} AND role = ?`)
        .get(options.continueAssistantId, ...saveScope.params, 'assistant') as { content: string; token_count: number; metadata: string } | undefined;
      if (!existing) {
        throw new Error('Continue target message not found');
      }
      const combinedText = existing.content + fullText;
      const combinedTokenResult = createMessageTokenCount(combinedText, 'assistant');
      savedText = combinedText;
      savedTokenCount = combinedTokenResult.tokenCount;

      const meta = parseMessageMetadata(existing.metadata);
      const versions: MessageVersion[] = Array.isArray(meta.versions) ? [...meta.versions] : [];
      const activeIdx = versions.length > 0
        ? (typeof meta.activeVersion === 'number' && meta.activeVersion >= 0 && meta.activeVersion < versions.length
            ? meta.activeVersion
            : versions.length - 1)
        : 0;
      const nextVersion: MessageVersion = {
        content: combinedText,
        token_count: combinedTokenResult.tokenCount,
        ...stopFields,
      };
      if (versions.length === 0) {
        versions.push(nextVersion);
      } else {
        versions[activeIdx] = nextVersion;
      }
      meta.versions = versions;
      version = activeIdx;
      meta.activeVersion = activeIdx;
      if (inlinePrompt) {
        meta.inlineImagePrompt = inlinePrompt;
      }
      if (isInterrupted) {
        meta.generation_stopped = true;
        meta.generation_stop_reason = stopReason;
      } else {
        delete meta.generation_stopped;
        delete meta.generation_stop_reason;
      }
      if (capturedUsage) {
        meta.last_usage = capturedUsage;
      }
      if (lastMemoryInjection) {
        meta.last_memory_injection = lastMemoryInjection;
      }
      if (lastWorksCatalogInjection) {
        meta.last_works_catalog_injection = lastWorksCatalogInjection;
      } else {
        delete meta.last_works_catalog_injection;
      }
      if (webSearchSources?.length) {
        meta.web_search_sources = webSearchSources;
      }
      if (webSearchId) {
        meta.web_search_id = webSearchId;
      }
      meta.token_count_provenance = combinedTokenResult.provenance;

      db.transaction(() => {
        db.prepare('UPDATE messages SET content = ?, token_count = ?, metadata = ? WHERE id = ?')
          .run(combinedText, combinedTokenResult.tokenCount, JSON.stringify(meta), options.continueAssistantId);
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(asstNow, conversationId);
      })();
    } else if (options?.regenerateAssistantId) {
      // 与入口校验同一口径（对话链 + assistant）；生成期间目标被删时抛错，
      // 由 route 转成 error 事件，而不是发 done 却没有任何一行存下回复。
      // 链要重新解析：LLM await 期间别的流在父对话插入回复会右移 seq 与 parent_seq_end，
      // 沿用入口的 scope 会把仍在视图内的继承消息误判为不存在。
      // 从这里到下方 UPDATE 之间没有 await，按主键 UPDATE 命中的就是这一行。
      const saveScope = buildChainMessageScope(resolveConversationChain(db, conversationId));
      const existing = db.prepare(`SELECT content, token_count, metadata FROM messages WHERE id = ? AND ${saveScope.sql} AND role = ?`)
        .get(options.regenerateAssistantId, ...saveScope.params, 'assistant') as { content: string; token_count: number; metadata: string } | undefined;
      if (!existing) {
        throw new Error('Regenerate target message not found');
      }
      const meta = parseMessageMetadata(existing.metadata);
      const versions: MessageVersion[] = meta.versions ? [...meta.versions] : [];

      // 如果 versions 为空（旧消息或首次重新生成），先把当前内容归档为版本 0，并保留旧版顶层中断标记
      if (versions.length === 0) {
        const legacyStopFields: Pick<MessageVersion, 'generation_stopped' | 'generation_stop_reason'> = meta.generation_stopped === true
          ? {
              generation_stopped: true,
              ...(meta.generation_stop_reason === 'abort' || meta.generation_stop_reason === 'error'
                ? { generation_stop_reason: meta.generation_stop_reason }
                : {}),
            }
          : {};
        versions.push({ content: existing.content, token_count: existing.token_count, ...legacyStopFields });
      }

      versions.push({ content: fullText, token_count: savedTokenCount, ...stopFields });
      meta.versions = versions;
      version = versions.length - 1;
      meta.activeVersion = version;
      if (inlinePrompt) {
        meta.inlineImagePrompt = inlinePrompt;
      } else {
        delete meta.inlineImagePrompt;
      }
      if (isInterrupted) {
        meta.generation_stopped = true;
        meta.generation_stop_reason = stopReason;
      } else {
        delete meta.generation_stopped;
        delete meta.generation_stop_reason;
      }
      // 保存上游真实 usage，供前端展示「上次真实输入 token」校准估算
      if (capturedUsage) {
        meta.last_usage = capturedUsage;
      }
      // 保存本轮记忆注入统计（条数 + token 数 + 模式），供前端展示
      if (lastMemoryInjection) {
        meta.last_memory_injection = lastMemoryInjection;
      }
      // 片单统计只描述本轮：本轮没注入时清掉旧版本留下的值，避免前端显示过期占用
      if (lastWorksCatalogInjection) {
        meta.last_works_catalog_injection = lastWorksCatalogInjection;
      } else {
        delete meta.last_works_catalog_injection;
      }
      if (webSearchSources?.length) {
        meta.web_search_sources = webSearchSources;
      } else {
        delete meta.web_search_sources;
      }
      if (webSearchId) {
        meta.web_search_id = webSearchId;
      } else {
        delete meta.web_search_id;
      }
      meta.token_count_provenance = tokenResult.provenance;

      // 用事务包裹两条 UPDATE，保持与新建分支对称、避免半成功状态
      // 注：重新生成 assistant 消息时不让由它支撑的记忆失效。
      // 记忆内容来自「用户事实 + assistant 回复」，重新生成只改变回复内容，
      // 用户事实仍然有效；之前在此处让记忆 superseded 是错误设计，会让正常记忆被误标。
      db.transaction(() => {
        db.prepare('UPDATE messages SET content = ?, token_count = ?, metadata = ? WHERE id = ?')
          .run(fullText, savedTokenCount, JSON.stringify(meta), options.regenerateAssistantId);
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(asstNow, conversationId);
      })();
    } else {
      const meta: Record<string, unknown> = {
        versions: [{ content: fullText, token_count: savedTokenCount, ...stopFields }],
        activeVersion: 0,
        token_count_provenance: tokenResult.provenance,
      };
      if (inlinePrompt) {
        meta.inlineImagePrompt = inlinePrompt;
      }
      if (isInterrupted) {
        meta.generation_stopped = true;
        meta.generation_stop_reason = stopReason;
      }
      // 保存上游真实 usage，供前端展示「上次真实输入 token」校准估算
      if (capturedUsage) {
        meta.last_usage = capturedUsage;
      }
      // 保存本轮记忆注入统计（条数 + token 数 + 模式），供前端展示
      if (lastMemoryInjection) {
        meta.last_memory_injection = lastMemoryInjection;
      }
      if (lastWorksCatalogInjection) {
        meta.last_works_catalog_injection = lastWorksCatalogInjection;
      }
      if (webSearchSources?.length) {
        meta.web_search_sources = webSearchSources;
      }
      if (webSearchId) meta.web_search_id = webSearchId;
      // insert-after-user：shift + INSERT 必须同一事务；锚点失效时抛错拒绝静默尾插
      // （流式/非流式路径会把异常传到 route 的 onError 或 catch，向前端发 error 事件）
      if (options?.insertAssistantAfterUserId) {
        db.transaction(() => {
          const insertSlot = allocateAssistantInsertAfterUser(
            db,
            conversationId,
            options.insertAssistantAfterUserId!,
          );
          if (!insertSlot) {
            throw new Error('Insert anchor user message not found');
          }
          db.prepare(`
            INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
            VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?)
          `).run(
            asstId,
            conversationId,
            fullText,
            savedTokenCount,
            insertSlot.createdAt,
            insertSlot.seq,
            JSON.stringify(meta),
          );
          db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(asstNow, conversationId);
        })();
      } else {
        // 用事务包裹 SELECT MAX(seq) + INSERT，避免并发写入产生重复 seq
        db.transaction(() => {
          const asstSeq = nextChainSeq(db, conversationId);
          db.prepare(`
            INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
            VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?)
          `).run(asstId, conversationId, fullText, savedTokenCount, asstNow, asstSeq, JSON.stringify(meta));
          db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(asstNow, conversationId);
        })();
      }
    }
    if (requestSuggestions) {
      const status = failed ? 'partial' : wasStopped ? 'stopped' : suggestions ? 'parsed' : missingSuggestionStatus(rawText);
      logSuggestions(status, asstId);
    }
    if (!failed) {
      await callbacks.onDone(savedText, savedTokenCount, requestSuggestions && suggestions && !wasStopped
        ? { messageId: asstId, version, items: suggestions }
        : undefined);
      if (!wasStopped && callbacks.onMemory) {
        scheduleChatMemoryExtraction(db, conversationId, settings, callbacks.onMemory);
      }
    }
  };

  // 预设运行时把正文按 chunk 交回来，非流式设置下也要走同一套剥离。
  if (settings.streaming || runPlugin) {
    // story_plot_strip 流式剥离：每收到 chunk 累积后即时剥开预设 strip_tags 声明的容器 tag，
    // 同步发给前端的 chunk 是干净正文，避免 UI 出现包装标签闪烁。
    // 最终 saveAssistantMessage 仍会跑完整 stripByPresetRules（处理闭合 tag 末尾残留）。
    const isStoryStrip = storyPlotStrip && stripTags.length > 0;
    const emit = character.reply_suggestions_enabled ? hideReplySuggestionTail(callbacks.onChunk) : callbacks.onChunk;
    const visibleText = (raw: string, streaming: boolean) => {
      // 旧 story_plot 只认原文开头，先去掉外层时间戳。
      const text = stripTimestampPrefix(raw, streaming);
      return isStoryStrip ? unwrapPresetBody(text, stripTags, text !== raw, streaming) : text;
    };
    let streamBuffer = '';
    let streamBufferFlushedLen = 0;
    const streamCallbacks = {
      onChunk: (text: string) => {
        if (!isStoryStrip && streamBufferFlushedLen > 0) {
          emit(text);
          return;
        }
        streamBuffer += text;
        // 当前已剥离的内容应是 buffer 的安全前缀
        const stripped = visibleText(streamBuffer, true);
        if (stripped.length > streamBufferFlushedLen) {
          emit(stripped.slice(streamBufferFlushedLen));
          streamBufferFlushedLen = stripped.length;
          if (!isStoryStrip) streamBuffer = '';
        }
      },
      onDone: async (rawText: string) => {
        if (streamBuffer) {
          // 流式扫描器会暂存尾部空白或可能跨 chunk 的协议前缀；EOF/abort 时用最终
          // 剥离结果补发仍未发送的安全后缀，保证前端累积文本与最终落库内容一致。
          const streamedPrefix = visibleText(streamBuffer, true);
          const finalStripped = visibleText(rawText, false);
          if (
            streamedPrefix.length === streamBufferFlushedLen
            && finalStripped.startsWith(streamedPrefix)
            && finalStripped.length > streamBufferFlushedLen
          ) {
            emit(finalStripped.slice(streamBufferFlushedLen));
            streamBufferFlushedLen = finalStripped.length;
          }
        }
        await saveAssistantMessage(rawText);
      },
      onPartial: (rawText: string) => saveAssistantMessage(rawText, true),
      onError: callbacks.onError,
      onUsage: (usage: LlmUsage) => { capturedUsage = usage; },
      signal: options?.signal,
    };
    if (runPlugin) {
      await runPlugin({
        settings, callbacks: streamCallbacks, complete: llm.completeRequest,
        onRawReply: requestSuggestions ? checkUpstreamMarker : undefined,
      });
    } else {
      await llm.chatCompletionStream(settings, prompt.messages, streamCallbacks);
    }
  } else {
    try {
      const fullText = await llm.chatCompletion(
        settings,
        prompt.messages,
        options?.signal,
        undefined,
        (usage) => { capturedUsage = usage; },
      );
      await saveAssistantMessage(fullText);
    } catch (error) {
      callbacks.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

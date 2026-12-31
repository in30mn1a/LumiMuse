import { getDb } from '@/lib/db';
import type { Character, Message, Settings } from '@/types';
import * as apiClient from '@/lib/api-client';
import { prepareBackgroundTask } from '@/lib/background-llm';
import type { ChatTimeContext } from '@/lib/chat-time';
import { buildChatPromptSnapshot, finalizeAssistantResponse } from '@/lib/chat-engine';
import { collapseDropBlocks } from '@/lib/story-plot-strip';
import { serializeTypedMessages } from '@/lib/messages';
import { publicErrorMessage } from '@/lib/public-error';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import {
  hasReplySuggestionMarker,
  refreshReplySuggestionInstruction,
  type ReplySuggestions,
} from '@/lib/reply-suggestions';
import { structuredLog } from '@/lib/structured-log';
import { estimateTokens } from '@/lib/token-counter';
import { classifyLlmError, getLlmRequestModel } from '@/lib/upstream-error';

export class ReplySuggestionRefreshError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReplySuggestionRefreshError';
    this.status = status;
  }
}

const OMITTED_IMAGE_NOTE = '[历史消息中的图片附件已省略：当前后台模型不支持图片输入]';
/** 刷新指令单独作为一条消息追加时的结构开销预留（token）。 */
const REFRESH_MESSAGE_OVERHEAD_TOKENS = 16;

/** 上游拒收带图请求本身；鉴权、限流、超时、网络、服务端故障和拒答与图片无关，不降级重试。 */
function isImageRequestRejected(error: unknown): boolean {
  const { category } = classifyLlmError(error);
  return category === 'upstream_client' || category === 'unknown';
}

function hasImageParts(messages: readonly { content?: unknown }[]): boolean {
  return messages.some(message => Array.isArray(message.content)
    && message.content.some(part => Boolean(
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'image_url',
    )));
}

/** 剥离历史消息中的 image_url，仅剩文本段时折叠回纯字符串以兼容拒绝数组 content 的纯文本模型。 */
function stripImageParts<T extends { content?: unknown }>(messages: readonly T[]): T[] {
  return messages.map(message => {
    if (!Array.isArray(message.content)) return message;
    let imageCount = 0;
    const textParts: string[] = [];
    const keptParts: unknown[] = [];
    for (const part of message.content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'image_url') {
        imageCount += 1;
        continue;
      }
      keptParts.push(part);
      if (
        part
        && typeof part === 'object'
        && (part as { type?: unknown }).type === 'text'
        && typeof (part as { text?: unknown }).text === 'string'
      ) {
        textParts.push((part as { text: string }).text);
      }
    }
    if (imageCount === 0) return message;
    const note = imageCount > 1
      ? `[历史消息中的 ${imageCount} 张图片附件已省略：当前后台模型不支持图片输入]`
      : OMITTED_IMAGE_NOTE;
    if (keptParts.length === textParts.length) {
      const merged = [...textParts.filter(Boolean), note].join('\n\n');
      return { ...message, content: merged };
    }
    return { ...message, content: [...keptParts, { type: 'text', text: note }] };
  });
}

type CompleteRequest = typeof apiClient.completeRequest;
type RefreshModel = {
  chatCompletion: typeof apiClient.chatCompletion;
  completeRequest?: CompleteRequest;
};

/**
 * 手动刷新快捷回复：
 * - 上下文复用 buildChatPromptSnapshot（与真实聊天一致的历史、总结、性格、记忆、片单、预设和 SPreset 运行时），
 *   不设消息条数或场景字数上限；
 * - 模型调用走角色的后台任务模型（prepareBackgroundTask），不继承聊天采样或聊天思考强度；
 * - 不写聊天记录、不修复消息 metadata、不增加记忆 usage_count，也不触发记忆提取。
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
    {
      chatCompletion: llm.chatCompletion,
      completeRequest: llm.completeRequest,
    },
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

  const refreshInstruction = refreshReplySuggestionInstruction();
  // 历史裁剪与记忆预算都按 context_window - settings.max_tokens 预留输出空间：
  // 刷新走后台任务模型时 max_tokens 至少抬到 16384，且会额外前置全局后台系统提示词和刷新指令，
  // 这里仅对本次刷新快照对齐预算，避免长对话合计超出 context_window（主聊天不受影响）。
  const extraReservedTokens = estimateTokens(refreshInstruction)
    + (task.systemPrompt ? estimateTokens(`${task.systemPrompt}\n\n`) : 0)
    + REFRESH_MESSAGE_OVERHEAD_TOKENS;
  const snapshotSettings: Settings = {
    ...settings,
    max_tokens: task.maxTokens + extraReservedTokens,
  };

  const snapshot = await buildChatPromptSnapshot(conversationId, snapshotSettings, {
    signal: options?.signal,
    timeContext: options?.timeContext,
    instruction: refreshInstruction,
  });
  if (!snapshot) {
    if (options?.signal?.aborted) {
      throw new ReplySuggestionRefreshError(499, 'Request aborted');
    }
    throw new ReplySuggestionRefreshError(422, 'Failed to build prompt context');
  }

  let rawText = '';
  let upstreamSawMarker = false;
  const completeOptions = {
    onText: (text: string) => {
      if (!upstreamSawMarker && hasReplySuggestionMarker(text)) upstreamSawMarker = true;
    },
  };
  if (snapshot.runPlugin) {
    // SPreset 运行时：用真实预设产出的 request（含预设自定义 tool_choice 与回复工具），
    // 请求模型/接口/思考强度/系统提示词与超时由后台任务统一接管；
    // 刷新只读取结果，不执行外部绑定工具动作（executeNonReplyTools=false）。
    const runPlugin = snapshot.runPlugin;
    let runError: Error | null = null;
    let omitImages = false;
    await task.runRequestSession(async ({ signal, settings: taskSettings, completeRequest: sendRequest }) => {
      await runPlugin({
        settings: taskSettings,
        callbacks: {
          onChunk: completeOptions.onText,
          onDone: text => {
            rawText = text;
          },
          onPartial: () => {},
          onError: error => {
            runError = error;
          },
          signal,
        },
        complete: async (_settingsArg, body, opts) => {
          const requestBody = omitImages && Array.isArray(body.messages)
            ? { ...body, messages: stripImageParts(body.messages as Record<string, unknown>[]) }
            : body;
          let result: apiClient.CompletionRequestResult;
          try {
            result = await sendRequest(requestBody, opts);
          } catch (error) {
            if (
              signal?.aborted
              || omitImages
              || !Array.isArray(requestBody.messages)
              || !hasImageParts(requestBody.messages as Record<string, unknown>[])
              || !isImageRequestRejected(error)
            ) {
              throw error;
            }
            // 不支持图片的后台模型拒收带图历史时，在同一超时时限内改为纯文本重试一次，后续工具轮次沿用。
            omitImages = true;
            structuredLog('warn', 'chat.reply_suggestions.images_rejected', {
              conversationId,
              messageId: latestNonSystem.id,
              model: getLlmRequestModel(error) ?? task.model,
              operation: 'refresh',
              engine: 'spreset',
            }, error);
            result = await sendRequest(
              { ...requestBody, messages: stripImageParts(requestBody.messages as Record<string, unknown>[]) },
              opts,
            );
          }
          if (hasReplySuggestionMarker(result.text)) upstreamSawMarker = true;
          for (const call of result.toolCalls) {
            if (hasReplySuggestionMarker(call.arguments)) upstreamSawMarker = true;
          }
          return result;
        },
        executeNonReplyTools: false,
      });
    }, options?.signal);
    if (runError) {
      throw new ReplySuggestionRefreshError(
        502,
        publicErrorMessage(runError, 'Upstream request failed'),
        { cause: runError },
      );
    }
  } else if (snapshot.messages) {
    const promptMessages = snapshot.messages;
    rawText = await task.runRequestSession(async ({ signal, complete }) => {
      try {
        return await complete(promptMessages);
      } catch (error) {
        if (signal?.aborted || !hasImageParts(promptMessages) || !isImageRequestRejected(error)) {
          throw error;
        }
        // 不支持图片的后台模型拒收带图历史时，在同一超时时限内剥离图片重试一次。
        structuredLog('warn', 'chat.reply_suggestions.images_rejected', {
          conversationId,
          messageId: latestNonSystem.id,
          model: getLlmRequestModel(error) ?? task.model,
          operation: 'refresh',
          engine: 'chat',
        }, error);
        return await complete(stripImageParts(promptMessages));
      }
    }, options?.signal);
  } else {
    throw new ReplySuggestionRefreshError(422, 'Failed to build prompt context');
  }

  // 与真实聊天一致的剥离与解析（时间戳、预设包装容器、[REPLIES]、[IMG]）。
  const finalized = finalizeAssistantResponse(rawText, {
    storyPlotStrip: snapshot.storyPlotStrip,
    stripTags: snapshot.stripTags,
    characterImageTags: snapshot.character.image_tags ?? '',
    userImageTags: snapshot.character.user_image_tags ?? '',
    replySuggestionsEnabled: true,
  });
  // 没有标记时不按行猜测：模型可能直接续写了剧情，不能把角色正文当成用户的回复。
  const items = finalized.suggestions;

  if (!items || items.length === 0) {
    const stripped = snapshot.storyPlotStrip
      ? collapseDropBlocks(rawText, snapshot.stripTags)
      : rawText;
    const status = !hasReplySuggestionMarker(rawText) && !upstreamSawMarker
      ? 'missing_marker'
      : (!hasReplySuggestionMarker(stripped) ? 'filtered' : 'invalid_format');
    structuredLog('info', 'chat.reply_suggestions', {
      conversationId,
      messageId: latestNonSystem.id,
      status,
      operation: 'refresh',
      engine: snapshot.runPlugin ? 'spreset' : 'chat',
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
    engine: snapshot.runPlugin ? 'spreset' : 'chat',
  });

  return {
    messageId: latestNonSystem.id,
    version,
    items,
  };
}

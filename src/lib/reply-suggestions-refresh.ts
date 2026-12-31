import { getDb } from '@/lib/db';
import type { Character, Message, Settings } from '@/types';
import * as apiClient from '@/lib/api-client';
import { prepareBackgroundTask } from '@/lib/background-llm';
import type { ChatTimeContext } from '@/lib/chat-time';
import { buildChatPromptSnapshot, finalizeAssistantResponse } from '@/lib/chat-engine';
import { collapseDropBlocks } from '@/lib/story-plot-strip';
import { serializeTypedMessages } from '@/lib/messages';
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

export class ReplySuggestionRefreshError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ReplySuggestionRefreshError';
    this.status = status;
  }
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

  const snapshot = await buildChatPromptSnapshot(conversationId, settings, {
    signal: options?.signal,
    timeContext: options?.timeContext,
    instruction: refreshReplySuggestionInstruction(),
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
          const result = await sendRequest(body, opts);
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
      throw new ReplySuggestionRefreshError(502, (runError as Error).message || 'Upstream request failed');
    }
  } else if (snapshot.messages) {
    rawText = await task.complete(snapshot.messages, options?.signal);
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

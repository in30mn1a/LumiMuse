import { getDb } from '@/lib/db';
import type { Character, Message, Settings } from '@/types';
import * as apiClient from '@/lib/api-client';
import type { ChatMessage } from '@/lib/api-client';
import { serializeTypedMessages } from '@/lib/messages';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import {
  extractReplySuggestions,
  hasReplySuggestionMarker,
  parseReplySuggestionLines,
  replySuggestionInstruction,
  type ReplySuggestions,
} from '@/lib/reply-suggestions';
import { structuredLog } from '@/lib/structured-log';

const MAX_CONTEXT_MESSAGES = 24;

export class ReplySuggestionRefreshError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ReplySuggestionRefreshError';
    this.status = status;
  }
}

type CompletionModel = Pick<typeof apiClient, 'chatCompletion'>;

function buildSuggestionOnlyPrompt(character: Character, recentMessages: Message[]): ChatMessage[] {
  const systemLines: string[] = [
    '你正在为角色扮演对话生成“用户下一轮可以直接发送的回复建议”。',
    '不要续写角色正文，不要解释，也不要输出多余内容。',
  ];
  if (character.name?.trim()) {
    systemLines.push(`角色名称：${character.name.trim()}`);
  }
  if (character.scenario?.trim()) {
    systemLines.push(`场景背景：${character.scenario.trim().slice(0, 600)}`);
  }

  const promptMessages: ChatMessage[] = [
    { role: 'system', content: systemLines.join('\n') },
  ];

  for (const message of recentMessages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const content = message.content.trim();
    if (!content) continue;
    promptMessages.push({ role: message.role, content });
  }

  promptMessages.push({
    role: 'user',
    content: `请基于以上对话，只生成用户下一轮可以直接发送的回复建议，不要续写角色回复。\n\n${replySuggestionInstruction(false)}`,
  });

  return promptMessages;
}

export async function refreshConversationReplySuggestions(
  conversationId: string,
  settings: Settings,
  options?: {
    messageId?: string;
    signal?: AbortSignal;
  },
  llm: CompletionModel = apiClient,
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

  const nonSystemMessages = allMessages.filter(message => message.role === 'user' || message.role === 'assistant');
  const recentMessages = nonSystemMessages.slice(-MAX_CONTEXT_MESSAGES);
  const promptMessages = buildSuggestionOnlyPrompt(character, recentMessages);

  const rawText = await llm.chatCompletion(settings, promptMessages, options?.signal);
  const extracted = extractReplySuggestions(rawText);
  const items = extracted.items
    ?? (!hasReplySuggestionMarker(rawText) ? parseReplySuggestionLines(rawText) : []);

  if (!items || items.length === 0) {
    structuredLog('info', 'chat.reply_suggestions', {
      conversationId,
      messageId: latestNonSystem.id,
      status: hasReplySuggestionMarker(rawText) ? 'invalid_format' : 'missing_marker',
      operation: 'refresh',
      engine: 'chat',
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
    engine: 'chat',
  });

  return {
    messageId: latestNonSystem.id,
    version,
    items,
  };
}

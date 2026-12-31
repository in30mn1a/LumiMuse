import type { ExtractionStatusItem, Message } from '@/types';
import type { ReplySuggestionParseStatus, ReplySuggestions } from '@/lib/reply-suggestions';
import { parseJsonArrayResponse, parseJsonResponse } from './http';

export type MessagesResponse = {
  messages: Message[];
  hasMore: boolean;
  oldestSeq: number | null;
  unextractedCount?: number;
  /** 整对话（自最后一条 summary 起，无 summary 则全量）的 token_count 总和，用于分页未加载完时正确显示 */
  totalTokens?: number;
};

export type ChatSseSpeakerEvent = {
  character_id: string;
  name: string;
  avatar_url: string | null;
  turn_index: number;
  total_turns: number;
};

export type ChatSseTurnDoneEvent = {
  message_id: string;
  speaker_character_id: string | null;
  token_count: number;
};

export type ChatSseHandlers = {
  onChunk: (text: string) => void;
  onSpeaker?: (speaker: ChatSseSpeakerEvent) => void;
  onTurnDone?: (turn: ChatSseTurnDoneEvent) => void;
  onSuggestions?: (suggestions: ReplySuggestions) => void;
  onSuggestionStatus?: (status: ReplySuggestionParseStatus) => void;
  onMemoryExtracting: () => void;
  getErrorMessage: () => string;
  /**
   * 上游返回真实 usage 时触发（流式在最后一个 chunk）。
   * 上游未返回 usage 时不调用。
   */
  onUsage?: (usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) => void;
  /** 联网搜索进度；失败时聊天仍会继续回复。 */
  onSearch?: (event: { status: 'searching' | 'done' | 'failed'; message?: string }) => void;
};

export function buildClientTimePayload() {
  return {
    client_now_iso: new Date().toISOString(),
    client_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    client_utc_offset_minutes: new Date().getTimezoneOffset(),
  };
}

export function messagesUrl(conversationId: string, options?: { limit?: number; beforeSeq?: number | null; fromSeq?: number | null; aroundMessageId?: string | null }): string {
  const params = new URLSearchParams({ conversation_id: conversationId });
  if (options?.fromSeq !== undefined && options.fromSeq !== null) params.set('from_seq', String(options.fromSeq));
  else if (options?.limit) params.set('limit', String(options.limit));
  if (options?.beforeSeq !== undefined && options.beforeSeq !== null) params.set('before_seq', String(options.beforeSeq));
  if (options?.aroundMessageId) params.set('around_message_id', options.aroundMessageId);
  return `/api/messages?${params}`;
}

export function scopeMessageToConversationView(
  message: Message,
  conversationId: string,
  previous?: Message,
): Message {
  const sourceConversationId = previous?.source_conversation_id
    ?? message.source_conversation_id
    ?? message.conversation_id;

  return {
    ...message,
    conversation_id: conversationId,
    source_conversation_id: sourceConversationId,
  };
}

export async function fetchMessagesPage(
  conversationId: string,
  options?: { limit?: number; beforeSeq?: number | null; fromSeq?: number | null; aroundMessageId?: string | null; signal?: AbortSignal },
): Promise<MessagesResponse> {
  const response = await fetch(messagesUrl(conversationId, options), { signal: options?.signal });
  const data = await parseJsonResponse<MessagesResponse | Message[]>(response);
  // 链式对话会返回物理存放在父对话中的消息。客户端缓存和可见列表按“当前视图对话”
  // 隔离，因此在网络边界把这些消息归一到请求的 conversationId，同时保留物理来源；
  // 消息 id 仍指向同一数据库行，编辑/删除继续作用于父对话原件。
  const scopeToConversationView = (messages: Message[]) => messages.map(
    message => scopeMessageToConversationView(message, conversationId),
  );
  if (Array.isArray(data)) {
    const messages = scopeToConversationView(data);
    const oldestSeq = typeof messages[0]?.seq === 'number' ? messages[0].seq : null;
    return { messages, hasMore: false, oldestSeq };
  }
  return {
    ...data,
    messages: scopeToConversationView(data.messages),
  };
}

/**
 * 「切换提取状态」弹窗的列表：只取用户消息的提取状态与正文开头，不拉整段对话。
 * 模块级函数、引用恒定，作为 prop 传给弹窗时不会因父组件重渲染让加载 effect 反复重跑。
 */
export async function fetchExtractionStatus(
  conversationId: string,
  options?: { signal?: AbortSignal },
): Promise<ExtractionStatusItem[]> {
  const response = await fetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/reset-extraction`,
    { signal: options?.signal },
  );
  return parseJsonArrayResponse<ExtractionStatusItem>(response);
}

export async function fetchReplySuggestionsRefresh(
  conversationId: string,
  messageId: string,
  options?: { signal?: AbortSignal },
): Promise<ReplySuggestions> {
  const response = await fetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/reply-suggestions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: messageId, ...buildClientTimePayload() }),
      signal: options?.signal,
    },
  );
  return parseJsonResponse<ReplySuggestions>(response);
}

export function parseChatSsePart(part: string): { eventType: string; eventData: string } {
  let eventType = '';
  const eventDataLines: string[] = [];

  for (const line of part.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('event: ')) eventType = line.slice(7).trim();
    if (line.startsWith('data: ')) eventDataLines.push(line.slice(6));
  }

  return { eventType, eventData: eventDataLines.join('\n') };
}

export function handleChatSseEvent(eventType: string, eventData: string, handlers: ChatSseHandlers): void {
  if (!eventData) return;

  let parsed: {
    text?: unknown;
    status?: unknown;
    message?: unknown;
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
    suggestions?: ReplySuggestions;
    character_id?: unknown;
    name?: unknown;
    avatar_url?: unknown;
    turn_index?: unknown;
    total_turns?: unknown;
    message_id?: unknown;
    speaker_character_id?: unknown;
    token_count?: unknown;
    suggestion_status?: unknown;
  };
  try {
    parsed = JSON.parse(eventData) as typeof parsed;
  } catch (parseErr) {
    if (parseErr instanceof Error && parseErr.message !== 'Unexpected end of JSON input') {
      throw parseErr;
    }
    return;
  }

  if ((eventType === 'chunk' || eventType === '') && typeof parsed.text === 'string' && parsed.text) {
    handlers.onChunk(parsed.text);
  } else if (eventType === 'speaker' && typeof parsed.character_id === 'string' && typeof parsed.name === 'string') {
    handlers.onSpeaker?.({
      character_id: parsed.character_id,
      name: parsed.name,
      avatar_url: typeof parsed.avatar_url === 'string' ? parsed.avatar_url : null,
      turn_index: typeof parsed.turn_index === 'number' ? parsed.turn_index : 0,
      total_turns: typeof parsed.total_turns === 'number' ? parsed.total_turns : 1,
    });
  } else if (eventType === 'turn_done' && typeof parsed.message_id === 'string') {
    handlers.onTurnDone?.({
      message_id: parsed.message_id,
      speaker_character_id: typeof parsed.speaker_character_id === 'string' ? parsed.speaker_character_id : null,
      token_count: typeof parsed.token_count === 'number' ? parsed.token_count : 0,
    });
  } else if (eventType === 'done') {
    if (parsed.suggestions) {
      const { messageId, version, items } = parsed.suggestions;
      if (typeof messageId === 'string' && Number.isInteger(version)
        && Array.isArray(items) && items.length >= 1 && items.length <= 3
        && items.every(item => typeof item === 'string' && item.trim())) {
        handlers.onSuggestions?.({ messageId, version, items });
      }
    }
    const suggestionStatus = parsed.suggestion_status;
    if (
      suggestionStatus === 'parsed'
      || suggestionStatus === 'missing_marker'
      || suggestionStatus === 'filtered'
      || suggestionStatus === 'invalid_format'
    ) {
      handlers.onSuggestionStatus?.(suggestionStatus);
    }
  } else if (eventType === 'memory' && parsed.status === 'extracting') {
    handlers.onMemoryExtracting();
  } else if (eventType === 'search') {
    if (parsed.status === 'searching' || parsed.status === 'done' || parsed.status === 'failed') {
      handlers.onSearch?.({
        status: parsed.status,
        ...(typeof parsed.message === 'string' ? { message: parsed.message } : {}),
      });
    }
  } else if (eventType === 'usage' && handlers.onUsage) {
    const promptTokens = Number(parsed.prompt_tokens);
    const completionTokens = Number(parsed.completion_tokens);
    const totalTokens = Number(parsed.total_tokens);
    if (Number.isFinite(promptTokens) && Number.isFinite(completionTokens)) {
      handlers.onUsage({
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: Number.isFinite(totalTokens) ? totalTokens : promptTokens + completionTokens,
      });
    }
  } else if (eventType === 'error') {
    throw new Error(typeof parsed.message === 'string' ? parsed.message : handlers.getErrorMessage());
  }
}

export async function readChatSseStream(body: ReadableStream<Uint8Array>, handlers: ChatSseHandlers): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    buffer = buffer.replace(/\r\n/g, '\n');
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';

    for (const part of parts) {
      const { eventType, eventData } = parseChatSsePart(part);
      handleChatSseEvent(eventType, eventData, handlers);
    }
  }

  buffer += decoder.decode();
  buffer = buffer.replace(/\r\n/g, '\n');
  if (buffer.trim()) {
    const { eventType, eventData } = parseChatSsePart(buffer);
    handleChatSseEvent(eventType, eventData, handlers);
  }
}

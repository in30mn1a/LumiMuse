import type { Message } from '@/types';
import {
  createChatCachePersistence,
  createIndexedDbBackend,
  createPersistentLruStore,
  type ChatCachePersistence,
} from '@/lib/chat-cache-store';

export type CachedMessages = {
  messages: Message[];
  hasMore: boolean;
  oldestSeq: number | null;
  unextractedCount?: number;
  totalTokens?: number;
};

type CachedMessageMetadata = Partial<Omit<CachedMessages, 'messages'>>;
type MessageUpdater = (messages: Message[]) => Message[];

const MAX_CACHED_CONVERSATIONS = 55;

/** 乐观占位消息（发送中的 temp-user 等），仅存在于内存 UI，不落持久层、不被网络空响覆盖 */
export function isOptimisticMessage(message: Message): boolean {
  return message.id === 'temp-user' || message.id.startsWith('temp-');
}

function stripOptimisticMessages(messages: Message[]): Message[] {
  return messages.filter(message => !isOptimisticMessage(message));
}

function copyMessage(message: Message): Message {
  return {
    ...message,
    metadata: structuredClone(message.metadata ?? {}),
  };
}

function copyMessages(messages: Message[]): Message[] {
  return messages.map(copyMessage);
}

function copySnapshot(snapshot: CachedMessages): CachedMessages {
  return {
    ...snapshot,
    messages: copyMessages(snapshot.messages),
  };
}

// 浏览器本地持久层（IndexedDB）：write-through 副作用，SSR/不支持/出错时静默退化为 no-op。
export const chatMessageStore = createPersistentLruStore<CachedMessages>({
  maxEntries: MAX_CACHED_CONVERSATIONS,
  persistence: createChatCachePersistence(createIndexedDbBackend<CachedMessages>()),
  clone: (value, previous) => value.messages === previous?.messages ? { ...value } : copySnapshot(value),
  // 持久化时剥掉乐观占位，避免刷新后残留幽灵 temp-user
  beforePersist: snapshot => {
    const durableMessages = stripOptimisticMessages(snapshot.messages);
    if (durableMessages.length === snapshot.messages.length) {
      return snapshot;
    }
    return {
      ...snapshot,
      messages: durableMessages,
    };
  },
});

/** 仅供测试注入 fake 持久层；会重置 hydration 状态。 */
export function __setChatCachePersistenceForTests(next: ChatCachePersistence<CachedMessages>): void {
  chatMessageStore.setPersistenceForTests(next);
}

/**
 * 网络/权威快照合并本地乐观消息：
 * - 新建会话首条发送时，activeConvId 切换会立刻拉空列表，不能抹掉已展示的 temp-user
 * - 服务端已出现同内容的真实 user 消息后，丢弃对应乐观占位，避免双气泡
 */
export function mergeMessagesWithOptimistic(
  serverMessages: Message[],
  previousMessages: Message[] | undefined,
): Message[] {
  const optimistic = (previousMessages ?? []).filter(isOptimisticMessage);
  if (optimistic.length === 0) {
    return uniqueMessagesById(serverMessages);
  }

  const keepOptimistic = optimistic.filter(opt => {
    if (serverMessages.some(message => message.id === opt.id)) return false;
    if (opt.role === 'user') {
      const replaced = serverMessages.some(message => (
        message.role === 'user'
        && !isOptimisticMessage(message)
        && message.content === opt.content
      ));
      if (replaced) return false;
    }
    return true;
  });

  return uniqueMessagesById([...serverMessages, ...keepOptimistic]);
}

export function getCachedMessagesRangeStart(conversationId: string): number | null {
  const snapshot = chatMessageStore.getSnapshot(conversationId);
  if (!snapshot) return null;
  if (typeof snapshot.oldestSeq === 'number') return snapshot.oldestSeq;

  // 旧版本可能在空的历史页返回后清空游标，此时从仍在缓存中的实际消息恢复范围。
  for (const message of snapshot.messages) {
    if (typeof message.seq === 'number' && !isOptimisticMessage(message)) return message.seq;
  }
  return null;
}

/**
 * 重新拉取「已加载范围」的分页参数：有已加载的最早 seq 时按 from_seq 取回整段，
 * 否则退回按条数取最新一页。服务端单页最多 200 条，按条数刷新会在往上翻过 200 条后
 * 把更早的已加载消息整体丢掉（视口随之坍缩到底部，历史消息也找不到）。
 */
export function loadedRangePageOptions(
  conversationId: string,
  pageSize: number,
  loadedLength: number,
): { fromSeq: number } | { limit: number } {
  const oldestSeq = getCachedMessagesRangeStart(conversationId);
  return typeof oldestSeq === 'number' ? { fromSeq: oldestSeq } : { limit: Math.max(pageSize, loadedLength) };
}

/** 纯只读快照（稳定引用，适配 useSyncExternalStore；不克隆也不改 LRU 顺序）。 */
export function getCachedMessagesSnapshot(conversationId: string): CachedMessages | null {
  return chatMessageStore.getSnapshot(conversationId);
}

export function subscribeCachedMessages(conversationId: string, listener: () => void): () => void {
  return chatMessageStore.subscribe(conversationId, listener);
}

export function touchCachedMessages(conversationId: string): void {
  chatMessageStore.touch(conversationId);
}

export async function hydrateCachedMessages(conversationId: string): Promise<CachedMessages | null> {
  await chatMessageStore.hydrate();
  return chatMessageStore.getSnapshot(conversationId);
}

export function readCachedMessages(conversationId: string): CachedMessages | null {
  return chatMessageStore.readCopy(conversationId);
}

/**
 * 异步读取：内存未命中时等待持久层 hydrate 后再读。
 * 用于重开浏览器后的首次进入会话（内存 Map 为空，但 IndexedDB 里可能有上次的快照）。
 */
export async function readCachedMessagesAsync(conversationId: string): Promise<CachedMessages | null> {
  return chatMessageStore.readCopyAsync(conversationId);
}

export function writeCachedMessages(conversationId: string, snapshot: CachedMessages): void {
  const previous = chatMessageStore.getSnapshot(conversationId);
  chatMessageStore.set(conversationId, {
    messages: snapshot.messages,
    hasMore: snapshot.hasMore,
    oldestSeq: snapshot.oldestSeq,
    unextractedCount: snapshot.unextractedCount ?? previous?.unextractedCount,
    totalTokens: snapshot.totalTokens ?? previous?.totalTokens,
  });
}

/** 计数变化只替换外层快照，不为已淘汰或删除的会话创建空缓存。 */
export function updateCachedMessageCounts(
  conversationId: string,
  counts: Pick<CachedMessages, 'unextractedCount' | 'totalTokens'>,
): void {
  const previous = chatMessageStore.getSnapshot(conversationId);
  if (!previous) return;
  const unextractedCount = counts.unextractedCount ?? previous.unextractedCount;
  const totalTokens = counts.totalTokens ?? previous.totalTokens;
  if (unextractedCount === previous.unextractedCount && totalTokens === previous.totalTokens) return;
  chatMessageStore.set(conversationId, { ...previous, unextractedCount, totalTokens });
}

export function uniqueMessagesById(messages: Message[]): Message[] {
  const seen = new Set<string>();
  return messages.filter(message => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
}

export function cacheMessagesResponse(
  conversationId: string,
  response: CachedMessages,
  options?: {
    preserveEarlierBeforeSeq?: number | null;
    /** 'before-cutoff' 用于 from_seq 刷新（绝不复活 cutoff..response.oldestSeq 间被删消息）；'before-response' 用于 limit 首屏对齐（保留响应之前的全段历史避免中间断层）。 */
    preserveMode?: 'before-cutoff' | 'before-response';
  },
): Message[] {
  const previous = chatMessageStore.getSnapshot(conversationId);
  let mergedServerMessages = response.messages;
  let hasMore = response.hasMore;
  let oldestSeq = response.oldestSeq;

  // 若刷新请求发出期间 loadOlderMessages 已经把更早的历史页翻进缓存，
  // 保留早页避免后到的刷新冲掉刚翻出来的历史记录。
  // 刷新确认已覆盖全部历史时，以服务端为准，避免保留已删的旧页。
  // 注意：before-response 模式要求两段存在真实消息重叠，防止中间出现未加载新消息断层。
  const preserveCutoff = options?.preserveEarlierBeforeSeq;
  const preserveMode = options?.preserveMode ?? 'before-cutoff';
  const responseIds = preserveMode === 'before-response'
    ? new Set(response.messages.map(message => message.id))
    : null;
  const hasOverlapWithResponse = responseIds === null
    || Boolean(previous?.messages.some(message => responseIds.has(message.id)));
  if (
    response.hasMore
    && typeof preserveCutoff === 'number'
    && previous
    && typeof previous.oldestSeq === 'number'
    && previous.oldestSeq < preserveCutoff
    && hasOverlapWithResponse
    && (preserveMode !== 'before-response' || typeof response.oldestSeq === 'number')
  ) {
    const seqUpperBound = preserveMode === 'before-response'
      ? (response.oldestSeq as number)
      : (typeof response.oldestSeq === 'number' ? Math.min(preserveCutoff, response.oldestSeq) : preserveCutoff);
    const earlierMessages = previous.messages.filter(
      message => typeof message.seq === 'number' && message.seq < seqUpperBound,
    );
    if (earlierMessages.length > 0) {
      mergedServerMessages = uniqueMessagesById([...earlierMessages, ...response.messages]);
      hasMore = previous.hasMore;
      oldestSeq = previous.oldestSeq;
    }
  }

  const nextMessages = mergeMessagesWithOptimistic(mergedServerMessages, previous?.messages);
  writeCachedMessages(conversationId, {
    messages: nextMessages,
    hasMore,
    oldestSeq,
    unextractedCount: response.unextractedCount,
    totalTokens: response.totalTokens,
  });
  return nextMessages;
}

export function applyMessagesResponseToState(
  conversationId: string,
  response: CachedMessages,
  handlers: {
    getActiveConversationId: () => string | null;
    replaceMessages: (messages: Message[]) => void;
    setHasOlderMessages: (hasMore: boolean) => void;
    setOldestLoadedSeq: (oldestSeq: number | null) => void;
    setServerUnextractedCount?: (count: number) => void;
    setServerTotalTokens?: (total: { convId: string; value: number }) => void;
  },
): boolean {
  const nextMessages = cacheMessagesResponse(conversationId, response);
  if (handlers.getActiveConversationId() !== conversationId) return false;
  handlers.replaceMessages(nextMessages);
  handlers.setHasOlderMessages(response.hasMore);
  handlers.setOldestLoadedSeq(response.oldestSeq);
  if (response.unextractedCount !== undefined) {
    handlers.setServerUnextractedCount?.(response.unextractedCount);
  }
  if (response.totalTokens !== undefined) {
    handlers.setServerTotalTokens?.({ convId: conversationId, value: response.totalTokens });
  }
  return true;
}

export function updateCachedMessages(
  conversationId: string,
  updater: MessageUpdater,
  metadata?: CachedMessageMetadata,
): CachedMessages | null {
  const updated = chatMessageStore.update(conversationId, previous => {
    const base: CachedMessages = previous ?? {
      messages: [],
      hasMore: false,
      oldestSeq: null,
    };
    const nextMessages = updater(base.messages);
    // 尚无缓存时只在确实产生了消息（如新建会话写入 temp-user 乐观占位）时建新快照；
    // 纯 metadata 计数更新遇到缺失/已淘汰/已删除的对话不得捏造空消息列表污染缓存与 IndexedDB。
    if (!previous && nextMessages.length === 0) {
      return null;
    }
    return {
      ...base,
      ...metadata,
      messages: nextMessages,
    };
  });
  return updated ? copySnapshot(updated) : null;
}

export function updateMessagesForConversationState(
  conversationId: string,
  updater: MessageUpdater,
  handlers: {
    getActiveConversationId: () => string | null;
    updateMessages: (updater: MessageUpdater) => void;
  },
  metadata?: CachedMessageMetadata,
): CachedMessages | null {
  const cached = updateCachedMessages(conversationId, updater, metadata);
  if (handlers.getActiveConversationId() === conversationId) {
    handlers.updateMessages(updater);
  }
  return cached;
}

export function clearCachedMessages(conversationId?: string): void {
  if (conversationId) {
    chatMessageStore.delete(conversationId);
    return;
  }
  chatMessageStore.clear();
}

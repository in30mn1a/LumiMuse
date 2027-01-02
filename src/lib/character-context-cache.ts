// 角色级会话列表 + 记忆摘要的浏览器本地缓存（内存 LRU + IndexedDB write-through）。
// 供切角色时 stale-while-revalidate：先秒开上次快照，再后台拉网络对齐。
// 持久化失败静默降级为纯内存（复用 chat-cache-store 的失败即关闭语义）。
// 不碰 LLM 注入语义；容量上限仅约束客户端存储，不是聊天链路 cap。

import type { Conversation } from '@/types';
import {
  createChatCachePersistence,
  createIndexedDbBackend,
  createPersistentLruStore,
  type ChatCachePersistence,
} from '@/lib/chat-cache-store';

/** 聊天页只用活跃记忆的条数和估算 token，不需要记忆正文。 */
export type MemorySummary = {
  count: number;
  tokenEstimate: number;
};

export const EMPTY_MEMORY_SUMMARY: MemorySummary = { count: 0, tokenEstimate: 0 };

export type CharacterContextSnapshot = {
  conversations: Conversation[];
  memorySummary: MemorySummary;
  savedAt: number;
};

/** 角色上下文 LRU 上限（客户端存储策略，与注入条数无关） */
export const MAX_CACHED_CHARACTER_CONTEXTS = 20;

export function isValidMemorySummary(value: unknown): value is MemorySummary {
  if (!value || typeof value !== 'object') return false;
  const { count, tokenEstimate } = value as { count?: unknown; tokenEstimate?: unknown };
  return [count, tokenEstimate].every(item => typeof item === 'number' && Number.isFinite(item) && item >= 0);
}

/** 持久层记录校验：必须带 conversations 数组和合法的记忆摘要；旧版带 memories 数组的快照会被跳过，由网络刷新。 */
export function isValidCharacterContextSnapshot(snapshot: object): boolean {
  const candidate = snapshot as { conversations?: unknown; memorySummary?: unknown };
  return Array.isArray(candidate.conversations) && isValidMemorySummary(candidate.memorySummary);
}

function copyConversation(conversation: Conversation): Conversation {
  return { ...conversation };
}

function copyConversations(conversations: Conversation[]): Conversation[] {
  return conversations.map(copyConversation);
}

function copySnapshot(snapshot: CharacterContextSnapshot): CharacterContextSnapshot {
  return {
    conversations: copyConversations(snapshot.conversations),
    memorySummary: { ...snapshot.memorySummary },
    savedAt: snapshot.savedAt,
  };
}

// 与聊天消息缓存分库（lumimuse-character-context），避免动现有 DB 的版本迁移。
export const characterContextStore = createPersistentLruStore<CharacterContextSnapshot>({
  maxEntries: MAX_CACHED_CHARACTER_CONTEXTS,
  persistence: createChatCachePersistence(
    createIndexedDbBackend<CharacterContextSnapshot>({
      dbName: 'lumimuse-character-context',
      storeName: 'contexts',
    }),
    { validateSnapshot: isValidCharacterContextSnapshot },
  ),
  clone: copySnapshot,
});

/** 仅供测试注入 fake 持久层；会重置 hydration 状态。 */
export function __setCharacterContextPersistenceForTests(
  next: ChatCachePersistence<CharacterContextSnapshot>,
): void {
  characterContextStore.setPersistenceForTests(next);
}

/** 纯只读快照（稳定引用，适配 useSyncExternalStore；不克隆也不改 LRU 顺序）。 */
export function getCharacterContextSnapshot(characterId: string): CharacterContextSnapshot | null {
  return characterContextStore.getSnapshot(characterId);
}

export function subscribeCharacterContext(characterId: string, listener: () => void): () => void {
  return characterContextStore.subscribe(characterId, listener);
}

export function touchCharacterContext(characterId: string): void {
  characterContextStore.touch(characterId);
}

export async function hydrateCharacterContext(
  characterId: string,
): Promise<CharacterContextSnapshot | null> {
  await characterContextStore.hydrate();
  return characterContextStore.getSnapshot(characterId);
}

export function readCharacterContext(characterId: string): CharacterContextSnapshot | null {
  return characterContextStore.readCopy(characterId);
}

/** 只判存在性，不做防御拷贝（revalidate 等只需判断是否命中的路径用） */
export function hasCharacterContext(characterId: string): boolean {
  return characterContextStore.has(characterId);
}

/**
 * 异步读取：内存未命中时等待持久层 hydrate 后再读。
 * 用于重开浏览器后的首次切入角色（内存 Map 为空，但 IndexedDB 里可能有上次的快照）。
 */
export async function readCharacterContextAsync(
  characterId: string,
): Promise<CharacterContextSnapshot | null> {
  return characterContextStore.readCopyAsync(characterId);
}

export function writeCharacterContext(
  characterId: string,
  snapshot: Omit<CharacterContextSnapshot, 'savedAt'> & { savedAt?: number },
): void {
  characterContextStore.set(characterId, {
    conversations: snapshot.conversations,
    memorySummary: snapshot.memorySummary,
    savedAt: snapshot.savedAt ?? Date.now(),
  });
}

// ---- 定向增量写入 ----
// 以下 helper 只读缓存自身持有的列表做增删改，从不接收调用方的完整列表。
// 这是跨角色污染的关键防线：调用方闭包里的 characterId 与 React state 列表可能分属
// 两个角色（如删除请求在飞时用户已切走），而缓存自身的条目永远与 key 同源。
// 条目不存在（未加载过/已被 LRU 淘汰）时一律 no-op，完整快照由 revalidate 权威写入。

/** 新会话置顶插入；conversation 与 characterId 不同源时拒绝写入。 */
export function prependCharacterConversation(characterId: string, conversation: Conversation): void {
  if (conversation.character_id !== characterId) return;
  characterContextStore.update(characterId, previous => {
    if (!previous) return null;
    return {
      conversations: [
        conversation,
        ...previous.conversations.filter(item => item.id !== conversation.id),
      ],
      memorySummary: previous.memorySummary,
      savedAt: Date.now(),
    };
  });
}

/** 就地修补单个会话字段（重命名 / ignore_memory 等），不改变排序；会话不在缓存中则 no-op。 */
export function patchCharacterConversation(
  characterId: string,
  conversationId: string,
  patch: Partial<Pick<Conversation, 'title' | 'ignore_memory' | 'updated_at'>>,
): void {
  characterContextStore.update(characterId, previous => {
    if (!previous || !previous.conversations.some(item => item.id === conversationId)) return null;
    return {
      conversations: previous.conversations.map(item => (
        item.id === conversationId ? { ...item, ...patch } : item
      )),
      memorySummary: previous.memorySummary,
      savedAt: Date.now(),
    };
  });
}

/** 会话删除；会话不在缓存中则 no-op（包括「切走后才收到删除响应」的场景，此时改的正是原角色的缓存）。 */
export function removeCharacterConversation(characterId: string, conversationId: string): void {
  characterContextStore.update(characterId, previous => {
    if (!previous || !previous.conversations.some(item => item.id === conversationId)) return null;
    return {
      conversations: previous.conversations.filter(item => item.id !== conversationId),
      memorySummary: previous.memorySummary,
      savedAt: Date.now(),
    };
  });
}

/** 聊天完成后 bump updated_at；就地修改不改变顺序（顺序由主人拖拽决定）。会话不在缓存中则 no-op。 */
export function touchCharacterConversation(
  characterId: string,
  conversationId: string,
  updatedAt: string,
): void {
  patchCharacterConversation(characterId, conversationId, { updated_at: updatedAt });
}

/** 按给定 id 顺序重排会话（拖拽排序）；未列出的会话按原相对顺序排在末尾。条目不存在则 no-op。 */
export function reorderCharacterConversations(characterId: string, orderedIds: readonly string[]): void {
  characterContextStore.update(characterId, previous => {
    if (!previous) return null;
    return {
      conversations: sortConversationsByIds(previous.conversations, orderedIds),
      memorySummary: previous.memorySummary,
      savedAt: Date.now(),
    };
  });
}

/** 纯函数：按 orderedIds 排列会话，未出现在 orderedIds 里的保持原相对顺序接在后面。 */
export function sortConversationsByIds<T extends { id: string }>(items: readonly T[], orderedIds: readonly string[]): T[] {
  const rank = new Map(orderedIds.map((id, index) => [id, index]));
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (rank.get(a.item.id) ?? orderedIds.length + a.index) - (rank.get(b.item.id) ?? orderedIds.length + b.index))
    .map(entry => entry.item);
}

/** 记忆摘要替换（提取完成或关闭记忆弹窗后的权威刷新）；条目不存在则 no-op。 */
export function updateCharacterMemorySummary(characterId: string, memorySummary: MemorySummary): void {
  characterContextStore.update(characterId, previous => {
    if (!previous) return null;
    return {
      conversations: previous.conversations,
      memorySummary,
      savedAt: Date.now(),
    };
  });
}

export function clearCharacterContext(characterId?: string): void {
  if (characterId) {
    characterContextStore.delete(characterId);
    return;
  }
  characterContextStore.clear();
}

/** 仅供测试：当前缓存角色数（不暴露内部 Map） */
export function __getCharacterContextCacheSizeForTests(): number {
  return characterContextStore.size();
}

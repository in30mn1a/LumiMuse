import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CharacterDisplay, Conversation } from '@/types';
import { expectOkResponse, parseJsonArrayResponse, parseJsonResponse } from '@/lib/http';
import {
  EMPTY_MEMORY_SUMMARY,
  appendCharacterConversations,
  getCharacterContextSnapshot,
  hasCharacterContext,
  hydrateCharacterContext,
  reorderCharacterConversations,
  subscribeCharacterContext,
  touchCharacterConversation,
  touchCharacterContext,
  writeCharacterContext,
  type MemorySummary,
} from '@/lib/character-context-cache';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';
import { fetchCharacterMemorySummary } from '@/lib/memory-list-client';

const EMPTY_CONVERSATIONS: Conversation[] = [];
const CONVERSATION_PAGE_LIMIT = 20;
const noopSubscribe = () => () => {};

type ConversationPageResult = {
  conversations: Conversation[];
  totalConversations: number;
  hasMoreConversations: boolean;
};

function getConversationLoadErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseTotalCountHeader(value: string | null, fallback: number): number {
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.max(Math.floor(parsed), fallback);
}

async function fetchCharacterConversationPage(
  characterId: string,
  offset = 0,
  limit = CONVERSATION_PAGE_LIMIT,
): Promise<ConversationPageResult> {
  const params = new URLSearchParams({
    character_id: characterId,
    limit: String(limit),
    offset: String(offset),
  });
  const response = await fetch(`/api/conversations?${params.toString()}`);
  const conversations = await parseJsonArrayResponse<Conversation>(response);
  const minTotal = offset + conversations.length;
  const totalConversations = parseTotalCountHeader(response.headers.get('X-Total-Count'), minTotal);
  const hasMoreHeader = response.headers.get('X-Has-More');
  const hasMoreConversations = conversations.length > 0 && (
    hasMoreHeader !== null
      ? hasMoreHeader === 'true'
      : minTotal < totalConversations
  );

  return {
    conversations,
    totalConversations,
    hasMoreConversations,
  };
}

async function fetchConversationDetail(
  conversationId: string,
  characterId: string,
): Promise<Conversation | null> {
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}`);
    if (!response.ok) return null;
    const conversation = await parseJsonResponse<Conversation>(response);
    if (!conversation || typeof conversation.id !== 'string' || conversation.character_id !== characterId) {
      return null;
    }
    return conversation;
  } catch {
    return null;
  }
}

function resolveActiveConversationId(
  conversationList: readonly Conversation[],
  preferredConversationId: string | null,
  fallbackConversationId: string | null = null,
  externalConversationId: string | null = null,
): string | null {
  if (preferredConversationId && (
    preferredConversationId === externalConversationId
    || conversationList.some(item => item.id === preferredConversationId)
  )) {
    return preferredConversationId;
  }
  // 显式意图不在列表时保留当前已选中的会话，避免网络迟到覆盖用户手动选择
  if (fallbackConversationId && (
    fallbackConversationId === externalConversationId
    || conversationList.some(item => item.id === fallbackConversationId)
  )) {
    return fallbackConversationId;
  }
  return conversationList[0]?.id || null;
}

type UseConversationLoaderOptions = {
  character: CharacterDisplay | null;
  conversationId: string | null;
  /** 每次跳转递增的请求 id；没有待处理的跳转时为空 */
  targetRequestId?: number | null;
};

export function useConversationLoader({
  character,
  conversationId,
  targetRequestId,
}: UseConversationLoaderOptions) {
  const characterId = character?.id ?? null;

  // 单一真相源：直接订阅角色上下文缓存；无缓存时安全投影为空数组，切角色零串台
  const subscribeContext = useCallback(
    (listener: () => void) => (characterId ? subscribeCharacterContext(characterId, listener) : noopSubscribe()),
    [characterId],
  );
  const getContextSnapshot = useCallback(
    () => (characterId ? getCharacterContextSnapshot(characterId) : null),
    [characterId],
  );
  const contextSnapshot = useSyncExternalStore(
    subscribeContext,
    getContextSnapshot,
    () => null,
  );

  const { creating, duplicating, reordering } = useSyncExternalStore(
    useCallback((listener: () => void) => chatRuntimeStore.subscribeCharFlags(characterId, listener), [characterId]),
    useCallback(() => chatRuntimeStore.getCharFlags(characterId), [characterId]),
    chatRuntimeStore.getServerCharFlags,
  );

  const conversations = contextSnapshot?.conversations ?? EMPTY_CONVERSATIONS;
  const totalConversations = contextSnapshot
    ? Math.max(contextSnapshot.totalConversations, contextSnapshot.conversations.length)
    : 0;
  const hasMoreConversations = contextSnapshot?.hasMoreConversations ?? false;
  const memorySummary = contextSnapshot?.memorySummary ?? EMPTY_MEMORY_SUMMARY;

  const [activeConvState, setActiveConvState] = useState<{ characterId: string | null; convId: string | null }>(() => ({
    characterId,
    convId: characterId
      ? (conversationId ?? getCharacterContextSnapshot(characterId)?.conversations[0]?.id ?? null)
      : null,
  }));
  const [externalConversation, setExternalConversation] = useState<Conversation | null>(null);
  const [loadingMoreState, setLoadingMoreState] = useState<{ characterId: string | null; loading: boolean }>({
    characterId: null,
    loading: false,
  });
  const [loadingThread, setLoadingThread] = useState(false);
  const [conversationLoadError, setConversationLoadError] = useState<string | null>(null);

  // 切到不同角色但在 effect 运行前的首帧，直接按目标角色投影，避免短暂把上一角色的 activeConvId 泄露出去
  const activeConvId = activeConvState.characterId === characterId
    ? activeConvState.convId
    : (characterId
      ? (conversationId ?? contextSnapshot?.conversations[0]?.id ?? null)
      : null);
  const loadingMoreConversations = loadingMoreState.characterId === characterId && loadingMoreState.loading;

  const hydratedCharacterIdRef = useRef<string | null>(null);
  const characterIdRef = useRef<string | null>(characterId);
  const activeConvIdRef = useRef<string | null>(activeConvId);
  const loadCharacterStateSeqRef = useRef(0);
  const refreshConversationStateSeqRef = useRef(0);
  const conversationOrderRevisionRef = useRef(0);
  const reorderingCharacterIdRef = useRef<string | null>(null);
  const reorderingSettledRef = useRef<Promise<void> | null>(null);
  const loadingMoreCharacterIdRef = useRef<string | null>(null);
  // 记录用户在当前外部导航意图下是否已手动切换过会话，防止后台 revalidate 用过时的外部 conversationId prop 把用户拉回去
  const manualOverrideRef = useRef(false);

  const selectActiveConvId = useCallback((nextConvId: string | null, options?: { manual?: boolean }) => {
    const currentCharId = characterIdRef.current;
    activeConvIdRef.current = nextConvId;
    if (options?.manual) {
      manualOverrideRef.current = true;
    }
    chatRuntimeStore.setActiveContext(currentCharId, nextConvId);
    setActiveConvState({ characterId: currentCharId, convId: nextConvId });
  }, []);

  useLayoutEffect(() => {
    characterIdRef.current = characterId;
    activeConvIdRef.current = activeConvId;
    chatRuntimeStore.setActiveContext(characterId, activeConvId);
  }, [activeConvId, characterId]);

  useEffect(() => () => {
    chatRuntimeStore.setActiveContext(null, null);
  }, []);

  const activeConversation = useMemo(() => {
    if (!activeConvId) return null;
    const found = conversations.find(conversation => conversation.id === activeConvId);
    if (found) return found;
    if (externalConversation && externalConversation.id === activeConvId && externalConversation.character_id === characterId) {
      return externalConversation;
    }
    return null;
  }, [activeConvId, characterId, conversations, externalConversation]);

  const applyCharacterSnapshot = useCallback((
    targetCharacterId: string,
    page: ConversationPageResult,
    nextMemorySummary: MemorySummary,
    preferredConversationId: string | null,
    options?: {
      persist?: boolean;
      fallbackActiveId?: string | null;
      trustPreferred?: boolean;
      externalConversation?: Conversation | null;
    },
  ) => {
    setConversationLoadError(null);
    if (options?.persist !== false) {
      writeCharacterContext(targetCharacterId, {
        conversations: page.conversations,
        totalConversations: page.totalConversations,
        hasMoreConversations: page.hasMoreConversations,
        memorySummary: nextMemorySummary,
      });
    } else {
      touchCharacterContext(targetCharacterId);
    }

    const matchedExternal = options?.externalConversation
      && options.externalConversation.character_id === targetCharacterId
      ? options.externalConversation
      : null;
    if (matchedExternal) {
      setExternalConversation(matchedExternal);
    }

    // trustPreferred：本地快照可能落后于服务器（如另一端新建的会话尚未入缓存）。
    // 外部显式指定的会话即使不在快照列表里也保持选中，交给 revalidate 确认；
    // 网络权威列表不走此分支（preferred 不在权威列表且未命中单条查询 = 会话确实不存在）。
    const nextActive = options?.trustPreferred && preferredConversationId
      ? preferredConversationId
      : resolveActiveConversationId(
        page.conversations,
        preferredConversationId,
        options?.fallbackActiveId ?? null,
        matchedExternal?.id ?? null,
      );
    selectActiveConvId(nextActive);
    hydratedCharacterIdRef.current = targetCharacterId;
    return nextActive;
  }, [selectActiveConvId]);

  /** 后台 revalidate：拉首屏一页会话 + 记忆摘要，网络结果为准写回角色缓存。 */
  const revalidateCharacterState = useCallback(async (
    targetCharacterId: string,
    preferredConversationId: string | null,
  ) => {
    const requestSeq = ++loadCharacterStateSeqRef.current;
    const orderRevision = conversationOrderRevisionRef.current;
    const startedWhileReordering = reorderingCharacterIdRef.current === targetCharacterId;
    const hadCache = hasCharacterContext(targetCharacterId);
    // 已有快照或 state 已 hydrate 时不亮整页 loading，避免秒开后被 loading 态盖住
    if (!hadCache && hydratedCharacterIdRef.current !== targetCharacterId) {
      setLoadingThread(true);
    }

    try {
      const [page, nextMemorySummary] = await Promise.all([
        fetchCharacterConversationPage(targetCharacterId, 0, CONVERSATION_PAGE_LIMIT),
        fetchCharacterMemorySummary(targetCharacterId),
      ]);

      if (loadCharacterStateSeqRef.current !== requestSeq || characterIdRef.current !== targetCharacterId) return;
      if (startedWhileReordering || conversationOrderRevisionRef.current !== orderRevision) return;

      // 若用户在等待网络期间手动切换了对话，则不再强行使用旧的 preferredConversationId 拉回
      let effectivePreferred = manualOverrideRef.current ? null : preferredConversationId;
      let fallbackActiveId = activeConvIdRef.current;
      let resolvedExternal: Conversation | null = null;

      // 搜索跳转或已选中的会话可能不在第一页：若服务端还有更多页，单条补查其元信息而不翻完整列表。
      const candidateOutsideFirstPage = effectivePreferred ?? fallbackActiveId;
      if (
        candidateOutsideFirstPage
        && page.hasMoreConversations
        && !page.conversations.some(item => item.id === candidateOutsideFirstPage)
      ) {
        resolvedExternal = await fetchConversationDetail(candidateOutsideFirstPage, targetCharacterId);
        if (loadCharacterStateSeqRef.current !== requestSeq || characterIdRef.current !== targetCharacterId) return;
        if (startedWhileReordering || conversationOrderRevisionRef.current !== orderRevision) return;
        effectivePreferred = manualOverrideRef.current ? null : preferredConversationId;
        fallbackActiveId = activeConvIdRef.current;
      }

      applyCharacterSnapshot(targetCharacterId, page, nextMemorySummary, effectivePreferred, {
        fallbackActiveId,
        externalConversation: resolvedExternal,
      });
    } catch (error) {
      if (loadCharacterStateSeqRef.current === requestSeq && characterIdRef.current === targetCharacterId
        && !startedWhileReordering && conversationOrderRevisionRef.current === orderRevision) {
        setConversationLoadError(getConversationLoadErrorMessage(error));
      }
    } finally {
      if (loadCharacterStateSeqRef.current === requestSeq && characterIdRef.current === targetCharacterId) {
        setLoadingThread(false);
      }
    }
  }, [applyCharacterSnapshot]);

  // 搜索跳转等：外部显式指定会话 id 时同步选中（仅非 null，避免切角色时 conversationId=null 冲掉秒开）
  useEffect(() => {
    if (!conversationId || !characterId) return;
    manualOverrideRef.current = false;
    queueMicrotask(() => {
      if (characterIdRef.current !== characterId) return;
      selectActiveConvId(conversationId);
    });
  }, [characterId, conversationId, selectActiveConvId]);

  // 再次跳到同一段对话：conversationId 没变，上面的 effect 不会重跑，而用户可能已手动切到别的对话。
  // 请求 id 归空只表示跳转已被消费，此时不得把用户刚切走的对话拉回来。
  useEffect(() => {
    if (!characterId || !conversationId || targetRequestId === null || targetRequestId === undefined) return;
    manualOverrideRef.current = false;
    queueMicrotask(() => {
      if (characterIdRef.current !== characterId) return;
      selectActiveConvId(conversationId);
    });
  }, [characterId, conversationId, selectActiveConvId, targetRequestId]);

  useEffect(() => {
    let cancelled = false;
    if (!characterId) {
      const clearSeq = ++loadCharacterStateSeqRef.current;
      refreshConversationStateSeqRef.current += 1;
      hydratedCharacterIdRef.current = null;
      manualOverrideRef.current = false;
      queueMicrotask(() => {
        if (cancelled || loadCharacterStateSeqRef.current !== clearSeq || characterIdRef.current !== null) return;
        selectActiveConvId(null);
        setExternalConversation(null);
        setLoadingThread(false);
        setConversationLoadError(null);
      });
      return () => { cancelled = true; };
    }

    const preferred = conversationId;
    const previousHydratedId = hydratedCharacterIdRef.current;
    const isNewCharacterHydration = previousHydratedId !== characterId;

    // 切入新角色或首次挂载：优先用内存快照秒开，未命中则走 IndexedDB 兜底，最后网络 revalidate 对齐。
    if (isNewCharacterHydration) {
      manualOverrideRef.current = false;
      const cached = getCharacterContextSnapshot(characterId);
      queueMicrotask(() => {
        if (cancelled || characterIdRef.current !== characterId) return;
        if (cached) {
          applyCharacterSnapshot(
            characterId,
            {
              conversations: cached.conversations,
              totalConversations: cached.totalConversations,
              hasMoreConversations: cached.hasMoreConversations,
            },
            cached.memorySummary,
            preferred,
            { persist: false, trustPreferred: true },
          );
          setLoadingThread(false);
          return;
        }

        if (previousHydratedId != null) {
          hydratedCharacterIdRef.current = null;
          selectActiveConvId(preferred);
        }
        setLoadingThread(true);

        // IndexedDB 兜底：重开浏览器后内存 LRU 为空，用上次持久化的角色上下文先渲染。
        void hydrateCharacterContext(characterId).then(persisted => {
          if (cancelled || !persisted) return;
          if (characterIdRef.current !== characterId) return;
          if (hydratedCharacterIdRef.current === characterId) return;
          const effectivePreferred = manualOverrideRef.current ? null : preferred;
          applyCharacterSnapshot(
            characterId,
            {
              conversations: persisted.conversations,
              totalConversations: persisted.totalConversations,
              hasMoreConversations: persisted.hasMoreConversations,
            },
            persisted.memorySummary,
            effectivePreferred,
            {
              persist: false,
              trustPreferred: true,
              fallbackActiveId: activeConvIdRef.current,
            },
          );
          setLoadingThread(false);
        });
      });
    }

    const timer = setTimeout(() => {
      if (cancelled) return;
      void revalidateCharacterState(characterId, preferred);
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    applyCharacterSnapshot,
    characterId,
    conversationId,
    revalidateCharacterState,
    selectActiveConvId,
  ]);

  const finishConversationListUpdate = useCallback((
    updatedCharacterId: string,
    backgroundSeqAtWrite = loadCharacterStateSeqRef.current,
  ) => {
    if (characterIdRef.current !== updatedCharacterId) return;
    // 列表已有更新，废弃更新前已在途的后台读取。
    if (loadCharacterStateSeqRef.current === backgroundSeqAtWrite) {
      loadCharacterStateSeqRef.current += 1;
    }
    hydratedCharacterIdRef.current = updatedCharacterId;
    setLoadingThread(false);
    setConversationLoadError(null);
  }, []);

  const refreshConversationState = useCallback(async (
    nextActiveId?: string | null,
    isSelectionCurrent?: () => boolean,
  ) => {
    const requestedCharacterId = characterIdRef.current;
    if (!requestedCharacterId) return;
    const requestSeq = ++refreshConversationStateSeqRef.current;
    // 显式刷新保留新建/复制后的选择意图；只在确实发生排序写入时等待并重取，旧刷新不抢回优先级。
    while (refreshConversationStateSeqRef.current === requestSeq && characterIdRef.current === requestedCharacterId) {
      if (reorderingCharacterIdRef.current === requestedCharacterId && reorderingSettledRef.current) {
        await reorderingSettledRef.current;
      }
      if (refreshConversationStateSeqRef.current !== requestSeq || characterIdRef.current !== requestedCharacterId) return;
      if (reorderingCharacterIdRef.current === requestedCharacterId) continue;
      const orderRevision = conversationOrderRevisionRef.current;
      const backgroundSeqAtStart = loadCharacterStateSeqRef.current;
      try {
        const [page, nextMemorySummary] = await Promise.all([
          fetchCharacterConversationPage(requestedCharacterId, 0, CONVERSATION_PAGE_LIMIT),
          fetchCharacterMemorySummary(requestedCharacterId),
        ]);
        if (refreshConversationStateSeqRef.current !== requestSeq || characterIdRef.current !== requestedCharacterId) return;
        if (conversationOrderRevisionRef.current !== orderRevision) continue;
        writeCharacterContext(requestedCharacterId, {
          conversations: page.conversations,
          totalConversations: page.totalConversations,
          hasMoreConversations: page.hasMoreConversations,
          memorySummary: nextMemorySummary,
        });
        finishConversationListUpdate(requestedCharacterId, backgroundSeqAtStart);

        if (nextActiveId !== undefined && (isSelectionCurrent?.() ?? true)) {
          selectActiveConvId(nextActiveId && page.conversations.some((item: Conversation) => item.id === nextActiveId)
            ? nextActiveId
            : page.conversations[0]?.id || null, { manual: true });
        }
        return;
      } catch (error) {
        if (refreshConversationStateSeqRef.current !== requestSeq || characterIdRef.current !== requestedCharacterId) return;
        if (conversationOrderRevisionRef.current !== orderRevision) continue;
        setConversationLoadError(getConversationLoadErrorMessage(error));
        return;
      }
    }
  }, [finishConversationListUpdate, selectActiveConvId]);

  /** 抽屉滚到底或点击「加载更多」时按需追加下一页会话。 */
  const loadMoreConversations = useCallback(async () => {
    const targetCharacterId = characterIdRef.current;
    if (!targetCharacterId || loadingMoreCharacterIdRef.current === targetCharacterId) return;
    const currentSnapshot = getCharacterContextSnapshot(targetCharacterId);
    if (!currentSnapshot || !currentSnapshot.hasMoreConversations) return;

    const offset = currentSnapshot.conversations.length;
    const requestSeq = loadCharacterStateSeqRef.current;
    const orderRevision = conversationOrderRevisionRef.current;
    loadingMoreCharacterIdRef.current = targetCharacterId;
    setLoadingMoreState({ characterId: targetCharacterId, loading: true });

    try {
      const page = await fetchCharacterConversationPage(targetCharacterId, offset, CONVERSATION_PAGE_LIMIT);
      if (
        characterIdRef.current !== targetCharacterId
        || loadCharacterStateSeqRef.current !== requestSeq
        || conversationOrderRevisionRef.current !== orderRevision
      ) {
        return;
      }
      appendCharacterConversations(targetCharacterId, page.conversations, {
        totalConversations: page.totalConversations,
        hasMoreConversations: page.hasMoreConversations,
      });
    } finally {
      if (loadingMoreCharacterIdRef.current === targetCharacterId) {
        loadingMoreCharacterIdRef.current = null;
        setLoadingMoreState(prev => (
          prev.characterId === targetCharacterId ? { characterId: targetCharacterId, loading: false } : prev
        ));
      }
    }
  }, []);

  /**
   * 聊天/重生成成功后的轻量更新：只 bump 指定对话的 updated_at，不改变列表顺序，
   * 不重拉全部对话列表与 memories。支持传入发起流时的 originCharacterId，即使已切角色也能准确更新原角色缓存。
   */
  const touchConversation = useCallback((
    conversationIdToTouch: string,
    updatedAt?: string,
    originCharacterId?: string | null,
  ) => {
    const nextUpdatedAt = updatedAt ?? new Date().toISOString();
    const targetCharacterId = originCharacterId ?? characterIdRef.current;
    if (targetCharacterId) {
      touchCharacterConversation(targetCharacterId, conversationIdToTouch, nextUpdatedAt);
    }
  }, []);

  /**
   * 拖拽排序：乐观更新缓存（自动触发视图刷新），再持久化；失败回滚到拖拽前的顺序并抛出给调用方提示。
   */
  const reorderConversations = useCallback(async (orderedIds: string[], previousIds: string[]) => {
    const currentCharacterId = characterIdRef.current;
    if (!currentCharacterId || reorderingCharacterIdRef.current !== null) return;
    reorderingCharacterIdRef.current = currentCharacterId;
    conversationOrderRevisionRef.current += 1;
    let settleReordering: (() => void) | undefined;
    reorderingSettledRef.current = new Promise<void>(resolve => { settleReordering = resolve; });
    chatRuntimeStore.setCharFlag(currentCharacterId, 'reordering', true);
    try {
      const currentSnapshot = getCharacterContextSnapshot(currentCharacterId);
      if (currentSnapshot) {
        reorderCharacterConversations(currentCharacterId, orderedIds);
      }
      await expectOkResponse(await fetch('/api/conversations/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ character_id: currentCharacterId, ids: orderedIds }),
      }));
    } catch (error) {
      if (getCharacterContextSnapshot(currentCharacterId)) {
        reorderCharacterConversations(currentCharacterId, previousIds);
      }
      throw error;
    } finally {
      reorderingCharacterIdRef.current = null;
      reorderingSettledRef.current = null;
      chatRuntimeStore.setCharFlag(currentCharacterId, 'reordering', false);
      settleReordering?.();
    }
  }, []);

  return {
    conversations,
    totalConversations,
    hasMoreConversations,
    loadingMoreConversations,
    loadMoreConversations,
    reorderConversations,
    reorderingConversations: reordering,
    creating,
    duplicating,
    memorySummary,
    activeConvId,
    selectActiveConvId,
    activeConversation,
    loadingThread,
    conversationLoadError,
    finishConversationListUpdate,
    refreshConversationState,
    touchConversation,
  };
}

export type UseConversationLoaderResult = ReturnType<typeof useConversationLoader>;

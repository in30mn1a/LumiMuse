import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Message } from '@/types';
import { fetchMessagesPage, type MessagesResponse } from '@/lib/chat-stream-client';
import {
  cacheMessagesResponse,
  getCachedMessagesRangeStart,
  getCachedMessagesSnapshot,
  hydrateCachedMessages,
  loadedRangePageOptions,
  subscribeCachedMessages,
  touchCachedMessages,
  uniqueMessagesById,
  updateCachedMessageCounts,
  updateCachedMessages,
} from '@/lib/chat-message-cache';
import { chatRuntimeStore, IDLE_CONV_RUNTIME } from '@/lib/chat-runtime-store';

export type ScrollIntent = {
  seq: number;
  convId: string;
  kind: 'initial-load' | 'target';
  targetMessageId?: string;
  targetImageId?: string | null;
};

export type WaitForScrollIdle = (signal: AbortSignal) => Promise<void> | void;

type UseMessagePagingOptions = {
  activeConvId: string | null;
  targetConversationId?: string | null;
  targetMessageId?: string | null;
  targetImageId?: string | null;
  targetRequestId?: number | null;
  pageSize: number;
  onError?: (message: string) => void;
};

const EMPTY_MESSAGES: Message[] = [];
const noopSubscribe = () => () => {};
const isAbortError = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';
const COUNT_FIELDS = ['unextractedCount', 'totalTokens'] as const;
type CountField = typeof COUNT_FIELDS[number];
type CountValues = Partial<Pick<MessagesResponse, CountField>>;
type CountState = Partial<Record<CountField, { value: number; seq: number }>>;

export function useMessagePaging({
  activeConvId,
  targetConversationId,
  targetMessageId,
  targetImageId,
  targetRequestId,
  pageSize,
  onError,
}: UseMessagePagingOptions) {
  // 单一真相源：按 activeConvId 直接订阅消息缓存，切换对话零串台、零双写
  const subscribeMessages = useCallback(
    (listener: () => void) => (activeConvId ? subscribeCachedMessages(activeConvId, listener) : noopSubscribe()),
    [activeConvId],
  );
  const getMessagesSnapshot = useCallback(
    () => (activeConvId ? getCachedMessagesSnapshot(activeConvId) : null),
    [activeConvId],
  );
  const cachedSnapshot = useSyncExternalStore(
    subscribeMessages,
    getMessagesSnapshot,
    () => null,
  );

  const subscribeRuntime = useCallback(
    (listener: () => void) => (activeConvId ? chatRuntimeStore.subscribeConv(activeConvId, listener) : noopSubscribe()),
    [activeConvId],
  );
  const getRuntimeSnapshot = useCallback(
    () => (activeConvId ? chatRuntimeStore.getConvSnapshot(activeConvId) : IDLE_CONV_RUNTIME),
    [activeConvId],
  );
  const convRuntime = useSyncExternalStore(
    subscribeRuntime,
    getRuntimeSnapshot,
    chatRuntimeStore.getServerConvSnapshot,
  );

  const messages = cachedSnapshot?.messages ?? EMPTY_MESSAGES;
  const hasOlderMessages = cachedSnapshot?.hasMore ?? false;
  const loadingOlderMessages = convRuntime.loadingOlder;
  const serverUnextractedCount = cachedSnapshot?.unextractedCount ?? 0;
  const snapshotTotalTokens = cachedSnapshot?.totalTokens;
  const serverTotalTokens = useMemo(
    () => (activeConvId && snapshotTotalTokens !== undefined
      ? { convId: activeConvId, value: snapshotTotalTokens }
      : null),
    [activeConvId, snapshotTotalTokens],
  );

  const [messagePagingError, setMessagePagingError] = useState<string | null>(null);
  // 首屏消息已落定（缓存/网络已应用，或网络失败）的对话；与 activeConvId 不一致即仍在加载。
  const [initialLoad, setInitialLoad] = useState<{ convId: string; error: string | null } | null>(null);
  const [scrollSignal, setScrollSignal] = useState<ScrollIntent | null>(null);

  const activeConvIdRef = useRef(activeConvId);
  const scrollSeqRef = useRef(0);
  const onErrorRef = useRef(onError);
  const refreshSeqByConvRef = useRef<Map<string, number>>(new Map());
  // 整页请求和纯计数请求共享顺序。只记录已生效的版本，避免较新的请求失败时丢掉有效结果。
  const countSeqRef = useRef(0);
  const countStateByConvRef = useRef(new Map<string, CountState>());
  const countFloorByConvRef = useRef(new Map<string, number>());
  const initialLoadAbortRef = useRef<Map<string, AbortController>>(new Map());
  const refreshAbortRef = useRef<Map<string, AbortController>>(new Map());
  const loadOlderAbortRef = useRef<Map<string, AbortController>>(new Map());

  useLayoutEffect(() => {
    activeConvIdRef.current = activeConvId;
  }, [activeConvId]);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    const initialControllers = initialLoadAbortRef.current;
    const refreshControllers = refreshAbortRef.current;
    const olderControllers = loadOlderAbortRef.current;
    return () => {
      for (const controller of initialControllers.values()) controller.abort();
      initialControllers.clear();
      for (const controller of refreshControllers.values()) controller.abort();
      refreshControllers.clear();
      for (const [convId, controller] of olderControllers) {
        controller.abort();
        chatRuntimeStore.setConvFlag(convId, 'loadingOlder', false);
      }
      olderControllers.clear();
    };
  }, []);

  const visibleMessages = useMemo(
    () => (activeConvId ? messages.filter(message => message.conversation_id === activeConvId) : EMPTY_MESSAGES),
    [activeConvId, messages],
  );
  const activeTargetMessageId = activeConvId === targetConversationId ? targetMessageId : null;
  const activeTargetRequestId = activeTargetMessageId ? targetRequestId : null;
  const hasHydratedCacheForActive = Boolean(activeConvId && cachedSnapshot !== null);
  const initialMessagesLoading = Boolean(activeConvId)
    && !hasHydratedCacheForActive
    && initialLoad?.convId !== activeConvId;
  const initialMessagesError = initialLoad?.convId === activeConvId ? initialLoad.error : null;

  const emitScrollIntent = useCallback((intent: Omit<ScrollIntent, 'seq'>) => {
    const seq = ++scrollSeqRef.current;
    setScrollSignal({ seq, ...intent });
  }, []);

  const acceptCounts = useCallback((conversationId: string, counts: CountValues, seq: number): CountValues => {
    if (seq < (countFloorByConvRef.current.get(conversationId) ?? 0)) return {};
    const state = countStateByConvRef.current.get(conversationId) ?? {};
    const accepted: CountValues = {};
    for (const field of COUNT_FIELDS) {
      const value = counts[field];
      if (value === undefined) continue;
      const previous = state[field];
      if (previous && seq < previous.seq) continue;
      state[field] = { value, seq };
      accepted[field] = value;
    }
    countStateByConvRef.current.set(conversationId, state);
    return accepted;
  }, []);

  const refreshMessageCountsForConversation = useCallback(async (conversationId: string, signal?: AbortSignal) => {
    const seq = ++countSeqRef.current;
    const response = await fetchMessagesPage(conversationId, { limit: 1, signal });
    if (signal?.aborted) return;
    const accepted = acceptCounts(conversationId, response, seq);
    if (Object.keys(accepted).length === 0) return;
    updateCachedMessageCounts(conversationId, accepted);
    if (activeConvIdRef.current === conversationId) setMessagePagingError(null);
  }, [acceptCounts]);

  const updateMessagesForConversation = useCallback((
    conversationIdToUpdate: string,
    updater: (messages: Message[]) => Message[],
    metadata?: Partial<Omit<MessagesResponse, 'messages'>>,
  ) => {
    if (metadata?.unextractedCount !== undefined || metadata?.totalTokens !== undefined) {
      acceptCounts(conversationIdToUpdate, metadata, ++countSeqRef.current);
    }
    updateCachedMessages(conversationIdToUpdate, updater, metadata);
  }, [acceptCounts]);

  const applyMessagesResponse = useCallback((
    conversationIdToApply: string,
    response: MessagesResponse,
    options?: {
      countSeq?: number;
      preserveEarlierBeforeSeq?: number | null;
      preserveMode?: 'before-cutoff' | 'before-response';
    },
  ): boolean => {
    // 搜索定位等请求仍须展示消息，但不能把更新的计数覆盖掉。
    const accepted = acceptCounts(conversationIdToApply, response, options?.countSeq ?? ++countSeqRef.current);
    const state = countStateByConvRef.current.get(conversationIdToApply);
    const effective: MessagesResponse = { ...response };
    for (const field of COUNT_FIELDS) {
      const value = state?.[field]?.value ?? accepted[field];
      if (value === undefined) delete effective[field];
      else effective[field] = value;
    }
    cacheMessagesResponse(conversationIdToApply, effective, options);
    const isCurrent = activeConvIdRef.current === conversationIdToApply;
    if (isCurrent) {
      setInitialLoad(prev => prev?.convId === conversationIdToApply && prev.error === null
        ? prev
        : { convId: conversationIdToApply, error: null });
    }
    return isCurrent;
  }, [acceptCounts]);

  const reportMessagePagingError = useCallback((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    setMessagePagingError(message);
    onErrorRef.current?.(message);
    return message;
  }, []);

  useEffect(() => {
    if (!activeConvId) return;
    const loadingConvId = activeConvId;
    const needsTarget = Boolean(activeTargetMessageId);
    const ctl = new AbortController();
    const initialLoadAbortMap = initialLoadAbortRef.current;
    initialLoadAbortMap.set(loadingConvId, ctl);
    // 切换对话时仅提升 LRU 位置；同步检查缓存是否已命中
    const cached = getCachedMessagesSnapshot(loadingConvId);
    if (cached) {
      touchCachedMessages(loadingConvId);
    }

    // 若新建对话正在写入开场白（seedingGreeting），跳过首次冗余空 GET，
    // 避免空列表晚到把刚刚落库的开场白覆写清空。
    if (!needsTarget && chatRuntimeStore.getConvSnapshot(loadingConvId).seedingGreeting) {
      queueMicrotask(() => {
        if (ctl.signal.aborted) return;
        setInitialLoad({ convId: loadingConvId, error: null });
        emitScrollIntent({ convId: loadingConvId, kind: 'initial-load' });
      });
      return () => {
        ctl.abort();
        if (initialLoadAbortMap.get(loadingConvId) === ctl) {
          initialLoadAbortMap.delete(loadingConvId);
        }
      };
    }

    let networkApplied = false;
    // 一旦本地缓存（内存或 IndexedDB）已经触发过首次滚底，后续后台 SWR 网络对齐不再重复拽回底部
    let initialScrollEmitted = false;
    const emitInitialScrollOnce = () => {
      if (initialScrollEmitted || ctl.signal.aborted) return;
      initialScrollEmitted = true;
      emitScrollIntent({ convId: loadingConvId, kind: 'initial-load' });
    };

    if (!needsTarget) {
      if (cached) {
        queueMicrotask(() => {
          if (ctl.signal.aborted) return;
          setInitialLoad(prev => prev?.convId === loadingConvId && prev.error === null
            ? prev
            : { convId: loadingConvId, error: null });
          emitInitialScrollOnce();
        });
      } else {
        // 重开浏览器后内存缓存为空：尝试用 IndexedDB 里上次的快照即时渲染，网络照常刷新
        void hydrateCachedMessages(loadingConvId).then(persisted => {
          if (!persisted || networkApplied || ctl.signal.aborted) return;
          if (activeConvIdRef.current !== loadingConvId) return;
          touchCachedMessages(loadingConvId);
          setInitialLoad({ convId: loadingConvId, error: null });
          emitInitialScrollOnce();
        });
      }
    }

    // 搜索定位启动时立即中止在途普通刷新并推进序号，防止旧普通刷新后到冲掉目标消息窗口
    if (needsTarget) {
      refreshAbortRef.current.get(loadingConvId)?.abort();
    }
    const requestSeq = (refreshSeqByConvRef.current.get(loadingConvId) ?? 0) + 1;
    refreshSeqByConvRef.current.set(loadingConvId, requestSeq);
    // 搜索跳转只取「目标 ~ 最新」这段（服务端保证目标在内），不再拉整段对话
    // 普通切换时校验完整的已加载范围，避免从缓存显示的历史被最新一页替换。
    const pageOpts = needsTarget
      ? { limit: pageSize, aroundMessageId: activeTargetMessageId }
      : loadedRangePageOptions(loadingConvId, pageSize, cached?.messages.length ?? 0);
    const requestedFromSeq = 'fromSeq' in pageOpts ? pageOpts.fromSeq : null;
    let countSeq = ++countSeqRef.current;
    fetchMessagesPage(loadingConvId, {
      ...pageOpts,
      signal: ctl.signal,
    })
      .then(async response => {
        if (ctl.signal.aborted) return;
        // 非定位的首屏 GET 遇到更新的权威刷新则让位；
        // 显式搜索定位请求不被并发普通刷新的序号否决，避免流式收尾刷新吞掉搜索跳转。
        if (!needsTarget && (refreshSeqByConvRef.current.get(loadingConvId) ?? 0) > requestSeq) return;

        let finalResponse = response;
        let preserveEarlierBeforeSeq = requestedFromSeq;

        if (!needsTarget) {
          const latestFromSeq = getCachedMessagesRangeStart(loadingConvId);
          const checkedFromSeq = requestedFromSeq ?? response.oldestSeq;
          if (response.hasMore
            && typeof latestFromSeq === 'number'
            && typeof checkedFromSeq === 'number'
            && latestFromSeq < checkedFromSeq) {
            // 并发上翻或冷启动读盘带来了首个请求未覆盖的历史，重新校验已展示的完整范围。
            countSeq = ++countSeqRef.current;
            finalResponse = await fetchMessagesPage(loadingConvId, {
              fromSeq: latestFromSeq,
              signal: ctl.signal,
            });
            if (ctl.signal.aborted) return;
            if ((refreshSeqByConvRef.current.get(loadingConvId) ?? 0) > requestSeq) return;
            preserveEarlierBeforeSeq = latestFromSeq;
          }
        } else {
          // 定位请求落定时再次推进序号并中止期间并发发起的普通刷新，防止后者晚到把搜索窗口冲回最新一页
          refreshSeqByConvRef.current.set(
            loadingConvId,
            (refreshSeqByConvRef.current.get(loadingConvId) ?? 0) + 1,
          );
          refreshAbortRef.current.get(loadingConvId)?.abort();
        }

        networkApplied = true;
        setMessagePagingError(null);
        const applied = applyMessagesResponse(loadingConvId, finalResponse, {
          countSeq,
          preserveEarlierBeforeSeq,
        });
        if (!applied) return;

        if (activeTargetMessageId) {
          const idx = finalResponse.messages.findIndex(m => m.id === activeTargetMessageId);
          if (idx !== -1) {
            emitScrollIntent({
              convId: loadingConvId,
              kind: 'target',
              targetMessageId: activeTargetMessageId,
              targetImageId: targetImageId ?? null,
            });
          }
        } else {
          emitInitialScrollOnce();
        }
      })
      .catch(error => {
        if (isAbortError(error) || ctl.signal.aborted) return;
        const message = reportMessagePagingError(error);
        // 没有任何快照落定时记为失败，避免空列表被当成「对话为空」；已有缓存快照则保留。
        setInitialLoad(prev => prev?.convId === loadingConvId ? prev : { convId: loadingConvId, error: message });
      });

    return () => {
      ctl.abort();
      if (initialLoadAbortMap.get(loadingConvId) === ctl) {
        initialLoadAbortMap.delete(loadingConvId);
      }
    };
  }, [
    activeConvId,
    activeTargetMessageId,
    activeTargetRequestId,
    applyMessagesResponse,
    emitScrollIntent,
    pageSize,
    reportMessagePagingError,
    targetImageId,
  ]);

  // 页面重新可见时刷新未提取数量（处理后台提取完成但前端不知道的情况）。
  useEffect(() => {
    const controller = new AbortController();
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && activeConvId) {
        refreshMessageCountsForConversation(activeConvId, controller.signal)
          .catch(error => {
            if (controller.signal.aborted) return;
            if (isAbortError(error)) return;
            reportMessagePagingError(error);
          });
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [activeConvId, reportMessagePagingError, refreshMessageCountsForConversation]);

  /** 删除对话时中止该对话全部在途消息加载/刷新/翻页请求，并推进序号防止迟到响应复活缓存。 */
  const cancelConversationPaging = useCallback((conversationIdToCancel: string) => {
    countFloorByConvRef.current.set(conversationIdToCancel, ++countSeqRef.current);
    countStateByConvRef.current.delete(conversationIdToCancel);
    refreshSeqByConvRef.current.set(
      conversationIdToCancel,
      (refreshSeqByConvRef.current.get(conversationIdToCancel) ?? 0) + 1,
    );
    const initialCtl = initialLoadAbortRef.current.get(conversationIdToCancel);
    if (initialCtl) {
      initialCtl.abort();
      initialLoadAbortRef.current.delete(conversationIdToCancel);
    }
    const refreshCtl = refreshAbortRef.current.get(conversationIdToCancel);
    if (refreshCtl) {
      refreshCtl.abort();
      refreshAbortRef.current.delete(conversationIdToCancel);
    }
    const olderCtl = loadOlderAbortRef.current.get(conversationIdToCancel);
    if (olderCtl) {
      olderCtl.abort();
      loadOlderAbortRef.current.delete(conversationIdToCancel);
    }
    chatRuntimeStore.setConvFlag(conversationIdToCancel, 'loadingOlder', false);
  }, []);

  const refreshMessagesForConversation = useCallback(async (conversationIdToRefresh: string) => {
    const cached = getCachedMessagesSnapshot(conversationIdToRefresh);
    const loadedLength = cached?.messages.length ?? 0;
    const pageOpts = loadedRangePageOptions(conversationIdToRefresh, pageSize, loadedLength);
    const requestedFromSeq = 'fromSeq' in pageOpts ? pageOpts.fromSeq : null;
    const requestSeq = (refreshSeqByConvRef.current.get(conversationIdToRefresh) ?? 0) + 1;
    refreshSeqByConvRef.current.set(conversationIdToRefresh, requestSeq);
    refreshAbortRef.current.get(conversationIdToRefresh)?.abort();
    const controller = new AbortController();
    refreshAbortRef.current.set(conversationIdToRefresh, controller);

    try {
      const countSeq = ++countSeqRef.current;
      const response = await fetchMessagesPage(conversationIdToRefresh, {
        ...pageOpts,
        signal: controller.signal,
      });
      if (controller.signal.aborted || (refreshSeqByConvRef.current.get(conversationIdToRefresh) ?? 0) !== requestSeq) {
        return response;
      }
      setMessagePagingError(null);
      applyMessagesResponse(conversationIdToRefresh, response, {
        countSeq,
        preserveEarlierBeforeSeq: requestedFromSeq,
        preserveMode: 'before-cutoff',
      });
      return response;
    } catch (error) {
      if (isAbortError(error) && controller.signal.aborted) {
        return { messages: [], hasMore: false, oldestSeq: null };
      }
      throw error;
    } finally {
      if (refreshAbortRef.current.get(conversationIdToRefresh) === controller) {
        refreshAbortRef.current.delete(conversationIdToRefresh);
      }
    }
  }, [applyMessagesResponse, pageSize]);

  const refreshMessages = useCallback(async () => {
    const convId = activeConvIdRef.current;
    if (!convId) return;
    await refreshMessagesForConversation(convId);
  }, [refreshMessagesForConversation]);

  const loadOlderMessages = useCallback(async (waitForScrollIdle?: WaitForScrollIdle) => {
    const loadingConvId = activeConvId;
    if (!loadingConvId) return;
    const currentSnapshot = getCachedMessagesSnapshot(loadingConvId);
    if (!currentSnapshot || !currentSnapshot.hasMore || currentSnapshot.oldestSeq === null) return;
    if (chatRuntimeStore.getConvSnapshot(loadingConvId).loadingOlder) return;

    const expectedOldestSeq = currentSnapshot.oldestSeq;
    loadOlderAbortRef.current.get(loadingConvId)?.abort();
    const controller = new AbortController();
    loadOlderAbortRef.current.set(loadingConvId, controller);
    chatRuntimeStore.setConvFlag(loadingConvId, 'loadingOlder', true);
    try {
      const { messages: olderMessages, hasMore, oldestSeq } = await fetchMessagesPage(loadingConvId, {
        limit: pageSize,
        beforeSeq: expectedOldestSeq,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (activeConvIdRef.current === loadingConvId) {
        const scrollIdle = waitForScrollIdle?.(controller.signal);
        if (scrollIdle) await scrollIdle;
      }
      if (controller.signal.aborted) return;
      const latest = getCachedMessagesSnapshot(loadingConvId);
      // 搜索跳转会改变起点。刷新也可能确认更早历史已删除，令游标保持原值但翻页失效。
      if (!latest?.hasMore || latest.oldestSeq !== expectedOldestSeq) return;
      setMessagePagingError(null);
      updateCachedMessages(
        loadingConvId,
        currentMessages => uniqueMessagesById([...olderMessages, ...currentMessages]),
        { hasMore, oldestSeq: oldestSeq ?? expectedOldestSeq },
      );
    } catch (error) {
      if (!isAbortError(error)) reportMessagePagingError(error);
    } finally {
      if (loadOlderAbortRef.current.get(loadingConvId) === controller) {
        loadOlderAbortRef.current.delete(loadingConvId);
        chatRuntimeStore.setConvFlag(loadingConvId, 'loadingOlder', false);
      }
    }
  }, [activeConvId, pageSize, reportMessagePagingError]);

  return {
    messages,
    visibleMessages,
    hasOlderMessages,
    loadingOlderMessages,
    initialMessagesLoading,
    initialMessagesError,
    messagePagingError,
    serverUnextractedCount,
    serverTotalTokens,
    scrollSignal,
    applyMessagesResponse,
    updateMessagesForConversation,
    refreshMessages,
    refreshMessagesForConversation,
    refreshMessageCountsForConversation,
    loadOlderMessages,
    cancelConversationPaging,
  };
}

export type UseMessagePagingResult = ReturnType<typeof useMessagePaging>;

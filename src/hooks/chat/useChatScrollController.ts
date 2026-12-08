import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ScrollIntent } from './useMessagePaging';

type IdentifiedMessage = {
  id: string;
};

type ScrollMetrics = {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
};

type PrependAnchorOptions = {
  currentScrollTop: number;
  previousFirstId: string | null;
  previousTotalSize: number;
  nextFirstId: string | null;
  nextIds: readonly string[];
  nextTotalSize: number;
};

type UseChatScrollControllerOptions = {
  visibleMessages: readonly IdentifiedMessage[];
  messages: readonly IdentifiedMessage[];
  activeConvId: string | null;
  streamingText: string;
  streamingTargetId: string | null;
  streamingInsertAfterUserId?: string | null;
  streamingConvId: string | null;
  hasOlderMessages?: boolean;
  scrollSignal?: ScrollIntent | null;
  loadOlderMessages: () => void | Promise<void>;
};

type UsePrependScrollAnchorOptions<T extends IdentifiedMessage> = {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  items: readonly T[];
  totalSize: number;
  /** 切换对话时传入 conversationId，避免链式对话共享父消息 id 触发误跳。 */
  scopeKey?: string | null;
};

type UseScrollTargetVirtualizerOptions<T extends IdentifiedMessage> = {
  targetMessageId: string | null;
  items: readonly T[];
  scrollToIndex: (index: number, options: { align: 'center' }) => void;
  /**
   * 目标是否已就位 —— 既挂上了 DOM，也真的落进了滚动视口。
   * 只判「已挂载」不够：虚拟列表会先把行渲染在视口外，此时停手用户仍然看不到目标。
   */
  isTargetSettled?: (targetMessageId: string) => boolean;
  /**
   * 通知虚拟列表「容器滚动位置已变」。
   * scrollToIndex 是直接给 scrollTop 赋值的：当赋的值与当前值相同（重试时必然如此），
   * 浏览器不会派发 scroll 事件，虚拟列表的内部 offset 就再也追不上真实 DOM，
   * 从而卡在「DOM 已滚到目标、渲染窗口却停在开头」的死锁里。
   */
  syncScrollOffset?: () => void;
  /**
   * 定位结束（完成、超时或被用户滚动打断）时让虚拟列表停手。
   * scrollToIndex 之后它会在数秒内持续追「整行居中」的位置，而最终落点可能是行内的图片：
   * 不停手的话，用户跳转后往上翻、新行被测量时会被拽回目标。
   */
  releaseScroll?: () => void;
};

/**
 * 搜索跳转定位的重试上限（单位：帧）。
 * 虚拟列表行高是 estimateSize 估算值，scrollToIndex 落点会随 measureElement 重测而漂移，
 * 单次调用常常滚不到目标；重试到目标真正挂上 DOM 为止，上限用于兜底避免无限循环。
 */
const SCROLL_TO_INDEX_MAX_ATTEMPTS = 60;
/**
 * 等目标行出现后再 scrollIntoView 精确居中的重试上限（单位：帧）。
 * 必须比 SCROLL_TO_INDEX_MAX_ATTEMPTS 宽裕：要先等上面那轮把目标滚进视口，这一步才有节点可用。
 */
const PENDING_SCROLL_MAX_ATTEMPTS = 180;
/**
 * 目标连续多少帧不再被挪动才算定位完成。
 * 目标行挂上 DOM 之后，虚拟列表还会继续测量行高并改写滚动位置，过早收手就会停在错的地方。
 * iOS 上虚拟列表会把这类修正攒到滚动停止约 150ms 之后才写入，所以窗口必须明显长于它。
 */
const TARGET_STABLE_FRAMES = 20;

type ActiveScrollTarget = {
  id: string;
  /** 消息里要居中的图片；为空时居中整条消息 */
  imageId: string | null;
  requestId: number;
};

export function isScrollMetricsNearBottom(metrics: ScrollMetrics, threshold = 180): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < threshold;
}

/**
 * 末尾是否真的追加了新消息（新的最后一条在旧列表里不存在）。
 * 删除、编辑、重新生成、切换版本、生图写回、加载更早消息都只是原地修改或头部插入，
 * 末尾要么不变、要么是旧列表里已有的消息，不应触发「跟随到底部」。
 */
export function hasAppendedTailMessage(
  previous: readonly IdentifiedMessage[],
  next: readonly IdentifiedMessage[],
): boolean {
  const tail = next[next.length - 1];
  if (!tail) return false;
  if (previous[previous.length - 1]?.id === tail.id) return false;
  return !previous.some(message => message.id === tail.id);
}

export function getTargetMessageIndex<T extends IdentifiedMessage>(
  messages: readonly T[],
  targetMessageId: string | null,
): number {
  if (!targetMessageId) return -1;
  return messages.findIndex(message => message.id === targetMessageId);
}

export function getPrependAnchorScrollTop({
  currentScrollTop,
  previousFirstId,
  previousTotalSize,
  nextFirstId,
  nextIds,
  nextTotalSize,
}: PrependAnchorOptions): number {
  if (!previousFirstId || !nextFirstId || previousFirstId === nextFirstId) return currentScrollTop;
  if (nextIds.indexOf(previousFirstId) <= 0) return currentScrollTop;
  const delta = nextTotalSize - previousTotalSize;
  return delta > 0 ? currentScrollTop + delta : currentScrollTop;
}

export function usePrependScrollAnchor<T extends IdentifiedMessage>({
  scrollContainerRef,
  items,
  totalSize,
  scopeKey,
}: UsePrependScrollAnchorOptions<T>): void {
  const lastScopeKeyRef = useRef<string | null | undefined>(scopeKey);
  const lastFirstIdRef = useRef<string | null>(null);
  const lastTotalSizeRef = useRef(0);

  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    const firstId = items[0]?.id ?? null;
    if (lastScopeKeyRef.current !== scopeKey) {
      lastScopeKeyRef.current = scopeKey;
      lastFirstIdRef.current = firstId;
      lastTotalSizeRef.current = totalSize;
      return;
    }
    if (!scroller) {
      lastFirstIdRef.current = firstId;
      lastTotalSizeRef.current = totalSize;
      return;
    }

    const nextScrollTop = getPrependAnchorScrollTop({
      currentScrollTop: scroller.scrollTop,
      previousFirstId: lastFirstIdRef.current,
      previousTotalSize: lastTotalSizeRef.current,
      nextFirstId: firstId,
      nextIds: items.map(item => item.id),
      nextTotalSize: totalSize,
    });
    if (nextScrollTop !== scroller.scrollTop) {
      scroller.scrollTop = nextScrollTop;
    }

    lastFirstIdRef.current = firstId;
    lastTotalSizeRef.current = totalSize;
  }, [items, scopeKey, scrollContainerRef, totalSize]);
}

export function useScrollTargetVirtualizer<T extends IdentifiedMessage>({
  targetMessageId,
  items,
  scrollToIndex,
  isTargetSettled,
  syncScrollOffset,
  releaseScroll,
}: UseScrollTargetVirtualizerOptions<T>): void {
  // 通过 ref 持有最新回调，避免父组件每次 render 传内联回调导致 effect 反复拆装、消耗重试预算。
  const callbacksRef = useRef({ scrollToIndex, isTargetSettled, syncScrollOffset, releaseScroll });
  useLayoutEffect(() => {
    callbacksRef.current = { scrollToIndex, isTargetSettled, syncScrollOffset, releaseScroll };
  });

  const attemptsRef = useRef(0);
  const attemptedTargetRef = useRef<string | null>(null);

  useEffect(() => {
    if (!targetMessageId) {
      // null 是一次定位生命周期的明确结束；之后即使再次定位同一 ID，也必须重新获得完整预算。
      if (attemptedTargetRef.current !== null) callbacksRef.current.releaseScroll?.();
      attemptedTargetRef.current = null;
      attemptsRef.current = 0;
      return;
    }
    const idx = getTargetMessageIndex(items, targetMessageId);
    if (idx === -1) return;

    if (attemptedTargetRef.current !== targetMessageId) {
      attemptedTargetRef.current = targetMessageId;
      attemptsRef.current = 0;
    }
    if (callbacksRef.current.isTargetSettled?.(targetMessageId)) return;

    let raf = 0;
    const scrollUntilTargetSettled = () => {
      if (callbacksRef.current.isTargetSettled?.(targetMessageId)) return;
      if (attemptsRef.current >= SCROLL_TO_INDEX_MAX_ATTEMPTS) return;
      attemptsRef.current += 1;
      callbacksRef.current.scrollToIndex(idx, { align: 'center' });
      // 让虚拟列表把内部 offset 对齐到刚写入的 scrollTop，否则下一帧仍按旧 offset 重算同一个值。
      callbacksRef.current.syncScrollOffset?.();
      raf = requestAnimationFrame(scrollUntilTargetSettled);
    };
    scrollUntilTargetSettled();

    return () => cancelAnimationFrame(raf);
  }, [items, targetMessageId]);
}

export function useChatScrollController({
  visibleMessages,
  messages,
  activeConvId,
  streamingText,
  streamingTargetId,
  streamingInsertAfterUserId = null,
  streamingConvId,
  hasOlderMessages = false,
  scrollSignal = null,
  loadOlderMessages,
}: UseChatScrollControllerOptions) {
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const topSentinelNodeRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [activeScrollTarget, setActiveScrollTarget] = useState<ActiveScrollTarget | null>(null);
  const [topSentinelElement, setTopSentinelElement] = useState<HTMLDivElement | null>(null);
  const pendingScrollRef = useRef<string | null>(null);
  const scrollTargetRequestIdRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeConvIdRef = useRef(activeConvId);
  const hasOlderMessagesRef = useRef(hasOlderMessages);
  const scrollToBottomOnLoadRef = useRef(false);
  const skipScrollRef = useRef(false);
  const forceScrollToBottomRef = useRef(false);
  const previousMessagesRef = useRef(messages);
  const loadOlderMessagesRef = useRef(loadOlderMessages);
  const lastScrollSignalSeqRef = useRef(0);

  useEffect(() => {
    loadOlderMessagesRef.current = loadOlderMessages;
  }, [loadOlderMessages]);

  useLayoutEffect(() => {
    hasOlderMessagesRef.current = hasOlderMessages;
  }, [hasOlderMessages]);

  const topSentinelRef = useCallback((node: HTMLDivElement | null) => {
    topSentinelNodeRef.current = node;
    setTopSentinelElement(node);
  }, []);

  const isMessageListNearBottom = useCallback(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return true;
    return isScrollMetricsNearBottom(scroller);
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior) => {
    messagesEndRef.current?.scrollIntoView({ behavior });
  }, []);

  const markSkipNextScroll = useCallback((conversationId?: string) => {
    // 传入对话 id 时严格校验归属，防止后台对话操作把 skip 标记串台泄漏给当前活跃对话
    if (conversationId && activeConvIdRef.current !== conversationId) return;
    skipScrollRef.current = true;
  }, []);

  const requestScrollToBottom = useCallback(() => {
    forceScrollToBottomRef.current = true;
  }, []);

  const clearHighlightTimer = useCallback(() => {
    if (highlightTimerRef.current === null) return;
    clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = null;
  }, []);

  useLayoutEffect(() => {
    if (activeConvIdRef.current === activeConvId) return;
    activeConvIdRef.current = activeConvId;
    scrollTargetRequestIdRef.current += 1;
    pendingScrollRef.current = null;
    // 旧会话尚未完成的滚底/跳过标记同样失效；新会话加载完成后会重新显式发出滚动意图。
    scrollToBottomOnLoadRef.current = false;
    skipScrollRef.current = false;
    forceScrollToBottomRef.current = false;
    clearHighlightTimer();
    setHighlightedId(null);
    setActiveScrollTarget(null);
  }, [activeConvId, clearHighlightTimer]);

  const markTargetForScroll = useCallback((messageId: string, imageId: string | null = null) => {
    clearHighlightTimer();
    const requestId = scrollTargetRequestIdRef.current + 1;
    scrollTargetRequestIdRef.current = requestId;
    pendingScrollRef.current = messageId;
    setActiveScrollTarget({ id: messageId, imageId, requestId });
    setHighlightedId(messageId);
  }, [clearHighlightTimer]);

  const markScrollToBottomOnLoad = useCallback(() => {
    scrollToBottomOnLoadRef.current = true;
  }, []);

  // 消费来自数据层的单向滚动意图（消除 ChatView 里的 scrollControllerRef 循环桥接）
  useLayoutEffect(() => {
    if (!scrollSignal || scrollSignal.seq <= lastScrollSignalSeqRef.current) return;
    lastScrollSignalSeqRef.current = scrollSignal.seq;
    if (scrollSignal.convId !== activeConvId) return;
    if (scrollSignal.kind === 'target' && scrollSignal.targetMessageId) {
      const targetId = scrollSignal.targetMessageId;
      const targetImgId = scrollSignal.targetImageId ?? null;
      pendingScrollRef.current = targetId;
      queueMicrotask(() => {
        if (activeConvIdRef.current !== scrollSignal.convId) return;
        markTargetForScroll(targetId, targetImgId);
      });
    } else if (scrollSignal.kind === 'initial-load') {
      scrollToBottomOnLoadRef.current = true;
    }
  }, [activeConvId, markTargetForScroll, scrollSignal]);

  useEffect(() => {
    const target = activeScrollTarget;
    if (target) {
      const { id, imageId, requestId } = target;
      // 目标行由虚拟列表异步挂载（见 useScrollTargetVirtualizer），首帧通常还取不到节点。
      // 逐帧重试到节点出现、并居中到不再被挪动为止；超出上限就放弃并清空 pending，避免长时间后才突然跳转。
      const scroller = scrollContainerRef.current;
      let raf = 0;
      let attempts = 0;
      let stableFrames = 0;
      let centeredTop: number | null = null;
      let interrupted = false;
      // 用户自己开始滚动就立刻收手，不能每帧把他拉回来
      const interrupt = () => { interrupted = true; };
      const scrollToTargetWhenRendered = () => {
        if (scrollTargetRequestIdRef.current !== requestId) return;
        const el = document.getElementById(`msg-${id}`);
        if (el && !interrupted) {
          // 图片在气泡下方，长回复居中整条消息时图片可能仍在视口外，所以直接居中图片；
          // 图片正在编辑提示词等没有卡片的状态下退回整条消息。
          const anchor = (imageId && document.getElementById(`msg-${id}-img-${imageId}`)) || el;
          const moved = centeredTop === null || Math.abs(anchor.getBoundingClientRect().top - centeredTop) >= 1;
          stableFrames = moved ? 0 : stableFrames + 1;
          // 不能用 smooth：动画途中虚拟列表改写滚动位置会直接打断它
          anchor.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'center' });
          centeredTop = anchor.getBoundingClientRect().top;
        } else {
          centeredTop = null;
        }
        if (el && (interrupted || stableFrames >= TARGET_STABLE_FRAMES || attempts >= PENDING_SCROLL_MAX_ATTEMPTS)) {
          pendingScrollRef.current = null;
          setActiveScrollTarget(current => current?.requestId === requestId ? null : current);
          clearHighlightTimer();
          const timer = setTimeout(() => {
            if (scrollTargetRequestIdRef.current !== requestId) return;
            setHighlightedId(current => current === id ? null : current);
            if (highlightTimerRef.current === timer) highlightTimerRef.current = null;
          }, 2500);
          highlightTimerRef.current = timer;
          return;
        }
        if (interrupted || attempts >= PENDING_SCROLL_MAX_ATTEMPTS) {
          pendingScrollRef.current = null;
          setHighlightedId(current => current === id ? null : current);
          setActiveScrollTarget(current => current?.requestId === requestId ? null : current);
          return;
        }
        attempts += 1;
        raf = requestAnimationFrame(scrollToTargetWhenRendered);
      };
      raf = requestAnimationFrame(scrollToTargetWhenRendered);
      scroller?.addEventListener('wheel', interrupt, { passive: true });
      scroller?.addEventListener('pointerdown', interrupt);
      return () => {
        cancelAnimationFrame(raf);
        scroller?.removeEventListener('wheel', interrupt);
        scroller?.removeEventListener('pointerdown', interrupt);
      };
    }

    if (!scrollToBottomOnLoadRef.current) return;
    const end = messagesEndRef.current;
    const scroller = scrollContainerRef.current;
    if (!end || !scroller) return;

    let cancelled = false;
    let resizeObs: ResizeObserver | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      scrollToBottomOnLoadRef.current = false;
      if (resizeObs) resizeObs.disconnect();
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      scroller.removeEventListener('load', onAssetLoad, true);
      scroller.removeEventListener('wheel', onUserInteract);
      scroller.removeEventListener('pointerdown', onUserInteract);
      scroller.removeEventListener('touchstart', onUserInteract);
    };

    const onUserInteract = () => {
      finish();
    };

    const scheduleSettle = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        if (cancelled) return;
        end.scrollIntoView({ behavior: 'instant' as ScrollBehavior });
        finish();
      }, 300);
    };

    const tryScroll = () => {
      if (cancelled || !scrollToBottomOnLoadRef.current) return;
      end.scrollIntoView({ behavior: 'instant' as ScrollBehavior });
      const sentinel = topSentinelNodeRef.current;
      // 短对话（一屏就能装下且没有更早历史）直接短窗收尾，避免死锁贴底状态整整 3 秒
      const fitsInViewport = !hasOlderMessagesRef.current && scroller.scrollHeight <= scroller.clientHeight + 2;
      if (fitsInViewport) {
        scheduleSettle();
        return;
      }
      if (!sentinel) return;
      const rect = sentinel.getBoundingClientRect();
      const inView = rect.top >= 0 && rect.bottom <= window.innerHeight;
      if (!inView) {
        scheduleSettle();
      } else if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    function onAssetLoad() {
      if (cancelled) return;
      requestAnimationFrame(tryScroll);
    }

    resizeObs = new ResizeObserver(() => {
      if (cancelled) return;
      requestAnimationFrame(tryScroll);
    });
    Array.from(scroller.children).forEach(child => resizeObs!.observe(child as Element));
    scroller.addEventListener('load', onAssetLoad, true);
    scroller.addEventListener('wheel', onUserInteract, { passive: true });
    scroller.addEventListener('pointerdown', onUserInteract);
    scroller.addEventListener('touchstart', onUserInteract, { passive: true });

    const rafId = requestAnimationFrame(tryScroll);
    fallbackTimer = setTimeout(() => {
      tryScroll();
      finish();
    }, 3000);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      if (resizeObs) resizeObs.disconnect();
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (settleTimer) clearTimeout(settleTimer);
      scroller.removeEventListener('load', onAssetLoad, true);
      scroller.removeEventListener('wheel', onUserInteract);
      scroller.removeEventListener('pointerdown', onUserInteract);
      scroller.removeEventListener('touchstart', onUserInteract);
    };
  }, [activeScrollTarget, clearHighlightTimer, scrollSignal, visibleMessages]);

  useEffect(() => () => {
    scrollTargetRequestIdRef.current += 1;
    clearHighlightTimer();
  }, [clearHighlightTimer]);

  // 流式跟随：直接写 scrollTop 而非 scrollIntoView('smooth')。
  // 重新生成（streamingTargetId）或中段插入（streamingInsertAfterUserId）时气泡在对话中间，不得强制拽回底部。
  useEffect(() => {
    if (
      !streamingText
      || streamingTargetId
      || streamingInsertAfterUserId
      || streamingConvId !== activeConvId
      || !isMessageListNearBottom()
    ) {
      return;
    }
    const scroller = scrollContainerRef.current;
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [
    activeConvId,
    isMessageListNearBottom,
    scrollContainerRef,
    streamingConvId,
    streamingInsertAfterUserId,
    streamingTargetId,
    streamingText,
  ]);

  useEffect(() => {
    const previousMessages = previousMessagesRef.current;
    previousMessagesRef.current = messages;
    if (skipScrollRef.current) {
      skipScrollRef.current = false;
      return;
    }
    // 搜索跳转进行中：消息刚灌进来时列表还没撑开，isMessageListNearBottom 会误判为「在底部」
    // 而滚到底，把正在重试的目标定位冲掉。定位期间不参与自动滚底。
    if (pendingScrollRef.current) return;
    const forceScrollToBottom = forceScrollToBottomRef.current;
    // 只有末尾追加了新消息才跟随到底部；删除 / 编辑 / 重新生成等原地修改会让内容变矮，
    // 视口恰好落进「近底部」阈值时，旧逻辑会把用户从正在看的历史位置拽到底。
    if (forceScrollToBottom || (
      !scrollToBottomOnLoadRef.current
      && hasAppendedTailMessage(previousMessages, messages)
      && isMessageListNearBottom()
    )) {
      const raf = requestAnimationFrame(() => {
        scrollToBottom(forceScrollToBottom ? 'instant' as ScrollBehavior : 'smooth');
        forceScrollToBottomRef.current = false;
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [isMessageListNearBottom, messages, scrollToBottom]);

  useEffect(() => {
    const sentinel = topSentinelElement;
    if (!sentinel) return;
    const observer = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting && !scrollToBottomOnLoadRef.current) {
        void loadOlderMessagesRef.current();
      }
    }, { threshold: 0.1 });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [topSentinelElement]);

  return {
    highlightedId,
    activeScrollTargetId: activeScrollTarget?.id ?? null,
    messagesEndRef,
    topSentinelRef,
    scrollContainerRef,
    pendingScrollRef,
    scrollToBottomOnLoadRef,
    setHighlightedId,
    markSkipNextScroll,
    requestScrollToBottom,
    markTargetForScroll,
    markScrollToBottomOnLoad,
    isMessageListNearBottom,
    scrollToBottom,
  };
}

export type UseChatScrollControllerResult = ReturnType<typeof useChatScrollController>;

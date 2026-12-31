import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { chatRuntimeStore } from '../../lib/chat-runtime-store';
import type { ScrollIntent, WaitForScrollIdle } from './useMessagePaging';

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
  streamingTargetId: string | null;
  streamingInsertAfterUserId?: string | null;
  streamingConvId: string | null;
  quickReplyMessageId?: string | null;
  hasOlderMessages?: boolean;
  scrollSignal?: ScrollIntent | null;
  loadOlderMessages: (waitForScrollIdle?: WaitForScrollIdle) => void | Promise<void>;
};

type UsePrependScrollAnchorOptions<T extends IdentifiedMessage> = {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** 虚拟列表内部定位容器，用于感知列表上方按钮显示/消失引起的高度差。 */
  listContainerRef?: RefObject<HTMLDivElement | null>;
  /** 启用 virtualizer 自带 anchorTo:'end' 时提供偏移读写，用于补偿顶部按钮高度差。 */
  getVirtualScrollOffset?: () => number | null;
  syncVirtualScrollOffset?: (offset: number) => void;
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
// 略长于虚拟列表的 150 ms 滚动和触摸收尾窗口。
const IOS_SCROLL_IDLE_DELAY_MS = 160;

type ActiveScrollTarget = {
  id: string;
  /** 消息里要居中的图片；为空时居中整条消息 */
  imageId: string | null;
  requestId: number;
};

function isIOSScrollEnvironment(): boolean {
  return /iP(hone|od|ad)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 0);
}

function observeScrollIdle(scroller: HTMLDivElement) {
  const waiters = new Set<() => void>();
  let touching = false;
  let idleAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const release = () => {
    for (const finish of waiters) finish();
  };

  const schedule = () => {
    clearTimeout(timer);
    if (!touching && waiters.size > 0) {
      timer = setTimeout(release, Math.ceil(Math.max(0, idleAt - performance.now())));
    }
  };

  const onScroll = () => {
    idleAt = performance.now() + IOS_SCROLL_IDLE_DELAY_MS;
    schedule();
  };
  const onTouchStart = () => {
    touching = true;
    schedule();
  };
  const hasScrollerTouches = (event: TouchEvent) => Array.from(event.touches ?? []).some(
    touch => touch.target instanceof Node && scroller.contains(touch.target),
  );
  const onTouchEnd = (event: TouchEvent) => {
    touching = hasScrollerTouches(event);
    onScroll();
  };
  const onTouchCancel = (event: TouchEvent) => {
    // 当前虚拟列表库只监听 touchend。取消最后一个触点时也释放它的触摸状态。
    if (!hasScrollerTouches(event)) scroller.dispatchEvent(new Event('touchend'));
  };
  scroller.addEventListener('scroll', onScroll, { passive: true });
  scroller.addEventListener('touchstart', onTouchStart, { passive: true });
  scroller.addEventListener('touchend', onTouchEnd, { passive: true });
  scroller.addEventListener('touchcancel', onTouchCancel, { passive: true });

  const wait: WaitForScrollIdle = signal => {
    if (signal.aborted || (!touching && performance.now() >= idleAt)) return;
    return new Promise<void>(resolve => {
      const finish = () => {
        waiters.delete(finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      waiters.add(finish);
      signal.addEventListener('abort', finish, { once: true });
      schedule();
    });
  };
  const stop = () => {
    scroller.removeEventListener('scroll', onScroll);
    scroller.removeEventListener('touchstart', onTouchStart);
    scroller.removeEventListener('touchend', onTouchEnd);
    scroller.removeEventListener('touchcancel', onTouchCancel);
    clearTimeout(timer);
    release();
  };
  return { wait, stop };
}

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

/**
 * 虚拟行高度变化时是否应同步补偿 scrollTop：
 * - 首次测量（估算高度 -> 真实高度）：凡顶部在当前视口上方（start < scrollOffset）都必须补偿，
 *   保持视口内原有消息纹丝不动；
 * - 二次重测（如视口上方图片懒加载完成后改变宽高比）：凡整行完全在视口上方（end <= scrollOffset）
 *   无论滚动方向都应补偿，避免向上翻阅历史时被上方图片撑开往下推；跨过视口顶边的行不补偿，
 *   避免流式增长把视口往下拽。
 */
export function shouldAdjustVirtualItemScroll(
  itemStart: number,
  itemEnd: number,
  scrollOffset: number,
  isFirstMeasure: boolean,
): boolean {
  return isFirstMeasure ? itemStart < scrollOffset : itemEnd <= scrollOffset;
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
  listContainerRef,
  getVirtualScrollOffset,
  syncVirtualScrollOffset,
  items,
  totalSize,
  scopeKey,
}: UsePrependScrollAnchorOptions<T>): void {
  const virtualCallbacksRef = useRef({ getVirtualScrollOffset, syncVirtualScrollOffset });
  useLayoutEffect(() => {
    virtualCallbacksRef.current = { getVirtualScrollOffset, syncVirtualScrollOffset };
  });

  const lastScopeKeyRef = useRef<string | null | undefined>(scopeKey);
  const lastFirstIdRef = useRef<string | null>(null);
  const lastTotalSizeRef = useRef(0);
  const lastListTopRef = useRef<number | null>(null);
  const usesVirtualAnchor = Boolean(getVirtualScrollOffset && syncVirtualScrollOffset);

  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    const firstId = items[0]?.id ?? null;
    const nextListTop = listContainerRef?.current?.offsetTop ?? null;
    if (lastScopeKeyRef.current !== scopeKey) {
      lastScopeKeyRef.current = scopeKey;
      lastFirstIdRef.current = firstId;
      lastTotalSizeRef.current = totalSize;
      lastListTopRef.current = nextListTop;
      return;
    }
    if (!scroller) {
      lastFirstIdRef.current = firstId;
      lastTotalSizeRef.current = totalSize;
      lastListTopRef.current = nextListTop;
      return;
    }

    if (usesVirtualAnchor) {
      const { getVirtualScrollOffset: readOffset, syncVirtualScrollOffset: writeOffset } = virtualCallbacksRef.current;
      const previousFirstId = lastFirstIdRef.current;
      const didPrepend = Boolean(
        previousFirstId
        && firstId
        && previousFirstId !== firstId
        && items.some((item, idx) => idx > 0 && item.id === previousFirstId),
      );
      const prevListTop = lastListTopRef.current;
      const headerDelta = prevListTop !== null && nextListTop !== null && prevListTop !== nextListTop
        ? nextListTop - prevListTop
        : 0;

      if (headerDelta !== 0 && (didPrepend || scroller.scrollTop > 0)) {
        // 列表上方非虚拟区高度变化（如翻到最早一页时「加载更早消息」按钮消失）
        // 不在虚拟项测量范围内，同步补偿滚动容器与虚拟列表内部偏移。
        const target = Math.max(0, (readOffset?.() ?? scroller.scrollTop) + headerDelta);
        writeOffset?.(target);
      }
    } else {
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
    }

    lastFirstIdRef.current = firstId;
    lastTotalSizeRef.current = totalSize;
    lastListTopRef.current = nextListTop;
  }, [items, listContainerRef, scopeKey, scrollContainerRef, totalSize, usesVirtualAnchor]);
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
  streamingTargetId,
  streamingInsertAfterUserId = null,
  streamingConvId,
  quickReplyMessageId = null,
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
  const followRepliesRef = useRef<string | null>(null);
  // 新消息触发的滚底还在途中：此时离底部可能超过 near-bottom 阈值，但不是用户往上翻
  const settlingToBottomRef = useRef(false);
  const previousMessagesRef = useRef(messages);
  const previousMessagesConvIdRef = useRef(activeConvId);
  const loadOlderMessagesRef = useRef(loadOlderMessages);
  const waitForScrollIdleRef = useRef<WaitForScrollIdle | null>(null);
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

  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!topSentinelElement || !scroller || !isIOSScrollEnvironment()) return;
    const { wait, stop } = observeScrollIdle(scroller);
    waitForScrollIdleRef.current = wait;
    return () => {
      waitForScrollIdleRef.current = null;
      stop();
    };
  }, [topSentinelElement]);

  const loadOlderFromScroll = useCallback(() => {
    // 立即请求旧页。在 iOS 上等滚动稳定后再插入旧页，避免虚拟布局与真实滚位分离。
    void loadOlderMessagesRef.current(signal => waitForScrollIdleRef.current?.(signal));
  }, []);

  const isMessageListNearBottom = useCallback(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return true;
    return isScrollMetricsNearBottom(scroller);
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior) => {
    messagesEndRef.current?.scrollIntoView({ behavior });
  }, []);

  // 开始重生成前记录位置。换成短占位气泡之后再判断，会把正在翻历史的人误判为贴底。
  const watchRegeneratedReplies = useCallback((messageId: string) => {
    const atBottom = settlingToBottomRef.current || isMessageListNearBottom();
    followRepliesRef.current = !pendingScrollRef.current && atBottom ? messageId : null;
  }, [isMessageListNearBottom]);

  useEffect(() => {
    if (!quickReplyMessageId || followRepliesRef.current !== quickReplyMessageId) return;
    const frame = requestAnimationFrame(() => {
      if (followRepliesRef.current !== quickReplyMessageId || pendingScrollRef.current) return;
      followRepliesRef.current = null;
      scrollToBottom('instant');
    });
    return () => cancelAnimationFrame(frame);
  }, [quickReplyMessageId, scrollToBottom]);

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
    followRepliesRef.current = null;
    settlingToBottomRef.current = false;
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
    followRepliesRef.current = null;
    settlingToBottomRef.current = false;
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
    if (!activeScrollTarget) return;
    const { id, imageId, requestId } = activeScrollTarget;
    const scroller = scrollContainerRef.current;
    let raf = 0;
    let attempts = 0;
    let stableFrames = 0;
    let centeredTop: number | null = null;
    const isCurrentTarget = () => scrollTargetRequestIdRef.current === requestId && pendingScrollRef.current === id;

    const finishTarget = (keepHighlight: boolean, resumeInitialScroll = false) => {
      pendingScrollRef.current = null;
      // 只有目标始终未挂载并超时时，才恢复等待中的初始滚底。
      if (!resumeInitialScroll) scrollToBottomOnLoadRef.current = false;
      setActiveScrollTarget(current => current?.requestId === requestId ? null : current);
      if (!keepHighlight) {
        setHighlightedId(current => current === id ? null : current);
        return;
      }
      clearHighlightTimer();
      const timer = setTimeout(() => {
        if (scrollTargetRequestIdRef.current !== requestId) return;
        setHighlightedId(current => current === id ? null : current);
        if (highlightTimerRef.current === timer) highlightTimerRef.current = null;
      }, 2500);
      highlightTimerRef.current = timer;
    };

    const interrupt = () => {
      if (!isCurrentTarget()) return;
      cancelAnimationFrame(raf);
      finishTarget(document.getElementById(`msg-${id}`) !== null);
    };

    // 逐帧等虚拟列表挂载目标行，再居中至稳定。消息快照变化时延续同一次定位。
    const scrollToTargetWhenRendered = () => {
      if (!isCurrentTarget()) return;
      const el = document.getElementById(`msg-${id}`);
      if (el) {
        // 长回复的图片可能在视口外，优先居中图片本身。
        const anchor = (imageId && document.getElementById(`msg-${id}-img-${imageId}`)) || el;
        const moved = centeredTop === null || Math.abs(anchor.getBoundingClientRect().top - centeredTop) >= 1;
        stableFrames = moved ? 0 : stableFrames + 1;
        anchor.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'center' });
        centeredTop = anchor.getBoundingClientRect().top;
      } else {
        centeredTop = null;
      }
      if ((el && stableFrames >= TARGET_STABLE_FRAMES) || attempts >= PENDING_SCROLL_MAX_ATTEMPTS) {
        finishTarget(Boolean(el), !el);
        return;
      }
      attempts += 1;
      raf = requestAnimationFrame(scrollToTargetWhenRendered);
    };

    raf = requestAnimationFrame(scrollToTargetWhenRendered);
    scroller?.addEventListener('wheel', interrupt, { passive: true });
    scroller?.addEventListener('pointerdown', interrupt);
    scroller?.addEventListener('touchstart', interrupt, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      scroller?.removeEventListener('wheel', interrupt);
      scroller?.removeEventListener('pointerdown', interrupt);
      scroller?.removeEventListener('touchstart', interrupt);
    };
  }, [activeScrollTarget, clearHighlightTimer]);

  useEffect(() => {
    if (activeScrollTarget || !scrollToBottomOnLoadRef.current) return;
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
        if (cancelled || pendingScrollRef.current || !scrollToBottomOnLoadRef.current) return;
        end.scrollIntoView({ behavior: 'instant' as ScrollBehavior });
        finish();
      }, 300);
    };

    const tryScroll = () => {
      if (cancelled || pendingScrollRef.current || !scrollToBottomOnLoadRef.current) return;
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
  }, [activeScrollTarget, scrollSignal, visibleMessages]);

  useEffect(() => () => {
    scrollTargetRequestIdRef.current += 1;
    clearHighlightTimer();
  }, [clearHighlightTimer]);

  // 流式跟随：直接写 scrollTop 而非 scrollIntoView('smooth')。
  // 订阅流式气泡的提交信号并在 layout effect 中同步滚底，保证正文提交和滚动落在同一帧（不等下一次 RAF）。
  // 重新生成（streamingTargetId）或中段插入（streamingInsertAfterUserId）时气泡在对话中间，不得强制拽回底部。
  useLayoutEffect(() => {
    if (
      streamingTargetId
      || streamingInsertAfterUserId
      || !streamingConvId
      || streamingConvId !== activeConvId
    ) {
      return;
    }

    const convId = streamingConvId;
    // 记录上一次贴底时的滚位与内容高度：若 scrollTop 未变而 scrollHeight 增大，说明是正文长高把底部顶远了，
    // 而不是用户往上翻（否则单帧长高超过 near-bottom 阈值就会误判脱底、后续整段都不再跟随）。
    let lastPinned: { scrollTop: number; scrollHeight: number } | null = null;

    const followStreamingText = () => {
      const scroller = scrollContainerRef.current;
      if (
        !scroller
        || activeConvIdRef.current !== convId
        || !chatRuntimeStore.getStreamingText(convId)
        || pendingScrollRef.current
      ) {
        return;
      }
      if (!isMessageListNearBottom()) {
        const grewFromPinnedBottom = lastPinned !== null
          && scroller.scrollTop === lastPinned.scrollTop
          && scroller.scrollHeight > lastPinned.scrollHeight
          && isScrollMetricsNearBottom({ ...lastPinned, clientHeight: scroller.clientHeight });
        if (!grewFromPinnedBottom) return;
      }
      scroller.scrollTop = scroller.scrollHeight;
      lastPinned = { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight };
    };

    const recordScrollPosition = () => {
      const scroller = scrollContainerRef.current;
      if (scroller && isMessageListNearBottom()) {
        lastPinned = { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight };
      } else {
        lastPinned = null;
      }
    };

    followStreamingText();
    const scroller = scrollContainerRef.current;
    scroller?.addEventListener('scroll', recordScrollPosition, { passive: true });
    const unsubscribe = chatRuntimeStore.subscribeStreamingCommit(followStreamingText);
    return () => {
      scroller?.removeEventListener('scroll', recordScrollPosition);
      unsubscribe();
    };
  }, [
    activeConvId,
    isMessageListNearBottom,
    scrollContainerRef,
    streamingConvId,
    streamingInsertAfterUserId,
    streamingTargetId,
  ]);

  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || !activeConvId || typeof ResizeObserver === 'undefined') return;

    let previousHeight = scroller.clientHeight;
    let previousContentHeight = scroller.scrollHeight;
    let previousScrollTop = scroller.scrollTop;
    let resizeFollowFrame: number | null = null;
    let resizeTargetRequestId = 0;

    const stopResizeFollow = () => {
      if (resizeFollowFrame !== null) cancelAnimationFrame(resizeFollowFrame);
      resizeFollowFrame = null;
    };
    const canFollow = () => activeConvIdRef.current === activeConvId
      && !pendingScrollRef.current && !scrollToBottomOnLoadRef.current;
    const pinResizeBottom = () => {
      if (!canFollow() || scrollTargetRequestIdRef.current !== resizeTargetRequestId) return;
      if (scroller.clientHeight !== previousHeight) return;
      previousContentHeight = scroller.scrollHeight;
      scroller.scrollTop = previousContentHeight;
    };
    const onUserInteract = () => {
      followRepliesRef.current = null;
      stopResizeFollow();
      previousHeight = scroller.clientHeight;
      previousContentHeight = scroller.scrollHeight;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.shiftKey && event.key === ' ')) {
        onUserInteract();
      }
    };
    const onScroll = () => {
      const { clientHeight, scrollHeight, scrollTop } = scroller;
      // 滚底途中滚位只增不减；变小说明用户往上翻，到底则滚动已完成
      if (scrollTop < previousScrollTop || scrollTop >= scrollHeight - clientHeight - 2) settlingToBottomRef.current = false;
      previousScrollTop = scrollTop;
      if (clientHeight !== previousHeight) return;
      if (resizeFollowFrame !== null && scrollHeight === previousContentHeight
        && scrollTop < scrollHeight - clientHeight - 2) {
        stopResizeFollow();
      }
      // 虚拟列表会在滚动监听里同步重排，滚动事件可能先于 ResizeObserver 看到内容长高。
      // 滚位仍在原先的底部时保留旧高度，由 observer 识别这次长高并补滚。
      const grewAtBottom = scrollHeight > previousContentHeight
        && scrollTop >= previousContentHeight - clientHeight - 2;
      if (!grewAtBottom) previousContentHeight = scrollHeight;
    };

    const observer = new ResizeObserver(() => {
      const { clientHeight, scrollHeight, scrollTop } = scroller;
      // 窗口缩窄时气泡也可能变高，判断原先是否贴底要用上次布局的内容高度。
      const previousBottom = Math.max(0, previousContentHeight - previousHeight);
      const heightChanged = clientHeight !== previousHeight;
      const shouldPin = clientHeight > 0 && clientHeight < previousHeight
        && scrollTop >= previousBottom - 2 && canFollow();
      // 自动生图可能在建议显示后才撑高末条消息，只在原先贴底时跟随。
      const followReplies = quickReplyMessageId && scrollHeight > previousContentHeight
        && scrollTop >= previousBottom - 2 && canFollow();
      previousHeight = clientHeight;
      previousContentHeight = scrollHeight;

      if (heightChanged) {
        stopResizeFollow();
        if (!shouldPin) return;
        resizeTargetRequestId = scrollTargetRequestIdRef.current;
        pinResizeBottom();
        // 虚拟行会在下一帧重测，容器高度不再变化时也要补偿重排产生的距离。
        resizeFollowFrame = requestAnimationFrame(() => {
          resizeFollowFrame = requestAnimationFrame(() => {
            pinResizeBottom();
            resizeFollowFrame = null;
          });
        });
      } else if (resizeFollowFrame !== null) {
        pinResizeBottom();
      } else if (followReplies) {
        scroller.scrollTop = scrollHeight;
      }
    });
    observer.observe(scroller);
    for (const child of scroller.children) observer.observe(child);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('keydown', onKeyDown);
    scroller.addEventListener('wheel', onUserInteract, { passive: true });
    scroller.addEventListener('pointerdown', onUserInteract, { passive: true });
    scroller.addEventListener('touchstart', onUserInteract, { passive: true });
    return () => {
      stopResizeFollow();
      observer.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('keydown', onKeyDown);
      scroller.removeEventListener('wheel', onUserInteract);
      scroller.removeEventListener('pointerdown', onUserInteract);
      scroller.removeEventListener('touchstart', onUserInteract);
    };
  }, [activeConvId, topSentinelElement, quickReplyMessageId]);

  useEffect(() => {
    const previousMessages = previousMessagesRef.current;
    const previousConvId = previousMessagesConvIdRef.current;
    previousMessagesRef.current = messages;
    previousMessagesConvIdRef.current = activeConvId;
    if (previousConvId !== activeConvId) {
      return;
    }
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
      settlingToBottomRef.current = true;
      const raf = requestAnimationFrame(() => {
        forceScrollToBottomRef.current = false;
        if (!pendingScrollRef.current) {
          scrollToBottom(forceScrollToBottom ? 'instant' as ScrollBehavior : 'smooth');
        }
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [activeConvId, isMessageListNearBottom, messages, scrollToBottom]);

  // 目标落在顶端时哨兵可能持续可见，定位结束后重新观测才能收到当前可见状态。
  useEffect(() => {
    const sentinel = topSentinelElement;
    if (!sentinel) return;
    const observer = new IntersectionObserver(entries => {
      if (
        entries[0].isIntersecting
        && !scrollToBottomOnLoadRef.current
        && !pendingScrollRef.current
      ) {
        loadOlderFromScroll();
      }
    }, { root: scrollContainerRef.current, threshold: 0.1 });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [activeScrollTarget, loadOlderFromScroll, topSentinelElement]);

  return {
    highlightedId,
    activeScrollTargetId: activeScrollTarget?.id ?? null,
    messagesEndRef,
    topSentinelRef,
    scrollContainerRef,
    loadOlderFromScroll,
    pendingScrollRef,
    scrollToBottomOnLoadRef,
    setHighlightedId,
    markSkipNextScroll,
    watchRegeneratedReplies,
    requestScrollToBottom,
    markTargetForScroll,
    markScrollToBottomOnLoad,
    isMessageListNearBottom,
    scrollToBottom,
  };
}

export type UseChatScrollControllerResult = ReturnType<typeof useChatScrollController>;

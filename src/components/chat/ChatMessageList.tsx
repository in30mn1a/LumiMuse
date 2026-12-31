'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type MouseEvent, type Ref, type RefObject } from 'react';
import { useVirtualizer, type VirtualItem, type Virtualizer } from '@tanstack/react-virtual';
import type { Message, Character } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatDateLabel, getVersionInfo, isSameDay } from '@/lib/chat-view-utils';
import {
  shouldAdjustVirtualItemScroll,
  usePrependScrollAnchor,
  useScrollTargetVirtualizer,
} from '@/hooks/chat/useChatScrollController';
import { sanitizeGeneratedImages } from '@/lib/generated-image-assets';
import { warmImageBlobs } from '@/lib/image-blob-cache';
import type { TextHighlightRange } from '@/lib/text-highlight';
import { formatTemplate } from '@/lib/i18n';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';
import type { ReplySuggestionStatus } from '@/lib/reply-suggestions';
import type { ReplySuggestionFailureReason } from '@/lib/chat-runtime-store';
import { CheckIcon, GitBranchIcon, MemoryIcon, RefreshIcon, SendIcon } from '@/components/ui/icons';
import ContentState from '@/components/ui/ContentState';
import MessageBubble from './MessageBubble';
import StreamingMessageBubble from './StreamingMessageBubble';

interface VersionInfo {
  total: number;
  active: number;
}

/** 搜索跳转落点：目标消息正文里高亮后端确认命中的原文区间 */
export interface SearchHighlight {
  messageId: string;
  ranges: readonly TextHighlightRange[];
}

/** 当前链式对话的分支来源信息，用于在消息流中渲染内联分支点标记 */
export interface BranchPointInfo {
  parentId: string;
  parentTitle: string;
  parentExists: boolean;
  parentSeqEnd: number;
}

interface Props {
  activeConvId?: string | null;
  visibleMessages: Message[];
  quickReplies?: readonly string[];
  quickReplyStatus?: ReplySuggestionStatus;
  quickReplyFailureReason?: ReplySuggestionFailureReason | null;
  canRefreshQuickReplies?: boolean;
  onRefreshQuickReplies?: () => void;
  onInsertQuickReply?: (text: string) => void;
  onQuickReply: (text: string) => void;
  hiddenMessageId: string | null;
  streamingTargetId: string | null;
  streamingInsertAfterUserId: string | null;
  highlightedId: string | null;
  activeScrollTargetId: string | null;
  searchHighlight: SearchHighlight | null;
  isStreamingHere: boolean;
  webSearching?: boolean;
  hasOlderMessages: boolean;
  loadingOlderMessages: boolean;
  showTimestamps: boolean;
  renderMarkdown: boolean;
  loadingThread?: boolean;
  loadFailed?: boolean;
  character: Character;
  versionInfoByMessageId: Map<string, VersionInfo | undefined>;
  messagesEndRef: Ref<HTMLDivElement>;
  topSentinelRef: Ref<HTMLDivElement>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onLoadOlder: () => void;
  onEdit: (id: string, content: string, attachments?: Array<{ type: string; name: string; data?: string; url?: string; mimeType: string }>) => void | boolean | Promise<void | boolean>;
  onEditAndRegenerate?: (id: string, content: string, attachments?: Array<{ type: string; name: string; data?: string; url?: string; mimeType: string }>) => void | boolean | Promise<void | boolean>;
  onDelete: (id: string) => void;
  onBranchFromHere?: (id: string) => void;
  branchDisabled?: boolean;
  regenerateDisabled?: boolean;
  onRegenerate: (id: string) => void;
  onRegenerateFromHere: (id: string) => void;
  onFork?: (id: string) => void;
  isForking?: boolean;
  branchInfo?: BranchPointInfo | null;
  onJumpToConversation?: (id: string) => void;
  onSwitchVersion: (id: string, versionIndex: number) => void;
  onGenerateImage: (id: string, existingPrompt?: string, replaceImageId?: string) => void;
  generatingImageMessageIds: ReadonlySet<string>;
  generatingImageIdsByMessage?: ReadonlyMap<string, ReadonlySet<string>>;
  onDeleteImage: (messageId: string, imgId: string, versionId?: string) => void;
  onEditImagePrompt: (messageId: string, imgId: string, newPrompt: string) => void;
  onSetPrimaryImage: (messageId: string, imgId: string, versionId: string) => void;
  onDeleteWebSearch: (id: string, searchId: string | null) => void;
  /** 多选模式：每条消息变成一个可勾选的整体，气泡内的操作按钮不再响应 */
  selectMode?: boolean;
  selectedIds?: ReadonlySet<string>;
  /** extendRange：Shift+点击，从上次点选的消息连选到这一条 */
  onToggleSelect?: (id: string, extendRange: boolean) => void;
}

const EMPTY_SELECTION: ReadonlySet<string> = new Set();

/** 读屏用的消息摘要：多选时每条消息只暴露一个勾选框，名字需要能分辨是哪条 */
function selectionPreview(content: string): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  return flat.length > 40 ? `${flat.slice(0, 40)}…` : flat;
}

/** 绑定虚拟列表行高变化时的滚位补偿策略（TanStack Virtual 将该回调暴露为实例属性）。 */
function bindVirtualizerSizeAdjustment(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  listContainerRef: RefObject<HTMLDivElement | null>,
): void {
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const scrollOffset = (instance.scrollOffset ?? 0) + instance.scrollAdjustments;
    const isFirstMeasure = !instance.itemSizeCache.has(item.key);
    // 首次测量沿用虚拟锚点的坐标。重测时以内层列表为原点，判断整行是否已滚出视口。
    const viewportTop = isFirstMeasure ? scrollOffset : scrollOffset - (listContainerRef.current?.offsetTop ?? 0);
    return shouldAdjustVirtualItemScroll(item.start, item.end, viewportTop, isFirstMeasure);
  };
}

/** 补偿列表布局变化时，同时更新容器和虚拟列表的偏移。 */
function syncVirtualizerScrollOffset(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  scroller: HTMLDivElement | null,
  offset: number,
): void {
  if (scroller) scroller.scrollTop = offset;
  virtualizer.scrollOffset = offset;
}

type CommittedChatLayout = {
  items: readonly Message[];
  rows: readonly VirtualItem[];
  listTop: number;
  scrollTop: number;
  viewportHeight: number;
};

type DeletionAnchor = { index: number; visualTop: number | null };

/** 当前视口顶端的消息被删除时，优先接续原来在它下方的保留消息。 */
function findDeletionAnchor(
  previous: CommittedChatLayout,
  items: readonly Message[],
  visibleMessages: readonly Message[],
): DeletionAnchor | null {
  if (
    items.length === 0
    || items.length >= previous.items.length
    || items[0].conversation_id !== previous.items[0]?.conversation_id
  ) return null;

  const viewportTop = previous.scrollTop - previous.listTop;
  const viewportBottom = viewportTop + previous.viewportHeight;
  const removedRow = previous.rows.find(row => row.end > viewportTop);
  if (!removedRow || removedRow.start >= viewportBottom) return null;

  const removedId = previous.items[removedRow.index]?.id;
  // visibleMessages 包含重新生成时暂时隐藏的占位行，只有实际删除才恢复阅读位置。
  if (!removedId || visibleMessages.some(message => message.id === removedId)) return null;

  const nextIndexes = new Map(items.map((message, index) => [message.id, index]));
  const successor = previous.items.findIndex((message, index) => index > removedRow.index && nextIndexes.has(message.id));
  const replacement = successor >= 0
    ? successor
    : previous.items.findLastIndex((message, index) => index < removedRow.index && nextIndexes.has(message.id));
  if (replacement < 0) return null;

  const row = previous.rows.find(item => item.index === replacement);
  const wasVisible = row && row.end > viewportTop && row.start < viewportBottom;
  return {
    index: nextIndexes.get(previous.items[replacement].id)!,
    visualTop: wasVisible ? row.start - viewportTop : null,
  };
}

function restoreDeletionAnchor(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  scroller: HTMLDivElement,
  listTop: number,
  anchor: DeletionAnchor,
): void {
  // 读入本次布局中同步修改的行高，再按滚动容器可达范围定位。
  virtualizer.getTotalSize();
  const row = virtualizer.measurementsCache[anchor.index];
  if (!row) return;
  // 旧视口之外的保留行按虚拟坐标对齐，避免首次测量把其自身误当作视口上方的行补偿。
  const target = anchor.visualTop === null ? row.start : row.start + listTop - anchor.visualTop;
  const offset = Math.max(0, Math.min(target, scroller.scrollHeight - scroller.clientHeight));
  if (offset === scroller.scrollTop && offset === virtualizer.scrollOffset) return;
  syncVirtualizerScrollOffset(virtualizer, scroller, offset);
  // DOM 滚位和虚拟偏移已同步，随后派发的 scroll 事件可能被虚拟器识别为无移动。
  virtualizer.options.onChange?.(virtualizer, false);
}

/**
 * 滚动消息列表（基于 @tanstack/react-virtual 的窗口化渲染）。
 *
 * 虚拟化结构：
 *   <div ref={scrollContainerRef} class="overflow-y-auto"> ← 滚动容器（virtualizer 的 scroll element）
 *     <div ref={topSentinelRef} />                     ← 顶部哨兵
 *     [加载更早消息按钮]
 *     <div style={{ height: totalSize, position: 'relative' }}>  ← virtualizer inner
 *       绝对定位的虚拟 row
 *     </div>
 *     [流式占位气泡]
 *     <div ref={endRef} />                             ← 底部锚点
 *   </div>
 *
 * 动态高度：每个 row 用 measureElement（基于 ResizeObserver）自动测量，
 * 流式生成时最后一条 bubble 高度持续变化也能被自动捕获。
 */
function ChatMessageList(
  {
    activeConvId = null,
    visibleMessages,
    quickReplies,
    quickReplyStatus = 'idle',
    quickReplyFailureReason = null,
    canRefreshQuickReplies = false,
    onRefreshQuickReplies,
    onInsertQuickReply,
    onQuickReply,
    hiddenMessageId,
    streamingTargetId,
    streamingInsertAfterUserId,
    highlightedId,
    activeScrollTargetId,
    searchHighlight,
    isStreamingHere,
    webSearching = false,
    hasOlderMessages,
    loadingOlderMessages,
    showTimestamps,
    renderMarkdown,
    loadingThread = false,
    loadFailed = false,
    character,
    versionInfoByMessageId,
    messagesEndRef,
    topSentinelRef,
    scrollContainerRef,
    onLoadOlder,
    onEdit,
    onEditAndRegenerate,
    onDelete,
    onBranchFromHere,
    branchDisabled = false,
    regenerateDisabled = false,
    onRegenerate,
    onRegenerateFromHere,
    onFork,
    isForking = false,
    branchInfo = null,
    onJumpToConversation,
    onSwitchVersion,
    onGenerateImage,
    generatingImageMessageIds,
    generatingImageIdsByMessage,
    onDeleteImage,
    onEditImagePrompt,
    onSetPrimaryImage,
    onDeleteWebSearch,
    selectMode = false,
    selectedIds = EMPTY_SELECTION,
    onToggleSelect,
  }: Props,
) {
  const { t } = useTranslation();

  const filtered = useMemo(
    () => visibleMessages.filter(m => m.id !== hiddenMessageId || m.id === streamingTargetId),
    [visibleMessages, hiddenMessageId, streamingTargetId],
  );

  // 切对话 / 消息集合变化时预热图片（blob 内存缓存；probe 顺带记宽高比）。
  // - 只取最近 30 条：预热范围贴近落点视口，避免长会话灌爆 LRU（纯 UI 预热，不涉聊天语义）
  // - data:/blob: 已在内存，跳过（也避免把 MB 级 base64 拼进 memo key）
  // - memo key 为 URL 拼接：流式期间 filtered 每 chunk 换引用，但 URL 集不变则不重跑，
  //   同时配合 blob 层的失败负缓存，避免对 404 图反复发请求
  const warmImageUrlsKey = useMemo(() => {
    const urls: string[] = [];
    for (const message of filtered.slice(-30)) {
      const meta = (message.metadata || {}) as Record<string, unknown>;
      if (message.role === 'assistant') {
        for (const img of sanitizeGeneratedImages(meta.generatedImages)) {
          if (img.url && !img.url.startsWith('data:') && !img.url.startsWith('blob:')) urls.push(img.url);
        }
      } else if (message.role === 'user') {
        const atts = meta.attachments as Array<{ type?: string; url?: string; data?: string }> | undefined;
        if (atts) {
          for (const att of atts) {
            if (att?.type !== 'image') continue;
            const src = att.url || att.data;
            if (src && !src.startsWith('data:') && !src.startsWith('blob:')) urls.push(src);
          }
        }
      }
    }
    return urls.join('\n');
  }, [filtered]);

  useEffect(() => {
    if (warmImageUrlsKey) warmImageBlobs(warmImageUrlsKey.split('\n'));
  }, [warmImageUrlsKey]);

  const innerContainerRef = useRef<HTMLDivElement | null>(null);
  const previousLayoutRef = useRef<CommittedChatLayout | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual intentionally returns imperative helpers used only inside this list.
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 120,
    // 按会话维度隔离 item key，避免链式对话切换共享父消息 id 时误触发 anchorTo:'end'
    getItemKey: index => {
      const message = filtered[index];
      return message ? `${message.conversation_id}:${message.id}` : index;
    },
    overscan: 8,
    // 头部插入更早消息时在 render 阶段先将 scrollOffset 对齐到原锚点消息，
    // 避免先挂载顶部新消息并同步测量导致原消息被下推数千像素、或被陈旧 offset 覆盖回顶部。
    // 禁用库内 wasAtEnd 贴底（流式跟随由 useChatScrollController 独立接管）。
    anchorTo: 'end',
    scrollEndThreshold: -1,
    // 流式生成最后一条消息时，让对应 row 总是被测量；其它 row 默认走 measureElement。
    measureElement:
      typeof window !== 'undefined' && typeof ResizeObserver !== 'undefined'
        ? element => element.getBoundingClientRect().height
        : undefined,
  });

  useLayoutEffect(() => {
    bindVirtualizerSizeAdjustment(virtualizer, innerContainerRef);
  }, [virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  const listScopeKey = filtered[0]?.conversation_id ?? null;

  usePrependScrollAnchor({
    scrollContainerRef,
    listContainerRef: innerContainerRef,
    getVirtualScrollOffset: () => virtualizer.scrollOffset,
    syncVirtualScrollOffset: (offset) => {
      syncVirtualizerScrollOffset(virtualizer, scrollContainerRef.current, offset);
    },
    items: filtered,
    totalSize,
    scopeKey: listScopeKey,
  });

  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const trackScroll = () => {
      if (previousLayoutRef.current) previousLayoutRef.current.scrollTop = scroller.scrollTop;
    };
    // 虚拟器可能在滚动监听器里同步渲染，先记录这次滚动的实际偏移。
    scroller.addEventListener('scroll', trackScroll, { capture: true, passive: true });
    return () => scroller.removeEventListener('scroll', trackScroll, true);
  }, [scrollContainerRef]);

  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    const list = innerContainerRef.current;
    const previous = previousLayoutRef.current;
    if (!scroller || !list) {
      previousLayoutRef.current = null;
      return;
    }

    const listTop = list.offsetTop;
    if (previous && !activeScrollTargetId) {
      const anchor = findDeletionAnchor(previous, filtered, visibleMessages);
      if (anchor) restoreDeletionAnchor(virtualizer, scroller, listTop, anchor);
    }
    previousLayoutRef.current = {
      items: filtered,
      rows: virtualItems,
      listTop,
      scrollTop: scroller.scrollTop,
      viewportHeight: scroller.clientHeight,
    };
  }, [activeScrollTargetId, filtered, scrollContainerRef, virtualItems, virtualizer, visibleMessages]);

  // 当父组件设定 activeScrollTargetId（例如搜索跳转）但目标 row 还没渲染时，主动滚到对应 index，
  // 让 virtualizer 把它挂上 DOM。父组件随后 document.getElementById('msg-${id}').scrollIntoView()
  // 才能拿到真实节点完成最终居中。视觉 highlightedId 独立存续，不再驱动定位。
  useScrollTargetVirtualizer({
    targetMessageId: activeScrollTargetId,
    items: filtered,
    scrollToIndex: (idx, options) => virtualizer.scrollToIndex(idx, options),
    isTargetSettled: id => {
      if (typeof document === 'undefined') return false;
      const element = document.getElementById(`msg-${id}`);
      const scroller = scrollContainerRef.current;
      if (!element || !scroller) return false;
      // 行会先被渲染在视口外，必须等它真的进入容器可视区域才算落点完成
      const row = element.getBoundingClientRect();
      const view = scroller.getBoundingClientRect();
      return row.bottom > view.top && row.top < view.bottom;
    },
    syncScrollOffset: () => {
      const scroller = scrollContainerRef.current;
      if (!scroller) return;
      // TanStack Virtual 会在 scroll 监听器中触发 React flushSync；若在当前 effect 调用栈里
      // 同步派发事件，React 会报告 lifecycle 内嵌 flushSync。延后到微任务仍早于下一帧重试。
      queueMicrotask(() => {
        if (scroller.isConnected) scroller.dispatchEvent(new Event('scroll'));
      });
    },
    // 以当前位置为新目标，替换掉还在追踪整行居中的那次 scrollToIndex
    releaseScroll: () => {
      const scroller = scrollContainerRef.current;
      if (scroller) virtualizer.scrollToOffset(scroller.scrollTop);
    },
  });

  // 流式生成时最后一条 bubble 高度会持续变化。ResizeObserver 已经能捕获绝大多数变化，
  // 但纯文本追加偶尔会在同一帧内多次变化，直接订阅文本通道按帧触发 re-measure，
  // 让虚拟列表 totalSize / 后续 row 偏移及时跟上，同时不触发 ChatView / ChatMessageList 重渲染。
  useEffect(() => {
    const activeRowId = streamingTargetId ?? streamingInsertAfterUserId;
    if (!isStreamingHere || !activeRowId || !activeConvId) return;

    const measureActiveRow = () => {
      const idx = filtered.findIndex(m => m.id === activeRowId);
      if (idx === -1) return;
      // virtualItems 已渲染时才会有真实 DOM；不在窗口内则无需测量
      if (!virtualizer.getVirtualItems().some(v => v.index === idx)) return;
      const el = document.querySelector(`[data-virtual-index="${idx}"]`) as HTMLElement | null;
      if (el) virtualizer.measureElement(el);
    };

    let measureRafId: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame !== 'function') {
        measureActiveRow();
        return;
      }
      if (measureRafId !== null) return;
      measureRafId = requestAnimationFrame(() => {
        measureRafId = null;
        measureActiveRow();
      });
    };

    measureActiveRow();
    const unsubscribe = chatRuntimeStore.subscribeStreamingText(activeConvId, scheduleMeasure);
    return () => {
      unsubscribe();
      if (measureRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(measureRafId);
      }
    };
  }, [activeConvId, streamingTargetId, streamingInsertAfterUserId, isStreamingHere, filtered, virtualizer]);

  // 暴露给 React 的 row ref —— 同时收集与解绑 virtualizer 测量需要的 element。
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      virtualizer.measureElement(node);
    },
    [virtualizer],
  );

  const isEmpty = visibleMessages.length === 0 && !isStreamingHere;
  const streamingBubble = isStreamingHere ? (
    <StreamingMessageBubble
      activeConvId={activeConvId}
      characterName={character.name}
      avatarUrl={character.avatar_url}
      renderMarkdown={renderMarkdown}
      isStreamingHere={isStreamingHere}
      webSearching={webSearching}
    />
  ) : null;

  // 计算内联分支点标记的落点：
  // 1) 优先紧跟在 seq === parentSeqEnd 的消息之后；
  // 2) 若该条消息在父对话已被删除但仍有更早继承消息，则跟在最后一条 seq <= parentSeqEnd 的消息之后；
  // 3) 若继承历史为空（parentSeqEnd === 0 或在全部加载完毕后没有任何 seq <= parentSeqEnd 的消息），渲染在消息流顶部。
  const branchMarkerPlacement = useMemo(() => {
    if (!branchInfo) return { atTop: false, afterMessageId: null as string | null };
    if (branchInfo.parentSeqEnd <= 0) {
      return { atTop: !hasOlderMessages, afterMessageId: null as string | null };
    }
    let lastInheritedId: string | null = null;
    for (const msg of filtered) {
      if (typeof msg.seq !== 'number') continue;
      if (msg.seq === branchInfo.parentSeqEnd) {
        return { atTop: false, afterMessageId: msg.id };
      }
      if (msg.seq < branchInfo.parentSeqEnd) {
        lastInheritedId = msg.id;
      }
    }
    if (lastInheritedId) {
      return { atTop: false, afterMessageId: lastInheritedId };
    }
    return { atTop: !hasOlderMessages, afterMessageId: null as string | null };
  }, [branchInfo, filtered, hasOlderMessages]);

  const renderBranchMarker = () => {
    if (!branchInfo) return null;
    return (
      <div
        role="separator"
        data-branch-marker="true"
        className="my-4 flex items-center gap-3"
      >
        <div className="h-px flex-1 bg-accent/25" />
        <div className="flex max-w-[85%] items-center gap-2 rounded-full border border-accent/25 bg-accent/8 px-3 py-1 text-xs text-accent-dark">
          <GitBranchIcon className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            {formatTemplate(t('chat.branchFromParent'), { title: branchInfo.parentTitle })}
          </span>
          {branchInfo.parentExists && onJumpToConversation && (
            <button
              type="button"
              onClick={() => onJumpToConversation(branchInfo.parentId)}
              className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 font-medium text-accent-dark transition-colors hover:bg-accent/25"
            >
              {t('chat.jumpToParent')}
            </button>
          )}
        </div>
        <div className="h-px flex-1 bg-accent/25" />
      </div>
    );
  };

  return (
    <div
      ref={scrollContainerRef}
      // overflow-anchor:none：禁用浏览器原生滚动锚定。虚拟列表流式期间行高持续变化，
      // 原生锚定会把视口钉在上一条稳定气泡上，与跟随滚底互相拉扯（移动端表现为回跳）。
      // lg+ 用内边距把消息列限宽 50rem 居中，不改虚拟列表的 DOM 结构。
      // 手机底部不加内边距：最后一条消息自带 mb-4，与输入框的间距和消息之间一致。
      className="[overflow-anchor:none] relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-4 md:px-5 md:py-5 lg:px-[max(1.5rem,calc((100%-50rem)/2))]"
    >
      {isEmpty && loadingThread && (
        <ContentState mode="loading" title={t('common.loading')} className="py-6" />
      )}

      {isEmpty && !loadingThread && !loadFailed && (
        <div className="flex h-full min-h-[18rem] items-center justify-center">
          <ContentState mode="empty" title={t('chat.emptyConversation')} description={t('chat.emptyConversationBody')} icon={<MemoryIcon className="h-6 w-6" />} className="max-w-md" />
        </div>
      )}

      {/* 顶部哨兵：进入视口时触发加载更多。必须是滚动容器的直接子节点，
          IntersectionObserver 才能根据视口正确判断顶部到达。 */}
      <div ref={topSentinelRef} className="h-px" />

      {hasOlderMessages && (
        <div className="mb-4 flex items-center justify-center">
          <button
            onClick={onLoadOlder}
            disabled={loadingOlderMessages}
            className="chip min-h-11 cursor-pointer text-xs hover:border-accent/30 hover:bg-accent/8 hover:text-accent-dark"
          >
            {loadingOlderMessages ? t('chat.loadingOlder') : t('chat.loadOlder')}
          </button>
        </div>
      )}

      {branchMarkerPlacement.atTop && renderBranchMarker()}

      {/* virtualizer inner：高度为所有 row 之和，row 用绝对定位摆放。
          只有 visibleMessages 非空才渲染，避免空容器抢占空间。 */}
      {filtered.length > 0 && (
        <div
          ref={innerContainerRef}
          style={{
            height: totalSize,
            width: '100%',
            position: 'relative',
          }}
        >
          {virtualItems.map(virtualItem => {
            const message = filtered[virtualItem.index];
            if (!message) return null;
            const prevMessage = virtualItem.index > 0 ? filtered[virtualItem.index - 1] : null;
            const isFirstVisible = virtualItem.index === 0;
            const showDateDivider = isFirstVisible
              ? !hasOlderMessages
              : !isSameDay(prevMessage!.created_at, message.created_at);
            const isStreamingTarget = isStreamingHere && streamingTargetId === message.id;
            return (
              <div
                key={virtualItem.key}
                ref={setRowRef}
                data-index={virtualItem.index}
                data-virtual-index={virtualItem.index}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualItem.start}px)`,
                }}
              >
                <div
                  id={`msg-${message.id}`}
                  className={`mb-4 rounded-2xl transition-all duration-500 ${highlightedId === message.id ? 'ring-2 ring-accent/40 ring-offset-2 bg-accent/5' : ''}`}
                >
                  {showDateDivider && (
                    <div className="mb-4 flex items-center gap-3">
                      <div className="h-px flex-1 bg-border-light" />
                      <span className="text-xs text-text-muted">{formatDateLabel(message.created_at)}</span>
                      <div className="h-px flex-1 bg-border-light" />
                    </div>
                  )}
                  {isStreamingTarget ? streamingBubble : (() => {
                    const bubble = (
                      <MessageBubble
                        message={message}
                        characterName={character.name}
                        avatarUrl={character.avatar_url}
                        showTimestamps={showTimestamps}
                        renderMarkdown={renderMarkdown}
                        versionInfo={versionInfoByMessageId.get(message.id) ?? getVersionInfo(message)}
                        highlightRanges={searchHighlight?.messageId === message.id ? searchHighlight.ranges : null}
                        onEdit={onEdit}
                        onEditAndRegenerate={onEditAndRegenerate}
                        onDelete={onDelete}
                        onBranchFromHere={onBranchFromHere}
                        branchDisabled={branchDisabled}
                        regenerateDisabled={regenerateDisabled}
                        onRegenerate={onRegenerate}
                        onRegenerateFromHere={onRegenerateFromHere}
                        onFork={onFork}
                        isForking={isForking}
                        onSwitchVersion={onSwitchVersion}
                        onGenerateImage={onGenerateImage}
                        isGeneratingImage={generatingImageMessageIds.has(message.id)}
                        generatingImageIds={generatingImageIdsByMessage?.get(message.id)}
                        onDeleteImage={onDeleteImage}
                        onEditImagePrompt={onEditImagePrompt}
                        onSetPrimaryImage={onSetPrimaryImage}
                        onDeleteWebSearch={onDeleteWebSearch}
                        selectionMode={selectMode}
                      />
                    );
                    if (!selectMode) return bubble;
                    const selected = selectedIds.has(message.id);
                    const roleLabel = message.role === 'user' ? t('message.you') : character.name;
                    return (
                      <div className={`relative flex items-start gap-2.5 rounded-2xl p-1.5 transition-colors md:gap-3 md:p-2 ${selected ? 'bg-accent/10' : ''}`}>
                        <span
                          aria-hidden="true"
                          className={`mt-2 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors ${selected ? 'border-accent-solid bg-accent-solid text-white' : 'border-text-muted/60 bg-surface'}`}
                        >
                          {selected && <CheckIcon className="h-3 w-3" />}
                        </span>
                        {/* inert：多选时气泡内的按钮、链接、图片既点不到也不进 Tab 序列，整行只有一个勾选框 */}
                        <div inert className="min-w-0 flex-1">{bubble}</div>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={selected}
                          aria-label={formatTemplate(t('message.selectMessageLabel'), {
                            name: roleLabel,
                            preview: selectionPreview(message.content),
                          })}
                          onClick={(event: MouseEvent<HTMLButtonElement>) => onToggleSelect?.(message.id, event.shiftKey)}
                          className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                        />
                      </div>
                    );
                  })()}
                  {isStreamingHere
                    && !streamingTargetId
                    && streamingInsertAfterUserId === message.id
                    && streamingBubble}
                  {branchMarkerPlacement.afterMessageId === message.id && renderBranchMarker()}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 正在生成时显示占位气泡（仅当没有对应已存在的目标消息时；否则气泡由列表内的 streamingTarget 行渲染） */}
      {isStreamingHere && !streamingTargetId && !streamingInsertAfterUserId && streamingBubble}

      {!selectMode && !isStreamingHere && (
        (quickReplies && quickReplies.length > 0)
        || (canRefreshQuickReplies && Boolean(onRefreshQuickReplies) && (quickReplyStatus === 'loading' || quickReplyStatus === 'error'))
        || (canRefreshQuickReplies && Boolean(onRefreshQuickReplies))
      ) && (() => {
        const hasQuickReplies = Boolean(quickReplies && quickReplies.length > 0);
        const failureHint = quickReplyFailureReason === 'missing_marker'
          ? t('chat.suggestionsMissingMarker')
          : quickReplyFailureReason === 'filtered'
            ? t('chat.suggestionsFiltered')
            : quickReplyFailureReason === 'invalid_format'
              ? t('chat.suggestionsInvalidFormat')
              : t('chat.suggestionsFailed');
        return (
          <div className="mb-4 flex flex-col items-end gap-2">
            {hasQuickReplies && quickReplies && (
              <div role="group" aria-label={t('chat.quickReplies')} className="flex max-w-full flex-col items-end gap-2">
                {[...quickReplies].sort((a, b) => Array.from(a).length - Array.from(b).length).map(text => (
                  <div
                    key={text}
                    className="inline-flex max-w-full items-stretch overflow-hidden rounded-2xl border border-accent/25 bg-accent/5 text-accent-dark transition-colors hover:border-accent/50"
                  >
                    <button
                      type="button"
                      title={t('chat.insertSuggestion')}
                      onClick={() => (onInsertQuickReply ? onInsertQuickReply(text) : onQuickReply(text))}
                      className="flex min-h-[40px] min-w-0 items-center px-3.5 py-2 text-left text-sm leading-snug transition-colors hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
                    >
                      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
                    </button>
                    <button
                      type="button"
                      title={t('chat.sendSuggestion')}
                      aria-label={formatTemplate(t('chat.sendSuggestionItem'), { text })}
                      onClick={() => onQuickReply(text)}
                      className="flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center border-l border-accent/20 px-2 text-accent-dark/75 transition-colors hover:bg-accent/15 hover:text-accent-dark focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
                    >
                      <SendIcon className="h-3.5 w-3.5 shrink-0" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {(quickReplyStatus === 'loading' || quickReplyStatus === 'error' || (canRefreshQuickReplies && onRefreshQuickReplies)) && (
              <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-text-muted">
                {quickReplyStatus === 'error' && (
                  <span role="status" className="text-text-muted">
                    {failureHint}
                  </span>
                )}
                {quickReplyStatus === 'loading' && (
                  <span role="status" className="inline-flex items-center gap-1.5 text-text-muted">
                    <RefreshIcon className="h-3.5 w-3.5 animate-spin" />
                    <span>{t('chat.refreshingSuggestions')}</span>
                  </span>
                )}
                {canRefreshQuickReplies && onRefreshQuickReplies && quickReplyStatus !== 'loading' && (
                  <button
                    type="button"
                    onClick={onRefreshQuickReplies}
                    aria-label={t('chat.refreshSuggestions')}
                    className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center gap-1.5 rounded-full border border-border-light bg-surface/80 px-3 text-xs text-text-secondary transition-colors hover:border-accent/40 hover:bg-accent/5 hover:text-accent-dark focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    <RefreshIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('chat.refreshSuggestions')}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* 底部锚点：由 useChatScrollController 控制滚动到底部。 */}
      <div ref={messagesEndRef} />
    </div>
  );
}

export default ChatMessageList;

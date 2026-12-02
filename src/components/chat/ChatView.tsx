'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { BehaviorPill, Character, Message, ReasoningEffort, Settings } from '@/types';
import {
  planModelReasoningSwitch,
  rememberReasoningEffortForModel,
  resolveReasoningEffortForModel,
  sanitizeReasoningEffortByModel,
} from '@/lib/reasoning-effort';
import { sanitizePinnedModels, togglePinnedModel } from '@/lib/pinned-models';
import MessageBubble from './MessageBubble';
import ChatInput from './ChatInput';
import ChatHeader from './ChatHeader';
import ChatToolbar from './ChatToolbar';
import ChatMessageList, { type SearchHighlight } from './ChatMessageList';
import ChatModals from './ChatModals';
import MessageSelectionBar from './MessageSelectionBar';
import type { DuplicateMode } from './DuplicateConvModal';
import type { TokenBreakdownItem, RealUsage, MemoryInjectionInfo, WorksCatalogInjectionInfo } from './TokenBreakdownModal';
import { ConversationDrawer } from './ConversationListPanels';
import { useTranslation } from '@/lib/i18n-context';
import { useConversationLoader } from '@/hooks/chat/useConversationLoader';
import { useChatStreaming } from '@/hooks/chat/useChatStreaming';
import { useMessagePaging } from '@/hooks/chat/useMessagePaging';
import { useChatScrollController, type UseChatScrollControllerResult } from '@/hooks/chat/useChatScrollController';
import { useMemoryTaskPolling } from '@/hooks/chat/useMemoryTaskPolling';
import { useChatImageGeneration } from '@/hooks/chat/useChatImageGeneration';
import { useChatMessageActions } from '@/hooks/chat/useChatMessageActions';
import { useWebSearchToggle } from '@/hooks/chat/useWebSearchToggle';
import { armPill, behaviorPillKey, moveArmedPill, useBehaviorPill } from '@/hooks/chat/useBehaviorPill';
import { parseConversation, useNewChat } from '@/hooks/chat/useNewChat';
import { canBeginChatSend } from '@/hooks/chat/chat-send-guard';
import { formatTemplate } from '@/lib/i18n';
import { estimateClientTokens } from '@/lib/token-counter-client';
import { countSummaryContextTokens } from '@/lib/summary-context-tokens';
import type { TextHighlightRange } from '@/lib/text-highlight';
import { getVersionInfo } from '@/lib/chat-view-utils';
import {
  pruneSelectedIds,
  selectableMessageIds,
  toggleMessageSelection,
  type MessageSelection,
} from '@/lib/message-selection';
import { stripInlinePrompt } from '@/lib/inline-image-prompt';
import { readRenderMarkdownCache, writeRenderMarkdownCache } from '@/lib/message-markdown';
import { expectOkResponse, getErrorMessage, HttpResponseError, parseJsonResponse } from '@/lib/http';
import { fetchCharacterMemoryList } from '@/lib/memory-list-client';
import { fetchExtractionStatus } from '@/lib/chat-stream-client';
import {
  clearCachedMessages,
  readCachedMessages,
  uniqueMessagesById,
} from '@/lib/chat-message-cache';
import {
  patchCharacterConversation,
  prependCharacterConversation,
  removeCharacterConversation,
  updateCharacterMemories,
} from '@/lib/character-context-cache';
import { loadCharacterImageList } from '@/lib/character-image-list-cache';
import { forgetImageBlobs } from '@/lib/image-blob-cache';
import { MenuIcon } from '@/components/ui/icons';
import type { SidebarChat } from '@/components/sidebar/CharacterList';
import { useToast } from '@/components/ui/Toast';
import ErrorBoundary from '@/components/ui/ErrorBoundary';
import ConfirmModal from '@/components/ui/ConfirmModal';

const PAGE_SIZE = 60; // 每次从后端加载的消息数

const ResetExtractionModal = dynamic(() => import('./ResetExtractionModal'));
const ImageManagerModal = dynamic(() => import('./ImageManagerModal'));
const TokenBreakdownModal = dynamic(() => import('./TokenBreakdownModal'));
const CharacterMemoriesModal = dynamic(() => import('./CharacterMemoriesModal'));
const BehaviorPillModal = dynamic(() => import('./BehaviorPillModal'));
const prefetchImageManagerModal = () => import('./ImageManagerModal');

interface Props {
  character: Character | null;
  conversationId: string | null;
  targetMessageId?: string | null;
  /** 目标消息里要居中的那张图；不传则居中整条消息 */
  targetImageId?: string | null;
  /** 区分同一消息的多次搜索跳转 */
  targetRequestId?: number | null;
  /** 搜索结果快照给出的精确原文命中区间 */
  searchHighlightRanges?: readonly TextHighlightRange[];
  onSearchTargetConsumed?: (requestId: number) => void;
  onOpenSidebar?: () => void;
  onOpenSearch?: () => void;
  /** 从图片管理跳到图片所在的消息（可能属于同角色的另一段对话） */
  onJumpToImage?: (conversationId: string, messageId: string, imageId: string) => void;
  /** 把当前角色的对话列表与操作交给侧栏展示；没有角色时回传 null。必须是稳定引用。 */
  onSidebarChatChange?: (chat: SidebarChat | null) => void;
}

export default function ChatView({
  character,
  conversationId,
  targetMessageId,
  targetImageId,
  targetRequestId,
  searchHighlightRanges,
  onSearchTargetConsumed,
  onOpenSidebar,
  onOpenSearch,
  onJumpToImage,
  onSidebarChatChange,
}: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [renderMarkdown, setRenderMarkdown] = useState(readRenderMarkdownCache);
  const [currentModel, setCurrentModel] = useState('');
  // 思考强度：'default' 时请求体不发送 reasoning_effort 字段
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('default');
  const [reasoningEffortByModel, setReasoningEffortByModel] = useState<Record<string, ReasoningEffort>>({});
  const [pinnedModels, setPinnedModels] = useState<string[]>([]);
  // 记忆包 token 预算（后端 trimByTokenBudget 的裁剪上限）与记忆注入开关，用于前端估算实际注入量
  const [memoryPackageBudget, setMemoryPackageBudget] = useState(12000);
  const [memoryInjectEnabled, setMemoryInjectEnabled] = useState(true);
  // limit_inject=false（关闭增强记忆）时全量注入 active 记忆，不受 budget 裁剪
  const [limitInject, setLimitInject] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  // 待确认删除的消息 id：点删除按钮只打开确认框，确认后才真正删除，防止误触
  const [pendingDeleteMessageId, setPendingDeleteMessageId] = useState<string | null>(null);
  const [deletingMessage, setDeletingMessage] = useState(false);
  // 待确认删除联网资料的回复 id：资料删了找不回，同样先确认
  const [pendingWebSearchDeleteId, setPendingWebSearchDeleteId] = useState<string | null>(null);
  const [deletingWebSearch, setDeletingWebSearch] = useState(false);
  // 多选删除：选择集合绑定发起时的对话，切换对话后自动退出，无需 effect 清理
  const [messageSelection, setMessageSelection] = useState<MessageSelection | null>(null);
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false);
  const [batchDeletingMessages, setBatchDeletingMessages] = useState(false);
  const clearMessagesRef = useRef<() => void>(() => {});
  const clearStreamingTextRef = useRef<() => void>(() => {});
  const scrollControllerRef = useRef<Pick<UseChatScrollControllerResult, 'markTargetForScroll' | 'markScrollToBottomOnLoad'> | null>(null);
  const creatingConversationRef = useRef(false);
  const creationScopeRef = useRef(0);
  useLayoutEffect(() => {
    creationScopeRef.current += 1;
    creatingConversationRef.current = false;
    return () => { creationScopeRef.current += 1; };
  }, [character?.id]);
  const hasCharacter = Boolean(character);

  // 总结上下文
  const [summarizing, setSummarizing] = useState(false);
  // 复制对话
  const [duplicating, setDuplicating] = useState(false);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  // 重置提取状态弹窗
  const [resetExtractionOpen, setResetExtractionOpen] = useState(false);
  // 当前角色记忆弹窗
  const [memoriesOpen, setMemoriesOpen] = useState(false);
  // 对话切换抽屉：全断点渲染（<lg 底部抽屉，lg+ 居中弹窗），跨断点仍可见，无需强制关闭
  const [convDrawerOpen, setConvDrawerOpen] = useState(false);
  // 移动/平板竖屏工具栏二级操作：默认展开，可手动收起
  // 图片管理弹窗（仅保留开关；列表/选中/分页等已下沉到 ImageManagerModal 内部）
  const [imageManagerOpen, setImageManagerOpen] = useState(false);

  // 进入角色页即预热：图库列表 API + 弹窗 chunk + 首屏缩略图 HTTP cache，
  // 点开时不应再等 dynamic import / 列表首拉
  useEffect(() => {
    if (!character?.id) return;
    void loadCharacterImageList(character.id).catch(() => {
      // 预热失败静默：打开弹窗时仍会走正式加载路径
    });
    void prefetchImageManagerModal();
  }, [character?.id]);

  // Token 拆分弹窗
  const [tokenBreakdownOpen, setTokenBreakdownOpen] = useState(false);
  // 本轮 SSE 实时上报的 usage（带 convId 防止切对话后残留）。
  // 与 visibleMessages 里落库的 last_usage 互补：SSE 上报在 refreshMessages 完成前就能显示，
  // 切对话后 convId 不匹配自动失效，fallback 到从消息派生的 persistedUsage。
  const [streamingUsage, setStreamingUsage] = useState<{ convId: string; usage: RealUsage } | null>(null);
  // 设置里启用了联网搜索，输入框才显示「联网」按钮
  const [webSearchAvailable, setWebSearchAvailable] = useState(false);
  const [webSearchEnabled, setWebSearchEnabled] = useWebSearchToggle();
  const [webSearchingConvId, setWebSearchingConvId] = useState<string | null>(null);
  const {
    conversations,
    setConversations,
    memories,
    setMemories,
    activeConvId,
    activeConvIdRef,
    selectActiveConvId,
    activeConversation,
    loadingThread,
    conversationLoadError,
    characterRef,
    refreshConversationState,
    touchConversation,
    reorderConversations,
    reorderingConversations,
  } = useConversationLoader({
    character,
    conversationId,
    targetRequestId,
    clearMessagesRef,
    clearStreamingTextRef,
  });
  // 行为药丸：挂在当前对话上，只管下一条回复
  const pillKey = behaviorPillKey(activeConvId, character?.id);
  const { armed: armedPill, lastUsed: lastUsedPill } = useBehaviorPill(pillKey);
  const [pillsOpen, setPillsOpen] = useState(false);
  const selectUserConversation = useCallback((id: string | null) => {
    if (id === activeConvIdRef.current) return;
    selectActiveConvId(id);
    if (targetRequestId !== null && targetRequestId !== undefined) {
      onSearchTargetConsumed?.(targetRequestId);
    }
  }, [activeConvIdRef, onSearchTargetConsumed, selectActiveConvId, targetRequestId]);
  const {
    streamingText,
    hiddenMessageId,
    streamingTargetId,
    streamingInsertAfterUserId,
    isLoading,
    streamingConvId,
    activeStreams,
    activeStreamsRef,
    activeStreamConvRef,
    clearStreamingText,
    scheduleStreamingText,
    handleStop,
    beginStream,
    finishStream,
  } = useChatStreaming({ activeConvId });
  // 当前对话是否是最新的活跃流（可以显示流式文本）
  const isActiveStream = isLoading && streamingConvId === activeConvId;
  // 当前对话是否有后台流在跑（显示 loading 占位但无文本）
  const isBackgroundStream = !isActiveStream && (activeConvId ? activeStreams.has(activeConvId) : false);
  // 综合：当前对话是否正在生成中
  const isStreamingHere = isActiveStream || isBackgroundStream;
  const {
    messages,
    messagesRef,
    visibleMessages,
    hasOlderMessages,
    loadingOlderMessages,
    initialMessagesLoading,
    initialMessagesError,
    serverUnextractedCount,
    serverUnextractedCountRef,
    serverTotalTokens,
    applyMessagesResponse,
    updateMessagesForConversation,
    clearMessages,
    replaceMessages,
    refreshMessages,
    refreshMessagesForConversation,
    refreshMessageCountsForConversation,
    loadOlderMessages,
    updateServerCounts,
    setServerUnextractedCountValue,
  } = useMessagePaging({
    activeConvId,
    activeConvIdRef,
    targetConversationId: conversationId,
    targetMessageId,
    targetRequestId,
    pageSize: PAGE_SIZE,
    onTargetMessageLoaded: id => scrollControllerRef.current?.markTargetForScroll(id, targetImageId),
    onInitialMessagesLoaded: () => scrollControllerRef.current?.markScrollToBottomOnLoad(),
    onError: message => showToast(`${t('chat.messageLoadFailed')}: ${message}`, 'error'),
  });
  const selectNewConversation = useCallback((id: string | null) => {
    // 还没有对话时挂的药丸只跟到新建的对话；选已有对话、删除失败回滚走 selectUserConversation，不带过去
    if (id && activeConvIdRef.current === null) moveArmedPill(behaviorPillKey(null, character?.id), id);
    selectUserConversation(id);
  }, [activeConvIdRef, character?.id, selectUserConversation]);
  const { creating, handleNewChat } = useNewChat({
    character,
    setConversations,
    selectActiveConvId: selectNewConversation,
    applyMessagesResponse,
    clearMessages,
    clearStreamingText,
    refreshConversationState,
    showToast,
    t,
  });
  // handleNewChat 每次渲染都是新函数；侧栏拿到的回调必须稳定，否则上报 → 父级重渲染 → 再上报会成环。
  const handleNewChatRef = useRef(handleNewChat);
  useEffect(() => {
    handleNewChatRef.current = handleNewChat;
  });
  const requestNewChat = useCallback(() => { void handleNewChatRef.current(); }, []);
  const openConvDrawer = useCallback(() => setConvDrawerOpen(true), []);
  const sidebarCharacterId = character?.id ?? null;
  useEffect(() => {
    onSidebarChatChange?.(sidebarCharacterId ? {
      characterId: sidebarCharacterId,
      conversations,
      activeConversationId: activeConvId,
      onSelectConversation: selectUserConversation,
      onNewChat: requestNewChat,
      onShowAll: openConvDrawer,
    } : null);
  }, [activeConvId, conversations, onSidebarChatChange, openConvDrawer, requestNewChat, selectUserConversation, sidebarCharacterId]);
  // 用 useEffect 更新 ref 而非渲染期间直接赋值：React 19 禁止渲染期间更新 ref，
  // 否则可能导致渲染不一致（react-hooks/refs 规则）
  useEffect(() => {
    clearMessagesRef.current = clearMessages;
    clearStreamingTextRef.current = clearStreamingText;
  }, [clearMessages, clearStreamingText]);

  const {
    highlightedId,
    activeScrollTargetId,
    messagesEndRef,
    topSentinelRef,
    scrollContainerRef,
    markSkipNextScroll,
    requestScrollToBottom,
    markTargetForScroll,
    markScrollToBottomOnLoad,
    isMessageListNearBottom,
    scrollToBottom,
  } = useChatScrollController({
    visibleMessages,
    messages,
    activeConvId,
    streamingText,
    streamingTargetId,
    streamingConvId,
    loadOlderMessages,
  });
  useEffect(() => {
    scrollControllerRef.current = { markTargetForScroll, markScrollToBottomOnLoad };
  }, [markTargetForScroll, markScrollToBottomOnLoad]);

  // 搜索高亮只属于发起跳转时指定的对话；ChatView 内部切换期间不得串到别的会话。
  const searchHighlight = useMemo<SearchHighlight | null>(
    () => (
      activeConvId === conversationId && targetMessageId && searchHighlightRanges?.length
        ? { messageId: targetMessageId, ranges: searchHighlightRanges }
        : null
    ),
    [activeConvId, conversationId, searchHighlightRanges, targetMessageId],
  );

  const { memoryExtractStatus, pollMemoryTask } = useMemoryTaskPolling({
    activeConvId,
    activeConvIdRef,
    characterRef,
    setMemories,
    showToast,
    t,
    updateServerCounts,
  });

  const {
    handleGenerateImage,
    generatingImageMessageIds,
    maybeAutoGenerateImageFromMessages,
    handleDeleteImage,
    handleEditImagePrompt,
    handleSetPrimaryImage,
  } = useChatImageGeneration({
    activeConvId,
    activeConvIdRef,
    characterRef,
    messagesRef,
    updateMessagesForConversation,
    markSkipNextScroll,
    showToast,
    t,
  });

  const {
    sendChatStream,
    handleEditMessage,
    handleDeleteMessage,
    handleDeleteMessages,
    handleRegenerate,
    handleRegenerateFromHere,
    handleSwitchVersion,
    handleDeleteWebSearch,
  } = useChatMessageActions({
    activeConvIdRef,
    activeStreamsRef,
    messagesRef,
    beginStream,
    finishStream,
    scheduleStreamingText,
    setStreamingUsage,
    setWebSearchingConvId,
    pollMemoryTask,
    refreshMessagesForConversation,
    refreshMessageCountsForConversation,
    touchConversation,
    updateMessagesForConversation,
    markSkipNextScroll,
    showToast,
    t,
    maybeAutoGenerateImageFromMessages,
  });

  const versionInfoByMessageId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getVersionInfo>>();
    for (const message of visibleMessages) {
      map.set(message.id, getVersionInfo(message));
    }
    return map;
  }, [visibleMessages]);

  const requestDeleteMessage = useCallback((id: string) => {
    setPendingDeleteMessageId(id);
  }, []);

  const pendingDeleteVersionInfo = pendingDeleteMessageId ? versionInfoByMessageId.get(pendingDeleteMessageId) : undefined;

  const confirmDeleteMessage = async () => {
    if (!pendingDeleteMessageId) return;
    setDeletingMessage(true);
    try {
      await handleDeleteMessage(pendingDeleteMessageId);
    } finally {
      setDeletingMessage(false);
      setPendingDeleteMessageId(null);
    }
  };

  const requestDeleteWebSearch = useCallback((id: string) => {
    setPendingWebSearchDeleteId(id);
  }, []);

  const confirmDeleteWebSearch = async () => {
    if (!pendingWebSearchDeleteId) return;
    setDeletingWebSearch(true);
    try {
      await handleDeleteWebSearch(pendingWebSearchDeleteId);
    } finally {
      setDeletingWebSearch(false);
      setPendingWebSearchDeleteId(null);
    }
  };

  // ── 多选删除 ──
  // 离开发起多选的对话即退出（渲染期间按上一轮状态调整，切回来不会残留选择）
  if (messageSelection !== null && messageSelection.conversationId !== activeConvId) {
    setMessageSelection(null);
    setBatchDeleteConfirmOpen(false);
  }
  const selectableIds = useMemo(() => selectableMessageIds(visibleMessages), [visibleMessages]);
  const selectingMessages = messageSelection !== null && messageSelection.conversationId === activeConvId;
  // 只认仍在列表里的已选项：刷新、翻页、被删后不残留
  const selectedMessageIds = useMemo(
    () => pruneSelectedIds(selectingMessages ? messageSelection.ids : new Set<string>(), selectableIds),
    [messageSelection, selectingMessages, selectableIds],
  );
  const selectedMessageIdSet = useMemo(() => new Set(selectedMessageIds), [selectedMessageIds]);
  const selectedHasVersions = selectedMessageIds.some(id => (versionInfoByMessageId.get(id)?.total ?? 1) > 1);

  const startMessageSelection = useCallback(() => {
    const conversationId = activeConvIdRef.current;
    if (!conversationId) return;
    setMessageSelection({ conversationId, ids: new Set(), anchorId: null });
  }, [activeConvIdRef]);

  const exitMessageSelection = useCallback(() => {
    // 输入框比多选栏高，换回来会把列表顶矮一截：原本停在底部就跟回底部，免得盖住最后一条。
    // 去掉勾选列后每行变宽、行高改变，虚拟列表要等 ResizeObserver 重新测量后才是最终高度，所以隔一帧再滚。
    const followBottom = isMessageListNearBottom();
    setMessageSelection(null);
    setBatchDeleteConfirmOpen(false);
    if (followBottom) requestAnimationFrame(() => requestAnimationFrame(() => scrollToBottom('instant')));
  }, [isMessageListNearBottom, scrollToBottom]);

  const toggleSelectedMessage = useCallback((id: string, extendRange: boolean) => {
    setMessageSelection(prev => (prev ? toggleMessageSelection(prev, id, selectableIds, extendRange) : prev));
  }, [selectableIds]);

  const toggleSelectAllMessages = useCallback(() => {
    setMessageSelection(prev => {
      if (!prev) return prev;
      const allSelected = selectableIds.length > 0 && selectableIds.every(id => prev.ids.has(id));
      return { ...prev, ids: allSelected ? new Set() : new Set(selectableIds), anchorId: null };
    });
  }, [selectableIds]);

  const confirmBatchDeleteMessages = async () => {
    if (selectedMessageIds.length === 0 || batchDeletingMessages) return;
    setBatchDeletingMessages(true);
    try {
      const deletedCount = await handleDeleteMessages(selectedMessageIds);
      if (deletedCount === null) return;
      exitMessageSelection();
      showToast(formatTemplate(t('message.batchDeleted'), { count: deletedCount }), 'success');
    } finally {
      setBatchDeletingMessages(false);
      setBatchDeleteConfirmOpen(false);
    }
  };

  const memoryCount = memories.length;
  const recentMemories = useMemo(() => memories.slice(0, 2), [memories]);
  const memoryCategoryCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const memory of memories) {
      map.set(memory.category, (map.get(memory.category) || 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [memories]);

  const messageTokens = useMemo(() => {
    const localSum = countSummaryContextTokens(visibleMessages);
    // 取本地求和与服务端总量的较大值：
    // - 分页未加载完时，服务端总量包含未加载的旧消息（localSum 偏小）→ 取服务端
    // - 本地刚发送新消息但服务端总量还未刷新时，localSum 暂时领先 → 取 localSum
    // - 全加载完且服务端已同步时，两者相等
    // serverTotalTokens 带 convId 是为了识别"切对话后旧值未清"的过渡态：
    // convId 不匹配时视为 0，避免短暂显示别的对话的 token 数
    const serverValue = serverTotalTokens && serverTotalTokens.convId === activeConvId ? serverTotalTokens.value : 0;
    return Math.max(localSum, serverValue);
  }, [visibleMessages, serverTotalTokens, activeConvId]);

  // 把 system prompt 拆分到字段粒度，方便点击 token chip 时弹窗展示占比。
  // 这里只覆盖 ChatView 自身的 token 估算口径（与 ChatToolbar chip 显示一致），
  // 真正发给 LLM 的拼接细节仍由 chat-engine 的 buildSystemPrompt 决定。
  const systemPromptParts = useMemo(() => {
    if (!character) {
      return { systemPrompt: 0, basicInfo: 0, personality: 0, scenario: 0, otherInfo: 0, exampleDialogue: 0 };
    }
    return {
      systemPrompt: character.system_prompt ? estimateClientTokens(character.system_prompt) : 0,
      basicInfo: character.basic_info ? estimateClientTokens(character.basic_info) : 0,
      personality: character.personality ? estimateClientTokens(character.personality) : 0,
      scenario: character.scenario ? estimateClientTokens(character.scenario) : 0,
      otherInfo: character.other_info ? estimateClientTokens(character.other_info) : 0,
      exampleDialogue: character.example_dialogue ? estimateClientTokens(character.example_dialogue) : 0,
    };
  }, [character]);

  const memoriesTokens = useMemo(() => {
    if (!memoryInjectEnabled || memories.length === 0) return 0;
    const memText = memories.map((m, i) => `${i + 1}. ${m.content}`).join('\n');
    const fullTokens = estimateClientTokens(memText);
    // limit_inject=false（关闭增强记忆）时全量注入，后端不裁剪；
    // limit_inject=true 时受 memory_package_token_budget 裁剪
    return limitInject ? Math.min(fullTokens, memoryPackageBudget) : fullTokens;
  }, [memories, memoryInjectEnabled, memoryPackageBudget, limitInject]);

  // 从最近一轮注入记忆的 assistant 消息 metadata.last_works_catalog_injection 派生片单占用
  const lastWorksCatalogInjection = useMemo(
    () => extractLastWorksCatalogInjection(visibleMessages),
    [visibleMessages],
  );
  // 片单与记忆同受注入开关控制；前端没有片单原文，用服务端上一轮实际注入的 token 数
  const worksCatalogTokens = memoryInjectEnabled ? (lastWorksCatalogInjection?.tokens ?? 0) : 0;

  const systemPromptTokens = useMemo(() => {
    return (
      systemPromptParts.systemPrompt
      + systemPromptParts.basicInfo
      + systemPromptParts.personality
      + systemPromptParts.scenario
      + systemPromptParts.otherInfo
      + systemPromptParts.exampleDialogue
      + memoriesTokens
      + worksCatalogTokens
    );
  }, [systemPromptParts, memoriesTokens, worksCatalogTokens]);

  // 估算总量（fallback 用）：当没有真实 usage 时（新对话/上游不支持）才显示
  const estimatedTokenCount = messageTokens + systemPromptTokens;

  // 弹窗展示用的拆分项。fields 顺序按"出现在 system prompt 中的顺序"排列，
  // 让用户读起来和角色卡编辑界面对得上。零 token 项也保留，避免缺失误以为统计有 bug。
  const tokenBreakdownItems = useMemo<TokenBreakdownItem[]>(() => {
    return [
      { labelKey: 'token.systemPrompt', tokens: systemPromptParts.systemPrompt },
      { labelKey: 'token.basicInfo', tokens: systemPromptParts.basicInfo },
      { labelKey: 'token.personality', tokens: systemPromptParts.personality },
      { labelKey: 'token.scenario', tokens: systemPromptParts.scenario },
      { labelKey: 'token.otherInfo', tokens: systemPromptParts.otherInfo },
      { labelKey: 'token.exampleDialogue', tokens: systemPromptParts.exampleDialogue },
      {
        labelKey: 'token.memories',
        tokens: memoriesTokens,
        detail: formatTemplate(t('token.memoriesDetail'), { count: memories.length }),
      },
      { labelKey: 'token.worksCatalog', tokens: worksCatalogTokens },
      { labelKey: 'token.messages', tokens: messageTokens },
    ];
  }, [systemPromptParts, memoriesTokens, worksCatalogTokens, messageTokens, memories.length, t]);

  // 从最近 assistant 消息 metadata.last_usage 派生真实统计。
  // 派生逻辑抽成纯函数（extractLastRealUsage），useMemo 只调用纯函数，
  // 避免 useMemo 回调里的复杂逻辑导致 React Compiler 放弃优化整个 ChatView 组件。
  const lastRealUsage = useMemo(
    () => extractLastRealUsage(streamingUsage, activeConvId, visibleMessages),
    [streamingUsage, activeConvId, visibleMessages],
  );
  // 从最近 assistant 消息 metadata.last_memory_injection 派生上轮记忆注入统计
  const lastMemoryInjection = useMemo(
    () => extractLastMemoryInjection(visibleMessages),
    [visibleMessages],
  );

  // chip 显示的 token 数：优先用上轮真实 prompt_tokens，无真实值时 fallback 到估算。
  // 真实值是模型已处理的上一个请求的输入 token 数，时序上属于「上一轮」，
  // 但比估算准确得多（估算对中文模型普遍高估 1.7-2 倍）。
  const tokenCount = lastRealUsage ? lastRealUsage.prompt_tokens : estimatedTokenCount;

  // 未提取记忆的用户消息数（使用服务端返回的真实数量，不受前端分页限制）
  const unextractedCount = serverUnextractedCount;

  // 模型与思考强度写的是同一份设置（含共用的 reasoning_effort_by_model），必须按操作顺序逐个落库；
  // 失败回滚只认服务端最后确认的状态，各次操作闭包里的「上一个值」可能从未保存成功。
  const modelSettingsWritesRef = useRef<{
    chain: Promise<void>;
    pending: number;
    failed: boolean;
    confirmed: { model: string; effort: ReasoningEffort; byModel: Record<string, ReasoningEffort> };
  }>({ chain: Promise.resolve(), pending: 0, failed: false, confirmed: { model: '', effort: 'default', byModel: {} } });

  const queueModelSettingsWrite = useCallback((body: {
    model?: string;
    reasoning_effort: ReasoningEffort;
    reasoning_effort_by_model: Record<string, ReasoningEffort>;
  }) => {
    const writes = modelSettingsWritesRef.current;
    writes.pending += 1;
    writes.chain = writes.chain.then(async () => {
      try {
        await parseJsonResponse<void>(await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }));
        writes.confirmed = {
          model: body.model ?? writes.confirmed.model,
          effort: body.reasoning_effort,
          byModel: body.reasoning_effort_by_model,
        };
      } catch (err) {
        writes.failed = true;
        showToast(err instanceof Error ? err.message : t('settings.saveFailed'), 'error');
      }
      writes.pending -= 1;
      // 后面还排着更新的选择时不动界面；排空后若期间有写入失败，界面上的乐观值已不可信，对齐到已确认状态
      if (writes.pending > 0 || !writes.failed) return;
      writes.failed = false;
      setCurrentModel(writes.confirmed.model);
      setReasoningEffort(writes.confirmed.effort);
      setReasoningEffortByModel(writes.confirmed.byModel);
    });
  }, [showToast, t]);

  // 置顶列表每次写完整值并按操作顺序串行落库；失败的处理与模型写队列相同，排空后对齐到服务端最后确认的列表
  const pinnedModelsWritesRef = useRef({ chain: Promise.resolve(), pending: 0, failed: false, confirmed: [] as string[] });

  const handleTogglePinnedModel = (model: string) => {
    const next = togglePinnedModel(pinnedModels, model);
    setPinnedModels(next);
    const writes = pinnedModelsWritesRef.current;
    writes.pending += 1;
    writes.chain = writes.chain.then(async () => {
      try {
        await parseJsonResponse<void>(await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned_models: next }),
        }));
        writes.confirmed = next;
      } catch (err) {
        writes.failed = true;
        showToast(err instanceof Error ? err.message : t('settings.saveFailed'), 'error');
      }
      writes.pending -= 1;
      if (writes.pending > 0 || !writes.failed) return;
      writes.failed = false;
      setPinnedModels(writes.confirmed);
    });
  };

  useEffect(() => {
    fetch('/api/settings')
      .then(r => parseJsonResponse<Partial<Settings>>(r))
      .then(s => {
        setShowTimestamps(s.show_timestamps ?? true);
        setRenderMarkdown(s.render_markdown ?? false);
        writeRenderMarkdownCache(s.render_markdown ?? false);
        const model = s.model || '';
        const storedEffort = s.reasoning_effort ?? 'default';
        const byModel = sanitizeReasoningEffortByModel(s.reasoning_effort_by_model);
        const effort = resolveReasoningEffortForModel(model, byModel, storedEffort);
        setCurrentModel(model);
        setReasoningEffort(effort);
        setReasoningEffortByModel(byModel);
        const pinned = sanitizePinnedModels(s.pinned_models);
        setPinnedModels(pinned);
        pinnedModelsWritesRef.current.confirmed = pinned;
        const writes = modelSettingsWritesRef.current;
        writes.confirmed = { model, effort, byModel };
        // 设置页改模型不会改思考强度；进入聊天时按该模型上次记录对齐，避免 UI 和实际请求不一致
        if (effort !== storedEffort) {
          // 与用户随后的切换共用同一条写队列，免得这次对齐晚到、盖掉更新的选择
          writes.chain = writes.chain.then(() => fetch('/api/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reasoning_effort: effort }),
          }).then(() => undefined).catch(() => {
            // 对齐失败不挡聊天：本轮仍用页面上的 effort，下次进入会再试
          }));
        }
        setMemoryPackageBudget(s.memory_engine?.memory_package_token_budget ?? 12000);
        setMemoryInjectEnabled(s.memory_inject ?? true);
        setWebSearchAvailable(s.web_search?.enabled === true);
        setLimitInject(s.limit_inject ?? false);
      })
      .catch(err => {
        showToast(`${t('settings.loadFailed')}: ${getErrorMessage(err)}`, 'error');
      });
  }, [showToast, t]);

  const openRename = () => {
    if (!activeConversation) return;
    setRenameValue(activeConversation.title);
    setRenameOpen(true);
  };

  const handleRenameConv = async (nextTitle?: string) => {
    const finalTitle = (nextTitle ?? renameValue).trim();
    if (!activeConvId || !finalTitle) return;
    try {
      await expectOkResponse(await fetch(`/api/conversations/${activeConvId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: finalTitle }),
      }));
      setConversations(prev => prev.map(conversation => (
        conversation.id === activeConvId ? { ...conversation, title: finalTitle } : conversation
      )));
      // 缓存内部按会话 id 定向修补，避免把 React state 列表（可能已属于别的角色）整体写入缓存
      if (character?.id) patchCharacterConversation(character.id, activeConvId, { title: finalTitle });
      setRenameOpen(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('common.operationFailed'), 'error');
    }
  };

  const handleDeleteConv = async () => {
    // 用 ref 取最新 activeConvId，避免被组件 re-render 之间的旧闭包污染
    const targetConvId = activeConvIdRef.current;
    if (!targetConvId) return;
    const previousActiveConvId = activeConvIdRef.current;
    const previousMessages = messagesRef.current;
    // 关闭弹窗 + 决定下一段对话（基于 targetConvId 而不是闭包变量）
    const next = conversations.find(conversation => conversation.id !== targetConvId) || null;
    // 先切换到下一个对话，避免删除时消息区闪白
    selectUserConversation(next?.id || null);
    if (!next) clearMessages();
    setDeleteOpen(false);
    // ChatView 切角色不会重挂载：请求返回时界面可能已属于另一个角色，届时不能再用这里的快照去改它
    const originCharacterId = character?.id ?? null;
    const isSameCharacter = () => (characterRef.current?.id ?? null) === originCharacterId;
    try {
      // 关键点：DELETE 用上面快照下来的 targetConvId，
      // 即便用户在 await 期间又切到别的对话也只会删自己最初确认的那一条
      // 注意：proxy.ts 的 CSRF 校验要求写方法（含 DELETE）带 application/json 头
      const data = await parseJsonResponse<{ ok: boolean; deletedUrls?: string[] }>(await fetch(`/api/conversations/${targetConvId}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      }));
      try {
        await forgetImageBlobs(data.deletedUrls ?? []);
      } catch (error) {
        console.warn('[image-cache] 对话删除已成功，但本地图片缓存失效失败：', error);
      }
      clearCachedMessages(targetConvId);
      setConversations(prev => prev.filter(conversation => conversation.id !== targetConvId));
      if (character?.id) removeCharacterConversation(character.id, targetConvId);
      // refreshConversationState 按「当前」角色重拉并改选中对话，角色已换时不能拿旧角色的 next 去改新界面
      if (isSameCharacter()) void refreshConversationState(next?.id || null);
    } catch (err) {
      // 只有界面还停在这次乐观删除留下的位置（角色没换、选中的仍是 next）才回滚选中对话 / 消息
      const canRollback = isSameCharacter() && activeConvIdRef.current === (next?.id || null);
      if (canRollback) {
        selectUserConversation(previousActiveConvId);
        replaceMessages(previousMessages);
      }
      // 被索引副本引用时删除永远不会成功，重开确认弹窗只会让人反复碰壁
      const linkedChildren = err instanceof HttpResponseError
        && (err.data as { code?: string } | null)?.code === 'HAS_LINKED_CHILDREN'
        ? ((err.data as { children?: unknown[] }).children?.length ?? 0)
        : 0;
      // 界面已移走时也不能重开：确认弹窗删的是「当前选中」的对话，那已经不是当初确认的那一段
      if (linkedChildren === 0 && canRollback) setDeleteOpen(true);
      showToast(
        linkedChildren > 0
          ? formatTemplate(t('chat.deleteBlockedByChildren'), { count: linkedChildren })
          : (err instanceof Error ? err.message : t('chat.deleteError')),
        'error',
      );
    }
  };

  const handleSummarize = async () => {
    if (!activeConvId || activeStreams.has(activeConvId) || summarizing) return;

    // 检查是否有足够的消息可以总结
    const nonSummaryMessages = messages.filter(m => m.role === 'user' || m.role === 'assistant');
    if (nonSummaryMessages.length < 2) {
      showToast(t('chat.summarizeTooFew'), 'info');
      return;
    }

    // 总结要等模型跑完，期间主人可能切到别的对话；刷新和滚动都以发起时的对话为准
    const conversationId = activeConvId;
    setSummarizing(true);
    try {
      const res = await fetch('/api/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: conversationId }),
      });

      if (!res.ok) {
        const err = await res.json() as { error?: string };
        throw new Error(err.error || t('chat.summarizeError'));
      }

      const data = await res.json() as { ok: boolean; message: Message; summarizedCount: number };
      // 刷新消息列表，让总结消息出现在正确位置
      await refreshMessagesForConversation(conversationId);
      // 仍停留在该对话时才滚到底部看新的 summary 消息
      if (activeConvIdRef.current === conversationId) {
        requestAnimationFrame(() => scrollToBottom('smooth'));
      }
      showToast(t('chat.summarizeSuccess'), 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.summarizeError'));
    } finally {
      setSummarizing(false);
    }
  };

  const handleDuplicateConv = async (mode: DuplicateMode) => {
    if (!activeConvId || isStreamingHere || duplicating) return;
    setDuplicateOpen(false);
    setDuplicating(true);
    try {
      // 注意：proxy.ts 的 CSRF 校验要求写方法带 application/json 头
      const res = await fetch(`/api/conversations/${activeConvId}/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      if (!res.ok) {
        const err = await res.json() as { error?: string };
        throw new Error(err.error || t('chat.duplicateError'));
      }
      const newConv = await res.json() as { id: string; title: string };
      // 刷新对话列表，并切换到新副本
      await refreshConversationState(newConv.id);
      showToast(t('chat.duplicateSuccess'), 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.duplicateError'));
    } finally {
      setDuplicating(false);
    }
  };

  // 图片管理弹窗的加载、选中、批量删除等已下沉到 ImageManagerModal 内部。
  // 这里只保留打开/关闭开关与「删除完成后刷新主消息列表」的桥接。

  // 切换提取状态弹窗逻辑（加载、选中、分页）已下沉到 ResetExtractionModal 内部。

  // 切换提取状态：重置或标记指定消息
  const handleResetExtraction = async (messageIds?: string[], action: 'reset' | 'mark' = 'reset') => {
    if (!activeConvId) return;
    try {
      const res = await fetch(`/api/conversations/${activeConvId}/reset-extraction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIds, action }),
      });
      if (!res.ok) throw new Error(t('chat.resetExtractionFail'));
      const { resetCount } = await res.json() as { resetCount: number };
      // 更新本地消息的 metadata
      const targetSet = messageIds ? new Set(messageIds) : null;
      const updateMeta = (m: Message) => {
        if (m.role !== 'user') return m;
        if (targetSet && !targetSet.has(m.id)) return m;
        const meta = { ...(m.metadata as Record<string, unknown> || {}) };
        if (action === 'mark') {
          meta.memory_extracted = true;
        } else {
          delete meta.memory_extracted;
        }
        return { ...m, metadata: meta };
      };
      // 更新服务端未提取数量
      const currentUnextractedCount = serverUnextractedCountRef.current?.convId === activeConvId
        ? serverUnextractedCountRef.current.value
        : readCachedMessages(activeConvId)?.unextractedCount ?? 0;
      const nextUnextractedCount = action === 'mark'
        ? Math.max(0, currentUnextractedCount - resetCount)
        : currentUnextractedCount + resetCount;
      updateMessagesForConversation(
        activeConvId,
        messages => messages.map(updateMeta),
        { unextractedCount: nextUnextractedCount },
      );
      setServerUnextractedCountValue(activeConvId, nextUnextractedCount);
      setResetExtractionOpen(false);
      const actionText = action === 'mark' ? t('chat.resetActionMark') : t('chat.resetActionReset');
      showToast(formatTemplate(t('chat.resetActionDone'), { action: actionText, count: resetCount }), 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.resetExtractionFail'));
    }
  };

  // 关闭记忆弹窗：弹窗内可能增删改过记忆，重拉一次以同步顶栏记忆数与 token 估算
  const handleCloseMemories = () => {
    setMemoriesOpen(false);
    const charId = characterRef.current?.id;
    if (!charId) return;
    void (async () => {
      try {
        const list = await fetchCharacterMemoryList(charId);
        if (characterRef.current?.id !== charId) return;
        setMemories(list);
        updateCharacterMemories(charId, list);
      } catch {
        // 静默：仅影响顶栏计数，下次提取完成或切换角色时会重新加载
      }
    })();
  };

  // 手动触发记忆提取
  const handleManualExtract = async () => {
    if (!activeConvId || memoryExtractStatus === 'extracting') return;
    try {
      const res = await fetch('/api/memory-tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: activeConvId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || t('chat.manualExtractFail'));
        return;
      }
      // 开始轮询提取状态
      void pollMemoryTask(activeConvId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.manualExtractFail'));
    }
  };

  const handleArmPill = (pill: BehaviorPill | null) => {
    // 小胶囊会把列表顶矮一截：原本停在底部就跟回底部，免得盖住最后一条；搜索跳转定位期间不插手
    const followBottom = pill !== null && armedPill === null && activeScrollTargetId === null && isMessageListNearBottom();
    armPill(pillKey, pill);
    if (followBottom) requestAnimationFrame(() => scrollToBottom('instant'));
  };

  const handleSend = async (content: string, attachments?: import('@/lib/chat-engine').AttachmentItem[]) => {
    if (!character) return;
    // 当前对话正在生成时不允许重复发送（但其他对话可以）
    if (!canBeginChatSend(activeConvId, creatingConversationRef.current, activeStreamsRef.current)) return;

    const creationScope = creationScopeRef.current;
    const isCurrentCreation = () => creationScopeRef.current === creationScope;
    let convId = activeConvId;
    let createdNewConversation = false;
    try {
      if (!convId) {
        creatingConversationRef.current = true;
        createdNewConversation = true;
        const response = await fetch('/api/conversations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ character_id: character.id }),
        });
        // 与 useNewChat 一致：先校验状态码与响应形状，再写入状态 / beginStream。
        const conversation = parseConversation(await parseJsonResponse<unknown>(response));
        prependCharacterConversation(character.id, conversation);
        moveArmedPill(behaviorPillKey(null, character.id), conversation.id);
        if (!isCurrentCreation() || activeConvIdRef.current !== activeConvId) {
          if (isCurrentCreation()) creatingConversationRef.current = false;
          return;
        }
        setConversations(prev => [conversation, ...prev]);
        selectUserConversation(conversation.id);
        convId = conversation.id;
      }
    } catch (error) {
      if (!isCurrentCreation()) return;
      creatingConversationRef.current = false;
      showToast(getErrorMessage(error) || t('chat.errorGeneral'));
      return;
    }

    const myConvId = convId!;

    const displayAttachments = attachments?.map(att => (
      att.type === 'image'
        ? { type: att.type, name: att.name, url: att.url || att.data, mimeType: att.mimeType }
        : att
    ));

    const tempUserMessage: Message = {
      id: 'temp-user',
      conversation_id: myConvId,
      role: 'user',
      content,
      token_count: 0,
      created_at: new Date().toISOString(),
      metadata: displayAttachments && displayAttachments.length > 0 ? { attachments: displayAttachments } : {},
    };

    requestScrollToBottom();
    updateMessagesForConversation(myConvId, messages => uniqueMessagesById([...messages, tempUserMessage]));

    try {
      // 流协议 + 显式目标自动生图统一走 sendChatStream；本处只负责 UI 前奏
      await sendChatStream({
        mode: 'new',
        convId: myConvId,
        content,
        attachments,
        onFailureCleanup: () => {
          updateMessagesForConversation(myConvId, messages => messages.filter(message => message.id !== 'temp-user'));
        },
      });
    } finally {
      if (createdNewConversation && isCurrentCreation()) {
        creatingConversationRef.current = false;
      }
    }
  };

  if (!hasCharacter) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center px-4 py-4">
        {/* 移动/平板竖屏侧边栏入口（lg 以下） */}
        {onOpenSidebar && (
          <div className="absolute left-1 top-1.5 lg:hidden">
            <button
              onClick={onOpenSidebar}
              className="flex min-h-11 min-w-11 items-center justify-center rounded-xl text-text-secondary hover:bg-surface-2"
              aria-label={t('chat.openCharacterList')}
            >
              <MenuIcon className="h-5 w-5" />
            </button>
          </div>
        )}
        <div className="relative flex -translate-y-16 flex-col items-center md:translate-y-0">
          <h1
            className="home-title text-4xl font-semibold tracking-tight text-accent-dark md:text-5xl"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            LumiMuse
          </h1>
          <p className="mt-5 text-base leading-relaxed text-text-muted md:text-lg">
            {t('chat.homeTagline')}
          </p>
        </div>
      </div>
    );
  }

  const activeCharacter = character as Character;
  const memoryTypeLabel = memoryCategoryCounts[0]?.[0] || t('memory.empty');
  const streamingMessage: Message = {
    id: 'streaming',
    conversation_id: '',
    role: 'assistant',
    content: isActiveStream ? stripInlinePrompt(streamingText) : '',
    token_count: 0,
    created_at: new Date().toISOString(),
    metadata: {},
  };
  const streamingBubble = (
    <div className="mb-4">
      <MessageBubble
        message={streamingMessage}
        characterName={activeCharacter.name}
        avatarUrl={activeCharacter.avatar_url}
        showTimestamps={false}
        renderMarkdown={renderMarkdown}
        isStreaming
        isLoading={isActiveStream ? !streamingText : true}
        loadingLabel={webSearchingConvId !== null && webSearchingConvId === activeConvId ? t('chat.webSearching') : undefined}
      />
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <ChatHeader
        character={activeCharacter}
        activeConversation={activeConversation}
        memoryCount={memoryCount}
        isStreamingHere={isStreamingHere}
        creating={creating}
        summarizing={summarizing}
        duplicating={duplicating}
        canSelectMessages={Boolean(activeConversation) && !isStreamingHere && selectableIds.length > 0}
        status={(
          <ChatToolbar
            activeConversation={activeConversation}
            unextractedCount={unextractedCount}
            memoryExtractStatus={memoryExtractStatus}
            tokenCount={tokenCount}
            isRealTokenCount={!!lastRealUsage}
            onOpenResetExtraction={() => setResetExtractionOpen(true)}
            onOpenMemories={() => setMemoriesOpen(true)}
            onOpenTokenBreakdown={() => setTokenBreakdownOpen(true)}
          />
        )}
        onOpenSidebar={onOpenSidebar}
        onOpenSearch={onOpenSearch}
        onOpenConvDrawer={openConvDrawer}
        onNewChat={handleNewChat}
        onRename={() => openRename()}
        onSummarize={() => handleSummarize()}
        onDuplicate={() => setDuplicateOpen(true)}
        onSelectMessages={startMessageSelection}
        onOpenImageManager={() => setImageManagerOpen(true)}
        onRequestDelete={() => setDeleteOpen(true)}
      />

      <div className="flex min-h-0 flex-1">
        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {conversationLoadError && (
            <div role="alert" className="mx-3 mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {t('chat.conversationLoadFailed')}: {conversationLoadError}
            </div>
          )}
          {initialMessagesError && (
            <div role="alert" className="mx-3 mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {t('chat.messageLoadFailed')}: {initialMessagesError}
            </div>
          )}

          <ErrorBoundary>
            <ChatMessageList
              visibleMessages={visibleMessages}
              hiddenMessageId={hiddenMessageId}
              streamingTargetId={streamingTargetId}
              streamingInsertAfterUserId={streamingInsertAfterUserId}
              highlightedId={highlightedId}
              activeScrollTargetId={activeScrollTargetId}
              searchHighlight={searchHighlight}
              isStreamingHere={isStreamingHere}
              hasOlderMessages={hasOlderMessages}
              loadingOlderMessages={loadingOlderMessages}
              showTimestamps={showTimestamps}
              renderMarkdown={renderMarkdown}
              loadingThread={loadingThread || initialMessagesLoading || creating}
              loadFailed={Boolean(conversationLoadError || initialMessagesError)}
              streamingText={streamingText}
              character={activeCharacter}
              streamingBubble={streamingBubble}
              versionInfoByMessageId={versionInfoByMessageId}
              messagesEndRef={messagesEndRef}
              topSentinelRef={topSentinelRef}
              scrollContainerRef={scrollContainerRef}
              onLoadOlder={() => void loadOlderMessages()}
              onEdit={handleEditMessage}
              onDelete={requestDeleteMessage}
              onRegenerate={handleRegenerate}
              onRegenerateFromHere={handleRegenerateFromHere}
              onSwitchVersion={handleSwitchVersion}
              onGenerateImage={handleGenerateImage}
              generatingImageMessageIds={generatingImageMessageIds}
              onDeleteImage={handleDeleteImage}
              onEditImagePrompt={handleEditImagePrompt}
              onSetPrimaryImage={handleSetPrimaryImage}
              onDeleteWebSearch={requestDeleteWebSearch}
              selectMode={selectingMessages}
              selectedIds={selectedMessageIdSet}
              onToggleSelect={toggleSelectedMessage}
            />
          </ErrorBoundary>

          {selectingMessages && (
            <MessageSelectionBar
              selectedCount={selectedMessageIds.length}
              selectableCount={selectableIds.length}
              deleting={batchDeletingMessages}
              onToggleAll={toggleSelectAllMessages}
              onCancel={exitMessageSelection}
              onDelete={() => setBatchDeleteConfirmOpen(true)}
            />
          )}

          {/* 多选时只隐藏不卸载：输入框里没发出去的草稿和附件要留着 */}
          <div className={selectingMessages ? 'hidden' : 'contents'}>
            <ChatInput
              onSend={handleSend}
              onStop={handleStop}
              disabled={isStreamingHere}
              isGenerating={isStreamingHere}
              webSearchEnabled={webSearchEnabled}
              onWebSearchChange={webSearchAvailable ? setWebSearchEnabled : undefined}
              armedPill={armedPill}
              onOpenPills={() => setPillsOpen(true)}
              onRemovePill={() => armPill(pillKey, null)}
              currentModel={currentModel}
              onModelChange={(model: string) => {
                if (model === currentModel) return;
                const planned = planModelReasoningSwitch({
                  previousModel: currentModel,
                  previousEffort: reasoningEffort,
                  nextModel: model,
                  byModel: reasoningEffortByModel,
                });
                setCurrentModel(model);
                setReasoningEffort(planned.effort);
                setReasoningEffortByModel(planned.byModel);
                queueModelSettingsWrite({
                  model,
                  reasoning_effort: planned.effort,
                  reasoning_effort_by_model: planned.byModel,
                });
              }}
              pinnedModels={pinnedModels}
              onTogglePinnedModel={handleTogglePinnedModel}
              reasoningEffort={reasoningEffort}
              onReasoningEffortChange={(effort: ReasoningEffort) => {
                const nextByModel = rememberReasoningEffortForModel(reasoningEffortByModel, currentModel, effort);
                setReasoningEffort(effort);
                setReasoningEffortByModel(nextByModel);
                queueModelSettingsWrite({
                  reasoning_effort: effort,
                  reasoning_effort_by_model: nextByModel,
                });
              }}
            />
          </div>
        </section>
      </div>

      <ConfirmModal
        open={pendingDeleteMessageId !== null}
        title={t('message.deleteConfirmTitle')}
        message={pendingDeleteVersionInfo && pendingDeleteVersionInfo.total > 1
          ? formatTemplate(t('message.deleteVersionConfirm'), {
            active: Math.min(pendingDeleteVersionInfo.active, pendingDeleteVersionInfo.total - 1) + 1,
            total: pendingDeleteVersionInfo.total,
          })
          : t('message.deleteConfirm')}
        danger
        busy={deletingMessage}
        onConfirm={() => void confirmDeleteMessage()}
        onCancel={() => setPendingDeleteMessageId(null)}
      />

      <ConfirmModal
        open={pendingWebSearchDeleteId !== null}
        title={t('message.webSearchDeleteTitle')}
        message={t('message.webSearchDeleteConfirm')}
        confirmLabel={t('common.delete')}
        danger
        busy={deletingWebSearch}
        onConfirm={() => void confirmDeleteWebSearch()}
        onCancel={() => setPendingWebSearchDeleteId(null)}
      />

      <ConfirmModal
        open={batchDeleteConfirmOpen && selectingMessages}
        title={t('message.batchDeleteTitle')}
        message={formatTemplate(
          t(selectedHasVersions ? 'message.batchDeleteConfirmVersions' : 'message.batchDeleteConfirm'),
          { count: selectedMessageIds.length },
        )}
        confirmLabel={t('common.delete')}
        danger
        busy={batchDeletingMessages}
        onConfirm={() => void confirmBatchDeleteMessages()}
        onCancel={() => setBatchDeleteConfirmOpen(false)}
      />

      <ChatModals
        renameOpen={renameOpen}
        renameValue={renameValue}
        onCloseRename={() => setRenameOpen(false)}
        onConfirmRename={async (newTitle) => {
          setRenameValue(newTitle);
          await handleRenameConv(newTitle);
        }}
        deleteOpen={deleteOpen}
        onCloseDelete={() => setDeleteOpen(false)}
        onConfirmDelete={handleDeleteConv}
        duplicateOpen={duplicateOpen}
        onCloseDuplicate={() => setDuplicateOpen(false)}
        onConfirmDuplicate={handleDuplicateConv}
        resetExtractionOpen={resetExtractionOpen}
        activeConvId={activeConvId}
        activeConversation={activeConversation}
        serverUnextractedCount={serverUnextractedCount}
        memoryExtractStatus={memoryExtractStatus}
        onCloseResetExtraction={() => setResetExtractionOpen(false)}
        onSubmitResetExtraction={async (messageIds, action) => {
          await handleResetExtraction(messageIds, action);
        }}
        onToggleIgnore={async () => {
          if (!activeConvId) return;
          const isIgnored = Boolean(activeConversation?.ignore_memory);
          try {
            await expectOkResponse(await fetch(`/api/conversations/${activeConvId}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ignore_memory: !isIgnored }),
            }));
            setConversations(prev => prev.map(c =>
              c.id === activeConvId ? { ...c, ignore_memory: isIgnored ? 0 : 1 } : c
            ));
            if (character?.id) {
              patchCharacterConversation(character.id, activeConvId, { ignore_memory: isIgnored ? 0 : 1 });
            }
            showToast(isIgnored ? t('chat.ignoreOff') : t('chat.ignoreOn'), 'info');
          } catch (err) {
            showToast(err instanceof Error ? err.message : t('chat.ignoreToggleFail'), 'error');
          }
        }}
        onManualExtract={handleManualExtract}
        loadExtractionStatus={fetchExtractionStatus}
        ResetExtractionModalComponent={ResetExtractionModal}
      >
        {/* 对话切换抽屉（全断点：<lg 底部抽屉，lg+ 居中弹窗） */}
        <ConversationDrawer
          open={convDrawerOpen}
          conversations={conversations}
          activeConvId={activeConvId}
          onSelect={selectUserConversation}
          onNewChat={requestNewChat}
          reorderPending={reorderingConversations}
          onReorder={(orderedIds, previousIds) => {
            reorderConversations(orderedIds, previousIds).catch(() => {
              showToast(t('common.operationFailed'), 'error');
            });
          }}
          onClose={() => setConvDrawerOpen(false)}
        />

        {/* 图片管理弹窗 */}
        {imageManagerOpen && (
          <ImageManagerModal
            open={imageManagerOpen}
            character={character}
            onClose={() => setImageManagerOpen(false)}
            onJumpToImage={onJumpToImage && (image => {
              // 复制出来的对话会引用同一张图：当前对话里有就留在当前对话
              const target = image.references.find(ref => ref.conversationId === activeConvId) ?? image;
              onJumpToImage(target.conversationId, target.messageId, target.imageId);
            })}
            onAfterBatchDelete={async () => {
              if (activeConvId) await refreshMessages();
            }}
            showToast={showToast}
          />
        )}

        {/* 当前角色记忆弹窗 */}
        {memoriesOpen && (
          <CharacterMemoriesModal
            characterId={activeCharacter.id}
            characterName={activeCharacter.name}
            onClose={handleCloseMemories}
          />
        )}

        {/* 行为药丸面板 */}
        {pillsOpen && (
          <BehaviorPillModal
            armed={armedPill}
            lastUsed={lastUsedPill}
            onArm={handleArmPill}
            onClose={() => setPillsOpen(false)}
          />
        )}

        {/* Token 拆分弹窗 */}
        {tokenBreakdownOpen && (
          <TokenBreakdownModal
            open={tokenBreakdownOpen}
            onClose={() => setTokenBreakdownOpen(false)}
            items={tokenBreakdownItems}
            lastRealUsage={lastRealUsage}
            lastMemoryInjection={lastMemoryInjection}
            lastWorksCatalogInjection={memoryInjectEnabled ? lastWorksCatalogInjection : null}
          />
        )}
      </ChatModals>
    </div>
  );
}

/**
 * 从最近 assistant 消息 metadata.last_memory_injection 派生上轮记忆注入统计。
 * 与 extractLastRealUsage 同理：抽成纯函数避免 React Compiler 放弃优化整个组件。
 */
function extractLastMemoryInjection(messages: Message[]): MemoryInjectionInfo | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    const meta = (msg.metadata || {}) as Record<string, unknown>;
    const injection = meta.last_memory_injection as { count?: number; tokens?: number; mode?: string } | undefined;
    if (injection && Number.isFinite(injection.count)) {
      return {
        count: Number(injection.count),
        tokens: Number.isFinite(injection.tokens) ? Number(injection.tokens) : 0,
        mode: injection.mode,
      };
    }
  }
  return null;
}

/**
 * 从最近一轮注入记忆的 assistant 消息派生作品片单占用。
 * 片单与记忆同受 memory_inject 控制，那一轮必然写了 last_memory_injection；
 * 片单为空时服务端不写 last_works_catalog_injection，所以只看这一条，不往更早的消息找，
 * 否则片单清空后还会显示过期的占用。
 */
function extractLastWorksCatalogInjection(messages: Message[]): WorksCatalogInjectionInfo | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    const meta = (msg.metadata || {}) as Record<string, unknown>;
    if (!meta.last_memory_injection) continue;
    const injection = meta.last_works_catalog_injection as { count?: number; tokens?: number } | undefined;
    if (!injection || !Number.isFinite(injection.count) || Number(injection.count) <= 0) return null;
    return {
      count: Number(injection.count),
      tokens: Number.isFinite(injection.tokens) ? Number(injection.tokens) : 0,
    };
  }
  return null;
}

/**
 * 从 streamingUsage 或最近 assistant 消息 metadata.last_usage 派生真实 usage。
 *
 * 抽成纯函数（而非内联在 ChatView 的 useMemo 里）：React Compiler 对 useMemo 回调做静态分析，
 * 复杂的循环+条件+动态属性访问会让 Compiler 放弃优化整个组件，暴露 pre-existing 的 ref 错误。
 * 纯函数在独立作用域里，Compiler 只需优化 useMemo 的函数调用本身。
 */
function extractLastRealUsage(
  streamingUsage: { convId: string; usage: RealUsage } | null,
  activeConvId: string | null,
  messages: Message[],
): RealUsage | null {
  // 优先用本轮 SSE 实时上报的 streamingUsage（convId 匹配时）
  if (streamingUsage && streamingUsage.convId === activeConvId) {
    return streamingUsage.usage;
  }
  // 否则从最近 assistant 消息的 metadata.last_usage 派生
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    const meta = (msg.metadata || {}) as Record<string, unknown>;
    const usage = meta.last_usage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
    if (usage && Number.isFinite(usage.prompt_tokens) && Number.isFinite(usage.completion_tokens)) {
      return {
        prompt_tokens: Number(usage.prompt_tokens),
        completion_tokens: Number(usage.completion_tokens),
        total_tokens: Number.isFinite(usage.total_tokens) ? Number(usage.total_tokens) : Number(usage.prompt_tokens) + Number(usage.completion_tokens),
      };
    }
  }
  return null;
}

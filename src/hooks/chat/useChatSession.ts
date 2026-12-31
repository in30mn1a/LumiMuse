import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { BehaviorPill, Character, CharacterDisplay } from '@/types';
import type { TextHighlightRange } from '@/lib/text-highlight';
import { useTranslation } from '@/lib/i18n-context';
import { useToast } from '@/components/ui/Toast';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';
import type { ReplySuggestionStatus } from '@/lib/reply-suggestions';
import { fetchReplySuggestionsRefresh } from '@/lib/chat-stream-client';
import { fetchCharacterMemoryList } from '@/lib/memory-list-client';
import { patchCharacterConversation, readCharacterContext, updateCharacterMemories } from '@/lib/character-context-cache';
import { getCharacterListCache, setCharacterListCache } from '@/lib/character-list-cache';
import { useConversationRuntime } from './useConversationRuntime';
import { useConversationLoader } from '@/hooks/chat/useConversationLoader';
import { useMessagePaging } from '@/hooks/chat/useMessagePaging';
import { useChatScrollController } from '@/hooks/chat/useChatScrollController';
import { useMemoryTaskPolling } from '@/hooks/chat/useMemoryTaskPolling';
import { useChatImageGeneration } from '@/hooks/chat/useChatImageGeneration';
import { useChatMessageActions } from '@/hooks/chat/useChatMessageActions';
import { useChatConversationActions } from '@/hooks/chat/useChatConversationActions';
import { armPill, behaviorPillKey, moveArmedPill, useBehaviorPill } from '@/hooks/chat/useBehaviorPill';
import { useNewChat } from '@/hooks/chat/useNewChat';

const PAGE_SIZE = 60;

export interface ChatSessionOptions {
  character: CharacterDisplay | null;
  conversationId: string | null;
  /** 建对话前补取或后台拉取到完整角色详情时通知首页同步状态。 */
  ensureCharacterDetail?: (character: CharacterDisplay) => Character | null | Promise<Character | null>;
  userName?: string;
  clientTimezone?: string;
  targetMessageId?: string | null;
  /** 目标消息里要居中的那张图；不传则居中整条消息 */
  targetImageId?: string | null;
  /** 区分同一消息的多次搜索跳转 */
  targetRequestId?: number | null;
  /** 搜索结果快照给出的精确原文命中区间 */
  searchHighlightRanges?: readonly TextHighlightRange[];
  onSearchTargetConsumed?: (requestId: number) => void;
  /** 用户直接切换或新建会话时，通知首页废弃仍在等待的旧导航。 */
  onManualConversationNavigation?: () => void;
  /** 包含尚在等待加载角色的导航意图。 */
  getNavigationGeneration?: () => number;
}

/** ChatView 切换对话时保持挂载，后台任务始终按发起时的角色和对话更新。 */
export function useChatSession({
  character,
  conversationId,
  userName,
  clientTimezone,
  targetMessageId,
  targetImageId,
  targetRequestId,
  searchHighlightRanges,
  onSearchTargetConsumed,
  onManualConversationNavigation,
  getNavigationGeneration,
  ensureCharacterDetail,
}: ChatSessionOptions) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const characterId = character?.id ?? null;
  const loader = useConversationLoader({ character, conversationId, targetRequestId });
  const { activeConvId, selectActiveConvId } = loader;
  const runtime = useConversationRuntime(activeConvId);

  // 打开含未读主动消息的会话且标签页可见时，自动清零未读并同步侧栏角色缓存
  const activeUnreadCount = loader.activeConversation?.unread_count ?? 0;
  useEffect(() => {
    if (!characterId || !activeConvId || activeUnreadCount <= 0) return;

    let cancelled = false;
    const markReadIfVisible = () => {
      if (cancelled || typeof document === 'undefined' || document.visibilityState !== 'visible') return;
      void fetch(`/api/conversations/${activeConvId}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
        .then(async (res) => {
          if (!res.ok || cancelled) return;
          const data = (await res.json()) as { last_read_at?: string };
          patchCharacterConversation(characterId, activeConvId, {
            unread_count: 0,
            last_read_at: data.last_read_at ?? new Date().toISOString(),
          });
          const ctx = readCharacterContext(characterId);
          const nextCharUnread = ctx
            ? ctx.conversations.reduce((sum, item) => sum + (item.id === activeConvId ? 0 : (item.unread_count ?? 0)), 0)
            : 0;
          const cachedChars = getCharacterListCache();
          if (cachedChars) {
            setCharacterListCache(cachedChars.map((item) => (
              item.id === characterId ? { ...item, unread_count: nextCharUnread } : item
            )));
          }
        })
        .catch(() => {
          /* 静默忽略网络抖动，下次切回或轮询会继续对齐 */
        });
    };

    markReadIfVisible();
    document.addEventListener('visibilitychange', markReadIfVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', markReadIfVisible);
    };
  }, [characterId, activeConvId, activeUnreadCount]);

  // 行为药丸：挂在当前对话上，只管下一条回复
  const pillKey = behaviorPillKey(activeConvId, characterId ?? undefined);
  const pill = useBehaviorPill(pillKey);

  const selectUserConversation = useCallback((id: string | null) => {
    if (id === chatRuntimeStore.getActiveContext().convId) return;
    selectActiveConvId(id, { manual: true });
    if (targetRequestId !== null && targetRequestId !== undefined) {
      onSearchTargetConsumed?.(targetRequestId);
    }
  }, [onSearchTargetConsumed, selectActiveConvId, targetRequestId]);

  const requestConversationSelection = useCallback((id: string) => {
    onManualConversationNavigation?.();
    selectUserConversation(id);
  }, [onManualConversationNavigation, selectUserConversation]);

  const selectNewConversation = useCallback((id: string | null) => {
    // 还没有对话时挂的药丸只跟到新建的对话；选已有对话、删除失败回滚走 selectUserConversation，不带过去
    if (id && chatRuntimeStore.getActiveContext().convId === null) {
      moveArmedPill(behaviorPillKey(null, characterId ?? undefined), id);
    }
    selectUserConversation(id);
  }, [characterId, selectUserConversation]);

  const { handleNewChat } = useNewChat({
    character,
    userName,
    clientTimezone,
    getNavigationGeneration,
    onManualConversationNavigation,
    ensureCharacterDetail,
    selectActiveConvId: selectNewConversation,
    finishConversationListUpdate: loader.finishConversationListUpdate,
    refreshConversationState: loader.refreshConversationState,
    showToast,
    t,
  });

  // 侧栏回调必须引用稳定，避免上报 → 父级重渲染 → 再上报成环
  const handleNewChatRef = useRef(handleNewChat);
  useEffect(() => {
    handleNewChatRef.current = handleNewChat;
  });
  const requestNewChat = useCallback(() => { void handleNewChatRef.current(); }, []);

  const paging = useMessagePaging({
    activeConvId,
    targetConversationId: conversationId,
    targetMessageId,
    targetImageId,
    targetRequestId,
    pageSize: PAGE_SIZE,
    onError: message => showToast(`${t('chat.messageLoadFailed')}: ${message}`, 'error'),
  });

  // 编辑、切换版本或删除末条后，旧建议不能用来续写当前对话。
  const suggestionsEnabled = Boolean(character && 'reply_suggestions_enabled' in character && character.reply_suggestions_enabled);
  const lastNonSystem = paging.visibleMessages.findLast(message => message.role !== 'system');
  const latestAssistant = lastNonSystem?.role === 'assistant' ? lastNonSystem : null;
  const rawSuggestions = suggestionsEnabled ? runtime.replySuggestions : null;
  const quickReplies = rawSuggestions && latestAssistant
    && latestAssistant.id === rawSuggestions.messageId
    && latestAssistant.content === rawSuggestions.sourceContent
    && (latestAssistant.metadata.activeVersion ?? 0) === rawSuggestions.version
    ? rawSuggestions.items
    : undefined;
  const statusMatchesTail = Boolean(
    suggestionsEnabled
    && latestAssistant
    && runtime.replySuggestionTargetId === latestAssistant.id,
  );
  const quickReplyStatus: ReplySuggestionStatus = statusMatchesTail
    && (runtime.replySuggestionStatus === 'loading' || runtime.replySuggestionStatus === 'error')
    ? runtime.replySuggestionStatus
    : quickReplies
      ? 'ready'
      : 'idle';
  const quickReplyFailureReason = quickReplyStatus === 'error' ? runtime.replySuggestionFailureReason : null;
  // 只在「角色开启建议功能 + 当前有已完成的角色回复」时提供刷新入口；
  // 关闭开关或末条是用户发言时不显示刷新按钮。
  const canRefreshQuickReplies = Boolean(
    suggestionsEnabled
    && activeConvId
    && latestAssistant
    && !runtime.streaming
    && !loader.loadingThread
    && !paging.initialMessagesLoading
    && !loader.creating,
  );

  const onRefreshQuickReplies = useCallback(async () => {
    if (!suggestionsEnabled || !activeConvId || !latestAssistant) return;
    if (chatRuntimeStore.isStreaming(activeConvId)) return;
    const targetConvId = activeConvId;
    const targetMessageId = latestAssistant.id;
    const targetSourceContent = latestAssistant.content;
    const targetVersion = latestAssistant.metadata.activeVersion ?? 0;

    const { controller, token } = chatRuntimeStore.beginSuggestionRefresh(targetConvId, targetMessageId);
    try {
      const result = await fetchReplySuggestionsRefresh(targetConvId, targetMessageId, {
        signal: controller.signal,
      });
      const validItems = Array.isArray(result.items)
        ? result.items.filter(item => typeof item === 'string' && item.trim())
        : [];
      if (
        result.messageId !== targetMessageId
        || result.version !== targetVersion
        || validItems.length === 0
      ) {
        chatRuntimeStore.finishSuggestionRefresh(targetConvId, {
          token,
          status: 'error',
          failureReason: 'invalid_format',
          targetMessageId,
        });
        return;
      }
      chatRuntimeStore.finishSuggestionRefresh(targetConvId, {
        token,
        status: 'ready',
        replySuggestions: {
          messageId: result.messageId,
          version: result.version,
          items: validItems.slice(0, 3),
          sourceContent: targetSourceContent,
        },
        targetMessageId,
      });
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        return;
      }
      chatRuntimeStore.finishSuggestionRefresh(targetConvId, {
        token,
        status: 'error',
        failureReason: 'request_failed',
        targetMessageId,
      });
    }
  }, [activeConvId, latestAssistant, suggestionsEnabled]);

  const scroll = useChatScrollController({
    quickReplyMessageId: quickReplies && latestAssistant ? latestAssistant.id : null,
    activeConvId,
    messages: paging.messages,
    visibleMessages: paging.visibleMessages,
    hasOlderMessages: paging.hasOlderMessages,
    scrollSignal: paging.scrollSignal,
    loadOlderMessages: paging.loadOlderMessages,
    streamingTargetId: runtime.regenerateAssistantId,
    streamingInsertAfterUserId: runtime.insertAfterUserId,
    streamingConvId: runtime.streaming ? activeConvId : null,
  });

  // 搜索高亮只属于发起跳转时指定的对话；ChatView 内部切换期间不得串到别的会话。
  const searchHighlight = useMemo(
    () => (
      activeConvId === conversationId && targetMessageId && searchHighlightRanges?.length
        ? { messageId: targetMessageId, ranges: searchHighlightRanges }
        : null
    ),
    [activeConvId, conversationId, searchHighlightRanges, targetMessageId],
  );

  const memory = useMemoryTaskPolling({
    activeConvId,
    showToast,
    t,
    refreshMessageCountsForConversation: paging.refreshMessageCountsForConversation,
  });
  const images = useChatImageGeneration({
    activeConvId,
    updateMessagesForConversation: paging.updateMessagesForConversation,
    markSkipNextScroll: scroll.markSkipNextScroll,
    showToast,
    t,
  });
  const messages = useChatMessageActions({
    watchRegeneratedReplies: character && 'reply_suggestions_enabled' in character && character.reply_suggestions_enabled ? scroll.watchRegeneratedReplies : undefined,
    pollMemoryTask: memory.pollMemoryTask,
    refreshMessagesForConversation: paging.refreshMessagesForConversation,
    refreshMessageCountsForConversation: paging.refreshMessageCountsForConversation,
    touchConversation: loader.touchConversation,
    updateMessagesForConversation: paging.updateMessagesForConversation,
    markSkipNextScroll: scroll.markSkipNextScroll,
    maybeAutoGenerateImageFromMessages: images.maybeAutoGenerateImageFromMessages,
    showToast,
    t,
  });
  const conversation = useChatConversationActions({
    character,
    getNavigationGeneration,
    selectUserConversation,
    refreshConversationState: loader.refreshConversationState,
    refreshMessagesForConversation: paging.refreshMessagesForConversation,
    updateMessagesForConversation: paging.updateMessagesForConversation,
    sendChatStream: messages.sendChatStream,
    abortImageRequestsForConversation: images.abortImageRequestsForConversation,
    cancelMemoryPoll: memory.cancelMemoryPoll,
    cancelConversationPaging: paging.cancelConversationPaging,
    pollMemoryTask: memory.pollMemoryTask,
    memoryExtractStatus: memory.memoryExtractStatus,
    requestScrollToBottom: scroll.requestScrollToBottom,
    scrollToBottom: scroll.scrollToBottom,
    showToast,
    t,
  });

  const handleStop = useCallback(() => {
    chatRuntimeStore.abortStream(chatRuntimeStore.getActiveContext().convId ?? activeConvId, 'user');
  }, [activeConvId]);

  const handleArmPill = (next: BehaviorPill | null) => {
    const followBottom = next !== null && pill.armed === null
      && scroll.activeScrollTargetId === null && scroll.isMessageListNearBottom();
    armPill(pillKey, next);
    if (followBottom) requestAnimationFrame(() => scroll.scrollToBottom('instant'));
  };

  return {
    activeConversation: loader.activeConversation,
    navigation: {
      activeConvId,
      conversations: loader.conversations,
      onSelect: requestConversationSelection,
      onNewChat: requestNewChat,
      reorderPending: loader.reorderingConversations,
      onReorder: (orderedIds: string[], previousIds: string[]) => {
        loader.reorderConversations(orderedIds, previousIds).catch(() => {
          showToast(t('common.operationFailed'), 'error');
        });
      },
    },
    status: {
      creating: loader.creating,
      duplicating: loader.duplicating,
      summarizing: runtime.summarizing,
      webSearching: runtime.webSearching,
      streamingUsage: runtime.streamingUsage,
      memories: loader.memories,
      memoryExtractStatus: memory.memoryExtractStatus,
      serverUnextractedCount: paging.serverUnextractedCount,
      serverTotalTokens: paging.serverTotalTokens,
      conversationLoadError: loader.conversationLoadError,
      initialMessagesError: paging.initialMessagesError,
    },
    messageList: {
      activeConvId,
      visibleMessages: paging.visibleMessages,
      quickReplies,
      quickReplyStatus,
      quickReplyFailureReason,
      canRefreshQuickReplies,
      onRefreshQuickReplies,
      onQuickReply: (text: string) => {
        if (activeConvId && chatRuntimeStore.getActiveContext().convId === activeConvId) {
          void conversation.handleSend(text);
        }
      },
      hasOlderMessages: paging.hasOlderMessages,
      loadingOlderMessages: runtime.loadingOlder,
      loadingThread: loader.loadingThread || paging.initialMessagesLoading || loader.creating,
      loadFailed: Boolean(loader.conversationLoadError || paging.initialMessagesError),
      isStreamingHere: runtime.streaming,
      webSearching: runtime.webSearching,
      hiddenMessageId: runtime.regenerateAssistantId,
      streamingTargetId: runtime.regenerateAssistantId,
      streamingInsertAfterUserId: runtime.insertAfterUserId,
      searchHighlight,
      highlightedId: scroll.highlightedId,
      activeScrollTargetId: scroll.activeScrollTargetId,
      messagesEndRef: scroll.messagesEndRef,
      topSentinelRef: scroll.topSentinelRef,
      scrollContainerRef: scroll.scrollContainerRef,
      onLoadOlder: scroll.loadOlderFromScroll,
      onEdit: messages.handleEditMessage,
      onEditAndRegenerate: messages.handleEditAndRegenerate,
      onRegenerate: messages.handleRegenerate,
      onRegenerateFromHere: messages.handleRegenerateFromHere,
      onSwitchVersion: messages.handleSwitchVersion,
      onGenerateImage: images.handleGenerateImage,
      generatingImageMessageIds: images.generatingImageMessageIds,
      generatingImageIdsByMessage: images.generatingImageIdsByMessage,
      onDeleteImage: images.handleDeleteImage,
      onEditImagePrompt: images.handleEditImagePrompt,
      onSetPrimaryImage: images.handleSetPrimaryImage,
    },
    pill: { ...pill, onArm: handleArmPill },
    actions: {
      ...conversation,
      handleStop,
      handleDeleteMessage: messages.handleDeleteMessage,
      handleDeleteMessages: messages.handleDeleteMessages,
      handleDeleteWebSearch: messages.handleDeleteWebSearch,
      refreshMessages: paging.refreshMessages,
      refreshMemories,
      getActiveContext: chatRuntimeStore.getActiveContext,
      isMessageListNearBottom: scroll.isMessageListNearBottom,
      scrollToBottom: scroll.scrollToBottom,
    },
  };
}

/** 记忆弹窗关闭后同步顶栏计数与用量估算。 */
async function refreshMemories() {
  const { characterId } = chatRuntimeStore.getActiveContext();
  if (!characterId) return;
  try {
    updateCharacterMemories(characterId, await fetchCharacterMemoryList(characterId));
  } catch {
    // 下次提取完成或切换角色时会重新加载。
  }
}

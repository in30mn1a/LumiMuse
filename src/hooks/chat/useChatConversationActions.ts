import { useCallback, useLayoutEffect, useRef } from 'react';
import type { Character, Message } from '@/types';
import type { MessageAttachment as AttachmentItem } from '@/types';
import type { DuplicateMode } from '@/components/chat/DuplicateConvModal';
import type { DeleteConvStrategy, LinkedChildSummary } from '@/components/chat/DeleteConvModal';
import type { ToastType } from '@/components/ui/Toast';
import { formatTemplate } from '@/lib/i18n';
import { collectLocalDescendantIds } from '@/lib/conversation-tree';
import { expectOkResponse, getErrorMessage, HttpResponseError, parseJsonResponse } from '@/lib/http';
import { forgetImageBlobs } from '@/lib/image-blob-cache';
import {
  clearCachedMessages,
  getCachedMessagesSnapshot,
  uniqueMessagesById,
  writeCachedMessages,
} from '@/lib/chat-message-cache';
import {
  getCharacterContextSnapshot,
  hasCharacterContext,
  patchCharacterConversation,
  prependCharacterConversation,
  removeCharacterConversation,
  writeCharacterContext,
} from '@/lib/character-context-cache';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';
import { parseConversation } from './useNewChat';
import { behaviorPillKey, moveArmedPill } from './useBehaviorPill';
import type { SendChatStreamOpts } from './useChatMessageActions';
import type { UseConversationLoaderResult } from './useConversationLoader';

type UpdateMessagesForConversation = (
  conversationIdToUpdate: string,
  updater: (messages: Message[]) => Message[],
  metadata?: { unextractedCount?: number; totalTokens?: number },
) => void;

type UseChatConversationActionsOptions = {
  character: Character | null;
  getNavigationGeneration?: () => number;
  selectUserConversation: (id: string | null) => void;
  refreshConversationState: UseConversationLoaderResult['refreshConversationState'];
  refreshMessagesForConversation: (conversationId: string) => Promise<unknown>;
  updateMessagesForConversation: UpdateMessagesForConversation;
  sendChatStream: (opts: SendChatStreamOpts) => Promise<void>;
  abortImageRequestsForConversation: (conversationId: string, options?: { cancelRestoreTimers?: boolean }) => void;
  cancelMemoryPoll: (conversationId: string) => void;
  cancelConversationPaging: (conversationId: string) => void;
  pollMemoryTask: (conversationId: string, characterId?: string | null) => void | Promise<void>;
  memoryExtractStatus: 'idle' | 'extracting' | 'done' | 'failed';
  requestScrollToBottom: () => void;
  scrollToBottom: (behavior: ScrollBehavior) => void;
  showToast: (message: string, type?: ToastType) => void;
  t: (key: string) => string;
};

/**
 * 集中管理会话级写操作（重命名、删除、复制、总结、重置提取、忽略记忆、手动提取、首条发送自动建会话）。
 * 统一把写操作与目标 { characterId, convId } 绑定，消除切角色/切对话串台与删除生成中对话的死锁。
 */
export function useChatConversationActions({
  character,
  getNavigationGeneration,
  selectUserConversation,
  refreshConversationState,
  refreshMessagesForConversation,
  updateMessagesForConversation,
  sendChatStream,
  abortImageRequestsForConversation,
  cancelMemoryPoll,
  cancelConversationPaging,
  pollMemoryTask,
  memoryExtractStatus,
  requestScrollToBottom,
  scrollToBottom,
  showToast,
  t,
}: UseChatConversationActionsOptions) {
  const characterId = character?.id ?? null;
  const creationScopeRef = useRef(0);
  const manualExtractPendingRef = useRef<Set<string>>(new Set());

  useLayoutEffect(() => {
    creationScopeRef.current += 1;
    return () => {
      creationScopeRef.current += 1;
      if (characterId) {
        chatRuntimeStore.setCharFlag(characterId, 'creating', false);
      }
    };
  }, [characterId]);

  /** 确认删除对话后，立刻中止该对话关联的全部后台任务（流式回复、消息分页刷新、AI 生图及恢复定时器、记忆轮询）。 */
  const abortConversationWork = useCallback((conversationId: string) => {
    chatRuntimeStore.abortStream(conversationId, 'deleted');
    cancelConversationPaging(conversationId);
    abortImageRequestsForConversation(conversationId, { cancelRestoreTimers: true });
    cancelMemoryPoll(conversationId);
  }, [abortImageRequestsForConversation, cancelConversationPaging, cancelMemoryPoll]);

  const handleRenameConv = useCallback(async (
    targetCharacterId: string,
    targetConvId: string,
    nextTitle: string,
  ): Promise<boolean> => {
    const finalTitle = nextTitle.trim();
    if (!targetConvId || !finalTitle) return false;
    try {
      await expectOkResponse(await fetch(`/api/conversations/${targetConvId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: finalTitle }),
      }));
      patchCharacterConversation(targetCharacterId, targetConvId, { title: finalTitle });
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('common.operationFailed'), 'error');
      return false;
    }
  }, [showToast, t]);

  const handleDeleteConv = useCallback(async (
    targetCharacterId: string,
    targetConvId: string,
    options?: {
      strategy?: DeleteConvStrategy;
      onRollbackReopen?: () => void;
      onBlockedByChildren?: (children: LinkedChildSummary[]) => void;
    },
  ): Promise<boolean> => {
    if (!targetConvId) return false;
    const strategy: DeleteConvStrategy = options?.strategy ?? 'block';

    const previousSnapshot = getCachedMessagesSnapshot(targetConvId);
    const currentConvs = getCharacterContextSnapshot(targetCharacterId)?.conversations ?? [];
    const excludedIds = new Set<string>([targetConvId]);
    if (strategy === 'cascade') {
      for (const descendantId of collectLocalDescendantIds(currentConvs, targetConvId)) {
        excludedIds.add(descendantId);
      }
    }
    const next = currentConvs.find(conversation => !excludedIds.has(conversation.id)) || null;
    const isSameCharacter = () => chatRuntimeStore.getActiveContext().characterId === targetCharacterId;

    // 若删的正是当前正在看的对话，先乐观切到下一段对话避免消息区闪白；
    // 后台回复流/生图/轮询暂不提前中止，待服务端确认删除成功后再中止，避免 409 拒绝删除时截停正常回复。
    if (isSameCharacter() && chatRuntimeStore.getActiveContext().convId === targetConvId) {
      selectUserConversation(next?.id || null);
    }

    try {
      // 注意：proxy.ts 的 CSRF 校验要求写方法（含 DELETE）带 application/json 头
      const data = await parseJsonResponse<{ ok: boolean; deletedUrls?: string[] }>(await fetch(`/api/conversations/${targetConvId}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        ...(strategy === 'block' ? {} : { body: JSON.stringify({ strategy }) }),
      })) as {
        ok: boolean;
        deletedUrls?: string[];
        deletedIds?: string[];
        reparentedChildIds?: string[];
      };

      const deletedIds = Array.isArray(data.deletedIds) && data.deletedIds.length > 0
        ? data.deletedIds
        : [targetConvId];

      // 服务端已确认删除成功：立刻中止所有关联后台任务（含级联后代），防止幽灵流/刷新复活缓存
      for (const deletedId of deletedIds) {
        abortConversationWork(deletedId);
      }
      try {
        await forgetImageBlobs(data.deletedUrls ?? []);
      } catch (error) {
        console.warn('[image-cache] 对话删除已成功，但本地图片缓存失效失败：', error);
      }
      clearCachedMessages(targetConvId);
      chatRuntimeStore.clearConversationRuntime(targetConvId);
      removeCharacterConversation(targetCharacterId, targetConvId);
      for (const deletedId of deletedIds) {
        if (deletedId === targetConvId) continue;
        clearCachedMessages(deletedId);
        chatRuntimeStore.clearConversationRuntime(deletedId);
        removeCharacterConversation(targetCharacterId, deletedId);
      }

      // reparent 后子对话已物化/重挂，清掉其旧消息缓存以在下次打开时读取最新链视图
      if (Array.isArray(data.reparentedChildIds)) {
        for (const childId of data.reparentedChildIds) {
          clearCachedMessages(childId);
        }
      }

      const deletedSet = new Set(deletedIds);
      const survivingNext = next && !deletedSet.has(next.id)
        ? next
        : (getCharacterContextSnapshot(targetCharacterId)?.conversations.find(c => !deletedSet.has(c.id)) ?? null);

      // 角色已换时不能拿旧角色的 next 去改新界面
      if (isSameCharacter()) void refreshConversationState(survivingNext?.id || null);

      if (strategy === 'reparent') {
        showToast(t('chat.deleteReparentSuccess'), 'info');
      } else if (strategy === 'cascade' && deletedIds.length > 1) {
        showToast(formatTemplate(t('chat.deleteCascadeSuccess'), { count: deletedIds.length - 1 }), 'info');
      }
      return true;
    } catch (err) {
      const canRollback = isSameCharacter() && chatRuntimeStore.getActiveContext().convId === (next?.id || null);
      if (canRollback) {
        if (previousSnapshot && !getCachedMessagesSnapshot(targetConvId)) {
          writeCachedMessages(targetConvId, previousSnapshot);
        }
        selectUserConversation(targetConvId);
      }
      const rawChildren = err instanceof HttpResponseError
        && (err.data as { code?: string } | null)?.code === 'HAS_LINKED_CHILDREN'
        ? (err.data as { children?: unknown[] }).children
        : null;
      const linkedChildren: LinkedChildSummary[] = Array.isArray(rawChildren)
        ? rawChildren
          .map((item): LinkedChildSummary | null => {
            if (typeof item === 'string' && item) return { id: item, title: item };
            if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
              const obj = item as { id: string; title?: unknown };
              return { id: obj.id, title: typeof obj.title === 'string' && obj.title ? obj.title : obj.id };
            }
            return null;
          })
          .filter((item): item is LinkedChildSummary => item !== null)
        : [];

      if (linkedChildren.length > 0) {
        if (canRollback && options?.onBlockedByChildren) {
          options.onBlockedByChildren(linkedChildren);
        } else {
          showToast(
            formatTemplate(t('chat.deleteBlockedByChildren'), { count: linkedChildren.length }),
            'error',
          );
        }
        return false;
      }

      if (canRollback) {
        options?.onRollbackReopen?.();
      }
      showToast(err instanceof Error ? err.message : t('chat.deleteError'), 'error');
      return false;
    }
  }, [abortConversationWork, refreshConversationState, selectUserConversation, showToast, t]);

  const handleSummarize = useCallback(async (targetConvId: string) => {
    if (!targetConvId || chatRuntimeStore.isStreaming(targetConvId)) return;
    if (chatRuntimeStore.getConvSnapshot(targetConvId).summarizing) return;

    // 从目标对话的缓存快照检查消息数，避免切换过渡期错读上一对话的未过滤消息
    const convMessages = getCachedMessagesSnapshot(targetConvId)?.messages ?? [];
    const nonSummaryMessages = convMessages.filter(m => m.role === 'user' || m.role === 'assistant');
    if (nonSummaryMessages.length < 2) {
      showToast(t('chat.summarizeTooFew'), 'info');
      return;
    }

    chatRuntimeStore.setConvFlag(targetConvId, 'summarizing', true);
    try {
      const res = await fetch('/api/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: targetConvId }),
      });

      if (!res.ok) {
        const err = await res.json() as { error?: string };
        throw new Error(err.error || t('chat.summarizeError'));
      }

      await res.json() as { ok: boolean; message: Message; summarizedCount: number };
      chatRuntimeStore.clearStreamingUsage(targetConvId);
      await refreshMessagesForConversation(targetConvId);
      if (chatRuntimeStore.getActiveContext().convId === targetConvId) {
        requestAnimationFrame(() => scrollToBottom('smooth'));
      }
      showToast(t('chat.summarizeSuccess'), 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.summarizeError'));
    } finally {
      chatRuntimeStore.setConvFlag(targetConvId, 'summarizing', false);
    }
  }, [refreshMessagesForConversation, scrollToBottom, showToast, t]);

  const handleDuplicateConv = useCallback(async (
    targetCharacterId: string,
    targetConvId: string,
    mode: DuplicateMode,
    upToMessageId?: string,
  ) => {
    if (!targetConvId || chatRuntimeStore.isStreaming(targetConvId)) return;
    if (chatRuntimeStore.getCharFlags(targetCharacterId).duplicating) return;

    const selectionAtStart = chatRuntimeStore.getActiveContext();
    const navigationAtStart = getNavigationGeneration?.();
    chatRuntimeStore.setCharFlag(targetCharacterId, 'duplicating', true);
    try {
      const payload: { mode: DuplicateMode; up_to_message_id?: string } = { mode };
      if (upToMessageId) payload.up_to_message_id = upToMessageId;
      const res = await fetch(`/api/conversations/${targetConvId}/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json() as { error?: string };
        throw new Error(err.error || t(upToMessageId ? 'chat.forkError' : 'chat.duplicateError'));
      }
      const newConv = await res.json() as { id: string; title: string };
      // 仍在原角色时更新列表。列表请求完成后再核对发起复制时的会话选择。
      if (chatRuntimeStore.getActiveContext().characterId === targetCharacterId) {
        await refreshConversationState(newConv.id, () => (
          chatRuntimeStore.getActiveContext() === selectionAtStart
          && getNavigationGeneration?.() === navigationAtStart
        ));
      }
      showToast(t(upToMessageId ? 'chat.forkSuccess' : 'chat.duplicateSuccess'), 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : t(upToMessageId ? 'chat.forkError' : 'chat.duplicateError'));
    } finally {
      chatRuntimeStore.setCharFlag(targetCharacterId, 'duplicating', false);
    }
  }, [getNavigationGeneration, refreshConversationState, showToast, t]);

  const handleForkFromMessage = useCallback(async (
    targetCharacterId: string,
    targetConvId: string,
    messageId: string,
  ) => {
    await handleDuplicateConv(targetCharacterId, targetConvId, 'linked', messageId);
  }, [handleDuplicateConv]);

  const handleResetExtraction = useCallback(async (
    targetConvId: string,
    messageIds?: string[],
    action: 'reset' | 'mark' = 'reset',
  ): Promise<boolean> => {
    if (!targetConvId) return false;
    try {
      const res = await fetch(`/api/conversations/${targetConvId}/reset-extraction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIds, action }),
      });
      if (!res.ok) throw new Error(t('chat.resetExtractionFail'));
      const { resetCount, unextractedCount } = await res.json() as { resetCount: number; unextractedCount: number };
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
      updateMessagesForConversation(
        targetConvId,
        messages => messages.map(updateMeta),
        { unextractedCount },
      );
      const actionText = action === 'mark' ? t('chat.resetActionMark') : t('chat.resetActionReset');
      showToast(formatTemplate(t('chat.resetActionDone'), { action: actionText, count: resetCount }), 'info');
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.resetExtractionFail'));
      return false;
    }
  }, [showToast, t, updateMessagesForConversation]);

  const handleToggleIgnoreMemory = useCallback(async (
    targetCharacterId: string,
    targetConvId: string,
    isCurrentlyIgnored: boolean,
  ) => {
    if (!targetConvId) return;
    try {
      await expectOkResponse(await fetch(`/api/conversations/${targetConvId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ignore_memory: !isCurrentlyIgnored }),
      }));
      patchCharacterConversation(targetCharacterId, targetConvId, {
        ignore_memory: isCurrentlyIgnored ? 0 : 1,
      });
      showToast(isCurrentlyIgnored ? t('chat.ignoreOff') : t('chat.ignoreOn'), 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.ignoreToggleFail'), 'error');
    }
  }, [showToast, t]);

  const handleManualExtract = useCallback(async (targetCharacterId: string, targetConvId: string) => {
    if (!targetConvId || memoryExtractStatus === 'extracting') return;
    if (manualExtractPendingRef.current.has(targetConvId)) return;
    manualExtractPendingRef.current.add(targetConvId);
    try {
      const res = await fetch('/api/memory-tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: targetConvId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || t('chat.manualExtractFail'));
        return;
      }
      void pollMemoryTask(targetConvId, targetCharacterId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.manualExtractFail'));
    } finally {
      manualExtractPendingRef.current.delete(targetConvId);
    }
  }, [memoryExtractStatus, pollMemoryTask, showToast, t]);

  const handleSend = useCallback(async (content: string, attachments?: AttachmentItem[]) => {
    if (!character) return;
    const originCharacterId = character.id;
    const initialConvId = chatRuntimeStore.getActiveContext().convId;
    if (!chatRuntimeStore.canBeginSend(initialConvId, originCharacterId)) return;

    const creationScope = creationScopeRef.current;
    const isCurrentCreation = () => creationScopeRef.current === creationScope;
    let convId = initialConvId;
    if (!convId) {
      chatRuntimeStore.setCharFlag(originCharacterId, 'creating', true);
      try {
        const response = await fetch('/api/conversations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ character_id: originCharacterId }),
        });
        const conversation = parseConversation(await parseJsonResponse<unknown>(response));
        if (hasCharacterContext(originCharacterId)) {
          prependCharacterConversation(originCharacterId, conversation);
        } else {
          writeCharacterContext(originCharacterId, { conversations: [conversation], memories: [] });
        }
        // 遵循 AC-ARM-02：对话既已落库，草稿位挂着的药丸跟到新建好的对话里，不残留到草稿位
        moveArmedPill(behaviorPillKey(null, originCharacterId), conversation.id);
        if (!isCurrentCreation() || chatRuntimeStore.getActiveContext().convId !== initialConvId) {
          return;
        }
        selectUserConversation(conversation.id);
        convId = conversation.id;
      } catch (error) {
        if (!isCurrentCreation()) return;
        showToast(getErrorMessage(error) || t('chat.errorGeneral'));
        return;
      } finally {
        // 对话建好并选中后立刻释放 creating 锁，后续由 sendChatStream 同步标记该对话正在生成，
        // 避免首条流式回复期间阻塞顶栏「新建对话」按钮，也彻底消除删除并重建时的锁竞态。
        if (isCurrentCreation()) {
          chatRuntimeStore.setCharFlag(originCharacterId, 'creating', false);
        }
      }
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

    await sendChatStream({
      mode: 'new',
      convId: myConvId,
      content,
      attachments,
      onFailureCleanup: () => {
        updateMessagesForConversation(myConvId, messages => messages.filter(message => message.id !== 'temp-user'));
      },
    });
  }, [
    character,
    requestScrollToBottom,
    selectUserConversation,
    sendChatStream,
    showToast,
    t,
    updateMessagesForConversation,
  ]);

  return {
    handleRenameConv,
    handleDeleteConv,
    handleSummarize,
    handleDuplicateConv,
    handleForkFromMessage,
    handleResetExtraction,
    handleToggleIgnoreMemory,
    handleManualExtract,
    handleSend,
  };
}

export type UseChatConversationActionsResult = ReturnType<typeof useChatConversationActions>;

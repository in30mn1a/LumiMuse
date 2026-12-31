import { useCallback } from 'react';
import type { Message } from '@/types';
import type { ToastType } from '@/components/ui/Toast';
import type { MessageAttachment as AttachmentItem } from '@/types';
import { HttpResponseError, parseJsonResponse } from '@/lib/http';
import { forgetImageBlobs } from '@/lib/image-blob-cache';
import { getCachedMessagesSnapshot } from '@/lib/chat-message-cache';
import { chatRuntimeStore, type FinishStreamOptions } from '@/lib/chat-runtime-store';
import type { ReplySuggestionParseStatus, ReplySuggestions } from '@/lib/reply-suggestions';
import {
  buildClientTimePayload,
  readChatSseStream,
  scopeMessageToConversationView,
  type MessagesResponse,
} from '@/lib/chat-stream-client';
import { restoreArmedPill, takeArmedPill } from './useBehaviorPill';
import { isWebSearchEnabled } from './useWebSearchToggle';

type UpdateMessagesForConversation = (
  conversationIdToUpdate: string,
  updater: (messages: Message[]) => Message[],
) => void;

/** 中段 insert 落库后：锚点 user 之后紧邻的第一条 assistant（按列表顺序） */
function findAssistantInsertedAfterUser(messages: Message[], userMessageId: string): string | undefined {
  const userIndex = messages.findIndex(message => message.id === userMessageId && message.role === 'user');
  if (userIndex < 0) return undefined;
  const next = messages[userIndex + 1];
  return next?.role === 'assistant' ? next.id : undefined;
}

function findLastAssistantId(messages: Message[]): string | undefined {
  return [...messages].reverse().find(message => message.role === 'assistant')?.id;
}

async function invalidateDeletedImageBlobs(deletedUrls: string[]): Promise<void> {
  try {
    await forgetImageBlobs(deletedUrls);
  } catch (error) {
    console.warn('[image-cache] 服务端操作已成功，但本地图片缓存失效失败：', error);
  }
}

export type SendChatStreamOpts =
  | {
      mode: 'new';
      convId: string;
      content: string;
      attachments?: AttachmentItem[];
      /** 非 Abort 失败时回滚 UI（如删除 temp-user） */
      onFailureCleanup?: () => void;
    }
  | {
      mode: 'regenerate';
      convId: string;
      content: string;
      regenerateAssistantId: string;
    }
  | {
      mode: 'continue';
      convId: string;
      continueAssistantId: string;
      initialStreamingText: string;
    }
  | {
      mode: 'insert';
      convId: string;
      content: string;
      insertAfterUserMessageId: string;
    };

type UseChatMessageActionsOptions = {
  pollMemoryTask: (convId: string, characterId?: string | null) => void | Promise<void>;
  /** 按已加载范围重拉并写入；返回同一份响应，供收尾的自动出图复用 */
  refreshMessagesForConversation: (conversationId: string) => Promise<MessagesResponse>;
  refreshMessageCountsForConversation: (conversationId: string) => Promise<void>;
  /** 聊天/重生成成功后局部更新对话摘要，避免全量重拉对话与记忆 */
  touchConversation: (conversationId: string, updatedAt?: string, originCharacterId?: string | null) => void;
  updateMessagesForConversation: UpdateMessagesForConversation;
  markSkipNextScroll: (conversationId?: string) => void;
  watchRegeneratedReplies?: (messageId: string) => void;
  showToast: (message: string, type?: ToastType) => void;
  t: (key: string) => string;
  maybeAutoGenerateImageFromMessages: (
    cid: string,
    freshMessages: Message[],
    options?: { assistantMessageId?: string; retry?: boolean },
  ) => void | Promise<void>;
};

export function useChatMessageActions({
  pollMemoryTask,
  refreshMessagesForConversation,
  refreshMessageCountsForConversation,
  touchConversation,
  updateMessagesForConversation,
  markSkipNextScroll,
  watchRegeneratedReplies,
  showToast,
  t,
  maybeAutoGenerateImageFromMessages,
}: UseChatMessageActionsOptions) {
  const handleEditMessage = useCallback(async (
    id: string,
    content: string,
    attachments?: Array<{ type: string; name: string; data?: string; url?: string; mimeType: string }>,
    conversationIdOverride?: string,
  ): Promise<boolean> => {
    const viewConversationId = conversationIdOverride ?? chatRuntimeStore.getActiveContext().convId;
    if (!viewConversationId) return false;
    // 返回值告诉编辑框这次编辑是否已落库：失败时编辑框要留住草稿
    let saved = false;
    try {
      const response = await parseJsonResponse<Message & { deletedUrls?: string[] }>(await fetch(`/api/messages/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, attachments: attachments ?? [] }),
      }));
      const { deletedUrls = [], ...updated } = response;
      await invalidateDeletedImageBlobs(deletedUrls);
      updateMessagesForConversation(viewConversationId, messages => messages.map(message => (
        message.id === id
          ? scopeMessageToConversationView(updated, viewConversationId, message)
          : message
      )));
      // PUT 已成功，后面的重拉失败只影响列表刷新，不算保存失败
      saved = true;
      await refreshMessagesForConversation(viewConversationId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('common.operationFailed'), 'error');
    }
    return saved;
  }, [refreshMessagesForConversation, showToast, t, updateMessagesForConversation]);

  const handleDeleteMessage = useCallback(async (id: string, conversationIdOverride?: string) => {
    const viewConversationId = conversationIdOverride ?? chatRuntimeStore.getActiveContext().convId;
    if (!viewConversationId) return;
    try {
      const res = await fetch(`/api/messages/${id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await parseJsonResponse<{
        ok: boolean;
        deleted: 'message' | 'version';
        conversation_id: string;
        message?: Message;
        deletedUrls?: string[];
      }>(res);
      if (!data.ok) throw new Error(t('message.deleteFailed'));
      await invalidateDeletedImageBlobs(data.deletedUrls ?? []);
      chatRuntimeStore.clearStreamingUsage(viewConversationId);
      if (data.deleted === 'version' && data.message) {
        updateMessagesForConversation(viewConversationId, messages => messages.map(message => (
          message.id === id
            ? scopeMessageToConversationView(data.message!, viewConversationId, message)
            : message
        )));
      } else {
        updateMessagesForConversation(viewConversationId, messages => messages.filter(message => message.id !== id));
      }
      await refreshMessagesForConversation(viewConversationId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('message.deleteFailed'), 'error');
    }
  }, [refreshMessagesForConversation, showToast, t, updateMessagesForConversation]);

  /**
   * 多选批量删除：整条删除（含所有版本）。返回实际删除的条数，失败返回 null（已弹出错误提示）。
   * 后端只删属于当前对话可见范围的消息，范围外的 id 被跳过，所以以返回的 deleted 列表为准更新本地。
   */
  const handleDeleteMessages = useCallback(async (
    ids: readonly string[],
    conversationIdOverride?: string,
  ): Promise<number | null> => {
    const viewConversationId = conversationIdOverride ?? chatRuntimeStore.getActiveContext().convId;
    if (!viewConversationId || ids.length === 0) return 0;
    try {
      const res = await fetch('/api/messages', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversation_id: viewConversationId, ids }),
      });
      const data = await parseJsonResponse<{
        ok: boolean;
        conversation_id: string;
        deleted: string[];
        deletedUrls?: string[];
      }>(res);
      if (!data.ok || !Array.isArray(data.deleted)) throw new Error(t('message.batchDeleteFailed'));
      await invalidateDeletedImageBlobs(data.deletedUrls ?? []);
      chatRuntimeStore.clearStreamingUsage(viewConversationId);
      const deleted = new Set(data.deleted);
      updateMessagesForConversation(viewConversationId, messages => messages.filter(message => !deleted.has(message.id)));
      await refreshMessagesForConversation(viewConversationId);
      return deleted.size;
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('message.batchDeleteFailed'), 'error');
      return null;
    }
  }, [refreshMessagesForConversation, showToast, t, updateMessagesForConversation]);

  /**
   * 一次聊天流的完整生命周期：begin → fetch/SSE → refresh → 按 mode 显式目标自动生图 → touch → finish。
   * new / regenerate / insert 共用，流运行态统一由 chatRuntimeStore 按 convId + token 隔离管理。
   */
  const sendChatStream = useCallback(async (opts: SendChatStreamOpts) => {
    const { mode, convId } = opts;
    const content = mode === 'continue' ? '' : opts.content;
    const regenerateAssistantId = mode === 'regenerate' ? opts.regenerateAssistantId : undefined;
    const continueAssistantId = mode === 'continue' ? opts.continueAssistantId : undefined;
    const initialStreamingText = mode === 'continue' ? opts.initialStreamingText : '';
    const targetAssistantStreamId = regenerateAssistantId ?? continueAssistantId;
    const insertAfterUserMessageId = mode === 'insert' ? opts.insertAfterUserMessageId : undefined;
    const attachments = mode === 'new' ? opts.attachments : undefined;
    const onFailureCleanup = mode === 'new' ? opts.onFailureCleanup : undefined;
    const originCharacterId = chatRuntimeStore.getActiveContext().characterId;

    if (targetAssistantStreamId) watchRegeneratedReplies?.(targetAssistantStreamId);
    const { controller, token } = chatRuntimeStore.beginStream(convId, {
      regenerateAssistantId: targetAssistantStreamId,
      insertAfterUserMessageId,
      initialStreamingText: initialStreamingText || undefined,
    });
    const streamConversationId = convId;

    // 收尾只允许生效一次；同时携带 stream token，旧流迟到收尾绝不会影响新流。
    let streamSettled = false;
    const settleStream = (extra?: Pick<
      FinishStreamOptions,
      'replySuggestions' | 'replySuggestionStatus' | 'replySuggestionFailureReason' | 'replySuggestionTargetId'
    >) => {
      if (streamSettled) return;
      streamSettled = true;
      chatRuntimeStore.finishStream(streamConversationId, {
        clearRegenerationState: mode !== 'new',
        ...extra,
        token,
      });
    };

    const triggerAutoImage = (page: MessagesResponse) => {
      if (mode === 'new' && chatRuntimeStore.getActiveContext().convId !== streamConversationId) return;
      const targetAssistantId = mode === 'regenerate'
        ? regenerateAssistantId
        : mode === 'continue'
          ? continueAssistantId
          : mode === 'insert'
            ? findAssistantInsertedAfterUser(page.messages, insertAfterUserMessageId!)
            : findLastAssistantId(page.messages);
      if (targetAssistantId) {
        void maybeAutoGenerateImageFromMessages(streamConversationId, page.messages, {
          assistantMessageId: targetAssistantId,
          retry: mode === 'regenerate',
        });
      }
    };

    // 药丸只管这一条回复：发请求前就取下，生成期间再挂的算下一条的
    const pill = takeArmedPill(convId);
    let replyCompleted = false;

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: convId,
          content,
          ...buildClientTimePayload(),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(regenerateAssistantId ? { regenerate_assistant_id: regenerateAssistantId } : {}),
          ...(continueAssistantId ? { continue_assistant_id: continueAssistantId } : {}),
          ...(insertAfterUserMessageId ? { insert_assistant_after_user_id: insertAfterUserMessageId } : {}),
          ...(mode !== 'new' ? { skip_user_insert: true } : {}),
          // 发送和重新生成都按当前开关决定是否联网
          ...(isWebSearchEnabled() ? { web_search: true } : {}),
          ...(pill ? { behavior_pill: pill.content } : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        let errorMessage = `HTTP ${response.status}`;
        try {
          const errorBody = await response.json();
          if (errorBody.error || errorBody.message) {
            errorMessage = errorBody.error || errorBody.message || errorMessage;
          }
        } catch {
          // 响应体不是 JSON 时保留状态码信息。
        }
        throw new Error(errorMessage);
      }

      let fullText = initialStreamingText;
      let suggestions: ReplySuggestions | undefined;
      let suggestionStatus: ReplySuggestionParseStatus | undefined;
      await readChatSseStream(response.body, {
        onSuggestions: value => { suggestions = value; },
        onSuggestionStatus: value => { suggestionStatus = value; },
        onChunk: text => {
          fullText += text;
          chatRuntimeStore.scheduleStreamingText(streamConversationId, fullText, token);
        },
        onUsage: usage => {
          chatRuntimeStore.setStreamingUsage(streamConversationId, usage, token);
        },
        onMemoryExtracting: () => {
          void pollMemoryTask(streamConversationId, originCharacterId);
        },
        onSearch: event => {
          chatRuntimeStore.setWebSearching(streamConversationId, event.status === 'searching', token);
          if (event.status === 'failed') {
            showToast(event.message ? `${t('chat.webSearchFailed')}: ${event.message}` : t('chat.webSearchFailed'), 'error');
          }
        },
        getErrorMessage: () => t('chat.errorGeneral'),
      });
      replyCompleted = true;

      // 对话若在读流尾部已被删除，直接退出不再刷新或复活缓存
      if (chatRuntimeStore.getAbortReason(streamConversationId, token) === 'deleted') {
        settleStream();
        return;
      }

      if (mode === 'regenerate' || mode === 'continue') markSkipNextScroll(streamConversationId);
      const refreshed = await refreshMessagesForConversation(streamConversationId);

      // 刷新等待期间若对话已被删除，直接静默收尾，不再更新摘要或触发自动生图
      if (chatRuntimeStore.getAbortReason(streamConversationId, token) === 'deleted') {
        settleStream();
        return;
      }

      // 真实消息已入列，立即收掉流式气泡，避免下方自动出图往返期间出现双气泡。
      const last = refreshed.messages.findLast(message => message.role !== 'system');
      const hasValidSuggestions = Boolean(
        !controller.signal.aborted
        && suggestions
        && last?.id === suggestions.messageId,
      );
      const hasSuggestionFailure = Boolean(
        !controller.signal.aborted
        && !hasValidSuggestions
        && suggestionStatus
        && suggestionStatus !== 'parsed'
        && last?.role === 'assistant',
      );
      settleStream({
        replySuggestions: hasValidSuggestions && suggestions && last
          ? { ...suggestions, sourceContent: last.content }
          : undefined,
        replySuggestionStatus: hasValidSuggestions
          ? 'ready'
          : hasSuggestionFailure
            ? 'error'
            : 'idle',
        replySuggestionFailureReason: hasSuggestionFailure && suggestionStatus && suggestionStatus !== 'parsed'
          ? suggestionStatus
          : null,
        replySuggestionTargetId: hasValidSuggestions && suggestions
          ? suggestions.messageId
          : hasSuggestionFailure && last
            ? last.id
            : null,
      });

      // 仅局部 bump 当前对话摘要，携带 originCharacterId 保证切角色后仍写入原角色缓存
      touchConversation(streamConversationId, undefined, originCharacterId);

      triggerAutoImage(refreshed);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        const abortReason = chatRuntimeStore.getAbortReason(streamConversationId, token);
        if (abortReason === 'deleted') {
          // 对话已删除：静默收尾，绝不再发 GET 产生 404 或复活缓存
          settleStream();
          return;
        }
        // 用户点击停止：中止的部分回复已落库，尽力拉回显示，不触发自动出图
        try {
          await refreshMessagesForConversation(streamConversationId);
        } catch {
          // 刷新失败时仍正常收尾
        } finally {
          settleStream();
        }
      } else {
        // 回复已生成、只是后面刷新列表失败时，药丸已经用掉，不挂回去
        if (pill && !replyCompleted) restoreArmedPill(convId, pill);
        if (error instanceof TypeError) {
          showToast(t('chat.errorNetwork'), 'error');
        } else {
          const message = error instanceof Error ? error.message : String(error);
          showToast(message || t('chat.errorGeneral'), 'error');
        }
        // 上游中途出错/断网时服务端可能已落库部分回复，尽力拉回显示
        try {
          await refreshMessagesForConversation(streamConversationId);
        } catch { /* 网络已异常，静默 */ }
        settleStream();
        onFailureCleanup?.();
      }
    } finally {
      settleStream();
    }
  }, [
    markSkipNextScroll,
    watchRegeneratedReplies,
    maybeAutoGenerateImageFromMessages,
    pollMemoryTask,
    refreshMessagesForConversation,
    showToast,
    t,
    touchConversation,
  ]);

  const handleContinue = useCallback(async (messageId: string) => {
    const convId = chatRuntimeStore.getActiveContext().convId;
    if (!convId || chatRuntimeStore.isStreaming(convId)) return;

    const currentMessages = getCachedMessagesSnapshot(convId)?.messages ?? [];
    const targetMessage = currentMessages.find(message => message.id === messageId && message.role === 'assistant');
    if (!targetMessage) return;

    await sendChatStream({
      mode: 'continue',
      convId,
      continueAssistantId: messageId,
      initialStreamingText: targetMessage.content,
    });
  }, [sendChatStream]);

  const handleRegenerate = useCallback(async (messageId: string) => {
    const convId = chatRuntimeStore.getActiveContext().convId;
    if (!convId || chatRuntimeStore.isStreaming(convId)) return;

    const currentMessages = getCachedMessagesSnapshot(convId)?.messages ?? [];
    const targetIndex = currentMessages.findIndex(message => message.id === messageId);
    if (targetIndex === -1) return;
    const userMessage = [...currentMessages.slice(0, targetIndex)]
      .reverse()
      .find(message => message.role === 'user');
    if (!userMessage) return;

    await sendChatStream({
      mode: 'regenerate',
      convId,
      content: userMessage.content,
      regenerateAssistantId: messageId,
    });
  }, [sendChatStream]);

  const handleRegenerateFromHere = useCallback(async (
    userMessageId: string,
    contentOverride?: string,
    conversationIdOverride?: string,
  ) => {
    const convId = conversationIdOverride ?? chatRuntimeStore.getActiveContext().convId;
    if (!convId || chatRuntimeStore.isStreaming(convId)) return;

    const currentMessages = getCachedMessagesSnapshot(convId)?.messages ?? [];
    const userMessageIndex = currentMessages.findIndex(message => message.id === userMessageId);
    if (userMessageIndex === -1) return;
    const userContent = contentOverride ?? currentMessages[userMessageIndex].content;
    // 只认「紧挨着的下一条」是否为 assistant；中间角色被删后下一条往往是 user，不能误抓更后面的 assistant
    const immediateNext = currentMessages[userMessageIndex + 1];
    const nextAssistant = immediateNext?.role === 'assistant' ? immediateNext : undefined;

    if (nextAssistant) {
      await sendChatStream({
        mode: 'regenerate',
        convId,
        content: userContent,
        regenerateAssistantId: nextAssistant.id,
      });
    } else {
      await sendChatStream({
        mode: 'insert',
        convId,
        content: userContent,
        insertAfterUserMessageId: userMessageId,
      });
    }
  }, [sendChatStream]);

  const handleEditAndRegenerate = useCallback(async (
    id: string,
    content: string,
    attachments?: Array<{ type: string; name: string; data?: string; url?: string; mimeType: string }>,
    conversationIdOverride?: string,
  ): Promise<boolean> => {
    const active = chatRuntimeStore.getActiveContext();
    const viewConversationId = conversationIdOverride ?? active.convId;
    if (!viewConversationId || chatRuntimeStore.isStreaming(viewConversationId)) return false;
    if (active.characterId && chatRuntimeStore.getCharFlags(active.characterId).duplicating) return false;
    const saved = await handleEditMessage(id, content, attachments, viewConversationId);
    if (!saved) return false;
    // 保存成功后立刻启动重生成，不阻塞编辑框关闭
    void handleRegenerateFromHere(id, content, viewConversationId);
    return true;
  }, [handleEditMessage, handleRegenerateFromHere]);

  const handleSwitchVersion = useCallback(async (
    messageId: string,
    versionIndex: number,
    conversationIdOverride?: string,
  ) => {
    const viewConversationId = conversationIdOverride ?? chatRuntimeStore.getActiveContext().convId;
    if (!viewConversationId) return;
    try {
      const response = await parseJsonResponse<Message & { deletedUrls?: string[] }>(await fetch(`/api/messages/${messageId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activeVersion: versionIndex }),
      }));
      const { deletedUrls = [], ...updated } = response;
      await invalidateDeletedImageBlobs(deletedUrls);
      chatRuntimeStore.clearStreamingUsage(viewConversationId);
      updateMessagesForConversation(viewConversationId, messages => messages.map(message => (
        message.id === messageId
          ? scopeMessageToConversationView(updated, viewConversationId, message)
          : message
      )));
      await refreshMessageCountsForConversation(viewConversationId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('common.operationFailed'), 'error');
    }
  }, [refreshMessageCountsForConversation, showToast, t, updateMessagesForConversation]);

  /** 按会话内的搜索标识同步，保留等待响应期间收到的新资料。 */
  const handleDeleteWebSearch = useCallback(async (assistantId: string, searchId: string | null, conversationIdOverride?: string) => {
    const viewConversationId = conversationIdOverride ?? chatRuntimeStore.getActiveContext().convId;
    if (!viewConversationId) return;
    const params = new URLSearchParams({ conversation_id: viewConversationId, search_id: searchId ?? '' });
    try {
      const data = await parseJsonResponse<{
        ok: boolean;
        cleared: string[];
        clearedSearchData: boolean;
        searchId: string | null;
      }>(await fetch(
        `/api/messages/${assistantId}/web-search?${params}`,
        { method: 'DELETE', headers: { 'Content-Type': 'application/json' } },
      ));
      if (!data.ok || !Array.isArray(data.cleared)) throw new Error(t('message.webSearchDeleteFailed'));
      if (data.cleared.length === 0) return;
      const cleared = new Set(data.cleared);
      markSkipNextScroll(viewConversationId);
      updateMessagesForConversation(viewConversationId, messages => messages.map(message => {
        if (!cleared.has(message.id)) return message;
        const metadata = { ...message.metadata };
        if (message.role === 'user') {
          if (metadata.web_search?.search_id !== data.searchId) return message;
          delete metadata.web_search;
        } else {
          if ((metadata.web_search_id || null) !== data.searchId) return message;
          delete metadata.web_search_id;
          delete metadata.web_search_sources;
        }
        return { ...message, metadata };
      }));
      if (!data.clearedSearchData) showToast(t('message.webSearchDeleteSourcesOnly'), 'info');
    } catch (err) {
      if (err instanceof HttpResponseError && err.status === 409) {
        showToast(t('message.webSearchDeleteConflict'), 'error');
        await refreshMessagesForConversation(viewConversationId).catch(() => undefined);
        return;
      }
      showToast(err instanceof Error ? err.message : t('message.webSearchDeleteFailed'), 'error');
    }
  }, [markSkipNextScroll, refreshMessagesForConversation, showToast, t, updateMessagesForConversation]);

  return {
    sendChatStream,
    handleEditMessage,
    handleEditAndRegenerate,
    handleDeleteMessage,
    handleDeleteMessages,
    handleContinue,
    handleRegenerate,
    handleRegenerateFromHere,
    handleSwitchVersion,
    handleDeleteWebSearch,
  };
}

export type UseChatMessageActionsResult = ReturnType<typeof useChatMessageActions>;

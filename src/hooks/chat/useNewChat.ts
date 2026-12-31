import { useCallback, useLayoutEffect, useRef } from 'react';
import type { Character, Conversation, Message } from '@/types';
import { writeCachedMessages } from '@/lib/chat-message-cache';
import {
  hasCharacterContext,
  prependCharacterConversation,
  writeCharacterContext,
} from '@/lib/character-context-cache';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { renderCharacterGreeting } from '@/lib/st-macros';
import type { UseConversationLoaderResult } from './useConversationLoader';

type UseNewChatOptions = {
  character: Character | null;
  userName?: string;
  clientTimezone?: string;
  getNavigationGeneration?: () => number;
  onManualConversationNavigation?: () => void;
  selectActiveConvId: (conversationId: string | null) => void;
  finishConversationListUpdate?: (characterId: string) => void;
  refreshConversationState: UseConversationLoaderResult['refreshConversationState'];
  showToast: (message: string, type?: 'error' | 'info') => void;
  t: (key: string) => string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 校验 POST /api/conversations 响应形状；自动建对话路径也复用此函数。 */
export function parseConversation(data: unknown): Conversation {
  if (!isRecord(data)
    || typeof data.id !== 'string'
    || typeof data.character_id !== 'string'
    || typeof data.title !== 'string'
    || typeof data.ignore_memory !== 'number'
    || typeof data.created_at !== 'string'
    || typeof data.updated_at !== 'string') {
    throw new Error('Invalid conversation response');
  }
  return data as unknown as Conversation;
}

function parseGreetingMessage(data: unknown, conversationId: string): Message {
  if (!isRecord(data)
    || typeof data.id !== 'string'
    || data.conversation_id !== conversationId
    || !['user', 'assistant', 'system'].includes(String(data.role))
    || typeof data.content !== 'string'
    || typeof data.token_count !== 'number'
    || typeof data.created_at !== 'string'
    || !isRecord(data.metadata)) {
    throw new Error('Invalid greeting response');
  }
  return data as unknown as Message;
}

function initializeEmptyMessages(conversationId: string): void {
  writeCachedMessages(conversationId, {
    messages: [],
    hasMore: false,
    oldestSeq: null,
    unextractedCount: 0,
    totalTokens: 0,
  });
}

export function useNewChat({
  character,
  userName,
  clientTimezone,
  getNavigationGeneration,
  onManualConversationNavigation,
  selectActiveConvId,
  finishConversationListUpdate,
  refreshConversationState,
  showToast,
  t,
}: UseNewChatOptions) {
  const characterId = character?.id ?? null;
  const scopeRef = useRef(0);
  useLayoutEffect(() => {
    scopeRef.current += 1;
    return () => {
      scopeRef.current += 1;
      if (characterId) {
        chatRuntimeStore.setCharFlag(characterId, 'creating', false);
      }
    };
  }, [characterId]);

  const handleNewChat = useCallback(async () => {
    if (!character) return;
    const originCharacterId = character.id;
    if (chatRuntimeStore.getCharFlags(originCharacterId).creating) return;
    onManualConversationNavigation?.();

    const scope = scopeRef.current;
    const isCurrent = () => scope === scopeRef.current;
    const readNavigation = getNavigationGeneration ?? chatRuntimeStore.getActiveContext;
    const navigationAtStart = readNavigation();
    chatRuntimeStore.setCharFlag(originCharacterId, 'creating', true);
    let seedingConvId: string | null = null;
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
      if (isCurrent()) finishConversationListUpdate?.(originCharacterId);
      // 若角色有开场白，在选中对话前先打开 seedingGreeting 围栏，
      // 阻止 useMessagePaging 立刻发出冗余空 GET 把刚写入的开场白覆写掉。
      if (character.greeting) {
        seedingConvId = conversation.id;
        chatRuntimeStore.setConvFlag(conversation.id, 'seedingGreeting', true);
      }
      initializeEmptyMessages(conversation.id);
      let isNewSelectionCurrent: (() => boolean) | undefined;
      if (isCurrent() && readNavigation() === navigationAtStart) {
        selectActiveConvId(conversation.id);
        const selectedNavigation = readNavigation();
        isNewSelectionCurrent = () => readNavigation() === selectedNavigation;
      }

      if (character.greeting) {
        try {
          const browserTimeZone = typeof Intl !== 'undefined'
            ? Intl.DateTimeFormat().resolvedOptions().timeZone
            : undefined;
          const greetingContent = renderCharacterGreeting(character.greeting, character, {
            userName,
            timeZone: clientTimezone || browserTimeZone,
            seedBase: conversation.id,
          });
          const greetingResponse = await fetch('/api/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              conversation_id: conversation.id,
              role: 'assistant',
              content: greetingContent,
              token_count: 0,
            }),
          });
          const greetingMessage = parseGreetingMessage(
            await parseJsonResponse<unknown>(greetingResponse),
            conversation.id,
          );
          writeCachedMessages(conversation.id, {
            messages: [greetingMessage],
            hasMore: false,
            oldestSeq: typeof greetingMessage.seq === 'number' ? greetingMessage.seq : null,
            unextractedCount: 0,
            totalTokens: greetingMessage.token_count,
          });
        } catch (error) {
          if (isCurrent()) {
            showToast(`${t('chat.greetingCreateFailed')}: ${getErrorMessage(error)}`, 'error');
          }
        } finally {
          chatRuntimeStore.setConvFlag(conversation.id, 'seedingGreeting', false);
          seedingConvId = null;
        }
      }

      if (isCurrent()) {
        void refreshConversationState(isNewSelectionCurrent ? conversation.id : undefined, isNewSelectionCurrent);
      }
    } catch (error) {
      if (!isCurrent()) return;
      showToast(`${t('common.operationFailed')}: ${getErrorMessage(error)}`, 'error');
    } finally {
      if (seedingConvId) {
        chatRuntimeStore.setConvFlag(seedingConvId, 'seedingGreeting', false);
      }
      if (isCurrent()) {
        chatRuntimeStore.setCharFlag(originCharacterId, 'creating', false);
      }
    }
  }, [
    character,
    clientTimezone,
    finishConversationListUpdate,
    getNavigationGeneration,
    onManualConversationNavigation,
    refreshConversationState,
    selectActiveConvId,
    showToast,
    t,
    userName,
  ]);

  return { handleNewChat };
}

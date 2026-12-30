'use client';

import { useEffect, useRef } from 'react';
import { getCharacterListCache, setCharacterListCache } from '@/lib/character-list-cache';
import { showBrowserProactiveNotification } from '@/lib/notifications-client';

interface ProactiveUpdateItem {
  messageId: string;
  conversationId: string;
  characterId: string;
  characterName: string;
  avatarUrl: string | null;
  preview: string;
  createdAt: string;
  unreadCount: number;
}

interface ProactiveUpdatesResponse {
  server_now: string;
  total_unread: number;
  unread_by_character: Record<string, number>;
  recent_proactive: ProactiveUpdateItem[];
}

interface UseProactivePresenceOptions {
  activeCharacterId: string | null;
  activeConversationId: string | null;
  onFocusConversation: (characterId: string, conversationId: string, messageId?: string) => void;
  pollIntervalMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 15_000;

export function useProactivePresence({
  activeCharacterId,
  activeConversationId,
  onFocusConversation,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}: UseProactivePresenceOptions): void {
  const sinceRef = useRef<string>(new Date().toISOString());
  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const activeCharRef = useRef(activeCharacterId);
  const activeConvRef = useRef(activeConversationId);
  const onFocusRef = useRef(onFocusConversation);

  useEffect(() => {
    activeCharRef.current = activeCharacterId;
    activeConvRef.current = activeConversationId;
    onFocusRef.current = onFocusConversation;
  }, [activeCharacterId, activeConversationId, onFocusConversation]);

  // 监听 Service Worker 点击推送通知后的 OPEN_CONVERSATION 消息
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    const handleMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        characterId?: string;
        conversationId?: string;
        messageId?: string | null;
      } | null;
      if (data?.type === 'OPEN_CONVERSATION' && data.characterId && data.conversationId) {
        onFocusRef.current(data.characterId, data.conversationId, data.messageId ?? undefined);
      }
    };
    navigator.serviceWorker.addEventListener('message', handleMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleMessage);
  }, []);

  // 周期性同步未读数与新到达的主动消息；绝不自动弹权限请求
  useEffect(() => {
    let cancelled = false;

    const poll = async () => {
      try {
        const res = await fetch(`/api/proactive/updates?since=${encodeURIComponent(sinceRef.current)}`);
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as ProactiveUpdatesResponse;
        if (cancelled) return;

        if (data.server_now) {
          sinceRef.current = data.server_now;
        }

        // 将最新未读数同步到侧栏角色列表缓存
        const cached = getCharacterListCache();
        if (cached) {
          const unreadMap = data.unread_by_character || {};
          let changed = false;
          const next = cached.map((char) => {
            const nextUnread = unreadMap[char.id] ?? 0;
            if ((char.unread_count ?? 0) !== nextUnread) {
              changed = true;
              return { ...char, unread_count: nextUnread };
            }
            return char;
          });
          if (changed) {
            setCharacterListCache(next);
          }
        }

        // 对新到达的主动消息：如果标签页在后台或不在当前对话，按用户 opt-in 发出浏览器通知
        for (const item of data.recent_proactive || []) {
          if (seenMessageIdsRef.current.has(item.messageId)) continue;
          seenMessageIdsRef.current.add(item.messageId);
          if (seenMessageIdsRef.current.size > 100) {
            const first = seenMessageIdsRef.current.values().next().value;
            if (first) seenMessageIdsRef.current.delete(first);
          }

          const isViewingThisConv =
            typeof document !== 'undefined'
            && document.visibilityState === 'visible'
            && activeCharRef.current === item.characterId
            && activeConvRef.current === item.conversationId;

          if (!isViewingThisConv) {
            showBrowserProactiveNotification({
              title: item.characterName,
              body: item.preview,
              icon: item.avatarUrl,
              tag: `proactive-${item.conversationId}`,
              onClick: () => {
                onFocusRef.current(item.characterId, item.conversationId, item.messageId);
              },
            });
          }
        }
      } catch {
        /* 后台轮询静默忽略网络抖动 */
      }
    };

    const timer = window.setInterval(() => { void poll(); }, pollIntervalMs);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pollIntervalMs]);
}

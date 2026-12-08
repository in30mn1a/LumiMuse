import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { Character, MemoryListItem } from '@/types';
import { formatTemplate } from '@/lib/i18n';
import { fetchMessagesPage } from '@/lib/chat-stream-client';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { updateCharacterMemories } from '@/lib/character-context-cache';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';
import { fetchCharacterMemoryList } from '@/lib/memory-list-client';

type MemoryExtractStatus = 'idle' | 'extracting' | 'done' | 'failed';

type MemoryTaskStatusResponse = {
  status: string;
  mergeCount: number;
  retryCount?: number;
  errorMessage?: string | null;
  updatedAt: string | null;
};

type UseMemoryTaskPollingOptions = {
  activeConvId: string | null;
  /** 兼容测试注入；未传时直接读取 chatRuntimeStore.getActiveContext() */
  activeConvIdRef?: MutableRefObject<string | null>;
  characterRef?: MutableRefObject<Character | null>;
  setMemories?: Dispatch<SetStateAction<MemoryListItem[]>>;
  showToast: (message: string, type?: 'info' | 'error') => void;
  t: (key: string) => string;
  updateServerCounts: (conversationId: string, unextractedCount?: number, totalTokens?: number) => void;
};

const isAbortError = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';

export function useMemoryTaskPolling({
  activeConvId,
  activeConvIdRef,
  characterRef,
  setMemories,
  showToast,
  t,
  updateServerCounts,
}: UseMemoryTaskPollingOptions) {
  // 状态按对话分开存：ChatView 切换对话/角色时不重新挂载，若只存一份，
  // 提取中途切走后旧对话的完成结果不会回写，新对话会一直卡在 'extracting'（并禁用手动提取）。
  const [statusByConv, setStatusByConv] = useState<Record<string, MemoryExtractStatus>>({});
  const memoryExtractStatus: MemoryExtractStatus = (activeConvId && statusByConv[activeConvId]) || 'idle';
  const seenMemoryTaskRef = useRef<Record<string, string>>({});
  const pollAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const extractStatusTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // 按角色记录最近一次记忆列表刷新序号，阻止同角色并发提取时迟到的旧列表覆盖更新结果
  const memoryRefreshSeqByCharRef = useRef<Map<string, number>>(new Map());

  const getCurrentActiveConvId = useCallback(
    () => (activeConvIdRef ? activeConvIdRef.current : chatRuntimeStore.getActiveContext().convId),
    [activeConvIdRef],
  );
  const getCurrentCharacterId = useCallback(
    () => (characterRef ? (characterRef.current?.id ?? null) : chatRuntimeStore.getActiveContext().characterId),
    [characterRef],
  );

  useEffect(() => () => {
    for (const controller of pollAbortControllersRef.current.values()) {
      controller.abort();
    }
    pollAbortControllersRef.current.clear();
    for (const timer of extractStatusTimersRef.current.values()) clearTimeout(timer);
    extractStatusTimersRef.current.clear();
  }, []);

  const setConvStatus = useCallback((convId: string, status: MemoryExtractStatus) => {
    setStatusByConv(prev => {
      if ((prev[convId] ?? 'idle') === status) return prev;
      const next = { ...prev };
      if (status === 'idle') delete next[convId];
      else next[convId] = status;
      return next;
    });
  }, []);

  const clearStatusTimer = useCallback((convId: string) => {
    const timer = extractStatusTimersRef.current.get(convId);
    if (timer) clearTimeout(timer);
    extractStatusTimersRef.current.delete(convId);
  }, []);

  /** 对话删除时立刻取消该对话的后台轮询与状态重置定时器。 */
  const cancelMemoryPoll = useCallback((convId: string) => {
    const controller = pollAbortControllersRef.current.get(convId);
    if (controller) {
      controller.abort();
      pollAbortControllersRef.current.delete(convId);
    }
    clearStatusTimer(convId);
    delete seenMemoryTaskRef.current[convId];
    setConvStatus(convId, 'idle');
  }, [clearStatusTimer, setConvStatus]);

  // 只要整对话的两个计数：服务端首页请求不论 limit 多少都算它们，limit: 1 免得为两个数字拉整页消息。
  // 返回 Promise 供 pollMemoryTask await，确保对话删除时 cancelMemoryPoll 仍能中止飞行中的计数请求。
  const refreshCounts = useCallback((convId: string, signal?: AbortSignal): Promise<void> => {
    return fetchMessagesPage(convId, { limit: 1, signal })
      .then(({ unextractedCount: uc, totalTokens: tt }) => {
        if (signal?.aborted) return;
        updateServerCounts(convId, uc, tt);
      })
      .catch(() => {});
  }, [updateServerCounts]);

  const scheduleStatusReset = useCallback((convId: string) => {
    clearStatusTimer(convId);
    extractStatusTimersRef.current.set(convId, setTimeout(() => {
      extractStatusTimersRef.current.delete(convId);
      setConvStatus(convId, 'idle');
    }, 3000));
  }, [clearStatusTimer, setConvStatus]);

  const pollMemoryTask = useCallback(async (convId: string, characterIdOverride?: string | null) => {
    pollAbortControllersRef.current.get(convId)?.abort();
    const controller = new AbortController();
    pollAbortControllersRef.current.set(convId, controller);
    const originCharacterId = characterIdOverride !== undefined
      ? characterIdOverride
      : getCurrentCharacterId();

    try {
      setConvStatus(convId, 'extracting');
      clearStatusTimer(convId);

      const pollOnce = async (): Promise<{
        finished: boolean;
        status: string;
        retryCount: number;
        errorMessage: string | null;
        updatedAt: string | null;
      }> => {
        const response = await fetch(`/api/memory-tasks?conversation_id=${encodeURIComponent(convId)}`, { signal: controller.signal });
        const parsed = await parseJsonResponse<MemoryTaskStatusResponse>(response);
        const isFinished = parsed.status === 'done' || parsed.status === 'failed' || parsed.status === 'idle';

        if (parsed.status === 'done' && parsed.mergeCount > 0) {
          const taskKey = parsed.updatedAt ? `${parsed.status}:${parsed.updatedAt}` : parsed.status;
          if (seenMemoryTaskRef.current[convId] !== taskKey) {
            seenMemoryTaskRef.current[convId] = taskKey;
            const currentCharId = getCurrentCharacterId();
            if (getCurrentActiveConvId() === convId || (originCharacterId && currentCharId === originCharacterId)) {
              showToast(formatTemplate(t('chat.memoryUpdated'), { count: parsed.mergeCount }), 'info');
            }
          }
        }

        return {
          finished: isFinished,
          status: parsed.status,
          retryCount: parsed.retryCount || 0,
          errorMessage: parsed.errorMessage || null,
          updatedAt: parsed.updatedAt,
        };
      };

      // 轮询上限 200 次（约 7 分钟，1.5s 间隔 + 网络往返）
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (controller.signal.aborted) return;

        let result: Awaited<ReturnType<typeof pollOnce>>;
        try {
          result = await pollOnce();
        } catch (error) {
          if (isAbortError(error)) return;
          showToast(`${t('common.loadFailed')}: ${getErrorMessage(error)}`, 'error');
          setConvStatus(convId, 'failed');
          scheduleStatusReset(convId);
          return;
        }

        const { finished, status, retryCount, errorMessage, updatedAt } = result;
        if (finished) {
          setConvStatus(convId, status === 'done' ? 'done' : status === 'failed' ? 'failed' : 'idle');

          if (status === 'done') {
            if (originCharacterId) {
              const refreshSeq = (memoryRefreshSeqByCharRef.current.get(originCharacterId) ?? 0) + 1;
              memoryRefreshSeqByCharRef.current.set(originCharacterId, refreshSeq);
              try {
                const list = await fetchCharacterMemoryList(originCharacterId, { signal: controller.signal });
                if (
                  !controller.signal.aborted
                  && memoryRefreshSeqByCharRef.current.get(originCharacterId) === refreshSeq
                ) {
                  // 写入角色上下文缓存后，同角色下所有对话（含中途切过去的兄弟对话）都会自动刷新记忆列表
                  updateCharacterMemories(originCharacterId, list);
                  if (getCurrentCharacterId() === originCharacterId) {
                    setMemories?.(list);
                  }
                }
              } catch (error) {
                if (
                  !isAbortError(error)
                  && memoryRefreshSeqByCharRef.current.get(originCharacterId) === refreshSeq
                  && getCurrentActiveConvId() === convId
                  && getCurrentCharacterId() === originCharacterId
                ) {
                  showToast(`${t('common.loadFailed')}: ${getErrorMessage(error)}`, 'error');
                }
              }
            }
          } else if (status === 'failed' && getCurrentActiveConvId() === convId) {
            const taskKey = updatedAt ? `${status}:${updatedAt}` : status;
            if (seenMemoryTaskRef.current[convId] !== taskKey) {
              seenMemoryTaskRef.current[convId] = taskKey;
              const failureError = errorMessage?.trim() || t('chat.extractFailed');
              showToast(formatTemplate(t('chat.memoryExtractFailedDetail'), {
                error: failureError,
                retryCount: retryCount > 0 ? retryCount : 0,
              }), 'error');
            }
          }

          await refreshCounts(convId, controller.signal);
          if (!controller.signal.aborted) {
            scheduleStatusReset(convId);
          }
          return;
        }

        await new Promise(resolve => setTimeout(resolve, 1500));
        if (controller.signal.aborted) return;
      }

      setConvStatus(convId, 'failed');
      await refreshCounts(convId, controller.signal);
      if (!controller.signal.aborted) {
        scheduleStatusReset(convId);
      }
    } finally {
      if (pollAbortControllersRef.current.get(convId) === controller) {
        pollAbortControllersRef.current.delete(convId);
      }
    }
  }, [
    clearStatusTimer,
    getCurrentActiveConvId,
    getCurrentCharacterId,
    refreshCounts,
    scheduleStatusReset,
    setConvStatus,
    setMemories,
    showToast,
    t,
  ]);

  return {
    memoryExtractStatus,
    pollMemoryTask,
    cancelMemoryPoll,
  };
}

export type UseMemoryTaskPollingResult = ReturnType<typeof useMemoryTaskPolling>;

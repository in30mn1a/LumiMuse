import { useCallback, useEffect, useRef, useState } from 'react';
import { parseJsonResponse } from '@/lib/http';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';

export type CompactionIndicatorStatus = 'idle' | 'compacting' | 'done';

type CompactionStatusResponse = {
  status: 'idle' | 'compacting' | 'done' | 'failed';
  mode: 'auto' | 'manual' | null;
  summaryId: string | null;
  summarizedCount: number;
  errorMessage: string | null;
  updatedAt: string | null;
};

type UseCompactionPollingOptions = {
  activeConvId: string | null;
  refreshMessagesForConversation: (conversationId: string) => Promise<unknown>;
};

const isAbortError = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';

export function useCompactionPolling({
  activeConvId,
  refreshMessagesForConversation,
}: UseCompactionPollingOptions) {
  const [statusByConv, setStatusByConv] = useState<Record<string, CompactionIndicatorStatus>>({});
  const compactionStatus: CompactionIndicatorStatus = (activeConvId && statusByConv[activeConvId]) || 'idle';
  const seenSummaryIdRef = useRef<Record<string, string>>({});
  const pollAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const statusTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => () => {
    for (const controller of pollAbortControllersRef.current.values()) {
      controller.abort();
    }
    pollAbortControllersRef.current.clear();
    for (const timer of statusTimersRef.current.values()) clearTimeout(timer);
    statusTimersRef.current.clear();
  }, []);

  const setConvStatus = useCallback((convId: string, status: CompactionIndicatorStatus) => {
    setStatusByConv(prev => {
      if ((prev[convId] ?? 'idle') === status) return prev;
      const next = { ...prev };
      if (status === 'idle') delete next[convId];
      else next[convId] = status;
      return next;
    });
  }, []);

  const clearStatusTimer = useCallback((convId: string) => {
    const timer = statusTimersRef.current.get(convId);
    if (timer) clearTimeout(timer);
    statusTimersRef.current.delete(convId);
  }, []);

  const cancelCompactionPoll = useCallback((convId: string) => {
    const controller = pollAbortControllersRef.current.get(convId);
    if (controller) {
      controller.abort();
      pollAbortControllersRef.current.delete(convId);
    }
    clearStatusTimer(convId);
    setConvStatus(convId, 'idle');
  }, [clearStatusTimer, setConvStatus]);

  const scheduleStatusReset = useCallback((convId: string) => {
    clearStatusTimer(convId);
    statusTimersRef.current.set(convId, setTimeout(() => {
      statusTimersRef.current.delete(convId);
      setConvStatus(convId, 'idle');
    }, 3000));
  }, [clearStatusTimer, setConvStatus]);

  const pollCompactionTask = useCallback(async (convId: string) => {
    pollAbortControllersRef.current.get(convId)?.abort();
    const controller = new AbortController();
    pollAbortControllersRef.current.set(convId, controller);

    try {
      setConvStatus(convId, 'compacting');
      clearStatusTimer(convId);

      // 轮询上限 120 次（约 3 分钟，1.5s 间隔）
      for (let attempt = 0; attempt < 120; attempt += 1) {
        if (controller.signal.aborted) return;

        let parsed: CompactionStatusResponse;
        try {
          const response = await fetch(`/api/summarize?conversation_id=${encodeURIComponent(convId)}`, {
            signal: controller.signal,
          });
          parsed = await parseJsonResponse<CompactionStatusResponse>(response);
        } catch (error) {
          if (isAbortError(error)) return;
          setConvStatus(convId, 'idle');
          return;
        }

        if (parsed.status === 'done') {
          if (parsed.summaryId && seenSummaryIdRef.current[convId] !== parsed.summaryId) {
            seenSummaryIdRef.current[convId] = parsed.summaryId;
            chatRuntimeStore.clearStreamingUsage(convId);
            await refreshMessagesForConversation(convId).catch(() => {});
          }
          if (!controller.signal.aborted) {
            setConvStatus(convId, 'done');
            scheduleStatusReset(convId);
          }
          return;
        }

        if (parsed.status === 'failed' || parsed.status === 'idle') {
          setConvStatus(convId, 'idle');
          return;
        }

        await new Promise(resolve => setTimeout(resolve, 1500));
        if (controller.signal.aborted) return;
      }

      setConvStatus(convId, 'idle');
    } finally {
      if (pollAbortControllersRef.current.get(convId) === controller) {
        pollAbortControllersRef.current.delete(convId);
      }
    }
  }, [clearStatusTimer, refreshMessagesForConversation, scheduleStatusReset, setConvStatus]);

  return {
    compactionStatus,
    pollCompactionTask,
    cancelCompactionPoll,
  };
}

export type UseCompactionPollingResult = ReturnType<typeof useCompactionPolling>;

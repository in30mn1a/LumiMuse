import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  chatRuntimeStore,
  IDLE_CONV_RUNTIME,
  type BeginStreamOptions,
  type FinishStreamOptions,
  type StreamAbortReason,
} from '@/lib/chat-runtime-store';

type UseChatStreamingOptions = {
  activeConvId: string | null;
};

const noopSubscribe = () => () => {};

export function useChatStreaming({ activeConvId }: UseChatStreamingOptions) {
  const subscribeConv = useCallback(
    (listener: () => void) => (activeConvId ? chatRuntimeStore.subscribeConv(activeConvId, listener) : noopSubscribe()),
    [activeConvId],
  );
  const getConvSnapshot = useCallback(
    () => (activeConvId ? chatRuntimeStore.getConvSnapshot(activeConvId) : IDLE_CONV_RUNTIME),
    [activeConvId],
  );

  const convRuntime = useSyncExternalStore(
    subscribeConv,
    getConvSnapshot,
    chatRuntimeStore.getServerConvSnapshot,
  );
  const activeStreams = useSyncExternalStore(
    chatRuntimeStore.subscribeActiveStreams,
    chatRuntimeStore.getActiveStreamsSnapshot,
    chatRuntimeStore.getServerActiveStreamsSnapshot,
  );

  const streamingTargetId = convRuntime.regenerateAssistantId;
  const streamingInsertAfterUserId = convRuntime.insertAfterUserId;
  const hiddenMessageId = streamingTargetId;
  const isLoading = convRuntime.streaming;
  const streamingConvId = convRuntime.streaming && activeConvId ? activeConvId : null;
  const convUsage = convRuntime.streamingUsage;
  const streamingUsage = useMemo(
    () => (activeConvId && convUsage ? { convId: activeConvId, usage: convUsage } : null),
    [activeConvId, convUsage],
  );

  const clearStreamingText = useCallback(() => {
    chatRuntimeStore.clearStreamingText(activeConvId);
  }, [activeConvId]);

  const scheduleStreamingText = useCallback((convId: string, text: string, token?: number) => {
    chatRuntimeStore.scheduleStreamingText(convId, text, token);
  }, []);

  const handleStop = useCallback(() => {
    const currentConvId = chatRuntimeStore.getActiveContext().convId ?? activeConvId;
    if (!currentConvId) return;
    chatRuntimeStore.abortStream(currentConvId, 'user');
  }, [activeConvId]);

  const beginStream = useCallback((convId: string, options?: BeginStreamOptions) => {
    return chatRuntimeStore.beginStream(convId, options);
  }, []);

  const finishStream = useCallback((convId: string, options?: FinishStreamOptions & { token?: number }) => {
    chatRuntimeStore.finishStream(convId, options);
  }, []);

  const abortStream = useCallback((convId: string, reason: StreamAbortReason = 'user') => {
    return chatRuntimeStore.abortStream(convId, reason);
  }, []);

  return {
    streamingText: convRuntime.streamingText,
    hiddenMessageId,
    streamingTargetId,
    streamingInsertAfterUserId,
    isLoading,
    isStreamingHere: convRuntime.streaming,
    webSearchingHere: convRuntime.webSearching,
    streamingUsage,
    streamingConvId,
    activeStreams,
    clearStreamingText,
    scheduleStreamingText,
    handleStop,
    beginStream,
    finishStream,
    abortStream,
  };
}

export type UseChatStreamingResult = ReturnType<typeof useChatStreaming>;

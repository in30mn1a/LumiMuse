import { useCallback, useSyncExternalStore } from 'react';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';

/** 同一份对话快照用于流式回复生命周期、总结和历史翻页，不订阅流式正文逐帧更新与其他对话的更新。 */
export function useConversationRuntime(activeConvId: string | null) {
  return useSyncExternalStore(
    useCallback((listener: () => void) => chatRuntimeStore.subscribeConv(activeConvId, listener), [activeConvId]),
    useCallback(() => chatRuntimeStore.getConvSnapshot(activeConvId), [activeConvId]),
    chatRuntimeStore.getServerConvSnapshot,
  );
}

/** 仅订阅当前对话的流式正文更新，供流式气泡就地消费，避免触发外层对话树 60fps 重渲染。 */
export function useStreamingText(activeConvId: string | null): string {
  return useSyncExternalStore(
    useCallback((listener: () => void) => chatRuntimeStore.subscribeStreamingText(activeConvId, listener), [activeConvId]),
    useCallback(() => chatRuntimeStore.getStreamingText(activeConvId), [activeConvId]),
    chatRuntimeStore.getServerStreamingText,
  );
}

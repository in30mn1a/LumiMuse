import { useCallback, useSyncExternalStore } from 'react';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';

/** 同一份对话快照用于流式回复、总结和历史翻页，不订阅其他对话的更新。 */
export function useConversationRuntime(activeConvId: string | null) {
  return useSyncExternalStore(
    useCallback((listener: () => void) => chatRuntimeStore.subscribeConv(activeConvId, listener), [activeConvId]),
    useCallback(() => chatRuntimeStore.getConvSnapshot(activeConvId), [activeConvId]),
    chatRuntimeStore.getServerConvSnapshot,
  );
}

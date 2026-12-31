'use client';

import { memo, useLayoutEffect, useMemo } from 'react';
import type { Message } from '@/types';
import { useStreamingText } from '@/hooks/chat/useConversationRuntime';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';
import { stripInlinePrompt } from '@/lib/inline-image-prompt';
import { useTranslation } from '@/lib/i18n-context';
import MessageBubble from './MessageBubble';

interface Props {
  activeConvId: string | null;
  characterName: string;
  avatarUrl: string | null;
  renderMarkdown: boolean;
  isStreamingHere: boolean;
  webSearching: boolean;
}

/**
 * 独立订阅当前对话 streamingText 的流式气泡。
 * 文本逐帧刷新只触发该组件重渲染，不唤醒外层 ChatView / ChatHeader / ChatInput。
 */
function StreamingMessageBubbleImpl({
  activeConvId,
  characterName,
  avatarUrl,
  renderMarkdown,
  isStreamingHere,
  webSearching,
}: Props) {
  const { t } = useTranslation();
  const streamingText = useStreamingText(activeConvId);

  const streamingMessage = useMemo<Message>(() => ({
    id: 'streaming',
    conversation_id: activeConvId ?? '',
    role: 'assistant',
    content: isStreamingHere ? stripInlinePrompt(streamingText) : '',
    token_count: 0,
    created_at: '',
    metadata: {},
  }), [activeConvId, isStreamingHere, streamingText]);

  // 正文提交进 DOM 后、浏览器绘制前同步通知贴底跟随，避免晚一帧露出底部空白。
  useLayoutEffect(() => {
    chatRuntimeStore.notifyStreamingCommit();
  }, [streamingText]);

  return (
    <div className="mb-4">
      <MessageBubble
        message={streamingMessage}
        characterName={characterName}
        avatarUrl={avatarUrl}
        showTimestamps={false}
        renderMarkdown={renderMarkdown}
        isStreaming
        isLoading={isStreamingHere ? !streamingText : true}
        loadingLabel={webSearching ? t('chat.webSearching') : undefined}
      />
    </div>
  );
}

const StreamingMessageBubble = memo(StreamingMessageBubbleImpl);
export default StreamingMessageBubble;

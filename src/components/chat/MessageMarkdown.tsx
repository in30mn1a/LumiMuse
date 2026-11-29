'use client';

import { memo, useMemo } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { rehypeChatText, remarkChat } from '@/lib/message-markdown';
import type { TextHighlightRange } from '@/lib/text-highlight';
import ErrorBoundary from '@/components/ui/ErrorBoundary';

// singleTilde 关掉：「好呀~你来啦~」是语气，不是删除线
const REMARK_PLUGINS: Options['remarkPlugins'] = [[remarkGfm, { singleTilde: false }], remarkChat];

const COMPONENTS: Components = {
  a: ({ href, title, children }) => <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>,
};

interface Props {
  content: string;
  highlightRanges?: readonly TextHighlightRange[] | null;
}

function MessageMarkdown({ content, highlightRanges }: Props) {
  const rehypePlugins = useMemo<Options['rehypePlugins']>(() => [[rehypeChatText, highlightRanges]], [highlightRanges]);
  return (
    // 上千层嵌套引用这类内容会让解析爆栈：只让这一条退回原文，别拖垮整个消息列表
    <ErrorBoundary fallback={content}>
      <div className="message-markdown">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={rehypePlugins} components={COMPONENTS}>
          {content.replace(/^\uFEFF/, '') /* 解析器不把 BOM 计入坐标，留着会让按源码还原的文字错位 */}
        </ReactMarkdown>
      </div>
    </ErrorBoundary>
  );
}

// 气泡会因悬停、复制状态等重渲染，正文没变就不重新解析
export default memo(MessageMarkdown);

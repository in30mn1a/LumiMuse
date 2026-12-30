'use client';

import { memo, useMemo } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { rehypeChatText, remarkChat } from '@/lib/message-markdown';
import { parseDisplayBlocks } from '@/lib/display-blocks';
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

function MarkdownSegment({
  content,
  rehypePlugins,
}: {
  content: string;
  rehypePlugins: Options['rehypePlugins'];
}) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={rehypePlugins} components={COMPONENTS}>
      {content.replace(/^\uFEFF/, '') /* 解析器不把 BOM 计入坐标，留着会让按源码还原的文字错位 */}
    </ReactMarkdown>
  );
}

function MessageMarkdown({ content, highlightRanges }: Props) {
  const segments = useMemo(() => parseDisplayBlocks(content), [content]);
  const hasCollapsible = segments.length > 1 || segments[0]?.type === 'collapsible';
  // Collapsible blocks split source text into multiple fragments, so raw source offsets
  // only apply cleanly when rendering a single unbroken markdown segment.
  const effectiveHighlights = hasCollapsible ? null : highlightRanges;
  const rehypePlugins = useMemo<Options['rehypePlugins']>(
    () => [[rehypeChatText, effectiveHighlights]],
    [effectiveHighlights],
  );
  const plainRehypePlugins = useMemo<Options['rehypePlugins']>(() => [[rehypeChatText, null]], []);

  return (
    // 上千层嵌套引用这类内容会让解析爆栈：只让这一条退回原文，别拖垮整个消息列表
    <ErrorBoundary fallback={content}>
      <div className="message-markdown">
        {!hasCollapsible ? (
          <MarkdownSegment content={content} rehypePlugins={rehypePlugins} />
        ) : (
          segments.map((segment, index) => {
            if (segment.type === 'collapsible') {
              return (
                <details
                  key={index}
                  open={segment.defaultOpen}
                  className="my-2 rounded-xl border border-border-light bg-surface-2/60 px-3 py-2 text-sm"
                >
                  <summary className="cursor-pointer select-none font-medium text-text-secondary hover:text-text-primary">
                    {segment.summary}
                  </summary>
                  <div className="mt-2 border-t border-border-light/70 pt-2">
                    <MarkdownSegment content={segment.content} rehypePlugins={plainRehypePlugins} />
                  </div>
                </details>
              );
            }
            if (!segment.content.trim()) return null;
            return <MarkdownSegment key={index} content={segment.content} rehypePlugins={plainRehypePlugins} />;
          })
        )}
      </div>
    </ErrorBoundary>
  );
}

// 气泡会因悬停、复制状态等重渲染，正文没变就不重新解析
export default memo(MessageMarkdown);

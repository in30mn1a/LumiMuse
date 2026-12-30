import type { ReactNode } from 'react';

export type InlineNoticeTone = 'error' | 'warning' | 'status' | 'success';
export type InlineNoticeElement = 'p' | 'div' | 'span';

export interface InlineNoticeProps {
  tone: InlineNoticeTone;
  id?: string;
  as?: InlineNoticeElement;
  className?: string;
  children?: ReactNode;
}

function hasNoticeContent(children: ReactNode): boolean {
  if (children === null || children === undefined || typeof children === 'boolean') {
    return false;
  }
  if (typeof children === 'string') {
    return children.trim().length > 0;
  }
  if (Array.isArray(children)) {
    return children.some(hasNoticeContent);
  }
  return true;
}

/**
 * 轻量内联状态 / 错误提示原语：
 * - 始终保留挂载的 aria-live 容器（无内容时用 sr-only 隐藏而非 display:none/卸载），避免读屏器漏报首次出现的动态消息
 * - error 映射为 aria-live="assertive" + role="alert"（ARIA19）
 * - status / warning / success 映射为 aria-live="polite" + role="status"（ARIA22）
 */
export default function InlineNotice({
  tone,
  id,
  as = 'p',
  className = '',
  children,
}: InlineNoticeProps) {
  const Component = as;
  const isError = tone === 'error';
  const hasContent = hasNoticeContent(children);

  return (
    <Component
      id={id}
      role={hasContent ? (isError ? 'alert' : 'status') : undefined}
      aria-live={isError ? 'assertive' : 'polite'}
      aria-atomic="true"
      className={hasContent ? className : 'sr-only'}
    >
      {hasContent ? children : null}
    </Component>
  );
}

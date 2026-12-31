'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  /** Tailwind max-width 类，例如 "max-w-md"、"max-w-lg"，默认 "max-w-lg" */
  maxWidth?: string;
  /** 点击 backdrop 是否关闭，默认 true */
  closeOnBackdrop?: boolean;
  /**
   * children 容器是否套用默认内边距 (px-5 py-4)。
   * 设为 false 时调用方完全自管 padding/布局，适合带标题栏+滚动区+底栏的复合弹窗。
   * 默认 true。
   */
  padded?: boolean;
  /**
   * 自定义 dialog 容器额外类名，用于覆盖默认 rounded-2xl + bg-surface，
   * 或追加诸如 flex flex-col、max-h-* 等布局类。
   */
  dialogClassName?: string;
  /** title 为空时提供无障碍名称。 */
  ariaLabel?: string;
  /** backdrop/overlay 容器额外或替代布局类。 */
  overlayClassName?: string;
  /**
   * 上方另有嵌套 modal 时，暂停当前层的 ESC、焦点陷阱和辅助技术暴露。
   * 当前层仍保持挂载，以保留界面状态并让顶层关闭后恢复原触发点焦点。
   */
  suspended?: boolean;
  /**
   * 打开时焦点落点：'first'（默认）聚焦第一个可聚焦元素；
   * 'dialog' 聚焦 dialog 容器本身，适合首个可聚焦元素是输入框的导航抽屉。
   */
  initialFocus?: 'first' | 'dialog';
  /**
   * 是否给 dialog 容器加视口高度上限（max-h-[calc(100dvh-2rem)]），默认 true。
   * 全屏抽屉、灯箱或自管高度与定位的浮层（如底部上滑面板）设为 false。
   */
  viewportBound?: boolean;
  /**
   * 是否让 dialog 容器自身纵向滚动（overflow-y-auto），默认 true。
   * 内部已有滚动区（或希望阴影不被 overflow 裁掉）时设为 false。
   */
  scrollable?: boolean;
}

/**
 * 通用模态框组件
 *
 * 可访问性 (A11y) 设计：
 * - role="dialog" + aria-modal="true"：通知屏幕阅读器这是模态对话框
 * - aria-labelledby：把 title 作为对话框名字关联给辅助技术
 * - ESC 键关闭：符合 WAI-ARIA Authoring Practices
 * - 焦点陷阱 (Focus Trap)：Tab/Shift+Tab 仅在 modal 内循环，避免焦点泄漏到背景
 * - 焦点恢复：关闭后把焦点还给打开 modal 之前的活跃元素，保持键盘用户的操作连续性
 * - React Portal：渲染到 document.body，避免父级 overflow/transform 影响层叠和定位
 */
export default function Modal({
  open,
  onClose,
  title,
  children,
  maxWidth = 'max-w-lg',
  closeOnBackdrop = true,
  padded = true,
  dialogClassName,
  ariaLabel,
  overlayClassName,
  suspended = false,
  initialFocus = 'first',
  viewportBound = true,
  scrollable = true,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // 保存打开 modal 之前的焦点元素，用于关闭后恢复
  const previousFocusRef = useRef<HTMLElement | null>(null);
  // SSR 安全：用 lazy 初始化判断是否在浏览器环境
  // 注：纯客户端组件（'use client'）首次渲染就在浏览器，typeof document 直接为真；
  // 即便走 SSR 兜底，挂载后 useEffect 触发的状态同步交由 React 自身完成，无需手动 setState
  const [mounted] = useState(() => typeof document !== 'undefined');
  // 用 React 18+ 的 useId 生成稳定 id，替代渲染期间调用 Math.random（impure）
  const titleAutoId = useId();

  // 打开 modal 时：记录原焦点 → 把焦点移入第一个可聚焦元素
  useEffect(() => {
    if (!open) return;

    previousFocusRef.current = (document.activeElement as HTMLElement) || null;

    // 等 DOM 渲染完成再聚焦
    const raf = requestAnimationFrame(() => {
      const focusable = initialFocus === 'first' ? getFocusableElements(dialogRef.current) : [];
      if (focusable.length > 0) {
        focusable[0].focus();
      } else {
        // 没有可聚焦子元素时，让 dialog 本身可聚焦，确保焦点不会留在背景
        dialogRef.current?.focus();
      }
    });

    return () => {
      cancelAnimationFrame(raf);
      // 关闭后恢复焦点
      previousFocusRef.current?.focus?.();
    };
  }, [open, initialFocus]);

  // ESC 关闭 + Tab 焦点陷阱
  useEffect(() => {
    if (!open || suspended) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
        return;
      }

      if (event.key !== 'Tab') return;

      // 焦点陷阱：当焦点到达边界时循环回另一端
      const focusable = getFocusableElements(dialogRef.current);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (event.shiftKey) {
        // Shift+Tab：从首个（或 dialog 容器本身）跳到末尾
        if (active === first || active === dialogRef.current || !dialogRef.current?.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else {
        // Tab：从末尾跳到首个
        if (active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose, suspended]);

  if (!open || !mounted) {
    // 未挂载或未打开时不渲染 Portal
    return null;
  }

  const titleId = title ? titleAutoId : undefined;
  const resolvedDialogClassName = buildDialogClassName({
    dialogClassName,
    maxWidth,
    viewportBound,
    scrollable,
  });

  const modalNode = (
    <div
      data-modal-portal="true"
      className={overlayClassName ?? 'fixed inset-0 z-[80] flex items-center justify-center overflow-y-auto bg-black/40 p-4 backdrop-blur-sm'}
      onClick={() => {
        if (!suspended && closeOnBackdrop) onClose();
      }}
      aria-hidden="false"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={suspended ? undefined : 'true'}
        aria-hidden={suspended || undefined}
        aria-labelledby={titleId}
        aria-label={title ? undefined : ariaLabel}
        inert={suspended || undefined}
        tabIndex={-1}
        className={resolvedDialogClassName}
        onClick={(e) => e.stopPropagation()}
      >
        {title && (
          <div className="border-b border-black/10 px-5 py-3 dark:border-white/10">
            <h2 id={titleId} className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
              {title}
            </h2>
          </div>
        )}
        {padded ? <div className="px-5 py-4">{children}</div> : children}
      </div>
    </div>
  );

  return createPortal(modalNode, document.body);
}

/**
 * 为对话框容器组装高度上限与纵向滚动约束。
 * 不解析 dialogClassName 猜测意图，完全由调用方通过 viewportBound / scrollable 显式声明：
 * - viewportBound：加视口高度上限与 100vh 兜底（.modal-viewport-bound）
 * - scrollable：加 overflow-y-auto，让超高内容在 dialog 内滚动
 * 暗色底沿用 bg-surface（紫调 #1d172d），不覆盖成中性灰。
 */
function buildDialogClassName({
  dialogClassName,
  maxWidth,
  viewportBound,
  scrollable,
}: {
  dialogClassName: string | undefined;
  maxWidth: string;
  viewportBound: boolean;
  scrollable: boolean;
}): string {
  const classes = dialogClassName
    ? [dialogClassName]
    : [`w-full ${maxWidth} rounded-2xl bg-surface shadow-xl outline-none`];
  if (viewportBound) {
    classes.push('modal-viewport-bound', 'max-h-[calc(100dvh-2rem)]');
  }
  if (scrollable) {
    classes.push('overflow-y-auto');
  }
  return classes.join(' ');
}

/**
 * 收集容器内所有可聚焦元素，跳过 disabled / 隐藏 / tabindex=-1 的元素
 */
function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const selector = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(selector));
  return nodes.filter((el) => !el.hasAttribute('disabled') && el.tabIndex !== -1 && isVisible(el));
}

function isVisible(el: HTMLElement): boolean {
  // offsetParent 为 null 表示元素被 display:none 或脱离布局
  return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
}

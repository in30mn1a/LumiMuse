'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface ModalBaseProps {
  open: boolean;
  onClose: () => void;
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

type ModalAccessibleNameProps =
  | { title: string; ariaLabel?: string; ariaLabelledBy?: string }
  | { title?: string; ariaLabel: string; ariaLabelledBy?: string }
  | { title?: string; ariaLabel?: string; ariaLabelledBy: string };

export type ModalProps = ModalBaseProps & ModalAccessibleNameProps;

interface BackgroundLockState {
  count: number;
  prevAriaHidden: string | null;
  prevInert: boolean;
}

const backgroundLocks = new Map<HTMLElement, BackgroundLockState>();
const NON_VISUAL_BODY_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'LINK', 'META']);
/**
 * 当前未 suspended 的 Modal 栈（按激活先后排列）。
 * 叠放弹窗下层没有设 suspended 时，Esc 与 Tab 焦点陷阱只由栈顶处理，避免多层同时响应同一次按键。
 */
const activeModalStack: symbol[] = [];

function setInertState(el: HTMLElement, value: boolean) {
  if (value) {
    el.setAttribute('inert', '');
  } else {
    el.removeAttribute('inert');
  }
  if ('inert' in HTMLElement.prototype) {
    el.inert = value;
  }
}

function acquireBackgroundInert(portalNode: HTMLElement | null): () => void {
  const locked: HTMLElement[] = [];
  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (child === portalNode) continue;
    if (child.hasAttribute('data-modal-portal')) continue;
    // 全局 Toast 视口等带 data-modal-exempt 标记的 body 直接子节点不参与隔离：
    // 保证弹窗打开期间 Toast 的 live region 仍可读屏播报、关闭按钮仍可点击（兼容后续常驻 Toast 容器）。
    if (child.hasAttribute('data-modal-exempt')) continue;
    if (NON_VISUAL_BODY_TAGS.has(child.tagName)) continue;

    const existing = backgroundLocks.get(child);
    if (existing) {
      existing.count += 1;
    } else {
      const prevInert = child.hasAttribute('inert') || ('inert' in HTMLElement.prototype && child.inert);
      backgroundLocks.set(child, {
        count: 1,
        prevAriaHidden: child.getAttribute('aria-hidden'),
        prevInert,
      });
      child.setAttribute('aria-hidden', 'true');
      setInertState(child, true);
    }
    locked.push(child);
  }

  return () => {
    for (const el of locked) {
      const state = backgroundLocks.get(el);
      if (!state) continue;
      state.count -= 1;
      if (state.count <= 0) {
        backgroundLocks.delete(el);
        if (state.prevAriaHidden === null) {
          el.removeAttribute('aria-hidden');
        } else {
          el.setAttribute('aria-hidden', state.prevAriaHidden);
        }
        setInertState(el, state.prevInert);
      }
    }
  };
}

/**
 * 通用模态框组件
 *
 * 可访问性 (A11y) 设计：
 * - role="dialog" + aria-modal="true"：通知屏幕阅读器这是模态对话框
 * - aria-labelledby / aria-label：编译期强制调用方提供对话框无障碍名称
 * - ESC 键关闭：符合 WAI-ARIA Authoring Practices
 * - 焦点陷阱 (Focus Trap)：Tab/Shift+Tab 仅在 modal 内循环，避免焦点泄漏到背景
 * - 背景隔离：对 document.body 下非 modal 兄弟节点引用计数设置 inert 与 aria-hidden="true"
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
  ariaLabelledBy,
  overlayClassName,
  suspended = false,
  initialFocus = 'first',
  viewportBound = true,
  scrollable = true,
}: ModalProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  // 保存打开 modal 之前的焦点元素，用于关闭后恢复
  const previousFocusRef = useRef<HTMLElement | null>(null);
  // SSR 安全：用 lazy 初始化判断是否在浏览器环境
  // 注：纯客户端组件（'use client'）首次渲染就在浏览器，typeof document 直接为真；
  // 即便走 SSR 兜底，挂载后 useEffect 触发的状态同步交由 React 自身完成，无需手动 setState
  const [mounted] = useState(() => typeof document !== 'undefined');
  // 用 React 18+ 的 useId 生成稳定 id，替代渲染期间调用 Math.random（impure）
  const titleAutoId = useId();
  // 当前实例在叠放栈里的唯一标识
  const stackIdRef = useRef<symbol | null>(null);
  if (stackIdRef.current === null) {
    stackIdRef.current = Symbol('modal-stack-id');
  }

  // 背景兄弟节点引用计数 inert + aria-hidden：声明在焦点恢复之前，确保关闭时先解除背景 inert 再恢复原焦点
  useEffect(() => {
    if (!open || !mounted || suspended) return;
    return acquireBackgroundInert(overlayRef.current);
  }, [open, mounted, suspended]);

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

  // 登记当前活跃层；上层 suspended 解除时重新入栈，成为新的栈顶
  useEffect(() => {
    if (!open || !mounted || suspended) return;
    const stackId = stackIdRef.current;
    if (stackId === null) return;
    if (!activeModalStack.includes(stackId)) {
      activeModalStack.push(stackId);
    }
    return () => {
      const index = activeModalStack.indexOf(stackId);
      if (index !== -1) activeModalStack.splice(index, 1);
    };
  }, [open, mounted, suspended]);

  // ESC 关闭 + Tab 焦点陷阱
  useEffect(() => {
    if (!open || suspended) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      // 只有最上层活跃 Modal 响应 Esc / Tab：下层未显式设 suspended 也不会抢按键
      if (activeModalStack[activeModalStack.length - 1] !== stackIdRef.current) return;

      if (event.key === 'Escape') {
        // 输入法组字期间 Esc 只是取消候选词（部分平台 key 为 Esc 但 keyCode=229 或 isComposing=true）
        if (event.isComposing || event.keyCode === 229) return;
        event.stopPropagation();
        onClose();
        return;
      }

      if (event.key !== 'Tab') return;

      // 焦点陷阱：当焦点到达边界或位于对话框外时循环回另一端
      const focusable = getFocusableElements(dialogRef.current);
      if (focusable.length === 0) {
        event.preventDefault();
        dialogRef.current?.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (event.shiftKey) {
        // Shift+Tab：从首个（或 dialog 容器本身/外部）跳到末尾
        if (active === first || active === dialogRef.current || !dialogRef.current?.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else {
        // Tab：从末尾或对话框外部跳到首个
        if (active === last || !dialogRef.current?.contains(active)) {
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

  const headingId = title ? titleAutoId : undefined;
  const resolvedAriaLabelledBy = headingId ?? (ariaLabelledBy?.trim() ? ariaLabelledBy.trim() : undefined);
  const resolvedAriaLabel = resolvedAriaLabelledBy
    ? undefined
    : (ariaLabel?.trim() ? ariaLabel.trim() : undefined);
  const resolvedDialogClassName = buildDialogClassName({
    dialogClassName,
    maxWidth,
    viewportBound,
    scrollable,
  });

  const modalNode = (
    <div
      ref={overlayRef}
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
        aria-labelledby={resolvedAriaLabelledBy}
        aria-label={resolvedAriaLabel}
        inert={suspended || undefined}
        tabIndex={-1}
        className={resolvedDialogClassName}
        onClick={(e) => e.stopPropagation()}
      >
        {title && (
          <div className="border-b border-black/10 px-5 py-3 dark:border-white/10">
            <h2 id={headingId} className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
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

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'details > summary:first-of-type',
  'audio[controls]',
  'video[controls]',
  'iframe',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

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
 * 收集容器内所有可聚焦元素，跳过 disabled / 隐藏 / inert / 折叠 details 内容 / tabindex=-1 的元素
 */
function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.hasAttribute('disabled')) return false;
    const tabIndexAttr = el.getAttribute('tabindex');
    if (tabIndexAttr !== null && Number(tabIndexAttr) < 0) return false;
    if (isInertOrHidden(el)) return false;
    if (isInsideDisabledFieldset(el)) return false;
    if (isInsideClosedDetails(el)) return false;
    return isVisible(el);
  });
}

function isInertOrHidden(el: HTMLElement): boolean {
  if (el.closest('[inert], [hidden]')) return true;
  if ('inert' in HTMLElement.prototype) {
    let current: HTMLElement | null = el;
    while (current) {
      if (current.inert) return true;
      current = current.parentElement;
    }
  }
  return false;
}

function isInsideDisabledFieldset(el: HTMLElement): boolean {
  let fieldset = el.closest('fieldset[disabled]');
  while (fieldset) {
    const firstLegend = Array.from(fieldset.children).find(
      (child): child is HTMLElement => child.tagName === 'LEGEND',
    );
    if (!firstLegend || !firstLegend.contains(el)) {
      return true;
    }
    fieldset = fieldset.parentElement?.closest('fieldset[disabled]') ?? null;
  }
  return false;
}

function isInsideClosedDetails(el: HTMLElement): boolean {
  let current: HTMLElement | null = el.parentElement;
  while (current) {
    if (current.tagName === 'DETAILS' && !current.hasAttribute('open')) {
      const firstSummary = Array.from(current.children).find(
        (child): child is HTMLElement => child.tagName === 'SUMMARY',
      );
      if (!firstSummary || !firstSummary.contains(el)) {
        return true;
      }
    }
    current = current.parentElement;
  }
  return false;
}

function isVisible(el: HTMLElement): boolean {
  if (typeof window !== 'undefined' && window.getComputedStyle(el).visibility === 'hidden') {
    return false;
  }
  // offsetParent 为 null 表示元素被 display:none 或脱离布局
  return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
}

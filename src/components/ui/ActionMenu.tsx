'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { MoreVerticalIcon } from '@/components/ui/icons';

export type ActionMenuItem =
  | {
      type: 'action';
      id: string;
      label: string;
      icon?: ReactNode;
      disabled?: boolean;
      danger?: boolean;
      /** 激活后保持菜单展开（例如连续上移/下移） */
      keepOpen?: boolean;
      /** 激活前先把焦点归还触发按钮（例如打开 Modal 时，确保 Modal 关闭后焦点回到触发按钮） */
      focusTriggerBeforeAction?: boolean;
      onSelect: () => void;
    }
  | {
      type: 'link';
      id: string;
      label: string;
      href: string;
      icon?: ReactNode;
    }
  | {
      type: 'separator';
      id: string;
    }
  | {
      type: 'section';
      id: string;
      label: string;
    };

export interface ActionMenuProps {
  triggerLabel: string;
  menuLabel?: string;
  items: ActionMenuItem[];
  triggerClassName?: string;
  icon?: ReactNode;
}

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;

const MENU_ITEM_CLASS =
  'flex min-h-11 w-full items-center gap-3 px-4 text-left text-sm text-text-primary transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45';

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const nodes = Array.from(container.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  return nodes.filter((el) => {
    if (el instanceof HTMLButtonElement && el.disabled) return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;
    return true;
  });
}

/**
 * 通用 Portal 操作菜单：
 * - 渲染到 document.body，使用 getBoundingClientRect() 计算坐标并按视口边界自动翻转与夹紧
 * - 遵循 WAI-ARIA Menu Button 键盘规范（ArrowUp / ArrowDown / Home / End / Escape / Enter / Space）
 * - 捕获阶段拦截 Escape，避免关闭外层移动端抽屉 Modal
 * - 触发按钮与菜单容器均阻止事件冒泡，避免触发父级 dnd-kit 拖拽或行选择
 */
export default function ActionMenu({
  triggerLabel,
  menuLabel,
  items,
  triggerClassName,
  icon,
}: ActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [mounted] = useState(() => typeof document !== 'undefined');
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openFocusTargetRef = useRef<'first' | 'last'>('first');

  const positionMenu = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 0;
    const viewportHeight = window.innerHeight || 0;

    const menuWidth = menuRect.width || menu.offsetWidth || 192;
    const menuHeight = menuRect.height || menu.offsetHeight || 160;

    let left = triggerRect.right - menuWidth;
    if (viewportWidth > 0) {
      left = Math.max(VIEWPORT_MARGIN, Math.min(left, viewportWidth - menuWidth - VIEWPORT_MARGIN));
    }

    let top = triggerRect.bottom + MENU_GAP;
    if (viewportHeight > 0) {
      const overflowsBottom = top + menuHeight > viewportHeight - VIEWPORT_MARGIN;
      const fitsAbove = triggerRect.top - MENU_GAP - menuHeight >= VIEWPORT_MARGIN;
      if (overflowsBottom && fitsAbove) {
        top = triggerRect.top - MENU_GAP - menuHeight;
      }
      top = Math.max(VIEWPORT_MARGIN, Math.min(top, viewportHeight - menuHeight - VIEWPORT_MARGIN));
    }

    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.visibility = 'visible';
  }, []);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  // 打开时立即定位并把焦点移入首个/末个可用菜单项
  useLayoutEffect(() => {
    if (!open) return;
    positionMenu();
    const enabled = getEnabledMenuItems(menuRef.current);
    if (enabled.length > 0) {
      const target = openFocusTargetRef.current === 'last' ? enabled[enabled.length - 1] : enabled[0];
      target.focus();
    } else {
      menuRef.current?.focus();
    }
  }, [open, positionMenu]);

  // 菜单保持打开期间（例如连续上移/下移）：同步定位，并在当前聚焦项变为 disabled 时接管焦点
  useLayoutEffect(() => {
    if (!open) return;
    positionMenu();
    const menu = menuRef.current;
    if (!menu) return;
    const active = document.activeElement as HTMLElement | null;
    const activeInside = Boolean(active && menu.contains(active));
    const activeDisabled = Boolean(
      active && ((active instanceof HTMLButtonElement && active.disabled) || active.getAttribute('aria-disabled') === 'true'),
    );
    if (!activeInside || activeDisabled) {
      const enabled = getEnabledMenuItems(menu);
      if (enabled.length > 0) {
        enabled[0].focus();
      } else {
        menu.focus();
      }
    }
  }, [open, items, positionMenu]);

  // 捕获阶段处理 ESC（只关当前菜单，不关闭外层抽屉 Modal）、点击外部关闭、外部滚动关闭
  useEffect(() => {
    if (!open) return;

    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    };

    const handlePointerDown = (event: MouseEvent | PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu(false);
    };

    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      closeMenu(false);
    };

    const handleResize = () => {
      positionMenu();
    };

    window.addEventListener('keydown', handleWindowKeyDown, true);
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true);
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [open, closeMenu, positionMenu]);

  const stopBubble = (event: { stopPropagation: () => void }) => {
    event.stopPropagation();
  };

  const handleTriggerClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    openFocusTargetRef.current = 'first';
    setOpen(prev => !prev);
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openFocusTargetRef.current = 'first';
      setOpen(true);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      openFocusTargetRef.current = 'last';
      setOpen(true);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openFocusTargetRef.current = 'first';
      setOpen(prev => !prev);
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const enabled = getEnabledMenuItems(menuRef.current);

    if (event.key === 'Tab') {
      closeMenu(false);
      return;
    }

    if (enabled.length === 0) return;

    const currentIndex = enabled.indexOf(document.activeElement as HTMLElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % enabled.length;
      enabled[nextIndex].focus();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prevIndex = currentIndex <= 0 ? enabled.length - 1 : currentIndex - 1;
      enabled[prevIndex].focus();
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      enabled[0].focus();
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      enabled[enabled.length - 1].focus();
    }
  };

  const handleActionSelect = (item: Extract<ActionMenuItem, { type: 'action' }>) => {
    if (item.disabled) return;
    if (item.keepOpen) {
      item.onSelect();
      return;
    }
    if (item.focusTriggerBeforeAction) {
      triggerRef.current?.focus();
      setOpen(false);
      item.onSelect();
      return;
    }
    setOpen(false);
    item.onSelect();
    triggerRef.current?.focus();
  };

  const menuPortal = open && mounted
    ? createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={menuLabel ?? triggerLabel}
          tabIndex={-1}
          style={{ position: 'fixed', top: 0, left: 0, visibility: 'hidden' }}
          onPointerDown={stopBubble}
          onMouseDown={stopBubble}
          onTouchStart={stopBubble}
          onClick={stopBubble}
          onKeyDown={handleMenuKeyDown}
          className="z-[90] max-h-[70dvh] min-w-[12.5rem] max-w-[16rem] overflow-y-auto overscroll-contain rounded-2xl border border-border-light bg-surface py-1 shadow-lg outline-none"
        >
          {items.map((item) => {
            if (item.type === 'separator') {
              return <div key={item.id} role="separator" className="my-1 h-px bg-border-light" />;
            }
            if (item.type === 'section') {
              return (
                <div
                  key={item.id}
                  role="presentation"
                  className="px-4 pb-1 pt-1.5 text-[0.6875rem] font-medium text-text-muted"
                >
                  {item.label}
                </div>
              );
            }
            if (item.type === 'link') {
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => setOpen(false)}
                  onKeyDown={(event) => {
                    if (event.key === ' ') {
                      event.preventDefault();
                      event.currentTarget.click();
                    }
                  }}
                  className={MENU_ITEM_CLASS}
                >
                  {item.icon && <span className="shrink-0 text-text-muted" aria-hidden="true">{item.icon}</span>}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                </Link>
              );
            }
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={item.disabled}
                onClick={() => handleActionSelect(item)}
                className={`${MENU_ITEM_CLASS}${item.danger ? ' !text-danger' : ''}`}
              >
                {item.icon && (
                  <span className={`shrink-0 ${item.danger ? 'text-danger' : 'text-text-muted'}`} aria-hidden="true">
                    {item.icon}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
              </button>
            );
          })}
        </div>,
        document.body,
      )
    : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={triggerLabel}
        onPointerDown={stopBubble}
        onMouseDown={stopBubble}
        onTouchStart={stopBubble}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
        className={
          triggerClassName ??
          'flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full p-2 text-text-muted transition-colors hover:bg-surface-2 hover:text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'
        }
      >
        {icon ?? <MoreVerticalIcon className="h-4 w-4" />}
      </button>
      {menuPortal}
    </>
  );
}

'use client';

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';

export interface DropdownMenuProps {
  /** Controlled open state; omit for uncontrolled mode. */
  open?: boolean;
  /** Called whenever the menu requests an open state change. */
  onOpenChange?: (open: boolean) => void;
  /** Accessible name for the trigger button (aria-label). */
  triggerLabel: string;
  /** Optional tooltip for the trigger button (title). */
  triggerTitle?: string;
  /** Class name for the trigger button. */
  triggerClassName?: string;
  /** Inner content of the trigger button. */
  triggerContent: ReactNode;
  /** Menu items (elements with role="menuitem", role="separator", etc.). */
  children: ReactNode;
  /** Class name for the outer relative wrapper. */
  className?: string;
  /** Class name for the role="menu" panel. */
  menuClassName?: string;
  /** Optional data attribute forwarded to the outer wrapper. */
  wrapperDataRole?: string;
}

const DEFAULT_MENU_CLASS =
  'absolute right-0 top-full z-50 mt-1 min-w-[12rem] overflow-hidden rounded-2xl border border-border-light bg-surface py-1 shadow-lg outline-none';

function isMenuItemEnabled(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled')) return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  return true;
}

function isMenuItemVisible(el: HTMLElement, boundary: HTMLElement | null): boolean {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let current: HTMLElement | null = el;
    while (current && current !== boundary) {
      const style = window.getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      current = current.parentElement;
    }
  }
  // In real browsers with layout, offsetParent === null catches display:none (e.g. lg:hidden)
  // even when computed styles come from stylesheets. In jsdom, boundary.offsetParent is null.
  if (boundary && boundary.offsetParent !== null) {
    const position = typeof window !== 'undefined' ? window.getComputedStyle(el).position : '';
    if (el.offsetParent === null && position !== 'fixed') {
      return false;
    }
  }
  return true;
}

function getAllMenuItems(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
}

function getFocusableMenuItems(menu: HTMLElement | null): HTMLElement[] {
  return getAllMenuItems(menu).filter(el => isMenuItemEnabled(el) && isMenuItemVisible(el, menu));
}

function applyRovingTabIndex(menu: HTMLElement | null, activeItem: HTMLElement | null) {
  for (const item of getAllMenuItems(menu)) {
    item.tabIndex = item === activeItem ? 0 : -1;
  }
}

/**
 * Shared accessible dropdown menu primitive.
 *
 * Implements WAI-ARIA Menu Button pattern:
 * - Links trigger and menu via aria-haspopup="menu", aria-expanded, aria-controls, aria-labelledby
 * - Moves DOM focus into the menu on open (first enabled visible item, or last on ArrowUp)
 * - Roving tabIndex with ArrowDown, ArrowUp, Home, End skipping disabled and hidden items
 * - Closes on Escape, Tab, or outside pointer-down, restoring trigger focus on Escape/Tab
 * - Restores trigger focus before invoking item actions so follow-up modals keep a valid return target
 */
export default function DropdownMenu({
  open: controlledOpen,
  onOpenChange,
  triggerLabel,
  triggerTitle,
  triggerClassName,
  triggerContent,
  children,
  className = 'relative',
  menuClassName = DEFAULT_MENU_CLASS,
  wrapperDataRole,
}: DropdownMenuProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;

  const triggerId = useId();
  const menuId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<'first' | 'last'>('first');

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  const close = useCallback(
    (restoreFocus = false) => {
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
      setOpen(false);
    },
    [setOpen],
  );

  // Outside pointer-down and document-level Escape dismissal
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: globalThis.MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleDocumentKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleDocumentKeyDown);
    };
  }, [open, setOpen, close]);

  // Transfer DOM focus into the menu on open and initialize roving tabIndex
  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;

    const items = getFocusableMenuItems(menu);
    const target =
      items.length === 0
        ? null
        : pendingFocusRef.current === 'last'
          ? items[items.length - 1]
          : items[0];

    applyRovingTabIndex(menu, target);
    pendingFocusRef.current = 'first';

    const raf = requestAnimationFrame(() => {
      if (!menuRef.current) return;
      // Do not steal focus if it has already been moved onto a specific menuitem
      const active = document.activeElement as HTMLElement | null;
      if (active && menuRef.current.contains(active) && active.getAttribute('role') === 'menuitem') {
        applyRovingTabIndex(menuRef.current, active);
        return;
      }
      const currentItems = getFocusableMenuItems(menuRef.current);
      const focusTarget =
        target && currentItems.includes(target)
          ? target
          : currentItems[0] ?? menuRef.current;
      if (focusTarget !== menuRef.current) {
        applyRovingTabIndex(menuRef.current, focusTarget);
      }
      focusTarget.focus();
    });

    return () => cancelAnimationFrame(raf);
  }, [open]);

  const handleTriggerClick = useCallback(() => {
    if (open) {
      setOpen(false);
    } else {
      pendingFocusRef.current = 'first';
      setOpen(true);
    }
  }, [open, setOpen]);

  const handleTriggerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        pendingFocusRef.current = 'first';
        setOpen(true);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        pendingFocusRef.current = 'last';
        setOpen(true);
      }
    },
    [setOpen],
  );

  const handleMenuKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const menu = menuRef.current;
      if (!menu) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(true);
        return;
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        close(true);
        return;
      }

      const items = getFocusableMenuItems(menu);
      if (items.length === 0) return;

      const active = document.activeElement as HTMLElement | null;
      const currentIndex = active ? items.indexOf(active) : -1;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
        const nextItem = items[nextIndex];
        applyRovingTabIndex(menu, nextItem);
        nextItem.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const prevIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
        const prevItem = items[prevIndex];
        applyRovingTabIndex(menu, prevItem);
        prevItem.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        const firstItem = items[0];
        applyRovingTabIndex(menu, firstItem);
        firstItem.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        const lastItem = items[items.length - 1];
        applyRovingTabIndex(menu, lastItem);
        lastItem.focus();
      }
    },
    [close],
  );

  const handleMenuFocus = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target && target.getAttribute('role') === 'menuitem') {
      applyRovingTabIndex(menuRef.current, target);
    }
  }, []);

  const handleMenuClickCapture = useCallback((e: MouseEvent<HTMLDivElement>) => {
    const item = (e.target as HTMLElement | null)?.closest<HTMLElement>('[role="menuitem"]');
    if (!item || !isMenuItemEnabled(item)) return;
    // Restore focus to trigger before item handlers run so follow-up modals keep a valid return target
    triggerRef.current?.focus();
  }, []);

  const handleMenuClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const item = (e.target as HTMLElement | null)?.closest<HTMLElement>('[role="menuitem"]');
      if (!item || !isMenuItemEnabled(item)) return;
      setOpen(false);
    },
    [setOpen],
  );

  return (
    <div ref={wrapperRef} className={className} data-role={wrapperDataRole}>
      <button
        id={triggerId}
        ref={triggerRef}
        type="button"
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
        className={triggerClassName}
        title={triggerTitle}
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
      >
        {triggerContent}
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          tabIndex={-1}
          aria-labelledby={triggerId}
          onKeyDown={handleMenuKeyDown}
          onFocus={handleMenuFocus}
          onClickCapture={handleMenuClickCapture}
          onClick={handleMenuClick}
          className={menuClassName}
        >
          {children}
        </div>
      )}
    </div>
  );
}

'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';

interface UsePopupListOptions {
  /** Number of selectable items currently rendered in the list. */
  itemCount: number;
  /** Index of the initially selected item (defaults to 0 when negative/out of bounds). */
  selectedIndex: number;
}

/**
 * Shared popup-list state and keyboard navigation hook for listbox and dialog-list pickers.
 *
 * Handles:
 * - Outside mousedown dismissal
 * - Escape key dismissal on the popup container (including loading/error/empty states)
 * - Roving tabIndex (0 on active item, -1 on inactive items)
 * - ArrowDown, ArrowUp, Home, End keyboard navigation
 * - Initial DOM focus transfer to the selected item (or popup container when empty)
 * - Focus restoration to the trigger button on close
 */
export function usePopupList<ItemEl extends HTMLElement = HTMLElement>({
  itemCount,
  selectedIndex,
}: UsePopupListOptions) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<ItemEl | null>>([]);
  const hadItemsRef = useRef(false);
  // 只用 ref 读最新 selectedIndex：置顶重排会改变选中项索引，但不能因此把焦点拉回选中模型
  const selectedIndexRef = useRef(selectedIndex);
  useEffect(() => {
    selectedIndexRef.current = selectedIndex;
  }, [selectedIndex]);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  // Outside pointer-down dismissal
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  // Move focus into the popup on open or when items finish loading from empty -> non-empty.
  // 只在打开或条数变化时执行：置顶重排只改变 selectedIndex，不会触发这里把焦点/滚动拉回选中项。
  // Avoid stealing focus if focus is already on an interactive control inside the popup
  // (e.g. toggling a pin button that reorders items).
  useEffect(() => {
    if (!open) {
      hadItemsRef.current = false;
      return;
    }

    const becamePopulated = !hadItemsRef.current && itemCount > 0;
    hadItemsRef.current = itemCount > 0;

    const raf = requestAnimationFrame(() => {
      const popup = popupRef.current;
      if (!popup) return;

      const activeEl = document.activeElement as HTMLElement | null;
      const focusInsideItem = Boolean(activeEl && popup.contains(activeEl) && activeEl !== popup);

      if (itemCount === 0) {
        if (!focusInsideItem) {
          popup.focus();
        }
        return;
      }

      if (!focusInsideItem || becamePopulated) {
        const latestSelected = selectedIndexRef.current;
        const targetIndex = latestSelected >= 0 && latestSelected < itemCount ? latestSelected : 0;
        setActiveIndex(targetIndex);
        itemRefs.current[targetIndex]?.focus();
      }
    });

    return () => cancelAnimationFrame(raf);
  }, [open, itemCount]);

  const focusItem = useCallback(
    (index: number) => {
      if (itemCount <= 0) return;
      const clamped = Math.max(0, Math.min(index, itemCount - 1));
      setActiveIndex(clamped);
      itemRefs.current[clamped]?.focus();
    },
    [itemCount],
  );

  const handlePopupKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    },
    [close],
  );

  const handleListNavigationKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>, index: number): boolean => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusItem(index + 1);
        return true;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusItem(index - 1);
        return true;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        focusItem(0);
        return true;
      }
      if (e.key === 'End') {
        e.preventDefault();
        focusItem(itemCount - 1);
        return true;
      }
      return false;
    },
    [focusItem, itemCount],
  );

  return {
    open,
    setOpen,
    close,
    activeIndex: itemCount > 0 ? Math.min(activeIndex, itemCount - 1) : 0,
    setActiveIndex,
    containerRef,
    triggerRef,
    popupRef,
    itemRefs,
    focusItem,
    handlePopupKeyDown,
    handleListNavigationKeyDown,
  };
}

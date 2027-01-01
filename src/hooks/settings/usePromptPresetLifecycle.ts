'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ToastType } from '@/components/ui/Toast';

export interface UsePromptPresetLifecycleOptions<T> {
  t: (key: string) => string;
  showToast: (message: string, type?: ToastType) => void;
  loadData: (signal: AbortSignal) => Promise<T>;
  onLoaded: (data: T) => void;
  resetLoadingOnChange?: boolean;
}

export function usePromptPresetLifecycle<T>({
  t,
  showToast,
  loadData,
  onLoaded,
  resetLoadingOnChange = false,
}: UsePromptPresetLifecycleOptions<T>) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  const loadRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const loadSequenceRef = useRef(0);
  const pendingActionRef = useRef<string | null>(null);
  const translateRef = useRef(t);
  const showToastRef = useRef(showToast);
  const onLoadedRef = useRef(onLoaded);

  useEffect(() => {
    translateRef.current = t;
    showToastRef.current = showToast;
    onLoadedRef.current = onLoaded;
  }, [onLoaded, showToast, t]);

  const beginAction = useCallback((action: string): boolean => {
    if (pendingActionRef.current) return false;
    pendingActionRef.current = action;
    setPendingAction(action);
    return true;
  }, []);

  const finishAction = useCallback(() => {
    pendingActionRef.current = null;
    setPendingAction(null);
  }, []);

  const load = useCallback(async () => {
    const sequence = loadSequenceRef.current + 1;
    loadSequenceRef.current = sequence;
    loadRequestRef.current?.controller.abort();
    const controller = new AbortController();
    loadRequestRef.current = { controller, sequence };
    setLoadError(null);
    try {
      const data = await loadData(controller.signal);
      if (loadSequenceRef.current !== sequence || controller.signal.aborted) return;
      onLoadedRef.current(data);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
      if (loadSequenceRef.current !== sequence) return;
      const message = err instanceof Error ? err.message : String(err);
      setLoadError(message);
      showToastRef.current(`${translateRef.current('preset.loadError')}: ${message}`, 'error');
    } finally {
      if (loadSequenceRef.current === sequence && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [loadData]);

  useEffect(() => {
    // 初次加载与 loadData 变化均由 effect 触发；load 内部的状态写入均在请求生命周期中受 sequence/abort 守护。
    if (resetLoadingOnChange) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLoading(true);
    }
    void load();
    return () => {
      loadSequenceRef.current += 1;
      loadRequestRef.current?.controller.abort();
    };
  }, [load, resetLoadingOnChange]);

  return {
    loading,
    loadError,
    pendingAction,
    pendingActionRef,
    beginAction,
    finishAction,
    load,
  };
}

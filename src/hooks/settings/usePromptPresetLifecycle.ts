'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ToastType } from '@/components/ui/Toast';

export interface UsePromptPresetLifecycleOptions {
  t: (key: string) => string;
  showToast: (message: string, type: ToastType) => void;
  loader: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>;
}

export function usePromptPresetLifecycle({
  t,
  showToast,
  loader,
}: UsePromptPresetLifecycleOptions) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  const loadRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const loadSequenceRef = useRef(0);
  const pendingActionRef = useRef<string | null>(null);
  const translateRef = useRef(t);
  const showToastRef = useRef(showToast);

  useEffect(() => {
    translateRef.current = t;
    showToastRef.current = showToast;
  }, [showToast, t]);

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
    const isCurrent = () => loadSequenceRef.current === sequence && !controller.signal.aborted;
    setLoadError(null);
    try {
      await loader(controller.signal, isCurrent);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
      if (loadSequenceRef.current !== sequence) return;
      const message = err instanceof Error ? err.message : String(err);
      setLoadError(message);
      showToastRef.current(`${translateRef.current('preset.loadError')}: ${message}`, 'error');
    } finally {
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [loader]);

  useEffect(() => {
    // 初次挂载或 loader 依赖变化（如详情页路由 id 切换）时由 effect 启动受 sequence/abort 守护的加载。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    void load();
    return () => {
      loadSequenceRef.current += 1;
      loadRequestRef.current?.controller.abort();
    };
  }, [load]);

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

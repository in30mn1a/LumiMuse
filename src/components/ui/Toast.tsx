'use client';

/**
 * 全局轻量 Toast 系统
 *
 * 用法：
 *   1) 在根 layout 中包裹 <ToastProvider>
 *   2) 子组件中 const { showToast } = useToast(); showToast('已保存', 'success');
 *
 * 设计要点：
 * - 不依赖外部 UI 库；仅基于 React Context + 本地状态
 * - 支持 success / error / info 三类语义
 * - 自动在 TOAST_DURATION_MS 后消失，点击可手动关闭
 * - 多条 toast 垂直堆叠展示
 */

import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '@/lib/i18n-context';

const emptySubscribe = () => () => {};
const getClientSnapshot = () => typeof document !== 'undefined';
const getServerSnapshot = () => false;

export type ToastType = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
}

interface ToastContextValue {
  showToast: (message: string, type?: ToastType) => void;
}

const TOAST_DURATION_MS = 4000;

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const idRef = useRef(0);

  const dismiss = useCallback((id: number) => {
    setItems(prev => prev.filter(item => item.id !== id));
  }, []);

  const showToast = useCallback((message: string, type: ToastType = 'info') => {
    const id = ++idRef.current;
    setItems(prev => [...prev, { id, message, type }]);
    // 自动关闭：到时间从队列里移除
    setTimeout(() => {
      setItems(prev => prev.filter(item => item.id !== id));
    }, TOAST_DURATION_MS);
  }, []);

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      <ToastViewport items={items} onDismiss={dismiss} />
    </ToastContext.Provider>
  );
}

function ToastViewport({
  items,
  onDismiss,
}: {
  items: ToastItem[];
  onDismiss: (id: number) => void;
}) {
  const { t } = useTranslation();
  const isClient = useSyncExternalStore(emptySubscribe, getClientSnapshot, getServerSnapshot);
  if (!isClient) return null;

  const politeItems = items.filter(item => item.type !== 'error');
  const errorItems = items.filter(item => item.type === 'error');

  const renderToast = (item: ToastItem) => (
    <div
      key={item.id}
      className={`pointer-events-auto relative flex max-w-[90vw] items-center gap-2 overflow-hidden rounded-2xl border py-1.5 pl-4 pr-1.5 text-sm shadow-lg backdrop-blur-xl transition-all ${
        item.type === 'error'
          ? 'border-red-200/60 bg-red-50/90 text-red-700'
          : item.type === 'success'
            ? 'border-green-200/60 bg-green-50/90 text-green-700'
            : 'border-accent/20 bg-surface/90 text-text-primary'
      }`}
    >
      <span className="break-words" aria-atomic="true">{item.message}</span>
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        aria-label={t('common.close')}
        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-current/70 hover:bg-black/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current/30"
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );

  // Portal 到 body 顶层并标记 data-modal-exempt：Modal 背景隔离只处理 body 直接子节点，
  // inert / aria-hidden 一旦加在祖先上就不可被子节点豁免，因此 Toast 必须独立于页面根容器挂载。
  return createPortal(
    <div
      data-modal-exempt="true"
      className="pointer-events-none fixed bottom-6 left-1/2 z-[100] flex -translate-x-1/2 flex-col items-center gap-2"
    >
      <div
        role="status"
        aria-live="polite"
        aria-atomic="false"
        className={politeItems.length > 0 ? 'flex flex-col items-center gap-2' : 'sr-only'}
      >
        {politeItems.map(renderToast)}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="false"
        className={errorItems.length > 0 ? 'flex flex-col items-center gap-2' : 'sr-only'}
      >
        {errorItems.map(renderToast)}
      </div>
    </div>,
    document.body,
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    // 没有 Provider 时给一个降级实现，避免硬崩溃
    return {
      showToast: (message: string) => {
        if (typeof window !== 'undefined') {
          console.warn('[Toast] Provider 未挂载，降级输出：', message);
        }
      },
    };
  }
  return ctx;
}

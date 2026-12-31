'use client';

import { useRef, useState, useSyncExternalStore } from 'react';
import type React from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { CheckIcon, TrashIcon } from '@/components/ui/icons';
import Modal from '@/components/ui/Modal';
import ReservedChatImage from '@/components/chat/ReservedChatImage';

function isPageZoomed(): boolean {
  return (window.visualViewport?.scale ?? 1) > 1.01;
}

function subscribeToPageZoom(onChange: () => void) {
  const viewport = window.visualViewport;
  viewport?.addEventListener('resize', onChange);
  return () => viewport?.removeEventListener('resize', onChange);
}

export interface ImageLightboxProps {
  images: Array<{ url: string; prompt: string; id: string }>;
  initialIndex: number;
  onClose: () => void;
  onConfirm?: (index: number) => void;
  onDelete?: (index: number) => void;
}

/** 大图查看弹窗：顶部切换、确认使用、关闭 */
export function ImageLightbox({
  images,
  initialIndex,
  onClose,
  onConfirm,
  onDelete,
}: ImageLightboxProps) {
  const { t } = useTranslation();
  const [idx, setIdx] = useState(initialIndex);
  const pageZoomed = useSyncExternalStore(subscribeToPageZoom, isPageZoomed, () => false);
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressImageClickRef = useRef(false);
  const total = images.length;
  const img = images[idx];
  const goPrev = () => setIdx(i => Math.max(0, i - 1));
  const goNext = () => setIdx(i => Math.min(total - 1, i + 1));

  const handleImageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (suppressImageClickRef.current || isPageZoomed() || total <= 1) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    if (clickX < rect.width / 2) {
      goPrev();
    } else {
      goNext();
    }
  };

  const cancelImageGesture = () => {
    swipeStartRef.current = null;
    suppressImageClickRef.current = true;
  };

  const handleImagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!e.isPrimary) return;
    suppressImageClickRef.current = false;
    swipeStartRef.current = isPageZoomed() ? null : { x: e.clientX, y: e.clientY };
  };

  const handleImagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!e.isPrimary) return;
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || isPageZoomed() || total <= 1) return;

    const deltaX = e.clientX - start.x;
    const deltaY = e.clientY - start.y;
    if (Math.abs(deltaX) < 45 || Math.abs(deltaX) < Math.abs(deltaY) * 1.2) return;

    suppressImageClickRef.current = true;
    if (deltaX < 0) {
      goNext();
    } else {
      goPrev();
    }
  };

  const lightboxButton = 'flex h-10 w-10 items-center justify-center touch-manipulation rounded-xl bg-white/10 text-white/80 backdrop-blur-sm transition-colors hover:bg-white/20 hover:text-white disabled:opacity-30 disabled:hover:bg-white/10 disabled:hover:text-white/80';
  const lightboxAccentButton = 'flex h-10 w-10 items-center justify-center touch-manipulation rounded-xl bg-accent/85 text-white backdrop-blur-sm transition-colors hover:bg-accent';
  const safeAreaToolbarStyle: React.CSSProperties = {
    top: 'max(1rem, calc(env(safe-area-inset-top, 0px) + 0.75rem))',
    left: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
    right: 'calc(env(safe-area-inset-right, 0px) + 1rem)',
  };

  const content = (
    <div
      className="relative flex h-full w-full flex-col items-center justify-center"
      onClick={onClose}
      onPointerDownCapture={e => {
        if (!e.isPrimary) cancelImageGesture();
      }}
    >
      {/* 顶部工具栏：在 portal body 下不再被 surface-panel 的 backdrop-filter 困住，absolute 即可 */}
      <div
        className="pointer-events-none absolute z-[120] flex justify-end"
        style={safeAreaToolbarStyle}
      >
        <div
          className="pointer-events-auto flex max-w-full flex-wrap justify-end gap-2"
          onClick={e => e.stopPropagation()}
          onPointerDown={e => e.stopPropagation()}
          onTouchStart={e => e.stopPropagation()}
        >
        {total > 1 && (
          <>
            <button
              onClick={goPrev}
              disabled={idx === 0}
              className={lightboxButton}
              title={t('message.imagePrevTitle')}
              aria-label={t('message.imagePrevTitle')}
            >
              ‹
            </button>
            <span className="flex h-10 min-w-14 items-center justify-center rounded-xl bg-black/30 px-3 text-sm text-white/75 backdrop-blur-sm">
              {idx + 1} / {total}
            </span>
            <button
              onClick={goNext}
              disabled={idx === total - 1}
              className={lightboxButton}
              title={t('message.imageNextTitle')}
              aria-label={t('message.imageNextTitle')}
            >
              ›
            </button>
          </>
        )}

        {onConfirm && (
          <button
            onClick={() => { onConfirm(idx); onClose(); }}
            className={lightboxAccentButton}
            title={t('message.imageUseTitle')}
            aria-label={t('message.imageUseTitle')}
          >
            <CheckIcon className="h-4 w-4" />
          </button>
        )}
        {onDelete && (
          <button
            onClick={() => { onDelete(idx); onClose(); }}
            className={lightboxButton}
            title={t('message.imageDeleteTitle')}
            aria-label={t('message.imageDeleteTitle')}
          >
            <TrashIcon className="h-4 w-4" />
          </button>
        )}
        <button
          onClick={onClose}
          className={lightboxButton}
          title={t('message.imageCloseTitle')}
          aria-label={t('message.imageCloseTitle')}
        >
          ✕
        </button>
        </div>
      </div>

      {/* 原始倍率下点击或横滑可以切换图片，放大后由浏览器处理平移 */}
      <div
        className={`relative max-h-[82dvh] max-w-[90vw] select-none ${pageZoomed ? '' : 'touch-pan-y touch-pinch-zoom'}`}
        onClick={handleImageClick}
        onPointerDown={handleImagePointerDown}
        onPointerUp={handleImagePointerUp}
        onPointerCancel={cancelImageGesture}
      >
        <ReservedChatImage
          src={img.url}
          alt={formatTemplate(t('message.imagePreviewAlt'), { current: idx + 1, total })}
          maxWidthClassName="max-w-[90vw]"
          maxWidth="90vw"
          maxHeight="82dvh"
          className="rounded-xl shadow-2xl"
        />
      </div>
    </div>
  );

  return (
    <Modal
      open
      onClose={onClose}
      ariaLabel={t('message.imagePreviewTitle')}
      padded={false}
      viewportBound={false}
      scrollable={false}
      overlayClassName="fixed inset-0 z-[100] flex flex-col items-center justify-center bg-black/80 backdrop-blur-sm"
      dialogClassName="relative flex h-full w-full flex-col items-center justify-center bg-transparent outline-none"
    >
      {content}
    </Modal>
  );
}

export default ImageLightbox;

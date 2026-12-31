'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type React from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { copyTextToClipboard } from '@/lib/clipboard';
import { peekImageBlob } from '@/lib/image-blob-cache';
import {
  ChatIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  TrashIcon,
  UserIcon,
  WandIcon,
} from '@/components/ui/icons';
import Modal from '@/components/ui/Modal';
import ConfirmModal from '@/components/ui/ConfirmModal';
import { useToast } from '@/components/ui/Toast';
import ReservedChatImage from '@/components/chat/ReservedChatImage';

function isPageZoomed(): boolean {
  return (window.visualViewport?.scale ?? 1) > 1.01;
}

function subscribeToPageZoom(onChange: () => void) {
  const viewport = window.visualViewport;
  viewport?.addEventListener('resize', onChange);
  return () => viewport?.removeEventListener('resize', onChange);
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function formatCreatedAt(raw?: string): string {
  if (!raw) return '';
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return raw;
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}

function deriveDownloadFilename(url: string, fallbackId: string): string {
  const clean = url.split('?')[0] ?? '';
  const base = clean.split('/').pop() ?? '';
  if (base && /\.[a-zA-Z0-9]{2,5}$/.test(base)) return base;
  return `lumimuse-${fallbackId || 'image'}.png`;
}

export interface ImageLightboxItem {
  id: string;
  url: string;
  prompt: string;
  characterId?: string;
  characterName?: string;
  conversationId?: string;
  conversationTitle?: string;
  messageId?: string;
  imageId?: string;
  createdAt?: string;
}

export interface ImageLightboxProps {
  images: Array<ImageLightboxItem>;
  initialIndex: number;
  onClose: () => void;
  onConfirm?: (index: number) => void;
  /**
   * 删除当前图片。大图内统一先弹 ConfirmModal 确认后再调用；默认文案说明会移除该图在所有对话中的引用。
   */
  onDelete?: (index: number) => void;
  /** 自定义删除确认文案（例如聊天内大图只移除当前消息里的版本时传入对应说明） */
  deleteConfirmBody?: string;
  /** 外层正在删除中（如等待 DELETE 接口返回）时确认按钮显示忙碌态 */
  deleting?: boolean;
  onJumpToMessage?: (item: ImageLightboxItem, index: number) => void;
  onSetAsAvatar?: (item: ImageLightboxItem, index: number) => void | Promise<void>;
  settingAvatar?: boolean;
  onNotify?: (message: string, type?: 'error' | 'info') => void;
}

/**
 * 大图打开期间锁定文档滚动，防止 iOS 等触屏上背后的图库/聊天页面跟着滑动。
 * 引用计数避免与侧栏抽屉等其它滚动锁互相覆盖，关闭后恢复原值。
 */
let bodyScrollLockCount = 0;
let savedBodyStyles: { overflow: string; overscrollBehavior: string } | null = null;

function acquireBodyScrollLock(): () => void {
  const body = document.body;
  if (bodyScrollLockCount === 0) {
    savedBodyStyles = { overflow: body.style.overflow, overscrollBehavior: body.style.overscrollBehavior };
    body.style.overflow = 'hidden';
    body.style.overscrollBehavior = 'none';
  }
  bodyScrollLockCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    bodyScrollLockCount = Math.max(0, bodyScrollLockCount - 1);
    if (bodyScrollLockCount === 0 && savedBodyStyles) {
      body.style.overflow = savedBodyStyles.overflow;
      body.style.overscrollBehavior = savedBodyStyles.overscrollBehavior;
      savedBodyStyles = null;
    }
  };
}

/** 共享富媒体大图查看弹窗：键盘导航、提示词检视/复制/复用、下载、跳回消息与设为头像 */
export function ImageLightbox({
  images,
  initialIndex,
  onClose,
  onConfirm,
  onDelete,
  deleteConfirmBody,
  deleting = false,
  onJumpToMessage,
  onSetAsAvatar,
  settingAvatar = false,
  onNotify,
}: ImageLightboxProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const notify = onNotify ?? ((message: string, type?: 'error' | 'info') => showToast(message, type));
  const [idx, setIdx] = useState(initialIndex);
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [infoExpanded, setInfoExpanded] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const pageZoomed = useSyncExternalStore(subscribeToPageZoom, isPageZoomed, () => false);
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressImageClickRef = useRef(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const total = images.length;
  const safeIdx = total > 0 ? Math.min(Math.max(idx, 0), total - 1) : 0;
  const img = images[safeIdx];

  const goPrev = useCallback(() => {
    setIdx(i => Math.max(0, i - 1));
    setCopied(false);
  }, []);

  const goNext = useCallback(() => {
    setIdx(i => Math.min(Math.max(0, total - 1), i + 1));
    setCopied(false);
  }, [total]);

  useEffect(() => acquireBodyScrollLock(), []);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (confirmDeleteOpen) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableEventTarget(event.target)) return;
      if (event.key === 'ArrowLeft') {
        if (total > 1 && safeIdx > 0) {
          event.preventDefault();
          goPrev();
        }
      } else if (event.key === 'ArrowRight') {
        if (total > 1 && safeIdx < total - 1) {
          event.preventDefault();
          goNext();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [confirmDeleteOpen, goNext, goPrev, safeIdx, total]);

  if (!img) return null;

  const handleCopyPrompt = async () => {
    if (!img.prompt) return;
    try {
      await copyTextToClipboard(img.prompt);
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2000);
      notify(t('lightbox.promptCopied'), 'info');
    } catch {
      notify(t('lightbox.copyFailed'), 'error');
    }
  };

  const handleConfirmDelete = () => {
    if (!onDelete || deleting) return;
    setConfirmDeleteOpen(false);
    onDelete(safeIdx);
    onClose();
  };

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      let blob = peekImageBlob(img.url);
      if (!blob) {
        const res = await fetch(img.url);
        if (!res.ok) throw new Error(`Failed to load ${img.url}`);
        blob = await res.blob();
      }
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = deriveDownloadFilename(img.url, img.id);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
    } catch {
      notify(t('chat.imageDownloadFail'), 'error');
    } finally {
      setDownloading(false);
    }
  };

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

  const createdLabel = formatCreatedAt(img.createdAt);
  const lightboxButton = 'flex h-9 w-9 shrink-0 items-center justify-center touch-manipulation rounded-xl bg-white/10 text-white/85 backdrop-blur-sm transition-colors hover:bg-white/20 hover:text-white disabled:opacity-30 disabled:hover:bg-white/10 disabled:hover:text-white/85 sm:h-10 sm:w-10';
  const lightboxAccentButton = 'flex h-9 w-9 shrink-0 items-center justify-center touch-manipulation rounded-xl bg-accent/85 text-white backdrop-blur-sm transition-colors hover:bg-accent sm:h-10 sm:w-10';
  const actionPillButton = 'inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-white/12 px-2.5 py-1.5 text-xs font-medium text-white/90 transition-colors hover:bg-white/22 hover:text-white disabled:cursor-not-allowed disabled:opacity-50';

  const safeAreaToolbarStyle: React.CSSProperties = {
    top: 'max(0.75rem, calc(env(safe-area-inset-top, 0px) + 0.5rem))',
    left: 'calc(env(safe-area-inset-left, 0px) + 0.75rem)',
    right: 'calc(env(safe-area-inset-right, 0px) + 0.75rem)',
  };

  const safeAreaBottomStyle: React.CSSProperties = {
    bottom: 'max(0.75rem, calc(env(safe-area-inset-bottom, 0px) + 0.5rem))',
    left: 'max(0.75rem, calc(env(safe-area-inset-left, 0px) + 0.75rem))',
    right: 'max(0.75rem, calc(env(safe-area-inset-right, 0px) + 0.75rem))',
  };

  const content = (
    <div
      className="relative flex h-full w-full flex-col items-center justify-center"
      onClick={onClose}
      onPointerDownCapture={e => {
        if (!e.isPrimary) cancelImageGesture();
      }}
    >
      {/* 顶部工具栏 */}
      <div
        className="pointer-events-none absolute z-[120] flex justify-end"
        style={safeAreaToolbarStyle}
      >
        <div
          className="pointer-events-auto flex max-w-full flex-nowrap items-center justify-end gap-1 sm:gap-2"
          onClick={e => e.stopPropagation()}
          onPointerDown={e => e.stopPropagation()}
          onTouchStart={e => e.stopPropagation()}
        >
          {total > 1 && (
            <>
              <button
                type="button"
                onClick={goPrev}
                disabled={safeIdx === 0}
                className={lightboxButton}
                title={t('message.imagePrevTitle')}
                aria-label={t('message.imagePrevTitle')}
              >
                ‹
              </button>
              <span className="flex h-9 min-w-11 shrink-0 items-center justify-center rounded-xl bg-black/40 px-2 text-xs text-white/85 backdrop-blur-sm sm:h-10 sm:min-w-14 sm:px-3 sm:text-sm">
                {safeIdx + 1} / {total}
              </span>
              <button
                type="button"
                onClick={goNext}
                disabled={safeIdx === total - 1}
                className={lightboxButton}
                title={t('message.imageNextTitle')}
                aria-label={t('message.imageNextTitle')}
              >
                ›
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => void handleDownload()}
            disabled={downloading}
            className={lightboxButton}
            title={t('lightbox.download')}
            aria-label={t('lightbox.download')}
          >
            <DownloadIcon className="h-4 w-4" />
          </button>

          {onConfirm && (
            <button
              type="button"
              onClick={() => { onConfirm(safeIdx); onClose(); }}
              className={lightboxAccentButton}
              title={t('message.imageUseTitle')}
              aria-label={t('message.imageUseTitle')}
            >
              <CheckIcon className="h-4 w-4" />
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              onClick={() => setConfirmDeleteOpen(true)}
              disabled={deleting}
              className={lightboxButton}
              title={t('message.imageDeleteTitle')}
              aria-label={t('message.imageDeleteTitle')}
            >
              <TrashIcon className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setInfoExpanded(prev => !prev)}
            className={lightboxButton}
            title={infoExpanded ? t('lightbox.hideDetails') : t('lightbox.showDetails')}
            aria-label={infoExpanded ? t('lightbox.hideDetails') : t('lightbox.showDetails')}
            aria-expanded={infoExpanded}
          >
            <span className="text-xs font-semibold">i</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className={lightboxButton}
            title={t('message.imageCloseTitle')}
            aria-label={t('message.imageCloseTitle')}
          >
            ✕
          </button>
        </div>
      </div>

      {/* 中央图片区：放大后交由浏览器处理平移缩放 */}
      <div
        className={`relative max-h-[82dvh] max-w-[90vw] select-none ${pageZoomed ? '' : 'touch-pan-y touch-pinch-zoom'}`}
        onClick={handleImageClick}
        onPointerDown={handleImagePointerDown}
        onPointerUp={handleImagePointerUp}
        onPointerCancel={cancelImageGesture}
      >
        <ReservedChatImage
          src={img.url}
          alt={formatTemplate(t('message.imagePreviewAlt'), { current: safeIdx + 1, total })}
          maxWidthClassName="max-w-[90vw]"
          maxWidth="90vw"
          maxHeight="82dvh"
          className="rounded-xl shadow-2xl"
        />
      </div>

      {/* 底部元信息与提示词面板 */}
      {infoExpanded && (
        <div
          className="pointer-events-none absolute z-[120] flex justify-center"
          style={safeAreaBottomStyle}
        >
          <div
            className="pointer-events-auto flex w-full max-w-3xl flex-col gap-2.5 rounded-2xl border border-white/15 bg-black/65 p-3.5 text-white shadow-xl backdrop-blur-md sm:p-4"
            onClick={e => e.stopPropagation()}
            onPointerDown={e => e.stopPropagation()}
            onTouchStart={e => e.stopPropagation()}
          >
            {(img.characterName || img.conversationTitle || createdLabel) && (
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-white/75">
                {img.characterName && (
                  <span className="inline-flex items-center rounded-full bg-white/15 px-2.5 py-0.5 font-medium text-white">
                    {img.characterName}
                  </span>
                )}
                {img.conversationTitle && (
                  <span className="min-w-0 truncate text-white/85" title={img.conversationTitle}>
                    {img.conversationTitle}
                  </span>
                )}
                {createdLabel && (
                  <span className="ml-auto shrink-0 text-white/60">
                    {createdLabel}
                  </span>
                )}
              </div>
            )}

            <div className="rounded-xl bg-white/8 px-3 py-2">
              <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-white/55">
                {t('lightbox.promptLabel')}
              </div>
              {img.prompt ? (
                <p
                  data-testid="lightbox-prompt"
                  className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-white/95 sm:max-h-32 sm:text-sm"
                >
                  {img.prompt}
                </p>
              ) : (
                <p className="text-xs italic text-white/50">{t('lightbox.noPrompt')}</p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {img.prompt && (
                <button
                  type="button"
                  onClick={() => void handleCopyPrompt()}
                  className={actionPillButton}
                >
                  {copied ? <CheckIcon className="h-3.5 w-3.5 text-emerald-300" /> : <CopyIcon className="h-3.5 w-3.5" />}
                  <span>{copied ? t('lightbox.copied') : t('lightbox.copyPrompt')}</span>
                </button>
              )}

              {img.prompt && (
                <button
                  type="button"
                  onClick={() => void handleCopyPrompt()}
                  className={actionPillButton}
                >
                  <WandIcon className="h-3.5 w-3.5" />
                  <span>{t('lightbox.reusePrompt')}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleDownload()}
                disabled={downloading}
                className={actionPillButton}
              >
                <DownloadIcon className="h-3.5 w-3.5" />
                <span>{t('lightbox.download')}</span>
              </button>

              {onJumpToMessage && (
                <button
                  type="button"
                  onClick={() => onJumpToMessage(img, safeIdx)}
                  className={actionPillButton}
                >
                  <ChatIcon className="h-3.5 w-3.5" />
                  <span>{t('chat.imageJumpToMessage')}</span>
                </button>
              )}

              {onSetAsAvatar && img.characterId && (
                <button
                  type="button"
                  onClick={() => void onSetAsAvatar(img, safeIdx)}
                  disabled={settingAvatar}
                  aria-busy={settingAvatar}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-accent/85 px-2.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <UserIcon className="h-3.5 w-3.5" />
                  <span>{settingAvatar ? t('lightbox.settingAvatar') : t('lightbox.setAsAvatar')}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <>
      <Modal
        open
        onClose={onClose}
        ariaLabel={t('message.imagePreviewTitle')}
        initialFocus="dialog"
        suspended={confirmDeleteOpen}
        padded={false}
        viewportBound={false}
        scrollable={false}
        overlayClassName="fixed inset-0 z-[100] flex flex-col items-center justify-center bg-black/80 backdrop-blur-sm"
        dialogClassName="relative flex h-full w-full flex-col items-center justify-center bg-transparent outline-none"
      >
        {content}
      </Modal>
      <ConfirmModal
        open={confirmDeleteOpen}
        title={t('message.imageDeleteTitle')}
        message={deleteConfirmBody ?? t('gallery.deleteSingleConfirmBody')}
        confirmLabel={t('gallery.deleteConfirmAction')}
        danger
        busy={deleting}
        overlayClassName="fixed inset-0 z-[140] flex items-center justify-center overflow-y-auto bg-black/50 p-4 backdrop-blur-sm"
        onCancel={() => {
          if (!deleting) setConfirmDeleteOpen(false);
        }}
        onConfirm={handleConfirmDelete}
      />
    </>
  );
}

export default ImageLightbox;

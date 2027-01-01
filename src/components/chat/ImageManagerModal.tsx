'use client';

import { useEffect, useRef, useState } from 'react';
import type React from 'react';
import type { CharacterSummary } from '@/types';
import type { UniqueGeneratedImageItem } from '@/lib/generated-image-assets';
import {
  DEFAULT_CHARACTER_IMAGE_PAGE_SIZE,
  getCharacterImagePageCache,
  invalidateCharacterImageListCache,
  loadCharacterImagePage,
  subscribeCharacterImagePage,
  type CharacterImagePage,
} from '@/lib/character-image-list-cache';
import { forgetImageBlobs, peekImageBlob, peekImageBlobUrl, warmImageBlob } from '@/lib/image-blob-cache';
import { DEFAULT_THUMBNAIL_WIDTH, getThumbnailUrlVariants, toThumbnailUrl, type ThumbnailWidth } from '@/lib/thumbnail-url';
import { ChatIcon, ImageIcon, TrashIcon } from '@/components/ui/icons';
import { ModalPagination } from '@/components/ui/PagePicker';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import Modal from '@/components/ui/Modal';
import IconButton from '@/components/ui/IconButton';

const PAGE_SIZE = DEFAULT_CHARACTER_IMAGE_PAGE_SIZE;
const DOWNLOAD_CONCURRENCY = 5;

/** 大图控件只在紧凑视口隐藏，Tab 聚焦时仍可见。 */
const PREVIEW_CONTROLS_HIDDEN_CLASS =
  '[@media(max-width:767px)_or_(max-height:500px)]:opacity-0';
const PREVIEW_BUTTON_HIDDEN_CLASS =
  '[@media(max-width:767px)_or_(max-height:500px)]:pointer-events-none';

function isPageZoomed(): boolean {
  return (window.visualViewport?.scale ?? 1) > 1.01;
}

function CachedGalleryImage({
  url,
  thumbnail,
  thumbnailWidth,
  className,
  loading,
  alt,
  placeholderClassName,
  loadingLabel,
}: {
  url: string;
  thumbnail?: boolean;
  thumbnailWidth?: ThumbnailWidth;
  className?: string;
  loading?: 'eager' | 'lazy';
  alt?: string;
  placeholderClassName?: string;
  loadingLabel?: string;
}) {
  const displayUrl = thumbnail
    ? toThumbnailUrl(url, thumbnailWidth ?? DEFAULT_THUMBNAIL_WIDTH)
    : url;
  return (
    <CachedGalleryImageInner
      key={displayUrl}
      url={url}
      displayUrl={displayUrl}
      className={className}
      loading={loading}
      alt={alt}
      placeholderClassName={placeholderClassName}
      loadingLabel={loadingLabel}
    />
  );
}

function CachedGalleryImageInner({
  url,
  displayUrl,
  className,
  loading,
  alt = '',
  placeholderClassName,
  loadingLabel,
}: {
  url: string;
  displayUrl: string;
  className?: string;
  loading?: 'eager' | 'lazy';
  alt?: string;
  placeholderClassName?: string;
  loadingLabel?: string;
}) {
  const [src, setSrc] = useState(() => peekImageBlobUrl(displayUrl) || '');

  useEffect(() => {
    let cancelled = false;
    void warmImageBlob(displayUrl).then((objectUrl) => {
      if (cancelled) return;
      setSrc(objectUrl || displayUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [displayUrl]);

  if (!src) {
    return (
      <div
        className={placeholderClassName ?? className}
        role={loadingLabel ? 'status' : undefined}
        aria-hidden={loadingLabel ? undefined : true}
      >
        {loadingLabel}
      </div>
    );
  }

  return (
    // 展示来自 /api/files/... 的生成图，路径动态、非静态资源，next/image 无法优化
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={alt}
      className={className}
      loading={loading}
      decoding="async"
      onError={() => {
        if (src !== url) setSrc(url);
      }}
    />
  );
}

type CharacterImage = UniqueGeneratedImageItem;

interface Props {
  open: boolean;
  character: CharacterSummary | null;
  onClose: () => void;
  /** 跳到图片所在的对话消息；不传则大图里不显示跳转按钮 */
  onJumpToImage?: (image: CharacterImage) => void;
  /** 删除完成后通知父组件刷新主消息列表的 metadata */
  onAfterBatchDelete?: () => void | Promise<void>;
  /** 显示 toast，由父组件提供（沿用原有提示机制） */
  showToast: (message: string, type?: 'error' | 'info') => void;
}

async function fetchImagesWithConcurrency(images: CharacterImage[]): Promise<Array<{ blob: Blob; url: string }>> {
  const results: Array<{ blob: Blob; url: string }> = [];

  for (let i = 0; i < images.length; i += DOWNLOAD_CONCURRENCY) {
    const batch = images.slice(i, i + DOWNLOAD_CONCURRENCY);
    const blobs = await Promise.all(
      batch.map(async img => {
        const cached = peekImageBlob(img.url);
        if (cached) return { blob: cached, url: img.url };
        const res = await fetch(img.url);
        if (!res.ok) throw new Error(`Failed to load ${img.url}`);
        return { blob: await res.blob(), url: img.url };
      }),
    );
    results.push(...blobs);
  }

  return results;
}

/**
 * 角色图库管理弹窗。
 * 外层负责开关控制：未打开时直接返回 null，避免在 effect 中重置 state。
 * 内层组件每次打开时重新挂载，state 通过 useState 初始化自然重置。
 *
 * 视觉外壳统一使用通用 <Modal> 组件，复用焦点陷阱 / ESC / Portal / aria-modal。
 * 因为图库需要"标题栏 + 滚动网格 + 翻页栏"的三栏布局，
 * 我们用 Modal 的 padded={false} + dialogClassName 自管 padding 与 max-height。
 */
export default function ImageManagerModal(props: Props) {
  if (!props.open) return null;
  return <ImageManagerModalInner {...props} />;
}

type InnerProps = Omit<Props, 'open'>;

function emptyPage(page = 1): CharacterImagePage {
  return {
    items: [],
    total: 0,
    page,
    pageSize: PAGE_SIZE,
    totalPages: 1,
    hasMore: false,
  };
}

/**
 * 角色图库管理弹窗内层。
 * 内部完全自管：服务端分页加载、跨页选中、批量删除、Lightbox 预览。
 */
function ImageManagerModalInner({ character, onClose, onJumpToImage, onAfterBatchDelete, showToast }: InnerProps) {
  const { t } = useTranslation();
  const characterId = character?.id ?? null;
  const [page, setPage] = useState(1);
  const [reloadToken, setReloadToken] = useState(0);
  const [forceToken, setForceToken] = useState(0);

  // 有缓存时秒开上次分页列表；无缓存才显示加载中（stale-while-revalidate）
  const [pageData, setPageData] = useState<CharacterImagePage>(() => (
    characterId ? (getCharacterImagePageCache(characterId, 1, PAGE_SIZE) ?? emptyPage(1)) : emptyPage(1)
  ));
  const [settledKey, setSettledKey] = useState(() => (
    characterId && getCharacterImagePageCache(characterId, 1, PAGE_SIZE) !== null
      ? `${characterId}|1|0`
      : ''
  ));
  const [selected, setSelected] = useState<Map<string, CharacterImage>>(() => new Map());
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  // 手机上大图控件会挡住画面：默认隐藏，点一下图片切换显示
  const [previewControlsShown, setPreviewControlsShown] = useState(false);
  const previewTouchRef = useRef<{ x: number; y: number } | null>(null);
  const [pageZoomed, setPageZoomed] = useState(isPageZoomed);
  const [downloading, setDownloading] = useState(false);

  const showToastRef = useRef(showToast);
  const tRef = useRef(t);
  useEffect(() => {
    showToastRef.current = showToast;
    tRef.current = t;
  }, [showToast, t]);

  const requestKey = characterId ? `${characterId}|${page}|${reloadToken}` : '';
  const loading = Boolean(characterId) && settledKey !== requestKey;

  useEffect(() => {
    if (!characterId) return;
    let cancelled = false;
    const cached = getCharacterImagePageCache(characterId, page, PAGE_SIZE);
    const shouldForce = forceToken > 0;
    void (async () => {
      if (cached && !shouldForce) {
        setPageData(cached);
        setSettledKey(requestKey);
      }
      try {
        const data = await loadCharacterImagePage(characterId, {
          page,
          pageSize: PAGE_SIZE,
          force: shouldForce,
        });
        if (cancelled) return;
        setPageData(data);
        setSettledKey(requestKey);
      } catch {
        if (cancelled) return;
        setSettledKey(requestKey);
        showToastRef.current(tRef.current('chat.imageLoadFail'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [characterId, forceToken, page, requestKey]);

  // 与模块分页缓存同步（并发打开共享）
  useEffect(() => {
    if (!characterId) return;
    return subscribeCharacterImagePage(characterId, page, PAGE_SIZE, setPageData);
  }, [characterId, page]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const onResize = () => setPageZoomed(isPageZoomed());
    viewport.addEventListener('resize', onResize);
    return () => viewport.removeEventListener('resize', onResize);
  }, []);

  const images = pageData.items;
  const total = pageData.total;
  const totalPages = Math.max(1, pageData.totalPages);
  const allCurrentSelected = images.length > 0 && images.every(img => selected.has(img.url));

  const close = () => {
    setPreviewIndex(null);
    setSelected(new Map());
    setPage(1);
    onClose();
  };

  const handleBatchDelete = async () => {
    if (selected.size === 0 || !character) return;
    const selectedUrls = [...selected.keys()];
    const items = selectedUrls.map(url => ({ url }));
    try {
      const res = await fetch(`/api/characters/${character.id}/images`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      const data = await res.json() as { ok: boolean; deletedUrls?: string[] };
      if (!data.ok) throw new Error(t('chat.imageDeleteFail'));
      const deletedUrls = data.deletedUrls ?? [];
      const selectedSet = new Set(selectedUrls);
      setSelected(new Map());
      setPreviewIndex(null);

      if (characterId) {
        invalidateCharacterImageListCache(characterId);
        const remainingOnPage = images.filter(img => !selectedSet.has(img.url));
        const nextTotal = Math.max(0, total - selectedUrls.length);
        setPageData(prev => ({
          ...prev,
          items: remainingOnPage,
          total: nextTotal,
          totalPages: Math.max(1, Math.ceil(nextTotal / PAGE_SIZE)),
        }));
        try {
          const urlsToForget = [
            ...deletedUrls,
            ...deletedUrls.flatMap(getThumbnailUrlVariants),
          ];
          await forgetImageBlobs(urlsToForget);
        } catch (error) {
          console.warn('[image-cache] 图库删除已成功，但本地图片缓存失效失败：', error);
        }
        const nextPage = remainingOnPage.length === 0 && page > 1 ? page - 1 : page;
        setForceToken(token => token + 1);
        if (nextPage !== page) {
          setPage(nextPage);
        } else {
          setReloadToken(token => token + 1);
        }
      }
      // 通知父组件刷新主消息列表（图片已从 metadata 中剥离）
      if (onAfterBatchDelete) await onAfterBatchDelete();
      showToast(formatTemplate(t('chat.imageBatchDeleted'), { count: items.length }), 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.imageDeleteFail'));
    }
  };

  const handleDownload = async () => {
    if (selected.size === 0) return;
    setDownloading(true);
    try {
      // 动态加载 jszip，避免图库弹窗首开就拖入压缩库
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      const selectedImages = [...selected.values()];
      const blobs = await fetchImagesWithConcurrency(selectedImages);
      for (const { blob, url } of blobs) {
        const ext = url.split('.').pop()?.split('?')[0] ?? 'png';
        const name = url.split('/').pop()?.split('?')[0] ?? `image.${ext}`;
        zip.file(name, blob);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const downloadUrl = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      const now = new Date();
      const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const timeStr = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      a.download = `lumimuse-${character?.name ?? 'images'}-${dateStr}-${timeStr}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(downloadUrl);
      showToast(formatTemplate(t('chat.imageDownloaded'), { count: blobs.length }), 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('chat.imageDownloadFail'));
    } finally {
      setDownloading(false);
    }
  };

  const previewImage = previewIndex !== null ? images[previewIndex] : null;
  const canPrev = previewIndex !== null && previewIndex > 0;
  const canNext = previewIndex !== null && previewIndex < images.length - 1;

  // 左右滑动切换图片。横向手势要从浏览器手里拿过来，否则 Chromium 会把右滑当成
  // 「滑动后退」离开聊天页；页面放大后不拿，留给用户横向拖动看细节。
  const previewTouchClass = pageZoomed ? '' : 'touch-pan-y touch-pinch-zoom';
  const handlePreviewTouchStart = (e: React.TouchEvent) => {
    const touch = e.touches[0];
    previewTouchRef.current = e.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : null;
  };
  const handlePreviewTouchEnd = (e: React.TouchEvent) => {
    const start = previewTouchRef.current;
    previewTouchRef.current = null;
    if (!start || e.touches.length > 0 || pageZoomed) return;
    const deltaX = e.changedTouches[0].clientX - start.x;
    const deltaY = e.changedTouches[0].clientY - start.y;
    // 阈值与聊天大图 ImageLightbox 一致
    if (Math.abs(deltaX) < 45 || Math.abs(deltaX) < Math.abs(deltaY) * 1.2) return;
    if (deltaX < 0 && canNext) setPreviewIndex(i => i !== null ? i + 1 : i);
    if (deltaX > 0 && canPrev) setPreviewIndex(i => i !== null ? i - 1 : i);
  };
  const previewControlsClass = `transition-opacity duration-200 ${previewControlsShown ? '' : PREVIEW_CONTROLS_HIDDEN_CLASS}`;
  const previewButtonClass = `pointer-events-auto focus-visible:pointer-events-auto ${previewControlsShown ? '' : PREVIEW_BUTTON_HIDDEN_CLASS}`;

  return (
    <>
      <Modal
        open
        onClose={close}
        ariaLabel={t('chat.imageManagerTitle')}
        suspended={previewImage !== null}
        padded={false}
        scrollable={false}
        dialogClassName="surface-panel flex w-full max-w-3xl flex-col overflow-hidden outline-none"
      >
        <div style={{ maxHeight: '90dvh' }} className="flex flex-col">
          {/* 标题栏：手机上操作按钮放不下时整行换到标题下方，避免挤压标题、溢出弹窗 */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border-light px-4 py-3 sm:px-5 sm:py-4">
            <div className="order-1 flex min-w-0 flex-1 items-center gap-3">
              <h3 className="section-title whitespace-nowrap text-lg">{t('chat.imageManagerTitle')}</h3>
              <span className="chip whitespace-nowrap text-xs">{formatTemplate(t('chat.imageCount'), { count: total })}</span>
            </div>
            <div className="order-3 flex w-full flex-wrap items-center justify-end gap-2 empty:hidden sm:order-2 sm:w-auto">
              {selected.size > 0 && (
                <>
                  <button
                    onClick={() => void handleDownload()}
                    disabled={downloading}
                    className="soft-button soft-button-secondary whitespace-nowrap px-3 py-1.5 text-sm"
                  >
                    <svg viewBox="0 0 20 20" fill="currentColor" className="h-3.5 w-3.5" aria-hidden="true">
                      <path d="M10.75 2.75a.75.75 0 00-1.5 0v8.614L6.295 8.235a.75.75 0 10-1.09 1.03l4.25 4.5a.75.75 0 001.09 0l4.25-4.5a.75.75 0 00-1.09-1.03l-2.955 3.129V2.75z" />
                      <path d="M3.5 12.75a.75.75 0 00-1.5 0v2.5A2.75 2.75 0 004.75 18h10.5A2.75 2.75 0 0018 15.25v-2.5a.75.75 0 00-1.5 0v2.5c0 .69-.56 1.25-1.25 1.25H4.75c-.69 0-1.25-.56-1.25-1.25v-2.5z" />
                    </svg>
                    <span>{downloading ? t('chat.imageDownloading') : formatTemplate(t('chat.imageDownloadSelected'), { count: selected.size })}</span>
                  </button>
                  <button
                    onClick={() => void handleBatchDelete()}
                    className="soft-button soft-button-danger whitespace-nowrap px-3 py-1.5 text-sm"
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                    <span>{formatTemplate(t('chat.imageDeleteSelected'), { count: selected.size })}</span>
                  </button>
                </>
              )}
            </div>
            {/* 全选与关闭固定在标题这一行；窄屏时只有下载/删除换到第二行 */}
            <div className="order-2 flex items-center gap-2 sm:order-3">
              {images.length > 0 && (
                <button
                  onClick={() => {
                    setSelected(prev => {
                      const next = new Map(prev);
                      if (allCurrentSelected) {
                        for (const img of images) next.delete(img.url);
                      } else {
                        for (const img of images) next.set(img.url, img);
                      }
                      return next;
                    });
                  }}
                  className="soft-button soft-button-secondary whitespace-nowrap px-3 py-1.5 text-sm"
                >
                  {allCurrentSelected ? t('chat.imageUnselectAll') : t('chat.imageSelectAll')}
                </button>
              )}
              <button onClick={close} className="rounded-xl p-2 text-text-muted hover:bg-warm-100" aria-label={t('common.close')}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-4 w-4" aria-hidden="true">
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>

          {/* 图片网格：仅当没有任何可展示图时才整页 loading，避免有缓存仍空白转圈 */}
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {loading && images.length === 0 ? (
              <div className="flex h-40 items-center justify-center text-sm text-text-muted">{t('common.loading')}</div>
            ) : images.length === 0 ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-sm text-text-muted">
                <ImageIcon className="h-8 w-8 opacity-30" />
                <span>{t('chat.imageEmpty')}</span>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {images.map((img, indexInPage) => {
                  const globalIndex = (page - 1) * PAGE_SIZE + indexInPage;
                  const key = img.url;
                  const isSelected = selected.has(key);
                  const trimmedTitle = (img.conversationTitle ?? '').trim();
                  const positionLabel = formatTemplate(t('chat.imagePreviewAlt'), {
                    current: globalIndex + 1,
                    total,
                  });
                  const imageAlt = trimmedTitle || positionLabel;
                  const viewLargeLabel = trimmedTitle
                    ? `${t('chat.imageViewLarge')}: ${trimmedTitle} (${globalIndex + 1}/${total})`
                    : `${t('chat.imageViewLarge')}: ${positionLabel}`;
                  return (
                    <div key={key} className="group relative aspect-square overflow-hidden rounded-xl">
                      <button
                        type="button"
                        className="focus-ring-photo-inset relative block h-full w-full rounded-xl"
                        onClick={() => {
                          setPreviewControlsShown(false);
                          setPreviewIndex(indexInPage);
                        }}
                        aria-label={viewLargeLabel}
                      >
                        <CachedGalleryImage
                          url={img.url}
                          thumbnail
                          alt={imageAlt}
                          className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                          // 首屏网格用 eager，避免 lazy 在弹窗刚打开时还不触发解码
                          loading={indexInPage < PAGE_SIZE ? 'eager' : 'lazy'}
                        />
                      </button>
                      <IconButton
                        className={`focus-ring-photo absolute left-1.5 top-1.5 z-10 rounded-full transition-opacity ${
                          isSelected
                            ? 'opacity-100'
                            : 'hover-reveal focus-visible:opacity-100'
                        }`}
                        onClick={e => {
                          e.stopPropagation();
                          setSelected(prev => {
                            const next = new Map(prev);
                            if (next.has(key)) next.delete(key);
                            else next.set(key, img);
                            return next;
                          });
                        }}
                        aria-pressed={isSelected}
                        aria-label={t('chat.imageSelect')}
                      >
                        <span
                          aria-hidden="true"
                          className={`flex h-5 w-5 items-center justify-center rounded-full border-2 transition-colors ${
                            isSelected
                              ? 'border-accent bg-accent'
                              : 'border-white bg-black/55 shadow-[0_0_0_1px_rgba(0,0,0,0.65)]'
                          }`}
                        >
                          {isSelected && (
                            <svg viewBox="0 0 10 8" fill="none" className="h-2.5 w-2.5" aria-hidden="true">
                              <path d="M1 4l3 3 5-6" stroke="white" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          )}
                        </span>
                      </IconButton>
                      {isSelected && (
                        <div className="pointer-events-none absolute inset-0 rounded-xl ring-2 ring-accent ring-offset-1" />
                      )}
                      <div className="hover-reveal pointer-events-none absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/60 to-transparent px-2 pb-1.5 pt-4 transition-opacity">
                        <p className="truncate text-xs text-white/90">
                          {img.conversationTitle}{img.referenceCount > 1 ? ` ×${img.referenceCount}` : ''}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 翻页栏 */}
          {totalPages > 1 && (
            <div className="shrink-0 border-t border-border-light px-2 py-3 sm:px-5">
              <ModalPagination
                page={page}
                totalPages={totalPages}
                onChange={target => {
                  setPreviewIndex(null);
                  setForceToken(0);
                  setPage(target);
                }}
              />
            </div>
          )}
        </div>
      </Modal>

      {/* 大图预览 Lightbox：单独走一层 Modal，叠在图库之上；控件相对全屏视口定位，避免极端比例下碰撞 */}
      {previewImage && (
        <Modal
          open
          onClose={() => setPreviewIndex(null)}
          ariaLabel={t('chat.imagePreviewTitle')}
          initialFocus="dialog"
          padded={false}
          viewportBound={false}
          scrollable={false}
          overlayClassName="fixed inset-0 z-[90] flex items-center justify-center bg-black/80 backdrop-blur-sm"
          dialogClassName="relative flex h-full w-full items-center justify-center bg-transparent outline-none"
        >
          <div
            className="relative flex h-full w-full items-center justify-center"
            onClick={e => {
              if (e.target === e.currentTarget) setPreviewIndex(null);
            }}
          >
            {canPrev && (
              <button
                onClick={() => setPreviewIndex(i => i !== null ? i - 1 : i)}
                className={`absolute top-1/2 z-20 -translate-y-1/2 rounded-full bg-black/40 p-3 text-white/90 backdrop-blur-sm hover:bg-black/60 focus-visible:opacity-100 ${previewControlsClass} ${previewButtonClass}`}
                style={{ left: 'calc(env(safe-area-inset-left, 0px) + 0.75rem)' }}
                aria-label={t('chat.imagePreviewPrev')}
              >
                <span className="block text-xl leading-none">‹</span>
              </button>
            )}
            <div
              className="relative flex max-h-[84dvh] max-w-[90vw] items-center justify-center"
              onClick={() => setPreviewControlsShown(shown => !shown)}
              onTouchStart={handlePreviewTouchStart}
              onTouchEnd={handlePreviewTouchEnd}
              onTouchCancel={() => { previewTouchRef.current = null; }}
            >
              <CachedGalleryImage
                url={previewImage.url}
                className={`max-h-[84dvh] max-w-[90vw] rounded-2xl object-contain shadow-2xl ${previewTouchClass}`}
                alt={formatTemplate(t('chat.imagePreviewAlt'), {
                  current: (page - 1) * PAGE_SIZE + previewIndex! + 1,
                  total,
                })}
                placeholderClassName={`flex h-[70dvh] w-[90vw] max-w-5xl items-center justify-center rounded-2xl bg-black/20 text-sm text-white/80 ${previewTouchClass}`}
                loadingLabel={t('common.loading')}
                loading="eager"
              />
            </div>
            {canNext && (
              <button
                onClick={() => setPreviewIndex(i => i !== null ? i + 1 : i)}
                className={`absolute top-1/2 z-20 -translate-y-1/2 rounded-full bg-black/40 p-3 text-white/90 backdrop-blur-sm hover:bg-black/60 focus-visible:opacity-100 ${previewControlsClass} ${previewButtonClass}`}
                style={{ right: 'calc(env(safe-area-inset-right, 0px) + 0.75rem)' }}
                aria-label={t('chat.imagePreviewNext')}
              >
                <span className="block text-xl leading-none">›</span>
              </button>
            )}
            <div
              className={`pointer-events-none absolute z-20 flex items-center gap-2 focus-within:opacity-100 ${previewControlsClass}`}
              style={{
                top: 'max(1rem, calc(env(safe-area-inset-top, 0px) + 0.75rem))',
                right: 'max(1rem, calc(env(safe-area-inset-right, 0px) + 0.75rem))',
              }}
            >
              <span className="rounded-full bg-black/40 px-3 py-1 text-xs text-white/85 backdrop-blur-sm">
                {(page - 1) * PAGE_SIZE + previewIndex! + 1} / {total}
              </span>
              <button
                onClick={() => setPreviewIndex(null)}
                className={`rounded-full bg-black/40 p-2 text-white/90 backdrop-blur-sm hover:bg-black/60 ${previewButtonClass}`}
                aria-label={t('chat.imagePreviewClose')}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-4 w-4" aria-hidden="true">
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
            {/* 底栏只在跳转按钮上接收点击 */}
            <div
              className={`pointer-events-none absolute z-20 flex items-center justify-center gap-2 text-xs text-white/85 focus-within:opacity-100 ${previewControlsClass}`}
              style={{
                bottom: 'max(1rem, calc(env(safe-area-inset-bottom, 0px) + 0.75rem))',
                left: 'calc(env(safe-area-inset-left, 0px) + 1rem)',
                right: 'calc(env(safe-area-inset-right, 0px) + 1rem)',
              }}
            >
              <span className="min-w-0 max-w-full truncate rounded-full bg-black/40 px-3 py-1 backdrop-blur-sm">
                {previewImage.conversationTitle}
              </span>
              {onJumpToImage && (
                <button
                  onClick={() => {
                    close();
                    onJumpToImage(previewImage);
                  }}
                  className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-black/40 px-3 text-white/90 backdrop-blur-sm hover:bg-black/60 ${previewButtonClass}`}
                >
                  <ChatIcon className="h-3.5 w-3.5" />
                  <span>{t('chat.imageJumpToMessage')}</span>
                </button>
              )}
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

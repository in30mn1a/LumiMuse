'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { Character } from '@/types';
import type { GalleryImageItem } from '@/lib/generated-image-assets';
import { useTranslation } from '@/lib/i18n-context';
import { useDocumentTitle } from '@/lib/use-document-title';
import { formatTemplate } from '@/lib/i18n';
import { getErrorMessage, parseJsonArrayResponse, parseJsonResponse } from '@/lib/http';
import { forgetImageBlobs, peekImageBlob } from '@/lib/image-blob-cache';
import { getThumbnailUrlVariants } from '@/lib/thumbnail-url';
import { resetCharacterImageListCache } from '@/lib/character-image-list-cache';
import { clearCachedMessages } from '@/lib/chat-message-cache';
import { useToast } from '@/components/ui/Toast';
import ContentState from '@/components/ui/ContentState';
import ConfirmModal from '@/components/ui/ConfirmModal';
import IconButton from '@/components/ui/IconButton';
import { ModalPagination } from '@/components/ui/PagePicker';
import {
  ArrowLeftIcon,
  DownloadIcon,
  ImageIcon,
  SearchIcon,
  TrashIcon,
  XIcon,
} from '@/components/ui/icons';
import ImageLightbox, { type ImageLightboxItem } from '@/components/chat/ImageLightbox';
import CachedGalleryImage from '@/components/gallery/CachedGalleryImage';

export const GALLERY_JUMP_STORAGE_KEY = 'lumimuse_gallery_jump';

const PAGE_SIZE = 24;
const DOWNLOAD_CONCURRENCY = 5;

export interface GalleryApiResponse {
  items: GalleryImageItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
}

/** 把 <input type="date"> 的 YYYY-MM-DD 按浏览器本地时区转成日界 ISO 串，避免服务器时区与用户本地不一致时错位。 */
function localDateBoundaryIso(dateStr: string, boundary: 'start' | 'end'): string {
  const [yearStr, monthStr, dayStr] = dateStr.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const local = boundary === 'start'
    ? new Date(year, month - 1, day, 0, 0, 0, 0)
    : new Date(year, month - 1, day, 23, 59, 59, 999);
  return local.toISOString();
}

async function fetchImagesWithConcurrency(images: GalleryImageItem[]): Promise<Array<{ blob: Blob; url: string }>> {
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

export default function GalleryView() {
  const router = useRouter();
  const { t } = useTranslation();
  const { showToast } = useToast();
  useDocumentTitle('gallery.title');

  const [characters, setCharacters] = useState<Character[]>([]);
  const [characterId, setCharacterId] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<GalleryImageItem[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [reloadToken, setReloadToken] = useState(0);
  const [settledKey, setSettledKey] = useState('');
  const [loadError, setLoadError] = useState('');

  // 用 Map 按 url 记录完整的已选图片：跨页翻页时保留其它页的条目，下载与删除才能覆盖全部已选
  const [selected, setSelected] = useState<Map<string, GalleryImageItem>>(new Map());
  const [downloading, setDownloading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [settingAvatar, setSettingAvatar] = useState(false);

  const showToastRef = useRef(showToast);
  const tRef = useRef(t);
  useEffect(() => {
    showToastRef.current = showToast;
    tRef.current = t;
  }, [showToast, t]);

  // 防抖搜索词
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // 加载角色下拉选项
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const chars = await parseJsonArrayResponse<Character>(await fetch('/api/characters'));
        if (!cancelled) setCharacters(chars);
      } catch {
        // 角色列表加载失败不阻塞图库本身
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const requestKey = `${page}|${characterId}|${debouncedQuery}|${fromDate}|${toDate}|${reloadToken}`;
  const loading = settledKey !== requestKey;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const params = new URLSearchParams();
        params.set('page', String(page));
        params.set('pageSize', String(PAGE_SIZE));
        if (characterId) params.set('characterId', characterId);
        if (debouncedQuery) params.set('q', debouncedQuery);
        if (fromDate) params.set('from', localDateBoundaryIso(fromDate, 'start'));
        if (toDate) params.set('to', localDateBoundaryIso(toDate, 'end'));

        const data = await parseJsonResponse<GalleryApiResponse>(
          await fetch(`/api/images?${params.toString()}`),
        );
        if (cancelled) return;

        setItems(data.items);
        setTotal(data.total);
        setTotalPages(data.totalPages);
        setLoadError('');
        setSettledKey(requestKey);
      } catch (error) {
        if (cancelled) return;
        const msg = getErrorMessage(error);
        const failLabel = tRef.current('chat.imageLoadFail');
        setLoadError(msg || failLabel);
        setSettledKey(requestKey);
        showToastRef.current(`${failLabel}: ${msg}`, 'error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [characterId, debouncedQuery, fromDate, page, requestKey, toDate]);

  const hasActiveFilters = Boolean(characterId || searchInput.trim() || fromDate || toDate);

  const resetFilters = () => {
    setCharacterId('');
    setSearchInput('');
    setDebouncedQuery('');
    setFromDate('');
    setToDate('');
    setPage(1);
    setSelected(new Map());
  };

  const handleFilterChange = (updater: () => void) => {
    updater();
    setPage(1);
    setSelected(new Map());
    setPreviewIndex(null);
  };

  const allCurrentSelected = items.length > 0 && items.every(item => selected.has(item.url));

  const toggleSelectAllCurrent = () => {
    setSelected(prev => {
      const next = new Map(prev);
      if (allCurrentSelected) {
        for (const item of items) next.delete(item.url);
      } else {
        for (const item of items) next.set(item.url, item);
      }
      return next;
    });
  };

  const toggleItemSelection = (item: GalleryImageItem) => {
    setSelected(prev => {
      const next = new Map(prev);
      if (next.has(item.url)) next.delete(item.url);
      else next.set(item.url, item);
      return next;
    });
  };

  const executeDelete = async (urls: string[]) => {
    if (urls.length === 0 || deleting) return;
    setDeleting(true);
    try {
      const res = await fetch('/api/images', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: urls.map(url => ({ url })) }),
      });
      const data = await parseJsonResponse<{ ok: boolean; deletedCount?: number; deletedUrls?: string[] }>(res);
      if (!data.ok) throw new Error(t('chat.imageDeleteFail'));

      const deletedSet = new Set(urls);
      setSelected(prev => {
        const next = new Map(prev);
        for (const url of deletedSet) next.delete(url);
        return next;
      });
      setPreviewIndex(null);
      setDeleteConfirmOpen(false);

      resetCharacterImageListCache();
      // 同步失效聊天消息缓存（内存 + IndexedDB）：返回聊天或从图库跳回对话时不会先看到已删的旧图
      clearCachedMessages();
      try {
        const deletedUrls = data.deletedUrls ?? [];
        const urlsToForget = [
          ...deletedUrls,
          ...deletedUrls.flatMap(getThumbnailUrlVariants),
        ];
        await forgetImageBlobs(urlsToForget);
      } catch {
        // 缓存失效失败不影响已完成的后端删除
      }

      const remainingOnPage = items.filter(item => !deletedSet.has(item.url)).length;
      const nextPage = remainingOnPage === 0 && page > 1 ? page - 1 : page;
      if (nextPage !== page) {
        setPage(nextPage);
      } else {
        setReloadToken(token => token + 1);
      }
      showToast(formatTemplate(t('chat.imageBatchDeleted'), { count: urls.length }), 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('chat.imageDeleteFail'), 'error');
    } finally {
      setDeleting(false);
    }
  };

  const handleDownloadSelected = async () => {
    if (selected.size === 0 || downloading) return;
    setDownloading(true);
    try {
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      // 取全部已选条目（包含其它页已选但当前页未展示的图片），与按钮上的数量一致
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
      a.download = `lumimuse-gallery-${dateStr}-${timeStr}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(downloadUrl);
      showToast(formatTemplate(t('chat.imageDownloaded'), { count: blobs.length }), 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('chat.imageDownloadFail'), 'error');
    } finally {
      setDownloading(false);
    }
  };

  const navigateToSourceChat = (item: ImageLightboxItem) => {
    if (!item.characterId || !item.conversationId) return;
    const payload = {
      characterId: item.characterId,
      conversationId: item.conversationId,
      messageId: item.messageId ?? null,
      imageId: item.imageId ?? null,
    };
    try {
      sessionStorage.setItem(GALLERY_JUMP_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // sessionStorage 不可用时仍可通过 query 参数跳转
    }
    const query = new URLSearchParams();
    query.set('characterId', item.characterId);
    query.set('conversationId', item.conversationId);
    if (item.messageId) query.set('messageId', item.messageId);
    if (item.imageId) query.set('imageId', item.imageId);
    setPreviewIndex(null);
    router.push(`/?${query.toString()}`);
  };

  const handleSetAsAvatar = async (item: ImageLightboxItem) => {
    if (!item.characterId || settingAvatar) return;
    setSettingAvatar(true);
    try {
      const res = await fetch(`/api/characters/${item.characterId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar_url: item.url }),
      });
      await parseJsonResponse<Character>(res);
      showToast(
        formatTemplate(t('gallery.avatarUpdated'), { name: item.characterName || t('gallery.characterFallback') }),
        'info',
      );
    } catch (error) {
      showToast(`${t('gallery.avatarUpdateFailed')}: ${getErrorMessage(error)}`, 'error');
    } finally {
      setSettingAvatar(false);
    }
  };

  const lightboxItems: ImageLightboxItem[] = useMemo(() => (
    items.map(img => ({
      id: img.versionId || img.imageId || img.url,
      url: img.url,
      prompt: img.prompt,
      characterId: img.characterId,
      characterName: img.characterName,
      conversationId: img.conversationId,
      conversationTitle: img.conversationTitle,
      messageId: img.messageId,
      imageId: img.imageId,
      createdAt: img.createdAt,
    }))
  ), [items]);

  return (
    <div className="app-shell min-h-dvh px-4 py-4">
      <div className="mx-auto flex max-w-7xl flex-col gap-4">
        <header className="border-b border-border-light pb-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <Link href="/" className="soft-button soft-button-secondary px-3 py-2">
                <ArrowLeftIcon className="h-4 w-4" />
                {t('gallery.back')}
              </Link>
              <h1 className="section-title text-xl">{t('gallery.title')}</h1>
              <span className="chip text-xs">
                {formatTemplate(t('chat.imageCount'), { count: total })}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selected.size > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleDownloadSelected()}
                    disabled={downloading}
                    className="soft-button soft-button-secondary px-3 py-1.5 text-sm"
                  >
                    <DownloadIcon className="h-3.5 w-3.5" />
                    <span>
                      {downloading
                        ? t('chat.imageDownloading')
                        : formatTemplate(t('chat.imageDownloadSelected'), { count: selected.size })}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteConfirmOpen(true)}
                    disabled={deleting}
                    className="soft-button soft-button-danger px-3 py-1.5 text-sm"
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                    <span>{formatTemplate(t('chat.imageDeleteSelected'), { count: selected.size })}</span>
                  </button>
                </>
              )}
              {items.length > 0 && (
                <button
                  type="button"
                  onClick={toggleSelectAllCurrent}
                  className="soft-button soft-button-secondary px-3 py-1.5 text-sm"
                >
                  {allCurrentSelected ? t('chat.imageUnselectAll') : t('chat.imageSelectAll')}
                </button>
              )}
            </div>
          </div>
        </header>

        {/* 筛选栏 */}
        <section
          aria-label={t('gallery.filtersLabel')}
          className="surface-panel flex flex-col gap-3 p-4 lg:flex-row lg:flex-wrap lg:items-end"
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1 sm:min-w-[14rem]">
            <label htmlFor="gallery-search" className="text-xs font-medium text-text-secondary">
              {t('gallery.searchLabel')}
            </label>
            <div className="flex min-h-10 items-center gap-2 rounded-xl border border-border-light bg-surface px-3 text-sm focus-within:border-accent/50">
              <SearchIcon className="h-4 w-4 shrink-0 text-text-muted" />
              <input
                id="gallery-search"
                type="search"
                value={searchInput}
                onChange={e => handleFilterChange(() => setSearchInput(e.target.value))}
                placeholder={t('gallery.searchPlaceholder')}
                className="w-full bg-transparent text-sm text-text-primary outline-none placeholder:text-text-muted"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => handleFilterChange(() => { setSearchInput(''); setDebouncedQuery(''); })}
                  className="rounded p-0.5 text-text-muted hover:text-text-primary"
                  aria-label={t('gallery.clearSearch')}
                >
                  <XIcon className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-1 sm:min-w-[12rem]">
            <label htmlFor="gallery-character" className="text-xs font-medium text-text-secondary">
              {t('gallery.characterFilter')}
            </label>
            <select
              id="gallery-character"
              value={characterId}
              onChange={e => handleFilterChange(() => setCharacterId(e.target.value))}
              className="select-rich min-h-10"
            >
              <option value="">{t('gallery.allCharacters')}</option>
              {characters.map(c => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:flex sm:items-end">
            <div className="flex flex-col gap-1">
              <label htmlFor="gallery-from" className="text-xs font-medium text-text-secondary">
                {t('gallery.fromDate')}
              </label>
              <input
                id="gallery-from"
                type="date"
                value={fromDate}
                onChange={e => handleFilterChange(() => setFromDate(e.target.value))}
                className="min-h-10 rounded-xl border border-border-light bg-surface px-3 text-sm text-text-primary outline-none focus:border-accent/50"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="gallery-to" className="text-xs font-medium text-text-secondary">
                {t('gallery.toDate')}
              </label>
              <input
                id="gallery-to"
                type="date"
                value={toDate}
                onChange={e => handleFilterChange(() => setToDate(e.target.value))}
                className="min-h-10 rounded-xl border border-border-light bg-surface px-3 text-sm text-text-primary outline-none focus:border-accent/50"
              />
            </div>
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="soft-button soft-button-secondary min-h-10 shrink-0 px-3 py-2 text-sm"
            >
              {t('gallery.resetFilters')}
            </button>
          )}
        </section>

        {/* 主内容区 */}
        <main id="main-content" tabIndex={-1} className="min-h-0" aria-busy={loading}>
          {loading && items.length === 0 ? (
            <div className="surface-panel">
              <ContentState mode="loading" title={t('common.loading')} />
            </div>
          ) : loadError && items.length === 0 ? (
            <div className="surface-panel">
              <ContentState mode="error" title={t('chat.imageLoadFail')} description={loadError} />
            </div>
          ) : items.length === 0 ? (
            <div className="surface-panel">
              <ContentState
                mode="empty"
                title={hasActiveFilters ? t('gallery.emptyFiltered') : t('chat.imageEmpty')}
                description={hasActiveFilters ? t('gallery.emptyFilteredHint') : t('gallery.emptyHint')}
                icon={<ImageIcon className="h-6 w-6" />}
                action={hasActiveFilters ? (
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="soft-button soft-button-secondary px-4 py-2 text-sm"
                  >
                    {t('gallery.resetFilters')}
                  </button>
                ) : undefined}
              />
            </div>
          ) : (
            <div className="surface-panel flex flex-col gap-4 p-4">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                {items.map((img, index) => {
                  const key = img.url;
                  const isSelected = selected.has(key);
                  return (
                    <div
                      key={key}
                      className="group relative aspect-square overflow-hidden rounded-xl border border-border-light bg-surface-2"
                    >
                      <button
                        type="button"
                        className="block h-full w-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
                        onClick={() => setPreviewIndex(index)}
                        aria-label={formatTemplate(t('gallery.openImageAria'), {
                          character: img.characterName,
                          title: img.conversationTitle,
                        })}
                      >
                        <CachedGalleryImage
                          url={img.url}
                          thumbnail
                          alt={img.prompt ? img.prompt.slice(0, 80) : img.conversationTitle}
                          className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                          loading={index < 12 ? 'eager' : 'lazy'}
                        />
                      </button>

                      {/* 多选勾选框：样式与聊天图片管理一致，触屏常显，可点范围 40×40 */}
                      <IconButton
                        className={`focus-ring-photo absolute left-0 top-0 z-10 h-10 w-10 rounded-full transition-opacity ${
                          isSelected ? 'opacity-100' : 'hover-reveal focus-visible:opacity-100'
                        }`}
                        onClick={e => {
                          e.stopPropagation();
                          toggleItemSelection(img);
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

                      {/* 底部摘要信息 */}
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/35 to-transparent px-2.5 pb-2 pt-6">
                        <div className="flex items-center gap-1 text-[11px] font-medium text-white">
                          <span className="truncate">{img.characterName}</span>
                          {img.referenceCount > 1 && (
                            <span className="shrink-0 rounded bg-white/20 px-1 text-[10px]">
                              ×{img.referenceCount}
                            </span>
                          )}
                        </div>
                        <p className="truncate text-[11px] text-white/80">
                          {img.prompt || img.conversationTitle}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>

              {totalPages > 1 && (
                <div className="border-t border-border-light pt-3">
                  <ModalPagination
                    page={page}
                    totalPages={totalPages}
                    onChange={target => {
                      setPage(target);
                      setPreviewIndex(null);
                    }}
                  />
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* 共享富媒体 Lightbox */}
      {previewIndex !== null && lightboxItems[previewIndex] && (
        <ImageLightbox
          images={lightboxItems}
          initialIndex={previewIndex}
          onClose={() => setPreviewIndex(null)}
          onJumpToMessage={item => navigateToSourceChat(item)}
          onSetAsAvatar={item => handleSetAsAvatar(item)}
          settingAvatar={settingAvatar}
          deleting={deleting}
          onDelete={idx => {
            const target = lightboxItems[idx];
            if (target) void executeDelete([target.url]);
          }}
          onNotify={(message, type) => showToast(message, type)}
        />
      )}

      {/* 批量删除确认弹窗 */}
      <ConfirmModal
        open={deleteConfirmOpen}
        title={t('gallery.deleteConfirmTitle')}
        message={formatTemplate(t('gallery.deleteConfirmBody'), { count: selected.size })}
        confirmLabel={t('gallery.deleteConfirmAction')}
        danger
        busy={deleting}
        onCancel={() => setDeleteConfirmOpen(false)}
        onConfirm={() => void executeDelete([...selected.keys()])}
      />
    </div>
  );
}

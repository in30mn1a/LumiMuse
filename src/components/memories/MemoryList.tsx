'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Memory, MEMORY_CATEGORIES } from '@/types';
import MemoryCard from './MemoryCard';
import PagePicker from '@/components/ui/PagePicker';
import { useTranslation } from '@/lib/i18n-context';
import { expectOkResponse, parseJsonResponse } from '@/lib/http';
import { PlusIcon, SearchIcon, SparkIcon, TrashIcon } from '@/components/ui/icons';
import ConfirmModal from '@/components/ui/ConfirmModal';
import ContentState from '@/components/ui/ContentState';

interface Props {
  characterId: string | null;
  refreshNonce?: number;
  /** 从聊天页「召回记忆」抽屉跳入时定位并展开编辑的目标记忆 ID */
  focusMemoryId?: string | null;
  /** 内部确认弹窗开合时通知外层；外层自身是 Modal 时据此 suspend，避免 ESC / 焦点陷阱穿透 */
  onNestedModalChange?: (open: boolean) => void;
}

type SortOrder = 'newest' | 'oldest';
const PAGE_SIZE = 20;

interface MemoriesResponse {
  memories: Memory[];
  total: number;
  hasMore: boolean;
}

export default function MemoryList({ characterId, refreshNonce = 0, focusMemoryId = null, onNestedModalChange }: Props) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [totalMemories, setTotalMemories] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [page, setPage] = useState(1);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [tagFilters, setTagFilters] = useState<string[]>([]);
  const [keyword, setKeyword] = useState(focusMemoryId ?? '');
  const [sortOrder, setSortOrder] = useState<SortOrder>('newest');
  const [showArchived, setShowArchived] = useState(false);
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(focusMemoryId ?? null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchDeleteError, setBatchDeleteError] = useState('');
  const [addingMemory, setAddingMemory] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false);
  const [listError, setListError] = useState('');
  const [listLoading, setListLoading] = useState(true);
  const [loadedPageKey, setLoadedPageKey] = useState('');
  const [mutationError, setMutationError] = useState('');
  const queryKey = JSON.stringify([characterId, categoryFilter, tagFilters, keyword, sortOrder, showArchived]);
  const pageKey = JSON.stringify([queryKey, page]);
  const hasVisibleMemories = loadedPageKey === pageKey && memories.length > 0;
  const [previousQueryKey, setPreviousQueryKey] = useState(queryKey);
  if (previousQueryKey !== queryKey) {
    setPreviousQueryKey(queryKey);
    setAddingMemory(false);
    setBatchDeleting(false);
    setBatchDeleteConfirmOpen(false);
    setEditingMemoryId(null);
    setMutationError('');
    setBatchDeleteError('');
    setListLoading(true);
  }
  const requestSeqRef = useRef(0);
  const scopeRef = useRef(0);
  useLayoutEffect(() => {
    scopeRef.current += 1;
    requestSeqRef.current += 1;
    return () => { scopeRef.current += 1; };
  }, [characterId, categoryFilter, tagFilters, keyword, sortOrder, showArchived]);
  const { t } = useTranslation();

  useEffect(() => {
    onNestedModalChange?.(batchDeleteConfirmOpen);
  }, [batchDeleteConfirmOpen, onNestedModalChange]);

  // 只保留当前页面中存在的选中 ID（切换角色/筛选后旧 ID 自动失效）
  const validSelectedIds = useMemo(() => {
    const idsOnPage = new Set(memories.map(m => m.id));
    return new Set([...selectedIds].filter(id => idsOnPage.has(id)));
  }, [selectedIds, memories]);

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
    setBatchDeleteError('');
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setBatchDeleteError('');
  }, []);

  const toggleSelect = useCallback((id: string) => {
    setBatchDeleteError('');
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    setSelectedIds(new Set(memories.map(m => m.id)));
  }, [memories]);

  const deselectAll = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const allSelected = memories.length > 0 && memories.every(m => validSelectedIds.has(m.id));

  const handleBatchDelete = async () => {
    const scope = scopeRef.current;
    const ids = Array.from(validSelectedIds);
    if (ids.length === 0 || batchDeleting) return;
    setBatchDeleteConfirmOpen(false);
    setBatchDeleteError('');
    setMutationError('');
    setBatchDeleting(true);
    try {
      const response = await fetch('/api/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, character_id: characterId || undefined }),
      });
      await expectOkResponse(response);
      if (scope !== scopeRef.current) return;
      setSelectMode(false);
      setSelectedIds(new Set());
      const remaining = totalMemories - ids.length;
      const maxPage = Math.max(1, Math.ceil(remaining / PAGE_SIZE));
      if (page > maxPage) {
        setPage(maxPage);
      } else {
        await fetchMemories(page);
      }
    } catch {
      if (scope !== scopeRef.current) return;
      setBatchDeleteError(t('memory.batchDeleteFailed'));
    } finally {
      if (scope === scopeRef.current) setBatchDeleting(false);
    }
  };

  const queryKeyRef = useRef(queryKey);
  useLayoutEffect(() => { queryKeyRef.current = queryKey; }, [queryKey]);

  const fetchMemories = useCallback(async (targetPage = page, signal?: AbortSignal) => {
    if (queryKeyRef.current !== queryKey) return;
    const scope = scopeRef.current;
    setListError('');
    setListLoading(true);
    const requestSeq = ++requestSeqRef.current;
    const params = new URLSearchParams();
    if (characterId) params.set('character_id', characterId);
    if (categoryFilter) params.set('category', categoryFilter);
    tagFilters.forEach(tag => params.append('tag', tag));
    if (keyword) params.set('keyword', keyword);
    params.set('sort', sortOrder);
    params.set('limit', String(PAGE_SIZE));
    params.set('offset', String((targetPage - 1) * PAGE_SIZE));
    // 「显示已归档」开启时只展示非 active 状态（archived/summarized/superseded），
    // 不与 active 混在一起，避免视觉混乱。复用 status 多值过滤，后端命中 statusFilter 时跳过默认过滤。
    if (showArchived) params.set('status', 'archived,summarized,superseded');

    try {
      const data = await parseJsonResponse<MemoriesResponse>(await fetch(`/api/memories?${params}`, { signal }));
      if (scope !== scopeRef.current || signal?.aborted || requestSeq !== requestSeqRef.current) return;
      setMemories(data.memories);
      setLoadedPageKey(JSON.stringify([queryKey, targetPage]));
      setTotalMemories(data.total);
      setHasMore(data.hasMore);
      if (data.memories.length === 0 && targetPage > 1) setPage(1);
    } catch (error) {
      if (
        scope !== scopeRef.current || signal?.aborted ||
        requestSeq !== requestSeqRef.current ||
        (error instanceof DOMException && error.name === 'AbortError')
      ) {
        return;
      }
      setListError(t('common.loadFailed'));
    } finally {
      if (scope === scopeRef.current && !signal?.aborted && requestSeq === requestSeqRef.current) {
        setListLoading(false);
      }
    }
  }, [characterId, categoryFilter, tagFilters, keyword, page, sortOrder, showArchived, t, queryKey]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchMemories(page, controller.signal);
    return () => controller.abort();
  }, [fetchMemories, page, refreshNonce]);

  const summary = useMemo(() => {
    const total = totalMemories;
    return { total };
  }, [totalMemories]);

  const totalPages = Math.max(1, Math.ceil(totalMemories / PAGE_SIZE));

  const changePage = (target: number) => {
    clearSelection();
    setPage(target);
  };

  const handleTagFilterClick = useCallback((tag: string) => {
    setTagFilters(prev => (prev.includes(tag) ? prev : [...prev, tag]));
    setPage(1);
    exitSelectMode();
  }, [exitSelectMode]);

  const clearTagFilter = useCallback((tag: string) => {
    setTagFilters(prev => prev.filter(item => item !== tag));
    setPage(1);
    exitSelectMode();
  }, [exitSelectMode]);

  const handleDelete = async (id: string) => {
    const scope = scopeRef.current;
    setMutationError('');
    try {
      // 注意：proxy.ts 的 CSRF 校验会要求所有写方法（含 DELETE）带 application/json
      // Content-Type；缺这个头的 DELETE 会被拦截返回 415，UI 表现为"点击无反应"
      await expectOkResponse(await fetch(`/api/memories/${id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ character_id: characterId || undefined }),
      }));
      if (scope !== scopeRef.current) return;
      const nextPage = memories.length === 1 && page > 1 ? page - 1 : page;
      if (nextPage !== page) {
        setPage(nextPage);
      } else {
        await fetchMemories(nextPage);
      }
    } catch {
      if (scope !== scopeRef.current) return;
      setMutationError(t('common.operationFailed'));
    }
  };

  const handleUpdate = async (id: string, updates: Partial<Memory>) => {
    const scope = scopeRef.current;
    setMutationError('');
    try {
      await parseJsonResponse<Memory>(await fetch(`/api/memories/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...updates, character_id: characterId || undefined }),
      }));
      if (scope !== scopeRef.current) return;
      await fetchMemories(page);
    } catch {
      if (scope !== scopeRef.current) return;
      setMutationError(t('common.operationFailed'));
      throw new Error(t('common.operationFailed'));
    }
  };

  const handleAdd = async () => {
    const scope = scopeRef.current;
    if (!characterId || addingMemory) return;
    setMutationError('');
    setAddingMemory(true);
    try {
      const newMemory = await parseJsonResponse<Memory>(await fetch('/api/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          character_id: characterId,
          category: MEMORY_CATEGORIES[1],
          content: t('memory.newContent'),
          confidence: 0.9,
          tags: [],
        }),
      }));
      if (scope !== scopeRef.current) return;
      setEditingMemoryId(newMemory.id);
      if (page !== 1) setPage(1);
      await fetchMemories(1);
    } catch {
      if (scope !== scopeRef.current) return;
      setMutationError(t('common.operationFailed'));
    } finally {
      if (scope === scopeRef.current) setAddingMemory(false);
    }
  };

  const isFocusedLookup = Boolean(focusMemoryId) && keyword === focusMemoryId;
  const focusedMemoryMissing = isFocusedLookup
    && loadedPageKey === pageKey
    && !listLoading
    && !listError
    && !memories.some(memory => memory.id === focusMemoryId);

  const clearFocusedLookup = useCallback(() => {
    setKeyword('');
    setPage(1);
    exitSelectMode();
  }, [exitSelectMode]);

  const loadErrorState = (
    <ContentState mode="error" title={listError} action={(
      <button type="button" onClick={() => void fetchMemories(page)} className="soft-button soft-button-secondary">
        {t('common.retry')}
      </button>
    )} />
  );

  return (
    <div className="space-y-4">
      <div className="surface-panel px-4 py-4 md:px-5">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
            <label className="chip flex-1 min-w-0">
              <SearchIcon className="h-3.5 w-3.5 shrink-0" />
              <input
                value={keyword}
                onChange={e => {
                  setKeyword(e.target.value);
                  setPage(1);
                  exitSelectMode();
                }}
                placeholder={t('memory.search')}
                aria-label={t('memory.search')}
                className="w-full border-none bg-transparent p-0 text-sm text-text-primary outline-none placeholder:text-text-muted"
              />
            </label>

            <select
              aria-label={t('memory.allCategories')}
              value={categoryFilter}
              onChange={e => {
                setCategoryFilter(e.target.value);
                setPage(1);
                exitSelectMode();
              }}
              className="select-rich lg:w-56"
            >
              <option value="">{t('memory.allCategories')}</option>
              {MEMORY_CATEGORIES.map(category => (
                <option key={category} value={category}>{category}</option>
              ))}
            </select>

            <select
              aria-label={t('memory.sortNewest')}
              value={sortOrder}
              onChange={e => {
                setSortOrder(e.target.value as SortOrder);
                setPage(1);
                exitSelectMode();
              }}
              className="select-rich lg:w-36"
            >
              <option value="newest">{t('memory.sortNewest')}</option>
              <option value="oldest">{t('memory.sortOldest')}</option>
            </select>

            <label className="flex min-h-11 items-center gap-1.5 text-xs text-text-muted whitespace-nowrap">
              <input
                type="checkbox"
                checked={showArchived}
                onChange={e => { setShowArchived(e.target.checked); setPage(1); exitSelectMode(); }}
              />
              {t('memory.showArchived')}
            </label>

            <button
              onClick={handleAdd}
              disabled={!characterId || selectMode || addingMemory}
              aria-busy={addingMemory}
              className="soft-button soft-button-primary whitespace-nowrap"
            >
              <PlusIcon className="h-4 w-4" />
              {addingMemory ? t('memory.adding') : t('memory.add')}
            </button>

            <button
              onClick={() => {
                setSelectMode(prev => !prev);
                setSelectedIds(new Set());
                setBatchDeleteError('');
                setEditingMemoryId(null);
              }}
              disabled={!characterId || totalMemories === 0}
              className={`soft-button whitespace-nowrap ${selectMode ? 'soft-button-primary' : 'soft-button-secondary'}`}
            >
              {selectMode ? t('memory.exitSelect') : t('memory.select')}
            </button>
          </div>

          {selectMode && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <button onClick={allSelected ? deselectAll : selectAll} className="chip chip-active min-h-11 cursor-pointer">
                {allSelected ? t('memory.deselectAll') : t('memory.selectAll')}
              </button>
              {validSelectedIds.size > 0 && (
                <span className="chip">
                  {t('memory.selectedCount').replace('{count}', String(validSelectedIds.size))}
                </span>
              )}
              {batchDeleteError && (
                <span className="rounded-full border border-red-200/70 bg-red-50/90 px-3 py-1 text-red-600">
                  {batchDeleteError}
                </span>
              )}
            </div>
          )}

          {!selectMode && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
              <span className="chip chip-active">
                {t('memory.summary')} {summary.total}
              </span>
              {tagFilters.map(tag => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => clearTagFilter(tag)}
                  className="chip min-h-11 cursor-pointer px-2 py-1 text-xs transition-colors hover:border-accent-dark/40 hover:text-accent-dark"
                  aria-label={t('memory.clearTagFilter').replace('{tag}', tag)}
                  title={t('memory.clearTagFilter').replace('{tag}', tag)}
                >
                  <span aria-hidden="true">×</span>
                  <span>#{tag}</span>
                </button>
              ))}
            </div>
          )}

          {mutationError && (
            <p role="alert" className="text-xs text-danger">{mutationError}</p>
          )}
        </div>
      </div>

      <div className="surface-panel overflow-hidden" aria-busy={listLoading}>
        <div className="flex items-center justify-between border-b border-border-light px-4 py-3 text-xs text-text-muted">
          <span>{t('memory.title')}</span>
          <span>{totalMemories} {t('memory.count')}</span>
        </div>

        {hasVisibleMemories && listLoading && (
          <p role="status" aria-label={t('common.loading')} className="px-4 py-3 text-sm text-text-muted">{t('common.loading')}</p>
        )}
        {hasVisibleMemories && listError && loadErrorState}

        {listLoading && !hasVisibleMemories ? (
          <ContentState mode="loading" title={t('common.loading')} />
        ) : listError && !hasVisibleMemories ? (
          loadErrorState
        ) : hasVisibleMemories ? (
          <div>
            {focusedMemoryMissing && (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/80 px-4 py-2.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200"
              >
                <span>{t('memory.recalledMissingNotice')}</span>
                <button
                  type="button"
                  onClick={clearFocusedLookup}
                  className="font-medium underline underline-offset-2 hover:text-amber-950 dark:hover:text-amber-100"
                >
                  {t('memory.showAllMemories')}
                </button>
              </div>
            )}
            {memories.map(memory => (
              <div
                key={memory.id}
                className={focusMemoryId && memory.id === focusMemoryId ? 'ring-2 ring-inset ring-accent/40 bg-accent/[0.03]' : undefined}
              >
                <MemoryCard
                  memory={memory}
                  initialEditing={memory.id === editingMemoryId}
                  onUpdate={handleUpdate}
                  onDelete={handleDelete}
                  selectMode={selectMode}
                  selected={selectedIds.has(memory.id)}
                  onSelect={toggleSelect}
                  onTagClick={handleTagFilterClick}
                />
              </div>
            ))}

            {selectMode && validSelectedIds.size > 0 && (
              <div className="sticky bottom-0 flex items-center justify-between border-t border-border-light bg-surface-panel/95 px-4 py-3 text-xs backdrop-blur-sm">
                <span className="text-text-muted">
                  {batchDeleteError || t('memory.selectedCount').replace('{count}', String(validSelectedIds.size))}
                </span>
                <button
                  onClick={() => setBatchDeleteConfirmOpen(true)}
                  disabled={batchDeleting}
                  aria-busy={batchDeleting}
                  className="soft-button soft-button-danger px-3 py-2 text-xs"
                >
                  <TrashIcon className="h-3.5 w-3.5" />
                  {batchDeleting ? t('memory.deleting') : t('memory.batchDelete')}
                </button>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 border-t border-border-light px-4 py-3 text-xs text-text-muted">
              <PagePicker
                page={page}
                totalPages={totalPages}
                status={t('memory.pageStatus')
                  .replace('{page}', String(page))
                  .replace('{totalPages}', String(totalPages))
                  .replace('{pageSize}', String(PAGE_SIZE))}
                onChange={changePage}
              />
              <div className="flex gap-2">
                <button
                  onClick={() => changePage(page - 1)}
                  disabled={page <= 1}
                  className="soft-button px-3 py-2 text-xs"
                >
                  {t('memory.prevPage')}
                </button>
                <button
                  onClick={() => changePage(page + 1)}
                  disabled={!hasMore}
                  className="soft-button px-3 py-2 text-xs"
                >
                  {t('memory.nextPage')}
                </button>
              </div>
            </div>
          </div>
        ) : focusedMemoryMissing ? (
          <ContentState
            mode="empty"
            title={t('memory.recalledMissingNotice')}
            icon={<SparkIcon className="h-5 w-5" />}
            action={(
              <button
                type="button"
                onClick={clearFocusedLookup}
                className="soft-button soft-button-secondary"
              >
                {t('memory.showAllMemories')}
              </button>
            )}
          />
        ) : (
          <ContentState mode="empty" title={t('memory.emptyFiltered')} description={t('memory.subtitle')} icon={<SparkIcon className="h-5 w-5" />} />
        )}
      </div>

      <ConfirmModal
        open={batchDeleteConfirmOpen}
        title={t('memory.batchDelete')}
        message={t('memory.batchDeleteConfirm').replace('{count}', String(validSelectedIds.size))}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        danger
        busy={batchDeleting}
        onConfirm={handleBatchDelete}
        onCancel={() => setBatchDeleteConfirmOpen(false)}
      />
    </div>
  );
}

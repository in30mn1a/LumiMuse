'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { CalendarIcon, SearchIcon, ClockIcon } from '@/components/ui/icons';
import { useMessageSearch } from '@/hooks/use-message-search';
import type { TextHighlightRange } from '@/lib/text-highlight';
import Modal from '@/components/ui/Modal';
import DateJump from './DateJump';

interface SearchResult {
  id: string;
  title: string;
  subtitle?: string;
  characterId: string;
  conversationId: string;
  messageId: string;
  highlightRanges: readonly TextHighlightRange[];
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 传入后只搜索该角色的对话内容（聊天页顶部搜索）；不传则搜索全部角色（侧栏搜索） */
  characterId?: string | null;
  onConversationSelect?: (characterId: string, conversationId: string, messageId?: string, highlightRanges?: readonly TextHighlightRange[]) => void;
}

export default function GlobalSearch({ open, onClose, characterId = null, onConversationSelect }: Props) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [dateOpen, setDateOpen] = useState(false);
  const dateButtonRef = useRef<HTMLButtonElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const { results: messageResults, loading, loadingMore, hasMore, error, loadMore, clearSearch } = useMessageSearch(open ? query : '', { limit: 30, debounceMs: 200, characterId });
  const results = useMemo<SearchResult[]>(() => messageResults.map(m => ({
      id: m.messageId,
      title: m.snippet,
      subtitle: `${m.characterName} · ${m.conversationTitle}`,
      characterId: m.characterId,
      conversationId: m.conversationId,
      messageId: m.messageId,
      highlightRanges: m.highlightRanges,
    })), [messageResults]);
  const safeActiveIndex = results.length > 0 ? Math.min(activeIndex, results.length - 1) : 0;

  const closeCalendar = () => {
    setDateOpen(false);
    dateButtonRef.current?.focus();
  };

  useEffect(() => {
    if (!open || dateOpen || results.length === 0) return;
    resultRefs.current[safeActiveIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, dateOpen, results.length, safeActiveIndex]);

  // 打开时重置搜索；Modal 统一负责初始焦点、焦点陷阱与焦点恢复。
  useEffect(() => {
    if (open) {
      queueMicrotask(() => {
        setQuery('');
        setDateOpen(false);
        clearSearch();
        setActiveIndex(0);
      });
    }
  }, [clearSearch, open]);

  const handleSelect = (result: Pick<SearchResult, 'characterId' | 'conversationId' | 'messageId' | 'highlightRanges'>) => {
    onConversationSelect?.(result.characterId, result.conversationId, result.messageId, result.highlightRanges);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // 输入法组合期间的 Enter / 方向键是在操作候选词，不能当成结果导航。
    // Safari 先派发 compositionend 再派发 keydown，此时 isComposing 已为 false，只剩 keyCode 229。
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIndex(i => Math.min(i + 1, results.length - 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIndex(i => Math.max(i - 1, 0)); }
    if (e.key === 'Enter' && results[safeActiveIndex]) { handleSelect(results[safeActiveIndex]); }
  };

  if (!open) return null;

  return (
    <Modal
      open={open}
      onClose={dateOpen ? closeCalendar : onClose}
      ariaLabel={t('search.placeholder') || t('search.dialogLabel')}
      padded={false}
      scrollable={false}
      dialogClassName="surface-panel w-full max-w-xl overflow-hidden outline-none"
      overlayClassName="fixed inset-0 z-[70] flex items-start justify-center bg-black/35 px-4 pt-[12vh] backdrop-blur-sm"
    >
      <div className="rounded-[inherit]">
        {/* 搜索输入框 */}
        <div className="focus-ring-within flex items-center gap-3 border-b border-border-light px-4 py-3">
          <SearchIcon className="h-4 w-4 shrink-0 text-text-muted" />
          <input
            ref={inputRef}
            aria-label={t('search.inputLabel')}
            value={query}
            onFocus={() => setDateOpen(false)}
            onKeyDown={handleKeyDown}
            onChange={e => setQuery(e.target.value)}
            placeholder={t('search.placeholder')}
            className="min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-muted"
          />
          {characterId && (
            <button
              ref={dateButtonRef}
              type="button"
              aria-expanded={dateOpen}
              onClick={() => setDateOpen(value => !value)}
              className={`-my-1.5 flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-accent-dark transition-colors hover:bg-accent/10 ${dateOpen ? 'bg-accent/10' : ''}`}
            >
              <CalendarIcon className="h-4 w-4" />
              {t('search.byDate')}
            </button>
          )}
          <kbd className="hidden rounded border border-border-light px-1.5 py-0.5 text-xs text-text-muted sm:block">Esc</kbd>
        </div>

        {dateOpen && characterId && (
          <DateJump
            key={characterId}
            characterId={characterId}
            onSelect={handleSelect}
            onCancel={closeCalendar}
          />
        )}
        {/* 结果列表 */}
        <div hidden={dateOpen} className="max-h-[50vh] overflow-y-auto">
          {loading && (
            <div className="px-4 py-6 text-center text-sm text-text-muted">{t('common.loading')}</div>
          )}
          {!loading && error && (
            <div className="px-4 py-6 text-center text-sm text-red-600" role="alert">
              {`${t('common.loadFailed')}: ${error}`}
            </div>
          )}
          {!loading && !error && query && results.length === 0 && (
            <div className="px-4 py-6 text-center text-sm text-text-muted">{t('search.noResults')}</div>
          )}
          {!loading && !error && !query && (
            <div className="px-4 py-6 text-center text-sm text-text-muted">{t('search.hint')}</div>
          )}

          {results.map((result, i) => (
            <button
              key={result.id}
              ref={element => { resultRefs.current[i] = element; }}
              onClick={() => handleSelect(result)}
              className={`flex w-full flex-col gap-1 border-b border-border-light px-4 py-3 text-left last:border-0 transition-colors ${
                i === safeActiveIndex ? 'bg-accent/8' : 'hover:bg-warm-50'
              }`}
            >
              {/* 角色名 · 对话标题 */}
              <div className="flex items-center gap-1.5 text-xs text-text-muted">
                <ClockIcon className="h-3 w-3 shrink-0" />
                <span className="truncate font-medium text-accent-dark">{result.subtitle?.split(' · ')[0]}</span>
                <span className="shrink-0">·</span>
                <span className="truncate">{result.subtitle?.split(' · ')[1]}</span>
              </div>
              {/* 消息片段 */}
              <p className="line-clamp-2 text-xs leading-relaxed text-text-primary">{result.title}</p>
            </button>
          ))}
          {!loading && hasMore && (
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="w-full px-4 py-3 text-center text-xs font-medium text-accent-dark transition-colors hover:bg-warm-50 disabled:cursor-not-allowed disabled:text-text-muted"
            >
              {loadingMore ? t('common.loading') : t('search.loadMore')}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

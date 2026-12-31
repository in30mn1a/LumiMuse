'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import CharacterList, { type SidebarChat } from './CharacterList';
import ChatRoomList from './ChatRoomList';
import { useTranslation } from '@/lib/i18n-context';
import { ImageIcon, MemoryIcon, SearchIcon, SettingsIcon, SparkIcon, ClockIcon } from '@/components/ui/icons';
import InlineNotice from '@/components/ui/InlineNotice';
import IconButton from '@/components/ui/IconButton';
import { useMessageSearch, type MessageSearchResult } from '@/hooks/use-message-search';
import type { TextHighlightRange } from '@/lib/text-highlight';
import type { CharacterSummary, ChatRoom } from '@/types';

type SearchResult = MessageSearchResult;

interface Props {
  selectedCharacterId: string | null;
  onCharacterSelect: (id: string, character: CharacterSummary) => void;
  selectedRoomId?: string | null;
  onRoomSelect?: (room: ChatRoom) => void;
  onRoomUpdated?: (room: ChatRoom) => void;
  onRoomDeleted?: (roomId: string) => void;
  roomRefreshTrigger?: number;
  onConversationSelect?: (characterId: string, conversationId: string, messageId: string, highlightRanges?: readonly TextHighlightRange[]) => void;
  chat?: SidebarChat | null;
}

export default function Sidebar({
  selectedCharacterId,
  onCharacterSelect,
  selectedRoomId = null,
  onRoomSelect,
  onRoomUpdated,
  onRoomDeleted,
  roomRefreshTrigger = 0,
  onConversationSelect,
  chat,
}: Props) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const { results, loading, loadingMore, hasMore, error, loadMore, clearSearch } = useMessageSearch(query, { limit: 30, debounceMs: 250 });

  const scrollSearchInputToEnd = (input: HTMLInputElement, value: string) => {
    requestAnimationFrame(() => {
      input.setSelectionRange(value.length, value.length);
      input.scrollLeft = input.scrollWidth;
    });
  };

  const handleQueryChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setQuery(value);
    scrollSearchInputToEnd(e.target, value);
  };

  const handleQueryFocus = () => {
    setFocused(true);
    if (inputRef.current) {
      scrollSearchInputToEnd(inputRef.current, query);
    }
  };

  const handleSelect = (result: SearchResult) => {
    onConversationSelect?.(result.characterId, result.conversationId, result.messageId, result.highlightRanges);
    setQuery('');
    clearSearch();
    inputRef.current?.blur();
    // 键盘选中时焦点在结果按钮上，它随面板卸载不会触发 blur，这里显式收起
    setFocused(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      setQuery('');
      clearSearch();
      inputRef.current?.blur();
    }
  };

  const showPanel = focused && (query.trim().length > 0);

  // 贴边的平面侧栏，高度跟父级 h-full，避免再写 100dvh 与主栏 100vh 错位；
  // 宽度：抽屉 80vw；lg 起常驻 18rem
  return (
    <aside className="flex h-full min-h-0 w-[80vw] max-w-[20rem] flex-col overflow-hidden overscroll-contain border-r border-border-light bg-surface lg:w-[18rem]">
      <div className="flex items-center gap-2.5 px-5 pb-2 pt-4">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-solid text-white">
          <SparkIcon className="h-4 w-4" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight text-text-primary" style={{ fontFamily: 'var(--font-display)' }}>
          LumiMuse
        </h1>
      </div>

      {/* 对话内容搜索框：展开状态跟随整个容器的焦点，Tab 进结果列表时面板不能被卸载 */}
      <div
        className="relative px-3 pb-3 pt-1"
        onFocus={() => setFocused(true)}
        onBlur={e => {
          if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
        }}
      >
        <div className={`flex min-h-10 items-center gap-2 rounded-xl border px-3 text-sm transition-colors ${
          focused ? 'border-accent/40 bg-surface' : 'border-transparent bg-surface-2'
        }`}>
          <SearchIcon className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          <input
            ref={inputRef}
            aria-label={t('search.inputLabel')}
            value={query}
            onChange={handleQueryChange}
            onFocus={handleQueryFocus}
            onKeyDown={handleKeyDown}
            placeholder={t('search.placeholder')}
            className="min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-muted"
          />
          {query && (
            <IconButton
              compact
              onMouseDown={e => e.preventDefault()}
              onClick={() => { setQuery(''); clearSearch(); inputRef.current?.focus(); }}
              aria-label={t('search.clear')}
              className="rounded-full text-text-muted transition-colors hover:bg-surface-3 hover:text-text-secondary"
            >
              <span aria-hidden="true" className="text-base leading-none">×</span>
            </IconButton>
          )}
        </div>

        {/* 搜索结果下拉面板 */}
        {showPanel && (
          <div className="absolute left-3 right-3 top-full z-50 -mt-2 overflow-hidden rounded-2xl border border-border-light bg-surface shadow-lg">
            <InlineNotice tone="status" as="div" className="px-4 py-3 text-center text-xs text-text-muted">
              {loading ? t('common.loading') : !error && results.length === 0 ? t('search.noResults') : null}
            </InlineNotice>
            <InlineNotice tone="error" as="div" className="px-4 py-3 text-center text-xs text-danger">
              {!loading && error ? `${t('common.loadFailed')}: ${error}` : null}
            </InlineNotice>
            {!loading && results.length > 0 && (
              <div data-sidebar-scroll className="max-h-[60vh] overflow-y-auto overscroll-contain">
                {results.map(r => (
                  <button
                    key={r.messageId}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => handleSelect(r)}
                    className="flex w-full flex-col gap-1 border-b border-border-light px-4 py-3 text-left last:border-0 hover:bg-accent/5 transition-colors"
                  >
                    {/* 对话标题 + 角色名 */}
                    <div className="flex items-center gap-1.5 text-xs text-text-muted">
                      <ClockIcon className="h-3 w-3 shrink-0" />
                      <span className="truncate font-medium text-accent-dark">{r.characterName}</span>
                      <span className="shrink-0">·</span>
                      <span className="truncate">{r.conversationTitle}</span>
                    </div>
                    {/* 消息片段 */}
                    <p className="line-clamp-2 text-xs leading-relaxed text-text-primary">
                      <span className="mr-1 text-text-muted">{r.role === 'user' ? t('search.youPrefix') : `${r.characterName}：`}</span>
                      {r.snippet}
                    </p>
                  </button>
                ))}
                {hasMore && (
                  <button
                    type="button"
                    onMouseDown={e => e.preventDefault()}
                    onClick={loadMore}
                    disabled={loadingMore}
                    className="w-full px-4 py-3 text-center text-xs font-medium text-accent-dark transition-colors hover:bg-accent/5 disabled:cursor-not-allowed disabled:text-text-muted"
                  >
                    {loadingMore ? t('common.loading') : t('search.loadMore')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {onRoomSelect && (
        <ChatRoomList
          selectedRoomId={selectedRoomId}
          onSelectRoom={onRoomSelect}
          onRoomUpdated={onRoomUpdated}
          onRoomDeleted={onRoomDeleted}
          refreshTrigger={roomRefreshTrigger}
        />
      )}

      <div className="min-h-0 flex-1 overflow-hidden pt-1">
        <CharacterList selectedId={selectedCharacterId} onSelect={onCharacterSelect} chat={chat} />
      </div>

      <div className="border-t border-border-light p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <div className="grid gap-0.5">
          <Link
            href="/gallery"
            className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-sm text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary"
          >
            <ImageIcon className="h-4 w-4 shrink-0 text-accent-dark" />
            <span className="flex-1">{t('sidebar.gallery')}</span>
          </Link>
          <Link
            href="/memories"
            className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-sm text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary"
          >
            <MemoryIcon className="h-4 w-4 shrink-0 text-accent-dark" />
            <span className="flex-1">{t('sidebar.memories')}</span>
          </Link>
          <Link
            href="/agent"
            className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-sm text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary"
          >
            <SparkIcon className="h-4 w-4 shrink-0 text-accent-dark" />
            <span className="flex-1">{t('sidebar.agent')}</span>
          </Link>
          <Link
            href="/settings"
            className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-sm text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary"
          >
            <SettingsIcon className="h-4 w-4 shrink-0 text-accent-dark" />
            <span className="flex-1">{t('sidebar.settings')}</span>
          </Link>
        </div>
      </div>
    </aside>
  );
}

'use client';

import { use, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { useToast } from '@/components/ui/Toast';
import { ArrowLeftIcon, TrashIcon } from '@/components/ui/icons';
import ContentState from '@/components/ui/ContentState';
import Modal from '@/components/ui/Modal';
import type {
  Character,
  Lorebook,
  LorebookEntry,
  LorebookEntryRole,
  LorebookPosition,
  LorebookSelectiveLogic,
} from '@/types';

interface Props {
  params: Promise<{ id: string }>;
}

interface EntryDraft {
  id: string | null;
  name: string;
  keysText: string;
  secondaryKeysText: string;
  content: string;
  enabled: boolean;
  constant: boolean;
  selective: boolean;
  selective_logic: LorebookSelectiveLogic;
  use_regex: boolean;
  case_sensitive: boolean;
  match_whole_words: boolean;
  position: LorebookPosition;
  depth: number;
  role: LorebookEntryRole;
  priority: number;
  exclude_recursion: boolean;
  prevent_recursion: boolean;
}

function splitKeywords(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map(item => item.trim())
    .filter(Boolean);
}

function makeEmptyEntryDraft(book: Lorebook | null): EntryDraft {
  return {
    id: null,
    name: '',
    keysText: '',
    secondaryKeysText: '',
    content: '',
    enabled: true,
    constant: false,
    selective: false,
    selective_logic: 'and_any',
    use_regex: false,
    case_sensitive: book?.case_sensitive ?? false,
    match_whole_words: book?.match_whole_words ?? false,
    position: 'before_char',
    depth: 4,
    role: 'system',
    priority: 100,
    exclude_recursion: false,
    prevent_recursion: false,
  };
}

function entryToDraft(entry: LorebookEntry, book: Lorebook | null): EntryDraft {
  return {
    id: entry.id,
    name: entry.name,
    keysText: entry.keys.join(', '),
    secondaryKeysText: entry.secondary_keys.join(', '),
    content: entry.content,
    enabled: entry.enabled,
    constant: entry.constant,
    selective: entry.selective,
    selective_logic: entry.selective_logic,
    use_regex: entry.use_regex,
    case_sensitive: entry.case_sensitive ?? book?.case_sensitive ?? false,
    match_whole_words: entry.match_whole_words ?? book?.match_whole_words ?? false,
    position: entry.position,
    depth: entry.depth,
    role: entry.role,
    priority: entry.priority,
    exclude_recursion: entry.exclude_recursion,
    prevent_recursion: entry.prevent_recursion,
  };
}

export default function LorebookDetailPage({ params }: Props) {
  const { id } = use(params);
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [book, setBook] = useState<Lorebook | null>(null);
  const [entries, setEntries] = useState<LorebookEntry[]>([]);
  const [boundCharacterIds, setBoundCharacterIds] = useState<string[]>([]);
  const [allCharacters, setAllCharacters] = useState<Array<{ id: string; name: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingBook, setSavingBook] = useState(false);

  const [editingEntry, setEditingEntry] = useState<EntryDraft | null>(null);
  const [savingEntry, setSavingEntry] = useState(false);
  const [entryFormError, setEntryFormError] = useState<string | null>(null);

  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    setLoadError(null);
    try {
      const [bookRes, charsRes] = await Promise.all([
        fetch(`/api/lorebooks/${id}`),
        fetch('/api/characters'),
      ]);
      if (!bookRes.ok) {
        const err = await bookRes.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${bookRes.status}`);
      }
      const bookData = await bookRes.json();
      const charsData = charsRes.ok ? await charsRes.json().catch(() => []) : [];
      if (loadSeqRef.current !== seq) return;
      setBook(bookData.lorebook);
      setEntries(Array.isArray(bookData.entries) ? bookData.entries : []);
      setBoundCharacterIds(Array.isArray(bookData.character_ids) ? bookData.character_ids : []);
      const charList: Character[] = Array.isArray(charsData)
        ? charsData
        : Array.isArray(charsData?.characters)
          ? charsData.characters
          : [];
      setAllCharacters(charList.map(c => ({ id: c.id, name: c.name })));
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const handleSaveBook = async () => {
    if (!book || savingBook) return;
    setSavingBook(true);
    try {
      const res = await fetch(`/api/lorebooks/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: book.name,
          description: book.description,
          enabled: book.enabled,
          scan_depth: book.scan_depth,
          token_budget: book.token_budget,
          recursive_scanning: book.recursive_scanning,
          max_recursion_depth: book.max_recursion_depth,
          case_sensitive: book.case_sensitive,
          match_whole_words: book.match_whole_words,
          character_ids: boundCharacterIds,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setBook(data.lorebook);
      if (Array.isArray(data.character_ids)) setBoundCharacterIds(data.character_ids);
      showToast(t('lorebook.saveSuccess'), 'success');
    } catch (err) {
      showToast(`${t('lorebook.saveError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSavingBook(false);
    }
  };

  const toggleCharacterBinding = (characterId: string) => {
    setBoundCharacterIds(prev =>
      prev.includes(characterId)
        ? prev.filter(item => item !== characterId)
        : [...prev, characterId],
    );
  };

  const handleSaveEntry = async () => {
    if (!editingEntry || savingEntry) return;
    setSavingEntry(true);
    setEntryFormError(null);
    const payload = {
      name: editingEntry.name.trim(),
      keys: splitKeywords(editingEntry.keysText),
      secondary_keys: splitKeywords(editingEntry.secondaryKeysText),
      content: editingEntry.content,
      enabled: editingEntry.enabled,
      constant: editingEntry.constant,
      selective: editingEntry.selective,
      selective_logic: editingEntry.selective_logic,
      use_regex: editingEntry.use_regex,
      case_sensitive: editingEntry.case_sensitive,
      match_whole_words: editingEntry.match_whole_words,
      position: editingEntry.position,
      depth: editingEntry.depth,
      role: editingEntry.role,
      priority: editingEntry.priority,
      exclude_recursion: editingEntry.exclude_recursion,
      prevent_recursion: editingEntry.prevent_recursion,
    };

    try {
      const url = editingEntry.id
        ? `/api/lorebooks/${id}/entries/${editingEntry.id}`
        : `/api/lorebooks/${id}/entries`;
      const method = editingEntry.id ? 'PATCH' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data.error || `HTTP ${res.status}`;
        setEntryFormError(msg);
        return;
      }
      setEditingEntry(null);
      showToast(t('lorebook.saveSuccess'), 'success');
      await load();
    } catch (err) {
      setEntryFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEntry(false);
    }
  };

  const handleToggleEntry = async (entry: LorebookEntry) => {
    try {
      const res = await fetch(`/api/lorebooks/${id}/entries/${entry.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !entry.enabled }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      await load();
    } catch (err) {
      showToast(`${t('lorebook.saveError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleDeleteEntry = async (entry: LorebookEntry) => {
    if (!window.confirm(formatTemplate(t('lorebook.confirmDeleteEntry'), { name: entry.name || entry.keys[0] || entry.id }))) {
      return;
    }
    try {
      const res = await fetch(`/api/lorebooks/${id}/entries/${entry.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
    } catch (err) {
      showToast(`${t('lorebook.deleteError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  if (loading) {
    return (
      <div className="app-shell min-h-dvh px-4 py-4">
        <div className="mx-auto max-w-5xl">
          <ContentState mode="loading" title={t('lorebook.loading')} />
        </div>
      </div>
    );
  }

  if (loadError || !book) {
    return (
      <div className="app-shell min-h-dvh px-4 py-4">
        <div className="mx-auto max-w-5xl space-y-4">
          <Link href="/settings/lorebooks" className="soft-button inline-flex items-center gap-1.5">
            <ArrowLeftIcon className="h-4 w-4" />
            {t('lorebook.backList')}
          </Link>
          <ContentState mode="error" title={t('lorebook.loadError')} description={loadError ?? undefined} />
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell min-h-dvh px-4 py-4">
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <header className="border-b border-border-light pb-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h1 className="section-title text-xl">{book.name}</h1>
              {book.description && (
                <p className="mt-1 text-sm text-text-secondary">{book.description}</p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  window.location.href = `/api/lorebooks/${book.id}/export`;
                }}
                className="soft-button whitespace-nowrap"
              >
                {t('lorebook.exportJson')}
              </button>
              <Link href="/settings/lorebooks" className="soft-button inline-flex items-center gap-1.5 whitespace-nowrap">
                <ArrowLeftIcon className="h-4 w-4" />
                {t('lorebook.backList')}
              </Link>
            </div>
          </div>
        </header>

        {/* Book Settings */}
        <section className="surface-panel space-y-4 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="section-title text-lg">{t('lorebook.bookSettings')}</h2>
            <button
              type="button"
              onClick={() => void handleSaveBook()}
              disabled={savingBook}
              className="soft-button soft-button-primary whitespace-nowrap"
            >
              {t('lorebook.saveBook')}
            </button>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="lorebook-name" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('lorebook.name')}</label>
              <input
                id="lorebook-name"
                type="text"
                value={book.name}
                onChange={e => setBook({ ...book, name: e.target.value })}
                className="input-rich"
              />
            </div>
            <div>
              <label htmlFor="lorebook-description" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('lorebook.description')}</label>
              <input
                id="lorebook-description"
                type="text"
                value={book.description}
                onChange={e => setBook({ ...book, description: e.target.value })}
                className="input-rich"
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="lorebook-scan-depth" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('lorebook.scanDepth')}</label>
              <input
                id="lorebook-scan-depth"
                type="number"
                min={0}
                max={200}
                value={book.scan_depth}
                onChange={e => setBook({ ...book, scan_depth: Math.max(0, Number(e.target.value) || 0) })}
                className="input-rich"
              />
            </div>
            <div>
              <label htmlFor="lorebook-token-budget" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('lorebook.tokenBudget')}</label>
              <input
                id="lorebook-token-budget"
                type="number"
                min={0}
                max={200000}
                value={book.token_budget}
                onChange={e => setBook({ ...book, token_budget: Math.max(0, Number(e.target.value) || 0) })}
                className="input-rich"
              />
            </div>
            <div>
              <label htmlFor="lorebook-max-recursion-depth" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('lorebook.maxRecursionDepth')}</label>
              <input
                id="lorebook-max-recursion-depth"
                type="number"
                min={0}
                max={5}
                value={book.max_recursion_depth}
                onChange={e => setBook({ ...book, max_recursion_depth: Math.min(5, Math.max(0, Number(e.target.value) || 0)) })}
                className="input-rich"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-4 pt-1 text-sm text-text-secondary">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={book.enabled}
                onChange={e => setBook({ ...book, enabled: e.target.checked })}
              />
              {t('lorebook.enabled')}
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={book.recursive_scanning}
                onChange={e => setBook({ ...book, recursive_scanning: e.target.checked })}
              />
              {t('lorebook.recursiveScanning')}
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={book.case_sensitive}
                onChange={e => setBook({ ...book, case_sensitive: e.target.checked })}
              />
              {t('lorebook.caseSensitive')}
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={book.match_whole_words}
                onChange={e => setBook({ ...book, match_whole_words: e.target.checked })}
              />
              {t('lorebook.matchWholeWords')}
            </label>
          </div>

          {/* Character Bindings */}
          <div className="border-t border-border-light pt-4">
            <h3 className="text-sm font-medium text-text-secondary">{t('lorebook.boundCharacters')}</h3>
            <p className="mt-0.5 text-xs text-text-muted">{t('lorebook.boundCharactersHint')}</p>
            {allCharacters.length === 0 ? (
              <p className="mt-2 text-xs text-text-muted">{t('lorebook.noCharacters')}</p>
            ) : (
              <div className="mt-2 flex flex-wrap gap-2">
                {allCharacters.map(char => {
                  const checked = boundCharacterIds.includes(char.id);
                  return (
                    <label
                      key={char.id}
                      className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-1.5 text-sm transition-colors ${
                        checked
                          ? 'border-accent bg-accent/10 text-text-primary'
                          : 'border-border-light bg-surface text-text-secondary'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCharacterBinding(char.id)}
                      />
                      <span>{char.name}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Entries List */}
        <section className="surface-panel space-y-4 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="section-title text-lg">
              {t('lorebook.entriesTitle')} ({entries.length})
            </h2>
            <button
              type="button"
              onClick={() => {
                setEntryFormError(null);
                setEditingEntry(makeEmptyEntryDraft(book));
              }}
              className="soft-button soft-button-primary whitespace-nowrap"
            >
              {t('lorebook.addEntry')}
            </button>
          </div>

          {entries.length === 0 ? (
            <p className="py-6 text-center text-sm text-text-muted">{t('lorebook.noEntries')}</p>
          ) : (
            <div className="space-y-2.5">
              {entries.map(entry => (
                <div
                  key={entry.id}
                  className="flex flex-col gap-3 rounded-2xl border border-border-light bg-surface/80 p-3.5 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleToggleEntry(entry)}
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          entry.enabled
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-surface-2 text-text-muted'
                        }`}
                      >
                        {entry.enabled ? t('lorebook.enabled') : t('lorebook.disabled')}
                      </button>
                      <span className="font-medium text-text-primary">
                        {entry.name || entry.keys[0] || '(Untitled)'}
                      </span>
                      {entry.constant && (
                        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent-dark">
                          {t('lorebook.matchConstant')}
                        </span>
                      )}
                      {entry.use_regex && (
                        <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-text-secondary">
                          REGEX
                        </span>
                      )}
                      <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-muted">
                        {entry.position}{entry.position === 'in_chat' ? ` @${entry.depth} (${entry.role})` : ''}
                      </span>
                      <span className="text-[11px] text-text-muted">P:{entry.priority}</span>
                    </div>
                    {entry.keys.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {entry.keys.map((key, idx) => (
                          <span
                            key={`${key}-${idx}`}
                            className="rounded-md border border-border-light bg-surface-2/60 px-1.5 py-0.5 font-mono text-[11px] text-text-secondary"
                          >
                            {key}
                          </span>
                        ))}
                      </div>
                    )}
                    <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-text-secondary">
                      {entry.content}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEntryFormError(null);
                        setEditingEntry(entryToDraft(entry, book));
                      }}
                      className="soft-button text-xs"
                    >
                      {t('lorebook.editEntry')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteEntry(entry)}
                      className="soft-button inline-flex items-center justify-center text-danger hover:bg-danger/10"
                      aria-label={t('lorebook.deleteEntry')}
                    >
                      <TrashIcon className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Entry Editor Modal */}
      {editingEntry && (
        <Modal
          open
          onClose={() => {
            if (!savingEntry) setEditingEntry(null);
          }}
          title={editingEntry.id ? t('lorebook.editEntry') : t('lorebook.addEntry')}
          maxWidth="max-w-2xl"
        >
          <div className="max-h-[75vh] space-y-4 overflow-y-auto pr-1">
            {entryFormError && (
              <div className="rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
                {entryFormError}
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="lorebook-entry-name" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entryName')}</label>
                <input
                  id="lorebook-entry-name"
                  type="text"
                  value={editingEntry.name}
                  onChange={e => setEditingEntry({ ...editingEntry, name: e.target.value })}
                  placeholder={t('lorebook.entryNamePlaceholder')}
                  className="input-rich"
                />
              </div>
              <div>
                <label htmlFor="lorebook-entry-priority" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entryPriority')}</label>
                <input
                  id="lorebook-entry-priority"
                  type="number"
                  value={editingEntry.priority}
                  onChange={e => setEditingEntry({ ...editingEntry, priority: Number(e.target.value) || 0 })}
                  className="input-rich"
                />
              </div>
            </div>

            <div>
              <label htmlFor="lorebook-entry-keys" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entryKeys')}</label>
              <input
                id="lorebook-entry-keys"
                type="text"
                value={editingEntry.keysText}
                onChange={e => setEditingEntry({ ...editingEntry, keysText: e.target.value })}
                placeholder={t('lorebook.entryKeysPlaceholder')}
                className="input-rich font-mono text-xs"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="lorebook-entry-secondary-keys" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entrySecondaryKeys')}</label>
                <input
                  id="lorebook-entry-secondary-keys"
                  type="text"
                  value={editingEntry.secondaryKeysText}
                  onChange={e => setEditingEntry({ ...editingEntry, secondaryKeysText: e.target.value })}
                  placeholder={t('lorebook.entrySecondaryKeysPlaceholder')}
                  className="input-rich font-mono text-xs"
                />
              </div>
              <div>
                <label htmlFor="lorebook-entry-selective-logic" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entrySelectiveLogic')}</label>
                <select
                  id="lorebook-entry-selective-logic"
                  value={editingEntry.selective_logic}
                  onChange={e => setEditingEntry({ ...editingEntry, selective_logic: e.target.value as LorebookSelectiveLogic })}
                  className="select-rich w-full"
                >
                  <option value="and_any">{t('lorebook.logicAndAny')}</option>
                  <option value="and_all">{t('lorebook.logicAndAll')}</option>
                  <option value="not_any">{t('lorebook.logicNotAny')}</option>
                  <option value="not_all">{t('lorebook.logicNotAll')}</option>
                </select>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="lorebook-entry-position" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entryPosition')}</label>
                <select
                  id="lorebook-entry-position"
                  value={editingEntry.position}
                  onChange={e => setEditingEntry({ ...editingEntry, position: e.target.value as LorebookPosition })}
                  className="select-rich w-full"
                >
                  <option value="before_char">{t('lorebook.posBeforeChar')}</option>
                  <option value="after_char">{t('lorebook.posAfterChar')}</option>
                  <option value="in_chat">{t('lorebook.posInChat')}</option>
                </select>
              </div>
              <div>
                <label htmlFor="lorebook-entry-depth" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entryDepth')}</label>
                <input
                  id="lorebook-entry-depth"
                  type="number"
                  min={0}
                  max={999}
                  disabled={editingEntry.position !== 'in_chat'}
                  value={editingEntry.depth}
                  onChange={e => setEditingEntry({ ...editingEntry, depth: Math.max(0, Number(e.target.value) || 0) })}
                  className="input-rich disabled:opacity-50"
                />
              </div>
              <div>
                <label htmlFor="lorebook-entry-role" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entryRole')}</label>
                <select
                  id="lorebook-entry-role"
                  disabled={editingEntry.position !== 'in_chat'}
                  value={editingEntry.role}
                  onChange={e => setEditingEntry({ ...editingEntry, role: e.target.value as LorebookEntryRole })}
                  className="select-rich w-full disabled:opacity-50"
                >
                  <option value="system">{t('lorebook.roleSystem')}</option>
                  <option value="user">{t('lorebook.roleUser')}</option>
                  <option value="assistant">{t('lorebook.roleAssistant')}</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-text-secondary">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={editingEntry.enabled}
                  onChange={e => setEditingEntry({ ...editingEntry, enabled: e.target.checked })}
                />
                {t('lorebook.enabled')}
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={editingEntry.constant}
                  onChange={e => setEditingEntry({ ...editingEntry, constant: e.target.checked })}
                />
                {t('lorebook.entryConstant')}
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={editingEntry.selective}
                  onChange={e => setEditingEntry({ ...editingEntry, selective: e.target.checked })}
                />
                {t('lorebook.entrySelective')}
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={editingEntry.use_regex}
                  onChange={e => setEditingEntry({ ...editingEntry, use_regex: e.target.checked })}
                />
                {t('lorebook.entryUseRegex')}
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={editingEntry.case_sensitive}
                  onChange={e => setEditingEntry({ ...editingEntry, case_sensitive: e.target.checked })}
                />
                {t('lorebook.caseSensitive')}
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={editingEntry.match_whole_words}
                  onChange={e => setEditingEntry({ ...editingEntry, match_whole_words: e.target.checked })}
                />
                {t('lorebook.matchWholeWords')}
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={editingEntry.exclude_recursion}
                  onChange={e => setEditingEntry({ ...editingEntry, exclude_recursion: e.target.checked })}
                />
                {t('lorebook.entryExcludeRecursion')}
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={editingEntry.prevent_recursion}
                  onChange={e => setEditingEntry({ ...editingEntry, prevent_recursion: e.target.checked })}
                />
                {t('lorebook.entryPreventRecursion')}
              </label>
            </div>

            <div>
              <label htmlFor="lorebook-entry-content" className="mb-1 block text-xs font-medium text-text-secondary">{t('lorebook.entryContent')}</label>
              <textarea
                id="lorebook-entry-content"
                rows={6}
                value={editingEntry.content}
                onChange={e => setEditingEntry({ ...editingEntry, content: e.target.value })}
                placeholder={t('lorebook.entryContentPlaceholder')}
                className="textarea-rich font-mono text-xs"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingEntry(null)}
                disabled={savingEntry}
                className="soft-button"
              >
                {t('lorebook.cancel')}
              </button>
              <button
                type="button"
                onClick={() => void handleSaveEntry()}
                disabled={savingEntry}
                className="soft-button soft-button-primary"
              >
                {t('lorebook.saveEntry')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

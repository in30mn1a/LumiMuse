'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import Link from 'next/link';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { useToast } from '@/components/ui/Toast';
import { ArrowLeftIcon, TrashIcon } from '@/components/ui/icons';
import ContentState from '@/components/ui/ContentState';
import type { LorebookWithCounts } from '@/types';

export default function LorebooksPage() {
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [lorebooks, setLorebooks] = useState<LorebookWithCounts[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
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

  const beginAction = (action: string): boolean => {
    if (pendingActionRef.current) return false;
    pendingActionRef.current = action;
    setPendingAction(action);
    return true;
  };

  const finishAction = () => {
    pendingActionRef.current = null;
    setPendingAction(null);
  };

  const load = useCallback(async () => {
    const sequence = loadSequenceRef.current + 1;
    loadSequenceRef.current = sequence;
    loadRequestRef.current?.controller.abort();
    const controller = new AbortController();
    loadRequestRef.current = { controller, sequence };
    setLoadError(null);
    try {
      const res = await fetch('/api/lorebooks', { signal: controller.signal });
      if (!res.ok) throw new Error(`/api/lorebooks: HTTP ${res.status}`);
      const data = await res.json();
      if (loadSequenceRef.current !== sequence || controller.signal.aborted) return;
      setLorebooks(Array.isArray(data.lorebooks) ? data.lorebooks : []);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
      if (loadSequenceRef.current !== sequence) return;
      const message = err instanceof Error ? err.message : String(err);
      setLoadError(message);
      showToastRef.current(`${translateRef.current('lorebook.loadError')}: ${message}`, 'error');
    } finally {
      if (loadSequenceRef.current === sequence && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    return () => {
      loadSequenceRef.current += 1;
      loadRequestRef.current?.controller.abort();
    };
  }, [load]);

  const handleCreate = async () => {
    const name = newName.trim();
    if (!name || !beginAction('create')) return;
    try {
      const res = await fetch('/api/lorebooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      setNewName('');
      showToast(t('lorebook.createSuccess'), 'success');
      await load();
    } catch (err) {
      showToast(`${t('lorebook.createError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
    }
  };

  const handleToggleEnabled = async (book: LorebookWithCounts) => {
    if (!beginAction(`toggle:${book.id}`)) return;
    try {
      const res = await fetch(`/api/lorebooks/${book.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !book.enabled }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      await load();
    } catch (err) {
      showToast(`${t('lorebook.saveError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
    }
  };

  const handleDelete = async (book: LorebookWithCounts) => {
    if (pendingActionRef.current) return;
    if (!window.confirm(formatTemplate(t('lorebook.confirmDelete'), { name: book.name }))) return;
    if (!beginAction(`delete:${book.id}`)) return;
    try {
      const res = await fetch(`/api/lorebooks/${book.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showToast(t('lorebook.deleteSuccess'), 'success');
      await load();
    } catch (err) {
      showToast(`${t('lorebook.deleteError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
    }
  };

  const handleImport = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !beginAction('import')) return;
    try {
      const text = await file.text();
      const res = await fetch('/api/lorebooks/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: file.name.replace(/\.json$/i, ''),
          json: text,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      showToast(
        formatTemplate(t('lorebook.importSuccess'), {
          name: data.lorebook?.name || file.name,
          count: String(data.entryCount ?? 0),
        }),
        'success',
      );
      await load();
    } catch (err) {
      showToast(`${t('lorebook.importError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
      e.target.value = '';
    }
  };

  const handleExport = (book: LorebookWithCounts) => {
    window.location.href = `/api/lorebooks/${book.id}/export`;
  };

  return (
    <div className="app-shell min-h-dvh px-4 py-4">
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <header className="border-b border-border-light pb-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h1 className="section-title text-xl">{t('lorebook.pageTitle')}</h1>
              <p className="mt-1 text-sm leading-relaxed text-text-secondary">{t('lorebook.pageSubtitle')}</p>
            </div>
            <Link href="/settings" className="soft-button inline-flex items-center gap-1.5 self-start whitespace-nowrap">
              <ArrowLeftIcon className="h-4 w-4" />
              {t('lorebook.backSettings')}
            </Link>
          </div>
        </header>

        <section className="surface-panel p-4 sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <input
              type="text"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') void handleCreate();
              }}
              placeholder={t('lorebook.newPlaceholder')}
              className="input-rich flex-1"
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCreate()}
                disabled={!newName.trim() || pendingAction !== null}
                className="soft-button soft-button-primary whitespace-nowrap"
              >
                {t('lorebook.create')}
              </button>
              <label className="soft-button cursor-pointer whitespace-nowrap">
                {t('lorebook.importJson')}
                <input
                  type="file"
                  accept="application/json,.json"
                  onChange={e => void handleImport(e)}
                  disabled={pendingAction !== null}
                  className="hidden"
                />
              </label>
            </div>
          </div>
        </section>

        {loading ? (
          <ContentState mode="loading" title={t('lorebook.loading')} />
        ) : loadError ? (
          <ContentState mode="error" title={t('lorebook.loadError')} description={loadError} />
        ) : lorebooks.length === 0 ? (
          <ContentState mode="empty" title={t('lorebook.empty')} />
        ) : (
          <div className="space-y-3">
            {lorebooks.map(book => (
              <div
                key={book.id}
                className="surface-panel flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href={`/settings/lorebooks/${book.id}`}
                      className="text-base font-semibold text-text-primary hover:text-accent-dark hover:underline"
                    >
                      {book.name}
                    </Link>
                    <button
                      type="button"
                      onClick={() => void handleToggleEnabled(book)}
                      disabled={pendingAction !== null}
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors ${
                        book.enabled
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-surface-2 text-text-muted'
                      }`}
                    >
                      {book.enabled ? t('lorebook.enabled') : t('lorebook.disabled')}
                    </button>
                  </div>
                  {book.description && (
                    <p className="mt-1 line-clamp-2 text-sm text-text-secondary">{book.description}</p>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
                    <span>
                      {formatTemplate(t('lorebook.entryCount'), {
                        enabled: String(book.enabled_count),
                        total: String(book.entry_count),
                      })}
                    </span>
                    <span>
                      {formatTemplate(t('lorebook.boundCount'), {
                        count: String(book.character_ids.length),
                      })}
                    </span>
                    <span>{t('lorebook.scanDepth')}: {book.scan_depth}</span>
                    <span>{t('lorebook.tokenBudget')}: {book.token_budget}</span>
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Link
                    href={`/settings/lorebooks/${book.id}`}
                    className="soft-button soft-button-primary whitespace-nowrap"
                  >
                    {t('lorebook.manage')}
                  </Link>
                  <button
                    type="button"
                    onClick={() => handleExport(book)}
                    className="soft-button whitespace-nowrap"
                  >
                    {t('lorebook.exportJson')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(book)}
                    disabled={pendingAction !== null}
                    className="soft-button inline-flex items-center justify-center text-danger hover:bg-danger/10"
                    title={t('lorebook.deleteEntry')}
                    aria-label={t('lorebook.deleteEntry')}
                  >
                    <TrashIcon className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

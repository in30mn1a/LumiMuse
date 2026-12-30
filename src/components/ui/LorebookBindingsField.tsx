'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import type { LorebookWithCounts } from '@/types';

interface Props {
  value: string[];
  onChange: (nextValue: string[]) => void;
  refreshKey?: number;
}

export default function LorebookBindingsField({ value, onChange, refreshKey = 0 }: Props) {
  const router = useRouter();
  const { t } = useTranslation();
  const [lorebooks, setLorebooks] = useState<LorebookWithCounts[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch('/api/lorebooks', { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!cancelled) {
          setLorebooks(Array.isArray(data.lorebooks) ? data.lorebooks : []);
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [refreshKey]);

  const selectedSet = new Set(value);

  const toggle = (lorebookId: string) => {
    if (selectedSet.has(lorebookId)) {
      onChange(value.filter(id => id !== lorebookId));
    } else {
      onChange([...value, lorebookId]);
    }
  };

  return (
    <div className="rounded-2xl border border-border-light bg-surface/70 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <span className="block text-sm font-medium text-text-secondary">{t('lorebook.fieldLabel')}</span>
          <p className="mt-1 text-xs leading-relaxed text-text-muted">{t('lorebook.fieldHint')}</p>
        </div>
        <button
          type="button"
          onClick={() => router.push('/settings/lorebooks')}
          className="soft-button shrink-0 text-xs"
        >
          {t('lorebook.manage')}
        </button>
      </div>

      {loading && (
        <p className="mt-3 text-xs text-text-muted">{t('lorebook.loading')}</p>
      )}
      {error && (
        <p className="mt-3 text-xs text-red-500">{t('lorebook.loadError')}: {error}</p>
      )}
      {!loading && !error && lorebooks.length === 0 && (
        <p className="mt-3 text-xs text-text-muted">{t('lorebook.noneAvailable')}</p>
      )}
      {!loading && !error && lorebooks.length > 0 && (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {lorebooks.map(book => {
            const checked = selectedSet.has(book.id);
            return (
              <label
                key={book.id}
                className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border-light bg-surface px-3 py-2.5 text-sm transition-colors hover:border-accent/50"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(book.id)}
                  />
                  <span className="truncate font-medium text-text-primary">{book.name}</span>
                </span>
                <span className="shrink-0 text-xs text-text-muted">
                  {formatTemplate(t('lorebook.entryCount'), {
                    enabled: String(book.enabled_count),
                    total: String(book.entry_count),
                  })}
                  {!book.enabled ? ` · ${t('lorebook.disabled')}` : ''}
                </span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

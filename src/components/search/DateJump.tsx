import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { MessageSearchResult } from '@/hooks/use-message-search';
import { parseJsonResponse } from '@/lib/http';
import { useTranslation } from '@/lib/i18n-context';

interface Props {
  characterId: string;
  onSelect: (result: MessageSearchResult) => void;
  onCancel: () => void;
}

export default function DateJump({ characterId, onSelect, onCancel }: Props) {
  const { lang, t } = useTranslation();
  const [today] = useState(() => new Date());
  const [year, setYear] = useState(String(today.getFullYear()));
  const [preferredMonth, setPreferredMonth] = useState(today.getMonth() + 1);
  const [day, setDay] = useState(today.getDate());
  const [available, setAvailable] = useState<number[] | 'error' | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'empty' | 'error'>('idle');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const validYear = /^[1-9]\d{3}$/.test(year) && Number(year) <= today.getFullYear();
  const lastMonth = Number(year) === today.getFullYear() ? today.getMonth() + 1 : 12;
  const month = Math.min(preferredMonth, lastMonth);
  const days = validYear ? new Date(Number(year), month, 0).getDate() : 0;
  const firstColumn = (new Date(Number(year), month - 1, 1).getDay() + 6) % 7;
  const isCurrentMonth = validYear && Number(year) === today.getFullYear() && month === today.getMonth() + 1;
  const monthKey = validYear ? `${year}-${String(month).padStart(2, '0')}` : '';
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const loadingDays = validYear && available === null;
  const lastDay = isCurrentMonth ? today.getDate() : days;
  const enabledDays = Array.isArray(available) ? available.filter(d => d <= lastDay) : [];
  const selectedDay = enabledDays.includes(day) ? day : null;
  const loading = status === 'loading';
  const weekdays = lang === 'zh' ? [...'一二三四五六日'] : ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
  const monthLabel = new Intl.DateTimeFormat(lang, { month: 'long' });
  const dateLabel = new Intl.DateTimeFormat(lang, { dateStyle: 'long' });

  useEffect(() => {
    if (!loadingDays) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ characterId, month: monthKey, timeZone });
    fetch(`/api/messages/search?${params}`, { signal: controller.signal })
      .then(response => parseJsonResponse<{ days: number[] }>(response))
      .then(result => {
        if (!controller.signal.aborted) setAvailable(Array.isArray(result.days) ? result.days : 'error');
      })
      .catch(() => {
        if (!controller.signal.aborted) setAvailable('error');
      });
    return () => controller.abort();
  }, [characterId, loadingDays, monthKey, timeZone]);

  function resetDays() {
    setAvailable(null);
    setDay(0);
  }

  async function jump(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading || !selectedDay) return;
    const controller = new AbortController();
    request.current = controller;
    setStatus('loading');
    // 传本地日历日期，不对本地零点取 toISOString()，以免东八区等时区退到前一天。
    const params = new URLSearchParams({
      characterId,
      q: `${monthKey}-${String(selectedDay).padStart(2, '0')}`,
      timeZone,
      limit: '1',
    });
    try {
      const response = await fetch(`/api/messages/search?${params}`, { signal: controller.signal });
      const { results } = await parseJsonResponse<{ results: MessageSearchResult[] }>(response);
      if (controller.signal.aborted) return;
      if (results.length) onSelect(results[0]);
      else {
        // 月历打开后，该日的最后一条消息可能刚被删除。
        setAvailable(enabledDays.filter(d => d !== selectedDay));
        setStatus('empty');
      }
    } catch {
      if (!controller.signal.aborted) setStatus('error');
    }
  }

  return (
    <form onSubmit={jump} onChange={() => setStatus('idle')} className="max-h-[calc(85dvh-4rem)] overflow-y-auto">
      <div className="mx-auto max-w-sm px-4 py-4">
        <fieldset disabled={loading}>
          <legend aria-live="polite" className="mb-3 w-full text-center text-sm text-text-secondary">
            {loadingDays ? t('common.loading') : t('search.dateHint')}
          </legend>
          <div className="grid grid-cols-2 gap-3">
            <input
              aria-label={t('search.year')}
              className="input-rich"
              type="number"
              min={1000}
              max={today.getFullYear()}
              value={year}
              onChange={e => { setYear(e.target.value); resetDays(); }}
              required
            />
            <select
              aria-label={t('search.month')}
              className="select-rich"
              value={month}
              onChange={e => { setPreferredMonth(Number(e.target.value)); resetDays(); }}
            >
              {Array.from({ length: 12 }, (_, i) => (
                <option key={i} value={i + 1} disabled={i + 1 > lastMonth}>
                  {monthLabel.format(new Date(2000, i, 1))}
                </option>
              ))}
            </select>
          </div>
          <div className="mt-3 grid grid-cols-7 text-center text-sm tabular-nums">
            {weekdays.map(label => <span key={label} className="pb-2 text-xs text-text-muted">{label}</span>)}
            {Array.from({ length: days }, (_, i) => {
              const date = new Date(Number(year), month - 1, i + 1);
              return (
                <label key={i} style={i === 0 ? { gridColumnStart: firstColumn + 1 } : undefined}>
                  <input
                    type="radio"
                    name="jump-day"
                    className="peer sr-only"
                    aria-label={dateLabel.format(date)}
                    disabled={!enabledDays.includes(i + 1)}
                    checked={i + 1 === selectedDay}
                    onChange={() => setDay(i + 1)}
                  />
                  <span className="mx-auto flex h-10 max-w-10 cursor-pointer items-center justify-center rounded-full transition-colors peer-enabled:hover:bg-accent/10 peer-checked:bg-accent-solid peer-checked:text-white peer-focus-visible:ring-2 peer-focus-visible:ring-accent peer-disabled:cursor-default peer-disabled:text-text-muted peer-disabled:opacity-50">
                    {i + 1}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        {available === 'error' && (
          <p role="alert" className="mt-3 text-center text-sm text-danger">
            {t('common.loadFailed')}
            <button type="button" className="ml-2 text-accent-dark underline" onClick={resetDays}>{t('common.retry')}</button>
          </p>
        )}
        {Array.isArray(available) && !enabledDays.length && status !== 'empty' && (
          <p role="status" className="mt-3 text-center text-sm text-text-secondary">{t('search.noMessagesInMonth')}</p>
        )}
        {status === 'empty' && <p role="status" className="mt-3 text-center text-sm text-text-secondary">{t('search.noMessagesOnDate')}</p>}
        {status === 'error' && <p role="alert" className="mt-3 text-center text-sm text-danger">{t('common.loadFailed')}</p>}
        <div className="mt-4 grid grid-cols-2 gap-3">
          <button type="button" className="soft-button soft-button-secondary" onClick={onCancel}>{t('common.cancel')}</button>
          <button
            type="submit"
            className="soft-button soft-button-primary disabled:opacity-50"
            disabled={loading || !selectedDay}
          >
            {loading ? t('common.loading') : t('search.jump')}
          </button>
        </div>
      </div>
    </form>
  );
}

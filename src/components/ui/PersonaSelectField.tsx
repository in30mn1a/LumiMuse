'use client';

import { useEffect, useState } from 'react';
import type { Persona } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';

interface Props {
  value: string | null;
  onChange: (nextValue: string | null) => void;
  refreshKey?: number;
}

export default function PersonaSelectField({ value, onChange, refreshKey = 0 }: Props) {
  const { t } = useTranslation();
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch('/api/personas', { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!cancelled) setPersonas(Array.isArray(data.personas) ? data.personas : []);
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

  const defaultPersona = personas.find(p => p.is_default) ?? null;
  const uiValue = value ?? '';

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label htmlFor="character-user-persona" className="block text-sm font-medium text-text-secondary">
          {t('persona.characterFieldLabel')}
        </label>
        <a
          href="/settings?tab=personas"
          className="text-xs font-medium text-accent-dark hover:underline"
        >
          {t('persona.manageLink')}
        </a>
      </div>
      <p className="mb-2 text-xs leading-relaxed text-text-muted">
        {t('persona.characterFieldHint')}
      </p>
      <select
        id="character-user-persona"
        className="select-rich w-full"
        disabled={loading || !!error}
        value={uiValue}
        onChange={(e) => {
          const next = e.target.value;
          onChange(next ? next : null);
        }}
      >
        <option value="">
          {defaultPersona
            ? formatTemplate(t('persona.followDefaultWithName'), { name: defaultPersona.name })
            : t('persona.followDefault')}
        </option>
        {personas.map(persona => (
          <option key={persona.id} value={persona.id}>
            {persona.name}{persona.is_default ? ` (${t('persona.defaultBadge')})` : ''}
          </option>
        ))}
      </select>
      {loading && (
        <p className="mt-1 text-xs text-text-muted">{t('persona.loading')}</p>
      )}
      {error && (
        <p className="mt-1 text-xs text-red-500">{t('persona.loadError')}: {error}</p>
      )}
    </div>
  );
}

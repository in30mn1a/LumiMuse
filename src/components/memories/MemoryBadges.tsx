'use client';

import type { MemoryKind } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';

const MEMORY_KIND_STYLES: Record<MemoryKind, string> = {
  general: 'border-border-light bg-surface-2 text-text-secondary',
  user_fact: 'border-blue-200 bg-blue-50 text-blue-700',
  user_preference: 'border-purple-200 bg-purple-50 text-purple-700',
  relationship_event: 'border-rose-200 bg-rose-50 text-rose-700',
  character_promise: 'border-amber-200 bg-amber-50 text-amber-800',
  open_thread: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  world_state: 'border-border bg-surface-2 text-text-secondary',
};

export function memoryKindLabelKey(kind: MemoryKind): string {
  return `memory.kind.${kind}`;
}

export function MemoryKindBadge({ kind, className = '' }: { kind: MemoryKind; className?: string }) {
  const { t } = useTranslation();
  const style = MEMORY_KIND_STYLES[kind] ?? MEMORY_KIND_STYLES.general;
  return (
    <span
      data-memory-kind={kind}
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium leading-tight ${style} ${className}`.trim()}
    >
      {t(memoryKindLabelKey(kind))}
    </span>
  );
}

export function EmotionalWeightBadge({ weight, className = '' }: { weight: number; className?: string }) {
  const { t } = useTranslation();
  const clamped = Number.isFinite(weight) ? Math.max(0, Math.min(1, weight)) : 0;
  const percent = `${Math.round(clamped * 100)}%`;
  const tone = clamped >= 0.7
    ? 'border-rose-200 bg-rose-50 text-rose-700'
    : clamped >= 0.4
      ? 'border-amber-200 bg-amber-50 text-amber-800'
      : 'border-border-light bg-surface-2 text-text-muted';

  return (
    <span
      data-emotional-weight={clamped.toFixed(2)}
      title={`${t('memory.emotionalWeight')}: ${percent}`}
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs leading-tight ${tone} ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className={`h-1.5 w-1.5 rounded-full ${clamped >= 0.7 ? 'bg-rose-500' : clamped >= 0.4 ? 'bg-amber-500' : 'bg-text-muted/50'}`}
      />
      {formatTemplate(t('memory.emotionalWeightBadge'), { value: percent })}
    </span>
  );
}

'use client';

import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import type { PersonaPromptFieldKey, PersonaTokenBreakdown } from '@/lib/character-prompt-preview';
import { ChevronDownIcon } from '@/components/ui/icons';

interface Props {
  breakdown: PersonaTokenBreakdown;
  contextWindow: number | null;
  previewOpen: boolean;
  onTogglePreview: () => void;
}

const FIELD_SEGMENT_COLORS: Record<PersonaPromptFieldKey, string> = {
  system_prompt: 'bg-violet-500',
  basic_info: 'bg-sky-500',
  personality: 'bg-emerald-500',
  scenario: 'bg-amber-500',
  other_info: 'bg-rose-500',
  example_dialogue: 'bg-indigo-500',
};

const FIELD_DOT_COLORS: Record<PersonaPromptFieldKey, string> = {
  system_prompt: 'bg-violet-500',
  basic_info: 'bg-sky-500',
  personality: 'bg-emerald-500',
  scenario: 'bg-amber-500',
  other_info: 'bg-rose-500',
  example_dialogue: 'bg-indigo-500',
};

export default function CharacterTokenBudgetBar({
  breakdown,
  contextWindow,
  previewOpen,
  onTogglePreview,
}: Props) {
  const { t } = useTranslation();

  const hasContextWindow = typeof contextWindow === 'number' && contextWindow > 0;
  const budgetRatio = hasContextWindow ? breakdown.personaTotal / contextWindow : 0;
  const budgetPercent = hasContextWindow ? budgetRatio * 100 : null;
  const formattedPercent = budgetPercent !== null
    ? (budgetPercent > 0 && budgetPercent < 0.1 ? '<0.1' : budgetPercent.toFixed(1))
    : null;

  const usageTone = budgetPercent === null
    ? 'text-text-secondary'
    : budgetPercent >= 50
    ? 'text-red-600'
    : budgetPercent >= 25
    ? 'text-amber-600'
    : 'text-accent-dark';

  const activeFields = breakdown.fields.filter(field => field.tokens > 0);
  const barDenominator = hasContextWindow
    ? Math.max(contextWindow, breakdown.personaTotal)
    : Math.max(breakdown.personaTotal, 1);

  return (
    <section
      aria-label={t('editor.tokenBudgetTitle')}
      data-testid="character-token-budget-bar"
      className="surface-panel mb-4 p-3.5 sm:p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <span className="text-xs font-medium text-text-secondary">
            {t('editor.tokenBudgetTitle')}
          </span>
          <span className="text-sm font-semibold tabular-nums text-text-primary" data-testid="token-budget-total">
            ≈{breakdown.personaTotal.toLocaleString()} {t('status.tokens')}
          </span>
          {hasContextWindow && formattedPercent !== null && (
            <span className={`text-xs font-medium tabular-nums ${usageTone}`} data-testid="token-budget-percent">
              {formatTemplate(t('editor.tokenBudgetOfContext'), {
                percent: formattedPercent,
                contextWindow: contextWindow.toLocaleString(),
              })}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onTogglePreview}
          aria-expanded={previewOpen}
          aria-controls="compiled-prompt-preview-panel"
          className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-xl border border-border-light bg-surface-2 px-3 py-1 text-xs font-medium text-text-primary transition-colors hover:bg-surface-3"
        >
          <span>{previewOpen ? t('editor.hidePromptPreview') : t('editor.showPromptPreview')}</span>
          <ChevronDownIcon className={`h-3.5 w-3.5 transition-transform ${previewOpen ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {/* Segmented progress bar */}
      <div
        className="mt-2.5 flex h-2 w-full overflow-hidden rounded-full bg-surface-2"
        role="img"
        aria-label={formatTemplate(t('editor.tokenBudgetBarAria'), {
          tokens: breakdown.personaTotal.toLocaleString(),
        })}
      >
        {activeFields.map(field => {
          const widthPct = (field.tokens / barDenominator) * 100;
          const sharePct = breakdown.personaTotal > 0
            ? ((field.tokens / breakdown.personaTotal) * 100).toFixed(0)
            : '0';
          return (
            <div
              key={field.key}
              className={`${FIELD_SEGMENT_COLORS[field.key]} h-full transition-all duration-150`}
              style={{ width: `${Math.max(widthPct, 1)}%` }}
              title={`${t(field.labelKey)}: ≈${field.tokens} ${t('status.tokens')} (${sharePct}%)`}
            />
          );
        })}
      </div>

      {/* Per-field breakdown legend + separate greeting note */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {activeFields.length > 0 ? (
            activeFields.map(field => {
              const isLargest = breakdown.largestField?.key === field.key && activeFields.length > 1;
              return (
                <span
                  key={field.key}
                  className={`inline-flex items-center gap-1.5 tabular-nums ${
                    isLargest ? 'font-medium text-text-primary' : 'text-text-muted'
                  }`}
                >
                  <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${FIELD_DOT_COLORS[field.key]}`} />
                  <span>{t(field.labelKey)}</span>
                  <span>≈{field.tokens}</span>
                  {isLargest && (
                    <span className="rounded-md bg-accent/12 px-1 py-0.5 text-[10px] font-medium text-accent-dark">
                      {t('editor.tokenBudgetLargest')}
                    </span>
                  )}
                </span>
              );
            })
          ) : (
            <span className="text-text-muted">{t('editor.tokenBudgetEmpty')}</span>
          )}
        </div>

        <span
          className="inline-flex shrink-0 items-center gap-1 text-text-muted tabular-nums"
          data-testid="token-budget-greeting"
          title={t('editor.tokenBudgetGreetingHint')}
        >
          <span>{t('editor.greeting')}:</span>
          <span className="font-medium text-text-secondary">≈{breakdown.greeting}</span>
          <span>({t('editor.tokenBudgetFirstTurn')})</span>
        </span>
      </div>
    </section>
  );
}

'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import {
  buildPresetPromptPreview,
  buildStandardPromptPreview,
  resolveEffectivePresetId,
  type CompiledPromptBlock,
} from '@/lib/character-prompt-preview';
import type { Character, PresetEntry, PresetRole, PromptPreset } from '@/types';

interface Props {
  open: boolean;
  character: Character;
  activeModel: string | null;
  includeExampleDialogue: boolean;
}

interface PresetFetchResult {
  presetId: string;
  preset?: PromptPreset;
  entries?: PresetEntry[];
  error?: string;
}

const ROLE_BADGE_CLASSES: Record<PresetRole, string> = {
  system: 'bg-violet-100 text-violet-800 dark:bg-violet-500/20 dark:text-violet-200',
  user: 'bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-200',
  assistant: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-200',
};

export default function CompiledPromptPreviewPanel({
  open,
  character,
  activeModel,
  includeExampleDialogue,
}: Props) {
  const { t } = useTranslation();

  const resolution = useMemo(
    () => resolveEffectivePresetId(character, activeModel),
    [character, activeModel],
  );
  const effectivePresetId = resolution.presetId;

  const [presetResult, setPresetResult] = useState<PresetFetchResult | null>(null);

  useEffect(() => {
    if (!open || !effectivePresetId) {
      return;
    }

    const controller = new AbortController();
    let active = true;

    void (async () => {
      try {
        const [presetRes, entriesRes] = await Promise.all([
          fetch(`/api/prompt-presets/${effectivePresetId}`, { signal: controller.signal }),
          fetch(`/api/prompt-presets/${effectivePresetId}/entries`, { signal: controller.signal }),
        ]);
        const [preset, entriesPayload] = await Promise.all([
          parseJsonResponse<PromptPreset>(presetRes),
          parseJsonResponse<{ entries: PresetEntry[] }>(entriesRes),
        ]);
        if (!active || controller.signal.aborted) return;
        setPresetResult({
          presetId: effectivePresetId,
          preset,
          entries: Array.isArray(entriesPayload.entries) ? entriesPayload.entries : [],
        });
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        setPresetResult({
          presetId: effectivePresetId,
          error: getErrorMessage(error),
        });
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [open, effectivePresetId]);

  const currentResult = effectivePresetId && presetResult?.presetId === effectivePresetId
    ? presetResult
    : null;
  const currentPreset = currentResult?.preset ?? null;
  const currentEntries = currentResult?.entries;
  const fetchError = currentResult?.error ?? null;
  const isLoading = Boolean(open && effectivePresetId && !currentResult);

  const preview = useMemo(() => {
    if (!open) return null;
    if (!effectivePresetId) {
      return buildStandardPromptPreview(character, { includeExampleDialogue });
    }
    if (!currentPreset) return null;
    return buildPresetPromptPreview(character, currentPreset, currentEntries ?? []);
  }, [open, effectivePresetId, character, includeExampleDialogue, currentPreset, currentEntries]);

  if (!open) return null;

  const placeholderLabel = (block: CompiledPromptBlock) => {
    if (block.markerKey === 'chatHistory') return t('editor.promptPreviewChatHistoryPlaceholder');
    if (block.markerKey === 'memoryPackage') return t('editor.promptPreviewMemoryPackagePlaceholder');
    return block.name;
  };

  return (
    <section
      id="compiled-prompt-preview-panel"
      aria-label={t('editor.promptPreviewTitle')}
      data-testid="compiled-prompt-preview-panel"
      className="surface-panel mb-4 space-y-3 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-light pb-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-text-primary">
            {t('editor.promptPreviewTitle')}
          </h2>
          {effectivePresetId ? (
            <span className="rounded-lg bg-accent/12 px-2 py-0.5 text-xs font-medium text-accent-dark">
              {currentPreset
                ? formatTemplate(t('editor.promptPreviewPresetMode'), { name: currentPreset.name })
                : t('editor.promptPreviewPresetModeLoading')}
            </span>
          ) : (
            <span className="rounded-lg bg-surface-2 px-2 py-0.5 text-xs font-medium text-text-secondary">
              {t('editor.promptPreviewStandardMode')}
            </span>
          )}
          {resolution.source === 'modelBinding' && resolution.matchedModel && (
            <span className="rounded-lg border border-border-light bg-surface px-2 py-0.5 text-[11px] text-text-muted">
              {formatTemplate(t('editor.promptPreviewModelBinding'), { model: resolution.matchedModel })}
            </span>
          )}
        </div>
        {preview && (
          <span className="text-xs font-medium tabular-nums text-text-secondary" data-testid="prompt-preview-total-tokens">
            ≈{preview.totalTokens.toLocaleString()} {t('status.tokens')}
          </span>
        )}
      </div>

      {preview?.hasSpresetRuntime && (
        <div
          role="note"
          data-testid="spreset-runtime-notice"
          className="rounded-2xl border border-amber-200/80 bg-amber-50/80 px-3.5 py-2.5 text-xs leading-relaxed text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
        >
          {t('editor.promptPreviewSpresetNotice')}
        </div>
      )}

      {isLoading && (
        <p className="py-4 text-center text-xs text-text-muted">
          {t('editor.promptPreviewLoading')}
        </p>
      )}

      {!isLoading && fetchError && effectivePresetId && (
        <div role="alert" className="rounded-2xl bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
          {t('editor.promptPreviewLoadFailed')}: {fetchError}
        </div>
      )}

      {!isLoading && !fetchError && preview && (
        preview.blocks.length === 0 ? (
          <p className="py-3 text-xs text-text-muted">
            {t('editor.promptPreviewEmpty')}
          </p>
        ) : (
          <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
            {preview.blocks.map(block => (
              <div
                key={block.id}
                data-testid={`prompt-preview-block-${block.markerKey ?? block.role}`}
                className="rounded-2xl border border-border-light bg-surface/80 p-3"
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] font-medium ${ROLE_BADGE_CLASSES[block.role]}`}>
                      {block.role}
                    </span>
                    <span className="truncate text-xs font-medium text-text-primary">
                      {block.name}
                    </span>
                    {block.inChatDepth !== undefined && (
                      <span className="rounded-md bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-muted">
                        {formatTemplate(t('editor.promptPreviewInChatDepth'), { depth: block.inChatDepth })}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 text-[11px] tabular-nums text-text-muted">
                    {block.isPlaceholder
                      ? t('editor.promptPreviewDynamicSlot')
                      : `≈${block.tokens} ${t('status.tokens')}`}
                  </span>
                </div>
                {block.isPlaceholder ? (
                  <p className="rounded-xl border border-dashed border-border bg-surface-2/60 px-3 py-2 text-xs italic text-text-muted">
                    {placeholderLabel(block)}
                  </p>
                ) : (
                  <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-text-secondary">
                    {block.content}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )
      )}
    </section>
  );
}

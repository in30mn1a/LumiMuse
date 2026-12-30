'use client';

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import type { RegexScript, RegexScriptPlacement, RegexScriptScope } from '@/types';
import {
  normalizeRegexFlags,
  parseFindRegexInput,
  testRegexScript,
  validateRegexPattern,
} from '@/lib/regex-engine';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { formatTemplate } from '@/lib/i18n';
import { useTranslation } from '@/lib/i18n-context';
import { useToast } from '@/components/ui/Toast';
import Modal from '@/components/ui/Modal';
import ConfirmModal from '@/components/ui/ConfirmModal';
import { CheckIcon, PencilIcon, TrashIcon } from '@/components/ui/icons';

const LazyMessageMarkdown = lazy(() => import('@/components/chat/MessageMarkdown'));

const PLACEMENT_OPTIONS: Array<{ value: RegexScriptPlacement; labelKey: string; badgeClass: string }> = [
  {
    value: 'display_only',
    labelKey: 'regex.placementDisplayOnly',
    badgeClass: 'bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300',
  },
  {
    value: 'prompt_only',
    labelKey: 'regex.placementPromptOnly',
    badgeClass: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300',
  },
  {
    value: 'ai_output',
    labelKey: 'regex.placementAiOutput',
    badgeClass: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
  },
  {
    value: 'user_input',
    labelKey: 'regex.placementUserInput',
    badgeClass: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
  },
];

const FLAG_OPTIONS = ['g', 'i', 'm', 's', 'u'] as const;

interface ScriptDraft {
  name: string;
  find_regex: string;
  regex_flags: string;
  replace_string: string;
  trim_strings_text: string;
  placement: RegexScriptPlacement[];
  enabled: boolean;
  min_depth: string;
  max_depth: string;
  substitute_regex: 0 | 1 | 2;
}

function emptyDraft(): ScriptDraft {
  return {
    name: '',
    find_regex: '',
    regex_flags: 'gi',
    replace_string: '',
    trim_strings_text: '',
    placement: ['display_only'],
    enabled: true,
    min_depth: '',
    max_depth: '',
    substitute_regex: 0,
  };
}

function scriptToDraft(script: RegexScript): ScriptDraft {
  return {
    name: script.name,
    find_regex: script.find_regex,
    regex_flags: script.regex_flags,
    replace_string: script.replace_string,
    trim_strings_text: script.trim_strings.join('\n'),
    placement: [...script.placement],
    enabled: script.enabled,
    min_depth: script.min_depth === null ? '' : String(script.min_depth),
    max_depth: script.max_depth === null ? '' : String(script.max_depth),
    substitute_regex: script.substitute_regex,
  };
}

function parseOptionalDepth(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

interface Props {
  scope: RegexScriptScope;
  targetId?: string | null;
  charName?: string;
  title?: string;
  subtitle?: string;
}

export default function RegexScriptsManager({
  scope,
  targetId = null,
  charName = 'Character',
  title,
  subtitle,
}: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const canLoad = scope === 'global' || Boolean(targetId);
  const [scripts, setScripts] = useState<RegexScript[]>([]);
  const [loading, setLoading] = useState(canLoad);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [editingScript, setEditingScript] = useState<RegexScript | 'new' | null>(null);
  const [draft, setDraft] = useState<ScriptDraft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<RegexScript | null>(null);
  const [sampleText, setSampleText] = useState(
    '<think>Analyzing the scene and planning the response...</think>\nHello! Ready to continue our story.',
  );
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadScripts = useCallback(async () => {
    if (!canLoad) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({ scope });
      if (scope !== 'global' && targetId) params.set('targetId', targetId);
      const res = await fetch(`/api/regex-scripts?${params.toString()}`);
      const data = await parseJsonResponse<{ scripts?: RegexScript[] }>(res);
      setScripts(Array.isArray(data?.scripts) ? data.scripts : []);
    } catch (err) {
      showToast(getErrorMessage(err) || t('regex.loadError'), 'error');
    } finally {
      setLoading(false);
    }
  }, [canLoad, scope, targetId, showToast, t]);

  useEffect(() => {
    if (!canLoad) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ scope });
    if (scope !== 'global' && targetId) params.set('targetId', targetId);
    fetch(`/api/regex-scripts?${params.toString()}`, { signal: controller.signal })
      .then(async res => {
        const data = await parseJsonResponse<{ scripts?: RegexScript[] }>(res);
        if (!controller.signal.aborted) {
          setScripts(Array.isArray(data?.scripts) ? data.scripts : []);
        }
      })
      .catch(err => {
        if (controller.signal.aborted) return;
        showToast(getErrorMessage(err) || t('regex.loadError'), 'error');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [canLoad, scope, targetId, showToast, t]);

  const draftTrimStrings = useMemo(
    () => draft.trim_strings_text.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
    [draft.trim_strings_text],
  );

  const validation = useMemo(
    () => (draft.find_regex ? validateRegexPattern(draft.find_regex, draft.regex_flags) : null),
    [draft.find_regex, draft.regex_flags],
  );

  const depthError = useMemo(() => {
    const min = parseOptionalDepth(draft.min_depth);
    const max = parseOptionalDepth(draft.max_depth);
    if (draft.min_depth.trim() && min === null) return t('regex.invalidDepth');
    if (draft.max_depth.trim() && max === null) return t('regex.invalidDepth');
    if (min !== null && max !== null && min > max) return t('regex.depthRangeError');
    return null;
  }, [draft.min_depth, draft.max_depth, t]);

  const liveTestResult = useMemo(() => {
    if (!draft.find_regex) return null;
    return testRegexScript(
      {
        name: draft.name || 'Preview',
        find_regex: draft.find_regex,
        regex_flags: draft.regex_flags,
        replace_string: draft.replace_string,
        trim_strings: draftTrimStrings,
        substitute_regex: draft.substitute_regex,
      },
      sampleText,
      { charName, userName: t('message.you') },
    );
  }, [draft, draftTrimStrings, sampleText, charName, t]);

  const highlightedSample = useMemo(() => {
    if (!liveTestResult || !liveTestResult.valid || liveTestResult.matches.length === 0) {
      return null;
    }
    const parts: Array<{ text: string; isMatch: boolean }> = [];
    let cursor = 0;
    for (const m of liveTestResult.matches) {
      if (m.start < cursor) continue;
      if (m.start > cursor) {
        parts.push({ text: sampleText.slice(cursor, m.start), isMatch: false });
      }
      parts.push({ text: sampleText.slice(m.start, m.end), isMatch: true });
      cursor = m.end;
    }
    if (cursor < sampleText.length) {
      parts.push({ text: sampleText.slice(cursor), isMatch: false });
    }
    return parts;
  }, [liveTestResult, sampleText]);

  const openCreate = () => {
    setDraft(emptyDraft());
    setEditingScript('new');
  };

  const openEdit = (script: RegexScript) => {
    setDraft(scriptToDraft(script));
    setEditingScript(script);
  };

  const handlePatternChange = (rawValue: string) => {
    if (rawValue.startsWith('/') && rawValue.length >= 3) {
      const parsed = parseFindRegexInput(rawValue, draft.regex_flags);
      if (parsed.pattern !== rawValue) {
        setDraft(prev => ({
          ...prev,
          find_regex: parsed.pattern,
          regex_flags: normalizeRegexFlags(parsed.flags || prev.regex_flags),
        }));
        return;
      }
    }
    setDraft(prev => ({ ...prev, find_regex: rawValue }));
  };

  const toggleFlag = (flag: string) => {
    setDraft(prev => {
      const has = prev.regex_flags.includes(flag);
      const next = has
        ? prev.regex_flags.replaceAll(flag, '')
        : normalizeRegexFlags(prev.regex_flags + flag);
      return { ...prev, regex_flags: next };
    });
  };

  const togglePlacement = (stage: RegexScriptPlacement) => {
    setDraft(prev => {
      const exists = prev.placement.includes(stage);
      const next = exists
        ? prev.placement.filter(p => p !== stage)
        : [...prev.placement, stage];
      return { ...prev, placement: next };
    });
  };

  const applyCollapsibleTemplate = () => {
    setDraft(prev => ({
      ...prev,
      name: prev.name || t('regex.templateThinkName'),
      find_regex: prev.find_regex || '<think>([\\s\\S]*?)<\\/think>',
      regex_flags: 'gi',
      replace_string: '<details><summary>Reasoning</summary>\n$1\n</details>',
      placement: ['display_only'],
    }));
  };

  const canSave = Boolean(
    draft.name.trim()
    && draft.find_regex.length > 0
    && draft.placement.length > 0
    && validation?.valid
    && !depthError
    && !saving,
  );

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const payload = {
        name: draft.name.trim(),
        find_regex: draft.find_regex,
        regex_flags: normalizeRegexFlags(draft.regex_flags),
        replace_string: draft.replace_string,
        trim_strings: draftTrimStrings,
        placement: draft.placement,
        enabled: draft.enabled,
        min_depth: parseOptionalDepth(draft.min_depth),
        max_depth: parseOptionalDepth(draft.max_depth),
        substitute_regex: draft.substitute_regex,
      };
      const isNew = editingScript === 'new';
      const url = isNew ? '/api/regex-scripts' : `/api/regex-scripts/${(editingScript as RegexScript).id}`;
      const res = await fetch(url, {
        method: isNew ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isNew
            ? { ...payload, scope, target_id: scope === 'global' ? null : targetId }
            : payload,
        ),
      });
      await parseJsonResponse<{ id?: string }>(res);
      showToast(t('regex.saveSuccess'), 'success');
      setEditingScript(null);
      await loadScripts();
    } catch (err) {
      showToast(getErrorMessage(err) || t('regex.saveError'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (script: RegexScript) => {
    setBusyId(script.id);
    try {
      const res = await fetch(`/api/regex-scripts/${script.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !script.enabled }),
      });
      const data = await parseJsonResponse<RegexScript>(res);
      setScripts(prev => prev.map(item => (item.id === script.id ? data : item)));
    } catch (err) {
      showToast(getErrorMessage(err) || t('regex.saveError'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleMove = async (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= scripts.length) return;
    const next = [...scripts];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);
    setScripts(next);
    setBusyId(moved.id);
    try {
      const res = await fetch('/api/regex-scripts/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          target_id: scope === 'global' ? null : targetId,
          ordered_ids: next.map(s => s.id),
        }),
      });
      const data = await parseJsonResponse<{ scripts?: RegexScript[] }>(res);
      if (Array.isArray(data?.scripts)) setScripts(data.scripts);
    } catch (err) {
      showToast(getErrorMessage(err) || t('regex.saveError'), 'error');
      await loadScripts();
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    setBusyId(target.id);
    try {
      const res = await fetch(`/api/regex-scripts/${target.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      await parseJsonResponse<{ ok?: boolean }>(res);
      setScripts(prev => prev.filter(s => s.id !== target.id));
      showToast(t('regex.deleteSuccess'), 'success');
    } catch (err) {
      showToast(getErrorMessage(err) || t('regex.deleteError'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImporting(true);
    try {
      const text = await file.text();
      const parsedJson = JSON.parse(text) as unknown;
      const res = await fetch('/api/regex-scripts/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          target_id: scope === 'global' ? null : targetId,
          data: parsedJson,
        }),
      });
      const data = await parseJsonResponse<{
        imported?: RegexScript[];
        skipped?: Array<{ name: string; reason: string }>;
      }>(res);
      const importedCount = data?.imported?.length ?? 0;
      const skippedCount = data?.skipped?.length ?? 0;
      showToast(
        formatTemplate(t('regex.importSuccess'), {
          imported: String(importedCount),
          skipped: String(skippedCount),
        }),
        skippedCount > 0 && importedCount === 0 ? 'error' : 'success',
      );
      await loadScripts();
    } catch (err) {
      showToast(getErrorMessage(err) || t('regex.importError'), 'error');
    } finally {
      setImporting(false);
    }
  };

  const handleExport = () => {
    const params = new URLSearchParams({ scope });
    if (scope !== 'global' && targetId) params.set('targetId', targetId);
    window.location.href = `/api/regex-scripts/export?${params.toString()}`;
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-text-primary">{title ?? t('regex.sectionTitle')}</h2>
          <p className="mt-1 text-xs leading-relaxed text-text-muted">{subtitle ?? t('regex.sectionHint')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={e => void handleImportFile(e)}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={importing}
            className="soft-button soft-button-secondary text-xs"
          >
            {importing ? t('preset.importing') : t('regex.importJson')}
          </button>
          <button
            type="button"
            onClick={handleExport}
            disabled={scripts.length === 0}
            className="soft-button soft-button-secondary text-xs disabled:opacity-40"
          >
            {t('regex.exportJson')}
          </button>
          <button
            type="button"
            onClick={openCreate}
            className="soft-button soft-button-primary text-xs"
          >
            {t('regex.addScript')}
          </button>
        </div>
      </div>

      {loading ? (
        <p className="py-6 text-center text-sm text-text-muted">{t('common.loading')}</p>
      ) : scripts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border-light bg-surface-2/40 px-4 py-6 text-center text-sm text-text-muted">
          {t('regex.empty')}
        </div>
      ) : (
        <ul className="space-y-2.5">
          {scripts.map((script, index) => (
            <li
              key={script.id}
              className={`flex flex-col gap-3 rounded-xl border px-4 py-3 sm:flex-row sm:items-start sm:justify-between ${
                script.enabled
                  ? 'border-border-light bg-surface'
                  : 'border-border-light bg-surface-2/70 opacity-75'
              }`}
            >
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-text-primary">{script.name}</span>
                  {script.placement.map(stage => {
                    const meta = PLACEMENT_OPTIONS.find(o => o.value === stage);
                    return (
                      <span
                        key={stage}
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${meta?.badgeClass ?? 'bg-surface-2 text-text-secondary'}`}
                      >
                        {meta ? t(meta.labelKey) : stage}
                      </span>
                    );
                  })}
                  {(script.min_depth !== null || script.max_depth !== null) && (
                    <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted">
                      {t('regex.depthLabel')}: {script.min_depth ?? 0}–{script.max_depth ?? '∞'}
                    </span>
                  )}
                </div>
                <p className="truncate font-mono text-xs text-text-muted" title={`/${script.find_regex}/${script.regex_flags}`}>
                  /{script.find_regex}/{script.regex_flags}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 self-end sm:self-auto">
                <button
                  type="button"
                  onClick={() => void handleMove(index, -1)}
                  disabled={index === 0 || busyId !== null}
                  aria-label={t('regex.moveUp')}
                  title={t('regex.moveUp')}
                  className="soft-button soft-button-secondary h-9 min-h-9 w-9 p-0 text-xs disabled:opacity-35"
                >
                  ↑
                </button>
                <button
                  type="button"
                  onClick={() => void handleMove(index, 1)}
                  disabled={index === scripts.length - 1 || busyId !== null}
                  aria-label={t('regex.moveDown')}
                  title={t('regex.moveDown')}
                  className="soft-button soft-button-secondary h-9 min-h-9 w-9 p-0 text-xs disabled:opacity-35"
                >
                  ↓
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleEnabled(script)}
                  disabled={busyId !== null}
                  aria-pressed={script.enabled}
                  aria-label={script.enabled ? t('preset.enabled') : t('preset.disabled')}
                  title={script.enabled ? t('preset.enabled') : t('preset.disabled')}
                  className={`soft-button h-9 min-h-9 w-9 p-0 ${
                    script.enabled
                      ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-300'
                      : 'bg-surface-2 text-text-secondary hover:bg-surface-3'
                  }`}
                >
                  <CheckIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => openEdit(script)}
                  disabled={busyId !== null}
                  aria-label={t('preset.edit')}
                  title={t('preset.edit')}
                  className="soft-button soft-button-secondary h-9 min-h-9 w-9 p-0"
                >
                  <PencilIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setDeleteTarget(script)}
                  disabled={busyId !== null}
                  aria-label={t('preset.delete')}
                  title={t('preset.delete')}
                  className="soft-button soft-button-secondary h-9 min-h-9 w-9 p-0 text-red-600 hover:bg-red-50 dark:text-red-400"
                >
                  <TrashIcon className="h-4 w-4" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {editingScript !== null && (
        <Modal
          open
          onClose={() => { if (!saving) setEditingScript(null); }}
          title={editingScript === 'new' ? t('regex.createTitle') : t('regex.editTitle')}
          maxWidth="max-w-3xl"
        >
          <div className="max-h-[78vh] space-y-4 overflow-y-auto pr-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-text-muted">{t('regex.editorHint')}</p>
              <button
                type="button"
                onClick={applyCollapsibleTemplate}
                className="soft-button soft-button-secondary px-2.5 py-1 text-xs"
              >
                {t('regex.insertCollapsibleTemplate')}
              </button>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="regex-script-name" className="mb-1 block text-xs font-medium text-text-secondary">
                  {t('regex.nameLabel')}
                </label>
                <input
                  id="regex-script-name"
                  type="text"
                  value={draft.name}
                  onChange={e => setDraft(prev => ({ ...prev, name: e.target.value }))}
                  placeholder={t('regex.namePlaceholder')}
                  className="input-rich text-sm"
                />
              </div>
              <div className="flex items-end gap-4">
                <label className="flex cursor-pointer items-center gap-2 text-sm text-text-secondary">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={e => setDraft(prev => ({ ...prev, enabled: e.target.checked }))}
                  />
                  {t('preset.enabled')}
                </label>
              </div>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label htmlFor="regex-script-pattern" className="text-xs font-medium text-text-secondary">
                  {t('regex.findLabel')}
                </label>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-text-muted">{t('regex.flagsLabel')}:</span>
                  {FLAG_OPTIONS.map(flag => (
                    <label key={flag} className="inline-flex cursor-pointer items-center gap-1 font-mono text-text-secondary">
                      <input
                        type="checkbox"
                        checked={draft.regex_flags.includes(flag)}
                        onChange={() => toggleFlag(flag)}
                      />
                      {flag}
                    </label>
                  ))}
                </div>
              </div>
              <input
                id="regex-script-pattern"
                type="text"
                value={draft.find_regex}
                onChange={e => handlePatternChange(e.target.value)}
                placeholder="<think>([\s\S]*?)<\/think>"
                className="input-rich font-mono text-sm"
              />
              {validation && !validation.valid && (
                <p role="alert" className="mt-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                  {validation.error}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="regex-script-replace" className="mb-1 block text-xs font-medium text-text-secondary">
                {t('regex.replaceLabel')}
              </label>
              <textarea
                id="regex-script-replace"
                rows={3}
                value={draft.replace_string}
                onChange={e => setDraft(prev => ({ ...prev, replace_string: e.target.value }))}
                placeholder="<details><summary>Reasoning</summary>&#10;$1&#10;</details>"
                className="textarea-rich font-mono text-sm"
              />
              <p className="mt-1 text-[11px] text-text-muted">{t('regex.replaceHint')}</p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <span className="mb-1.5 block text-xs font-medium text-text-secondary">
                  {t('regex.placementLabel')}
                </span>
                <div className="grid grid-cols-2 gap-2">
                  {PLACEMENT_OPTIONS.map(option => (
                    <label
                      key={option.value}
                      className="flex cursor-pointer items-center gap-2 rounded-lg border border-border-light bg-surface-2/40 px-2.5 py-2 text-xs text-text-secondary"
                    >
                      <input
                        type="checkbox"
                        checked={draft.placement.includes(option.value)}
                        onChange={() => togglePlacement(option.value)}
                      />
                      {t(option.labelKey)}
                    </label>
                  ))}
                </div>
                {draft.placement.length === 0 && (
                  <p className="mt-1 text-xs text-red-600">{t('regex.placementRequired')}</p>
                )}
              </div>

              <div className="space-y-2">
                <span className="block text-xs font-medium text-text-secondary">{t('regex.depthBoundsLabel')}</span>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="regex-min-depth" className="mb-1 block text-[11px] text-text-muted">
                      {t('regex.minDepth')}
                    </label>
                    <input
                      id="regex-min-depth"
                      type="number"
                      min={0}
                      value={draft.min_depth}
                      onChange={e => setDraft(prev => ({ ...prev, min_depth: e.target.value }))}
                      placeholder="0"
                      className="input-rich text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="regex-max-depth" className="mb-1 block text-[11px] text-text-muted">
                      {t('regex.maxDepth')}
                    </label>
                    <input
                      id="regex-max-depth"
                      type="number"
                      min={0}
                      value={draft.max_depth}
                      onChange={e => setDraft(prev => ({ ...prev, max_depth: e.target.value }))}
                      placeholder="∞"
                      className="input-rich text-sm"
                    />
                  </div>
                </div>
                {depthError && <p className="text-xs text-red-600">{depthError}</p>}
              </div>
            </div>

            <div>
              <label htmlFor="regex-trim-strings" className="mb-1 block text-xs font-medium text-text-secondary">
                {t('regex.trimStringsLabel')}
              </label>
              <textarea
                id="regex-trim-strings"
                rows={2}
                value={draft.trim_strings_text}
                onChange={e => setDraft(prev => ({ ...prev, trim_strings_text: e.target.value }))}
                placeholder={t('regex.trimStringsPlaceholder')}
                className="textarea-rich font-mono text-xs"
              />
            </div>

            {/* ── Live Tester ── */}
            <div className="rounded-2xl border border-border-light bg-surface-2/40 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-text-primary">{t('regex.liveTesterTitle')}</h3>
                {liveTestResult && liveTestResult.valid && (
                  <span className="text-xs text-text-muted">
                    {formatTemplate(t('regex.matchCount'), {
                      count: String(liveTestResult.matches.length),
                      ms: liveTestResult.durationMs.toFixed(1),
                    })}
                  </span>
                )}
              </div>

              <div>
                <label htmlFor="regex-sample-input" className="mb-1 block text-xs font-medium text-text-secondary">
                  {t('regex.sampleInput')}
                </label>
                <textarea
                  id="regex-sample-input"
                  rows={3}
                  value={sampleText}
                  onChange={e => setSampleText(e.target.value)}
                  className="textarea-rich font-mono text-xs"
                />
              </div>

              {highlightedSample && (
                <div>
                  <span className="mb-1 block text-xs font-medium text-text-secondary">
                    {t('regex.matchedHighlights')}
                  </span>
                  <div className="rounded-xl border border-border-light bg-surface px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words text-text-primary">
                    {highlightedSample.map((seg, i) => (
                      seg.isMatch ? (
                        <mark key={i} className="rounded bg-amber-200/80 px-0.5 text-amber-950 dark:bg-amber-500/40 dark:text-amber-100">
                          {seg.text}
                        </mark>
                      ) : (
                        <span key={i}>{seg.text}</span>
                      )
                    ))}
                  </div>
                </div>
              )}

              <div>
                <span className="mb-1 block text-xs font-medium text-text-secondary">
                  {t('regex.transformedOutput')}
                </span>
                <div className="rounded-xl border border-border-light bg-surface px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words text-text-primary">
                  {liveTestResult ? liveTestResult.output : sampleText}
                </div>
              </div>

              {liveTestResult?.valid && draft.placement.includes('display_only') && (
                <div>
                  <span className="mb-1 block text-xs font-medium text-text-secondary">
                    {t('regex.renderedPreview')}
                  </span>
                  <div className="rounded-xl border border-border-light bg-surface px-3 py-2 text-sm text-text-primary">
                    <Suspense fallback={<div className="whitespace-pre-wrap break-words text-sm">{liveTestResult.output}</div>}>
                      <LazyMessageMarkdown content={liveTestResult.output} />
                    </Suspense>
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingScript(null)}
                disabled={saving}
                className="soft-button soft-button-secondary px-4 py-2 text-sm"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={!canSave}
                className="soft-button soft-button-primary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-40"
              >
                {saving ? t('editor.saving') : t('preset.save')}
              </button>
            </div>
          </div>
        </Modal>
      )}

      <ConfirmModal
        open={deleteTarget !== null}
        title={t('regex.deleteTitle')}
        message={deleteTarget ? formatTemplate(t('regex.confirmDelete'), { name: deleteTarget.name }) : ''}
        confirmLabel={t('preset.delete')}
        danger
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}

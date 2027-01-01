'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import Link from 'next/link';
import { useTranslation } from '@/lib/i18n-context';
import { useDocumentTitle } from '@/lib/use-document-title';
import { formatTemplate } from '@/lib/i18n';
import { invalidatePromptPresetsCache } from '@/lib/client-fetch-cache';
import { useToast } from '@/components/ui/Toast';
import { ArrowLeftIcon, SparkIcon, TrashIcon } from '@/components/ui/icons';
import ContentState from '@/components/ui/ContentState';
import PresetCompatibilityReport from '@/components/ui/PresetCompatibilityReport';
import type { PresetImportReport } from '@/types';

interface PresetSummary {
  id: string;
  name: string;
  description: string;
  entry_count: number;
  enabled_count: number;
  is_built_in: boolean;
}

export default function PromptPresetsPage() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  useDocumentTitle('title.promptPresets');

  const [presets, setPresets] = useState<PresetSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<PresetImportReport | null>(null);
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
      const presetsRes = await fetch('/api/prompt-presets', { signal: controller.signal });
      if (!presetsRes.ok) throw new Error(`/api/prompt-presets: HTTP ${presetsRes.status}`);
      const presetsData = await presetsRes.json();
      if (loadSequenceRef.current !== sequence || controller.signal.aborted) return;
      setPresets(Array.isArray(presetsData.presets) ? presetsData.presets : []);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
      if (loadSequenceRef.current !== sequence) return;
      const message = err instanceof Error ? err.message : String(err);
      setLoadError(message);
      showToastRef.current(`${translateRef.current('preset.loadError')}: ${message}`, 'error');
    } finally {
      if (loadSequenceRef.current === sequence && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    // 初次加载由 effect 触发；load 内部的状态写入均在请求生命周期中受 sequence/abort 守护。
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
      const res = await fetch('/api/prompt-presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      invalidatePromptPresetsCache();
      setNewName('');
      showToast(t('preset.createSuccess'), 'success');
      await load();
    } catch (err) {
      showToast(`${t('preset.createError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
    }
  };

  const handleDelete = async (preset: PresetSummary) => {
    if (pendingActionRef.current) return;
    if (!window.confirm(formatTemplate(t('preset.confirmDelete'), { name: preset.name }))) return;
    if (!beginAction(`delete:${preset.id}`)) return;
    try {
      const res = await fetch(`/api/prompt-presets/${preset.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      invalidatePromptPresetsCache();
      // 删掉的正是刚导入的预设时，报告里的「管理」会指向不存在的页面
      setImportReport(current => current?.preset_id === preset.id ? null : current);
      showToast(t('preset.deleteSuccess'), 'success');
      await load();
    } catch (err) {
      showToast(`${t('preset.deleteError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
    }
  };

  const handleImport = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !beginAction('import')) return;
    // 上一份报告属于上一次导入；本次失败时不能让它看起来像这次的结果
    setImportReport(null);
    try {
      const text = await file.text();
      const res = await fetch('/api/prompt-presets/import', {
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
      invalidatePromptPresetsCache();
      const report: PresetImportReport = data;
      setImportReport(report);
      showToast(
        formatTemplate(t('preset.importSuccess'), {
          total: report.total,
          enabled: report.enabled,
        }),
        report.enabled === 0 || report.warnings?.length ? 'info' : 'success',
      );
      await load();
    } catch (err) {
      showToast(`${t('preset.importError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
      e.target.value = '';
    }
  };

  return (
    <div className="app-shell min-h-dvh px-4 py-4">
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <header className="border-b border-border-light pb-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h1 className="section-title text-xl">{t('preset.pageTitle')}</h1>
              <p className="mt-1 text-sm leading-relaxed text-text-secondary">{t('preset.pageSubtitle')}</p>
            </div>
            <Link href="/settings" className="soft-button soft-button-secondary shrink-0 px-3 py-2">
              <ArrowLeftIcon className="h-4 w-4" />
              {t('preset.backSettings')}
            </Link>
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="flex flex-col gap-4">
        <section className="surface-panel p-5">
          <h2 className="mb-3 text-base font-semibold text-text-primary">{t('preset.actions')}</h2>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <input
              className="input-rich flex-1"
              placeholder={t('preset.newNamePlaceholder')}
              aria-label={t('preset.newNamePlaceholder')}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <button
              onClick={handleCreate}
              className="soft-button soft-button-primary"
              disabled={!newName.trim() || pendingAction !== null}
            >
              {t('preset.create')}
            </button>
            <label className={`soft-button soft-button-secondary focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent ${pendingAction ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
              {pendingAction === 'import' ? t('preset.importing') : t('preset.importFromSt')}
              <input
                type="file"
                accept="application/json,.json"
                onChange={handleImport}
                disabled={pendingAction !== null}
                className="sr-only"
              />
            </label>
          </div>
        </section>

        {importReport && (
          <PresetCompatibilityReport
            total={importReport.total}
            enabled={importReport.enabled}
            warnings={importReport.warnings}
            importedPreset={{ id: importReport.preset_id, name: importReport.preset_name }}
            t={t}
          />
        )}

        <section className="surface-panel p-5" aria-busy={loading}>
          <h2 className="mb-3 text-base font-semibold text-text-primary">{t('preset.list')}</h2>
          {loadError && (
            <p role="alert" className="mb-3 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">
              {t('preset.loadError')}: {loadError}
            </p>
          )}
          {loadError ? null : loading ? (
            <ContentState mode="loading" title={t('preset.loading')} />
          ) : presets.length === 0 ? (
            <ContentState mode="empty" title={t('preset.empty')} icon={<SparkIcon className="h-5 w-5" />} />
          ) : (
            <ul className="space-y-2">
              {presets.map(p => (
                <li
                  key={p.id}
                  className="flex flex-col gap-2 rounded-xl border border-border-light bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-text-primary">{p.name}</span>
                    </div>
                    <p className="mt-1 text-xs text-text-muted">
                      {formatTemplate(t('preset.entryCount'), { total: p.entry_count, enabled: p.enabled_count })}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 self-end sm:self-auto">
                    <Link href={`/settings/prompt-presets/${p.id}`} className="soft-button soft-button-primary text-xs">
                      {t('preset.manage')}
                    </Link>
                    <button
                      onClick={() => handleDelete(p)}
                      className="soft-button soft-button-danger text-xs"
                      title={t('preset.delete')}
                      aria-label={t('preset.delete')}
                      disabled={pendingAction !== null}
                    >
                      <TrashIcon className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
        </main>
      </div>
    </div>
  );
}

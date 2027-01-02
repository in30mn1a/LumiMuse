'use client';

import { useRef, useState } from 'react';
import type { Settings } from '@/types';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { formatTemplate } from '@/lib/i18n';
import { writeRenderMarkdownCache } from '@/lib/message-markdown';
import {
  applySettingsAppearance,
  mergeSettingsWithMemoryEngine,
  type SettingsWithMemoryEngine,
  type useSettingsDraft,
} from '@/hooks/settings/useSettingsDraft';
import type { useSettingsProviders } from '@/hooks/settings/useSettingsProviders';

// 只回填保存期间未再次编辑的字段，包括嵌套密钥的脱敏/清空结果。
function reconcileSavedValues(current: unknown, snapshot: unknown, saved: unknown): unknown {
  if (JSON.stringify(current) === JSON.stringify(snapshot)) return saved;
  if (current && snapshot && saved && typeof current === 'object' && typeof snapshot === 'object' && typeof saved === 'object' && !Array.isArray(current)) {
    const currentRecord = current as Record<string, unknown>;
    const snapshotRecord = snapshot as Record<string, unknown>;
    const savedRecord = saved as Record<string, unknown>;
    return Object.fromEntries(Object.entries(currentRecord).map(([key, value]) => [key, reconcileSavedValues(value, snapshotRecord[key], savedRecord[key])]));
  }
  return current;
}

interface UseSettingsSaveOptions {
  draft: ReturnType<typeof useSettingsDraft>;
  providers: Pick<
    ReturnType<typeof useSettingsProviders>,
    | 'activeProviderId'
    | 'providersLoading'
    | 'providersError'
    | 'runProviderOperation'
    | 'isProviderOperationPending'
    | 'handleUpdateCurrentProvider'
  >;
  t: (key: string) => string;
  setLang: (lang: Settings['language']) => void;
  showToast: (message: string, type: 'success' | 'error' | 'info') => void;
}

/** 设置页的统一保存：写全局设置，再同步当前供应商；也负责放弃修改时的还原。 */
export function useSettingsSave({ draft, providers, t, setLang, showToast }: UseSettingsSaveOptions) {
  const {
    settings, settingsRef, savedSettings, settingsLoading, settingsError,
    setSettings, setSavedSettings, applyServerSettings,
  } = draft;
  const {
    activeProviderId, providersLoading, providersError,
    runProviderOperation, isProviderOperationPending, handleUpdateCurrentProvider,
  } = providers;
  const [saving, setSaving] = useState<'idle' | 'saving'>('idle');
  const savingRef = useRef(false);
  const [providerSyncPending, setProviderSyncPending] = useState(false);
  const partialSavedSettingsRef = useRef<SettingsWithMemoryEngine | null>(null);

  const handleSave = async () => {
    if (savingRef.current || isProviderOperationPending() || settingsLoading || settingsError || providersLoading || providersError) return;
    savingRef.current = true;
    setSaving('saving');
    const snapshot = settings;
    try {
      const { saved, persisted } = await runProviderOperation(async () => {
        const response = await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          // 药盒只由聊天页维护：带上本页打开时的旧快照，会把别处刚存的药丸整份盖掉（值为 undefined 的键不会进 JSON）
          body: JSON.stringify({ ...snapshot, behavior_pills: undefined }),
        });
        const saved = await parseJsonResponse<Partial<SettingsWithMemoryEngine> & {
          memory_index_backfill?: { queued?: number; processing_started?: boolean; reason?: string | null };
        }>(response);
        const normalized = { ...saved };
        delete normalized.memory_index_backfill;
        const persisted = mergeSettingsWithMemoryEngine({ ...snapshot, ...normalized });
        partialSavedSettingsRef.current = persisted;
        if (activeProviderId) {
          try {
            await handleUpdateCurrentProvider(activeProviderId);
          } catch (error) {
            setProviderSyncPending(true);
            throw new Error(`${t('settings.providerSyncFailed')}: ${getErrorMessage(error)}`);
          }
        }
        return { saved, persisted };
      });
      setSavedSettings(persisted);
      partialSavedSettingsRef.current = null;
      setProviderSyncPending(false);
      const current = reconcileSavedValues(settingsRef.current, snapshot, persisted) as SettingsWithMemoryEngine;
      setSettings(current);
      setLang(persisted.language);
      applySettingsAppearance(current);
      writeRenderMarkdownCache(persisted.render_markdown);
      showToast(t('settings.saveSuccess'), 'success');
      const backfillReason = saved.memory_index_backfill?.reason ?? null;
      const backfillQueued = Number(saved.memory_index_backfill?.queued || 0);
      if (backfillQueued > 0) {
        showToast(
          formatTemplate(t('settings.memoryIndexAutoBackfillQueued'), {
            count: String(backfillQueued),
          }),
          'success',
        );
      }
      if (backfillReason === 'target_changed') {
        // 换模型/维度后旧 target 的 embedding 行仍在库内但检索不再使用；
        // 此时用户可能不在 memory tab、status 未拉取，只能主动 GET 一次判断。
        try {
          const index = await parseJsonResponse<{ other_target_ready?: number; embedding_rows?: number }>(
            await fetch('/api/memory-index'),
          );
          const otherTargetReady = index.other_target_ready ?? 0;
          if (otherTargetReady > 0) {
            showToast(
              formatTemplate(t('settings.memoryIndexOtherTargetHint'), {
                count: String(otherTargetReady),
                rows: String(index.embedding_rows ?? 0),
              }),
              'info',
            );
          }
        } catch {
          // 提示失败不阻塞保存主流程
        }
      }
    } catch (err) {
      showToast(`${t('settings.saveFailed')}: ${getErrorMessage(err)}`, 'error');
    } finally {
      savingRef.current = false;
      setSaving('idle');
    }
  };

  /** 放弃修改：回到服务端已有的版本（设置已写入、只差供应商同步时，以已写入的为准），返回还原后的设置。 */
  const restoreSavedSettings = (): SettingsWithMemoryEngine => {
    const baseline = partialSavedSettingsRef.current ?? savedSettings;
    applyServerSettings(baseline);
    partialSavedSettingsRef.current = null;
    setProviderSyncPending(false);
    applySettingsAppearance(baseline);
    return baseline;
  };

  return { saving: saving === 'saving', savingRef, providerSyncPending, handleSave, restoreSavedSettings };
}

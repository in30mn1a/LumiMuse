'use client';

import { useState } from 'react';
import Modal from '@/components/ui/Modal';
import { useTranslation } from '@/lib/i18n-context';
import type { ImportBackupOptions } from '@/lib/backup-client';

export type ImportBackupDialogMode = 'merge-character' | 'new-character' | 'global';

export function ImportBackupDialog({
  fileName,
  busy,
  mode = 'merge-character',
  onCancel,
  onConfirm,
}: {
  fileName: string;
  /** 导入请求进行中：锁住选项与按钮，防止重复提交把同一份数据导入两次 */
  busy: boolean;
  mode?: ImportBackupDialogMode;
  onCancel: () => void;
  onConfirm: (options: ImportBackupOptions) => void;
}) {
  const { t } = useTranslation();
  const [includeCharacter, setIncludeCharacter] = useState(true);
  const [includeMemories, setIncludeMemories] = useState(true);
  const [includeConversations, setIncludeConversations] = useState(true);
  const [includeProfiles, setIncludeProfiles] = useState(true);
  // embedding 默认关闭，与 ExportDialog 对称
  const [includeEmbeddings, setIncludeEmbeddings] = useState(false);
  const [includeSettings, setIncludeSettings] = useState(mode === 'global');

  const showSettingsOption = mode === 'global';
  const nothingSelected = !includeCharacter
    && !includeMemories
    && !includeConversations
    && !includeProfiles
    && (!showSettingsOption || !includeSettings);

  const title = mode === 'global'
    ? t('import.globalTitle')
    : mode === 'new-character'
      ? t('import.newCharacterTitle')
      : t('import.characterTitle');
  const hint = mode === 'global'
    ? t('import.globalHint')
    : mode === 'new-character'
      ? t('import.newCharacterHint')
      : t('import.characterHint');

  return (
    <Modal open onClose={() => { if (!busy) onCancel(); }} title={title} maxWidth="max-w-sm">
      <p className="mb-3 text-sm text-text-muted">{hint}</p>
      <p className="mb-3 rounded-2xl border border-amber-200/70 bg-amber-50/70 px-4 py-3 text-xs leading-relaxed text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200">
        {t('import.characterMemoryRisk')}
      </p>
      <p className="mb-5 truncate rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-xs text-text-muted">{fileName}</p>
      <fieldset disabled={busy} className="space-y-2 disabled:opacity-60">
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input type="checkbox" checked={includeCharacter} onChange={e => setIncludeCharacter(e.target.checked)} />
          {t('export.includeCharacters')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input
            type="checkbox"
            checked={includeMemories}
            onChange={e => {
              setIncludeMemories(e.target.checked);
              if (!e.target.checked) setIncludeEmbeddings(false);
            }}
          />
          {t('export.includeMemories')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input type="checkbox" checked={includeConversations} onChange={e => setIncludeConversations(e.target.checked)} />
          {t('export.includeConversations')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input type="checkbox" checked={includeProfiles} onChange={e => setIncludeProfiles(e.target.checked)} />
          {t('export.includeProfiles')}
        </label>
        <label className={`flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm ${includeMemories ? 'cursor-pointer text-text-secondary' : 'cursor-not-allowed opacity-50'}`}>
          <input
            type="checkbox"
            checked={includeMemories && includeEmbeddings}
            disabled={!includeMemories}
            onChange={e => setIncludeEmbeddings(e.target.checked)}
          />
          {t('export.includeEmbeddings')}
        </label>
        {showSettingsOption && (
          <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={includeSettings}
              onChange={e => setIncludeSettings(e.target.checked)}
            />
            {t('export.includeSettings')}
          </label>
        )}
      </fieldset>
      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onCancel} disabled={busy} className="soft-button soft-button-secondary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50">{t('common.cancel')}</button>
        <button
          onClick={() => onConfirm({
            includeCharacter,
            includeMemories,
            includeConversations,
            includeProfiles,
            includeEmbeddings,
            ...(showSettingsOption ? { includeSettings } : {}),
          })}
          disabled={nothingSelected || busy}
          aria-busy={busy}
          className="soft-button soft-button-primary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? t('import.applying') : t('import.apply')}
        </button>
      </div>
    </Modal>
  );
}

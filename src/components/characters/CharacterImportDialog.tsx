'use client';

import { useState } from 'react';
import Modal from '@/components/ui/Modal';
import {
  CharacterBackupScopeChecklist,
  DEFAULT_CHARACTER_BACKUP_PARTS,
  isBackupScopeEmpty,
} from '@/components/characters/CharacterBackupScopeChecklist';
import type { BackupParts } from '@/lib/character-portability/format';
import { useTranslation } from '@/lib/i18n-context';

export function CharacterImportDialog({
  fileName,
  busy,
  onCancel,
  onConfirm,
}: {
  fileName: string;
  /** 导入请求进行中：锁住选项与按钮，防止重复提交把同一份数据导入两次 */
  busy: boolean;
  onCancel: () => void;
  onConfirm: (options: BackupParts) => void;
}) {
  const { t } = useTranslation();
  const [parts, setParts] = useState<BackupParts>(DEFAULT_CHARACTER_BACKUP_PARTS);
  const { includeCharacter, includeMemories, includeConversations, includeProfiles, includeEmbeddings } = parts;
  const nothingSelected = isBackupScopeEmpty(parts);

  return (
    <Modal open onClose={() => { if (!busy) onCancel(); }} title={t('import.characterTitle')} maxWidth="max-w-sm">
      <p className="mb-3 text-sm text-text-muted">{t('import.characterHint')}</p>
      <p className="mb-3 rounded-2xl border border-amber-200/70 bg-amber-50/70 px-4 py-3 text-xs leading-relaxed text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200">
        {t('import.characterMemoryRisk')}
      </p>
      <p className="mb-5 truncate rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-xs text-text-muted">{fileName}</p>
      <CharacterBackupScopeChecklist value={parts} onChange={setParts} disabled={busy} />
      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onCancel} disabled={busy} className="soft-button soft-button-secondary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50">{t('common.cancel')}</button>
        <button
          onClick={() => onConfirm({ includeCharacter, includeMemories, includeConversations, includeProfiles, includeEmbeddings })}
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

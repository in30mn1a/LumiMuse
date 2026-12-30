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

export function CharacterExportDialog({
  characterId,
  onClose,
}: {
  characterId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [parts, setParts] = useState<BackupParts>(DEFAULT_CHARACTER_BACKUP_PARTS);

  const handleExport = () => {
    const params = new URLSearchParams({ type: 'character', id: characterId });
    if (!parts.includeCharacter) params.set('include_characters', '0');
    if (!parts.includeMemories) params.set('include_memories', '0');
    if (!parts.includeConversations) params.set('include_conversations', '0');
    if (!parts.includeProfiles) params.set('include_profiles', '0');
    if (parts.includeEmbeddings) params.set('include_embeddings', '1');
    const a = document.createElement('a');
    a.href = '/api/export?' + params.toString();
    a.download = '';
    a.click();
    onClose();
  };

  const nothingSelected = isBackupScopeEmpty(parts);

  return (
    <Modal open onClose={onClose} title={t('export.characterTitle')} maxWidth="max-w-sm">
      <p className="mb-4 text-sm text-text-muted">{t('export.characterHint')}</p>
      <CharacterBackupScopeChecklist value={parts} onChange={setParts} />
      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onClose} className="soft-button soft-button-secondary px-4 py-2 text-sm">{t('common.cancel')}</button>
        <button
          onClick={handleExport}
          disabled={nothingSelected}
          className="soft-button soft-button-primary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('export.download')}
        </button>
      </div>
    </Modal>
  );
}

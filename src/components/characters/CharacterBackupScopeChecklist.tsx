'use client';

import type { BackupParts } from '@/lib/character-portability/format';
import { useTranslation } from '@/lib/i18n-context';

export const DEFAULT_CHARACTER_BACKUP_PARTS: BackupParts = {
  includeCharacter: true,
  includeMemories: true,
  includeConversations: true,
  includeProfiles: true,
  includeEmbeddings: false,
};

export function isBackupScopeEmpty(parts: BackupParts): boolean {
  return !parts.includeCharacter && !parts.includeMemories && !parts.includeConversations && !parts.includeProfiles;
}

export function CharacterBackupScopeChecklist({
  value,
  onChange,
  disabled,
}: {
  value: BackupParts;
  onChange: (next: BackupParts) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();

  return (
    <fieldset disabled={disabled} className="space-y-2 disabled:opacity-60">
      <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
        <input
          type="checkbox"
          checked={value.includeCharacter}
          onChange={e => onChange({ ...value, includeCharacter: e.target.checked })}
        />
        {t('export.includeCharacters')}
      </label>
      <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
        <input
          type="checkbox"
          checked={value.includeMemories}
          onChange={e => onChange({
            ...value,
            includeMemories: e.target.checked,
            includeEmbeddings: e.target.checked ? value.includeEmbeddings : false,
          })}
        />
        {t('export.includeMemories')}
      </label>
      <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
        <input
          type="checkbox"
          checked={value.includeConversations}
          onChange={e => onChange({ ...value, includeConversations: e.target.checked })}
        />
        {t('export.includeConversations')}
      </label>
      <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
        <input
          type="checkbox"
          checked={value.includeProfiles}
          onChange={e => onChange({ ...value, includeProfiles: e.target.checked })}
        />
        {t('export.includeProfiles')}
      </label>
      <label className={`flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm ${value.includeMemories ? 'cursor-pointer text-text-secondary' : 'cursor-not-allowed opacity-50'}`}>
        <input
          type="checkbox"
          checked={value.includeMemories && value.includeEmbeddings}
          disabled={!value.includeMemories}
          onChange={e => onChange({ ...value, includeEmbeddings: e.target.checked })}
        />
        {t('export.includeEmbeddings')}
      </label>
    </fieldset>
  );
}

'use client';

import { useRef, useState, type ChangeEvent } from 'react';
import {
  BACKUP_FILE_ACCEPT,
  buildImportSearchParams,
  uploadBackupImport,
  type ImportBackupOptions,
} from '@/lib/backup-client';
import { ImportBackupDialog } from '@/components/characters/ImportBackupDialog';

export function BackupRestoreSection({
  t,
  onRestored,
}: {
  t: (key: string) => string;
  onRestored?: (info: { settingsImported: boolean }) => void;
}) {
  const [includeCharacter, setIncludeCharacter] = useState(true);
  const [includeMemories, setIncludeMemories] = useState(true);
  const [includeConversations, setIncludeConversations] = useState(true);
  const [includeProfiles, setIncludeProfiles] = useState(true);
  const [includeEmbeddings, setIncludeEmbeddings] = useState(false);
  const [includeMedia, setIncludeMedia] = useState(true);
  const [includeSettings, setIncludeSettings] = useState(true);

  const [pendingRestore, setPendingRestore] = useState<{ fileName: string; file: File } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreMsg, setRestoreMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const restoringRef = useRef(false);

  const nothingSelectedForExport = !includeCharacter
    && !includeMemories
    && !includeConversations
    && !includeProfiles
    && !includeSettings;

  const handleExportAll = () => {
    const params = new URLSearchParams({ type: 'all' });
    if (!includeCharacter) params.set('include_characters', '0');
    if (!includeMemories) params.set('include_memories', '0');
    if (!includeConversations) params.set('include_conversations', '0');
    if (!includeProfiles) params.set('include_profiles', '0');
    if (includeMemories && includeEmbeddings) params.set('include_embeddings', '1');
    if (!includeMedia) params.set('include_media', '0');
    if (includeSettings) params.set('include_settings', '1');

    const a = document.createElement('a');
    a.href = '/api/export?' + params.toString();
    a.download = '';
    a.click();
  };

  const handleSelectRestoreFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setRestoreMsg(null);
    setPendingRestore({ fileName: file.name, file });
  };

  const handleConfirmRestore = async (options: ImportBackupOptions) => {
    if (!pendingRestore || restoringRef.current) return;
    restoringRef.current = true;
    setRestoring(true);
    try {
      const params = buildImportSearchParams(options);
      const { response, data } = await uploadBackupImport(pendingRestore.file, params);
      if (!response.ok || !data.ok) {
        throw new Error(data.error || t('settings.restoreFailed'));
      }

      const summaryParts: string[] = [];
      if (data.imported) summaryParts.push(`${data.imported} ${t('import.charactersUnit')}`);
      if (data.groupsImported) summaryParts.push(`${data.groupsImported} ${t('import.groupsUnit')}`);
      if (data.memoriesImported) summaryParts.push(`${data.memoriesImported} ${t('import.memoriesUnit')}`);
      if (data.conversationsImported) summaryParts.push(`${data.conversationsImported} ${t('import.conversationsUnit')}`);
      if (data.profilesImported) summaryParts.push(`${data.profilesImported} ${t('import.profilesUnit')}`);
      if (data.embeddingsImported) summaryParts.push(`${data.embeddingsImported} ${t('import.embeddingsUnit')}`);
      if (data.mediaImported) summaryParts.push(`${data.mediaImported} ${t('import.mediaUnit')}`);
      if (data.settingsImported) summaryParts.push(t('import.settingsRestoredUnit'));

      const summary = summaryParts.length > 0 ? summaryParts.join('，') : t('import.nothingImported');
      const warnings = data.warnings?.flatMap(w => w.message ? [w.message] : []) ?? [];
      setRestoreMsg({
        type: 'ok',
        text: `${t('import.successPrefix')}${summary}。${warnings.length ? ` ${warnings.join(' ')}` : ''}`,
      });
      onRestored?.({ settingsImported: Boolean(data.settingsImported) });
    } catch (err) {
      setRestoreMsg({
        type: 'err',
        text: err instanceof Error ? err.message : t('settings.restoreFailed'),
      });
    } finally {
      restoringRef.current = false;
      setRestoring(false);
      setPendingRestore(null);
    }
  };

  return (
    <section className="surface-panel p-5">
      {pendingRestore && (
        <ImportBackupDialog
          fileName={pendingRestore.fileName}
          busy={restoring}
          mode="global"
          onCancel={() => setPendingRestore(null)}
          onConfirm={handleConfirmRestore}
        />
      )}
      <div className="mb-4">
        <h2 className="section-title text-lg">{t('settings.backupRestore')}</h2>
        <p className="mt-1 text-xs text-text-muted">{t('settings.backupRestoreHint')}</p>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-2.5 text-sm text-text-secondary">
          <input type="checkbox" checked={includeCharacter} onChange={e => setIncludeCharacter(e.target.checked)} />
          {t('export.includeCharacters')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-2.5 text-sm text-text-secondary">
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
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-2.5 text-sm text-text-secondary">
          <input type="checkbox" checked={includeConversations} onChange={e => setIncludeConversations(e.target.checked)} />
          {t('export.includeConversations')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-2.5 text-sm text-text-secondary">
          <input type="checkbox" checked={includeProfiles} onChange={e => setIncludeProfiles(e.target.checked)} />
          {t('export.includeProfiles')}
        </label>
        <label className={`flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-2.5 text-sm ${includeMemories ? 'cursor-pointer text-text-secondary' : 'cursor-not-allowed opacity-50'}`}>
          <input
            type="checkbox"
            checked={includeMemories && includeEmbeddings}
            disabled={!includeMemories}
            onChange={e => setIncludeEmbeddings(e.target.checked)}
          />
          {t('export.includeEmbeddings')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-2.5 text-sm text-text-secondary">
          <input type="checkbox" checked={includeMedia} onChange={e => setIncludeMedia(e.target.checked)} />
          {t('export.includeMedia')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-2.5 text-sm text-text-secondary sm:col-span-2">
          <input type="checkbox" checked={includeSettings} onChange={e => setIncludeSettings(e.target.checked)} />
          <span>{t('export.includeSettings')}</span>
        </label>
      </div>

      <p className="mt-2.5 text-xs text-text-muted">{t('settings.backupSecretsNotice')}</p>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={handleExportAll}
          disabled={nothingSelectedForExport}
          className="soft-button soft-button-primary disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('settings.exportFullBackup')}
        </button>

        <input
          ref={restoreInputRef}
          type="file"
          accept={BACKUP_FILE_ACCEPT}
          onChange={handleSelectRestoreFile}
          className="hidden"
        />
        <button
          type="button"
          onClick={() => restoreInputRef.current?.click()}
          disabled={restoring}
          className="soft-button soft-button-secondary disabled:cursor-not-allowed disabled:opacity-50"
        >
          {restoring ? t('import.applying') : t('settings.restoreBackup')}
        </button>
      </div>

      {restoreMsg && (
        <div
          role={restoreMsg.type === 'err' ? 'alert' : 'status'}
          className={`mt-3 rounded-2xl px-4 py-3 text-sm ${
            restoreMsg.type === 'ok'
              ? 'bg-green-50 text-green-700 dark:bg-green-500/10 dark:text-green-300'
              : 'bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300'
          }`}
        >
          {restoreMsg.text}
        </div>
      )}
    </section>
  );
}

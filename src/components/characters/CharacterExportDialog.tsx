'use client';

import { useState } from 'react';
import Modal from '@/components/ui/Modal';
import { useTranslation } from '@/lib/i18n-context';
import { blobToBase64, convertAvatarToPngBlob } from '@/lib/avatar-to-png';

export type CharacterExportFormat = 'backup' | 'st_json' | 'st_png';

function isPngAvatarUrl(avatarUrl: string | null | undefined): boolean {
  if (!avatarUrl) return false;
  const clean = avatarUrl.split(/[?#]/)[0].toLowerCase();
  return clean.endsWith('.png');
}

export function CharacterExportDialog({
  characterId,
  avatarUrl,
  onClose,
}: {
  characterId: string;
  avatarUrl?: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [format, setFormat] = useState<CharacterExportFormat>('backup');
  const [includeCharacter, setIncludeCharacter] = useState(true);
  const [includeMemories, setIncludeMemories] = useState(true);
  const [includeConversations, setIncludeConversations] = useState(true);
  const [includeProfiles, setIncludeProfiles] = useState(true);
  const [includeEmbeddings, setIncludeEmbeddings] = useState(false);
  const [includeMedia, setIncludeMedia] = useState(true);

  const [busy, setBusy] = useState(false);
  const [exportError, setExportError] = useState('');

  const triggerDownload = (url: string, filename = '') => {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const downloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    try {
      triggerDownload(url, filename);
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }
  };

  const handleExport = async () => {
    if (busy) return;
    setExportError('');

    const params = new URLSearchParams({ type: 'character', id: characterId });
    if (format === 'backup') {
      if (!includeCharacter) params.set('include_characters', '0');
      if (!includeMemories) params.set('include_memories', '0');
      if (!includeConversations) params.set('include_conversations', '0');
      if (!includeProfiles) params.set('include_profiles', '0');
      if (includeEmbeddings) params.set('include_embeddings', '1');
      if (!includeMedia) params.set('include_media', '0');
    } else {
      params.set('format', format);
    }

    // PNG 角色卡且头像不是 PNG：先在浏览器端转成 PNG 再随导出请求提交，转换失败明确报错。
    if (format === 'st_png' && !isPngAvatarUrl(avatarUrl) && avatarUrl) {
      setBusy(true);
      try {
        const pngBlob = await convertAvatarToPngBlob(avatarUrl);
        const base64 = await blobToBase64(pngBlob);
        const response = await fetch(`/api/export?${params.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ avatar_png_base64: base64 }),
        });
        if (!response.ok) {
          const detail = await response.json().catch(() => null) as { error?: string } | null;
          throw new Error(detail?.error || `HTTP ${response.status}`);
        }
        const exportedBlob = await response.blob();
        downloadBlob(exportedBlob, `lumimuse-character-${characterId}.png`);
        onClose();
      } catch (error) {
        setExportError(`${t('export.pngConvertFailed')}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        setBusy(false);
      }
      return;
    }

    triggerDownload('/api/export?' + params.toString());
    onClose();
  };

  const isBackup = format === 'backup';
  const nothingSelected = isBackup && !includeCharacter && !includeMemories && !includeConversations && !includeProfiles;
  const showPngFallbackNotice = format === 'st_png' && Boolean(avatarUrl) && !isPngAvatarUrl(avatarUrl);
  const showDefaultCoverNotice = format === 'st_png' && !avatarUrl;

  return (
    <Modal open onClose={onClose} title={t('export.characterTitle')} maxWidth="max-w-sm">
      <div className="mb-4">
        <label htmlFor="character-export-format" className="mb-1.5 block text-xs font-medium text-text-secondary">
          {t('export.formatLabel')}
        </label>
        <select
          id="character-export-format"
          value={format}
          onChange={e => setFormat(e.target.value as CharacterExportFormat)}
          className="input-rich w-full text-sm"
        >
          <option value="backup">{t('export.formatBackup')}</option>
          <option value="st_json">{t('export.formatStJson')}</option>
          <option value="st_png">{t('export.formatStPng')}</option>
        </select>
      </div>

      {isBackup ? (
        <>
          <p className="mb-4 text-sm text-text-muted">{t('export.characterHint')}</p>
          <div className="space-y-2">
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
            <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
              <input type="checkbox" checked={includeMedia} onChange={e => setIncludeMedia(e.target.checked)} />
              {t('export.includeMedia')}
            </label>
          </div>
        </>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-text-muted">
            {format === 'st_png' ? t('export.stPngHint') : t('export.stJsonHint')}
          </p>
          {showPngFallbackNotice && (
            <p className="rounded-2xl border border-amber-200/70 bg-amber-50/70 px-4 py-3 text-xs leading-relaxed text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200">
              {t('export.stPngFallbackNotice')}
            </p>
          )}
          {showDefaultCoverNotice && (
            <p data-testid="st-png-default-cover-notice" className="rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-xs leading-relaxed text-text-muted">
              {t('export.stPngDefaultAvatarNotice')}
            </p>
          )}
        </div>
      )}

      {exportError && (
        <p role="alert" className="mt-4 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700 dark:border-red-400/20 dark:bg-red-500/10 dark:text-red-200">
          {exportError}
        </p>
      )}

      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onClose} className="soft-button soft-button-secondary px-4 py-2 text-sm">{t('common.cancel')}</button>
        <button
          onClick={() => void handleExport()}
          disabled={nothingSelected || busy}
          className="soft-button soft-button-primary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? t('common.loading') : (isBackup ? t('export.download') : t('export.downloadCard'))}
        </button>
      </div>
    </Modal>
  );
}

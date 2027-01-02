'use client';

import { useState } from 'react';
import InlineNotice from '@/components/ui/InlineNotice';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { forgetImageBlobs } from '@/lib/image-blob-cache';

interface OrphanFileInfo {
  total: number;
  orphanCount: number;
}

export function MaintenanceSection({ t }: { t: (key: string) => string }) {
  const [status, setStatus] = useState<'idle' | 'checking' | 'previewed' | 'cleaning' | 'done' | 'error'>('idle');
  const [previewCount, setPreviewCount] = useState(0);
  const [cleanedCount, setCleanedCount] = useState(0);
  const [orphanFiles, setOrphanFiles] = useState<Record<string, OrphanFileInfo> | null>(null);
  const [fileResults, setFileResults] = useState<Record<string, { deleted: number; errors: number }> | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handlePreview = async () => {
    setStatus('checking');
    setErrorMessage(null);
    try {
      const res = await fetch('/api/maintenance');
      const data = await parseJsonResponse<{ total: number; orphanFiles: Record<string, OrphanFileInfo> }>(res);
      setPreviewCount(data.total);
      setOrphanFiles(data.orphanFiles);
      setFileResults(null);
      setStatus('previewed');
    } catch (err) {
      setErrorMessage(`${t('settings.cleanupPreviewFailed')}: ${getErrorMessage(err)}`);
      setStatus('error');
    }
  };

  const handleCleanup = async () => {
    setStatus('cleaning');
    setErrorMessage(null);
    try {
      // 注意：proxy.ts 的 CSRF 校验要求写方法带 application/json 头
      const res = await fetch('/api/maintenance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await parseJsonResponse<{
        dbDeleted: number;
        fileResults: Record<string, { deleted: number; errors: number }>;
        deletedUrls?: string[];
      }>(res);
      try {
        await forgetImageBlobs(data.deletedUrls ?? []);
      } catch (error) {
        console.warn('[image-cache] 维护清理已成功，但本地图片缓存失效失败：', error);
      }
      setCleanedCount(data.dbDeleted);
      setFileResults(data.fileResults);
      setStatus('done');
    } catch (err) {
      setErrorMessage(`${t('settings.cleanupFailed')}: ${getErrorMessage(err)}`);
      setStatus('error');
    }
  };

  const fileOrphanCount = (orphanFiles?.avatars?.orphanCount || 0) + (orphanFiles?.attachments?.orphanCount || 0) + (orphanFiles?.generated?.orphanCount || 0);
  const totalOrphans = previewCount + fileOrphanCount;
  const fileCleanedCount = (fileResults?.avatars?.deleted || 0) + (fileResults?.attachments?.deleted || 0) + (fileResults?.generated?.deleted || 0);
  const totalCleaned = cleanedCount + fileCleanedCount;

  const getMessage = () => {
    if (status === 'checking') return t('settings.cleanupRunning');
    if (status === 'cleaning') return t('settings.cleanupRunning');
    if (status === 'error') return errorMessage;
    if (status === 'done') {
      if (totalCleaned === 0) return t('settings.cleanupClean');
      return t('settings.cleanupResult').replace('{count}', String(totalCleaned));
    }
    if (status === 'previewed') {
      if (totalOrphans === 0) return t('settings.cleanupClean');
      return t('settings.cleanupPreview').replace('{count}', String(totalOrphans));
    }
    return null;
  };

  const msg = getMessage();

  return (
    <section className="surface-panel p-5">
      <div className="mb-4">
        <h2 className="section-title text-lg">{t('settings.maintenance')}</h2>
        <p className="mt-1 text-xs text-text-muted">{t('settings.maintenanceHint')}</p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={handlePreview}
          disabled={status === 'checking' || status === 'cleaning'}
          className="soft-button soft-button-secondary disabled:cursor-not-allowed disabled:opacity-50"
        >
          {status === 'checking' ? t('settings.cleanupRunning') : t('settings.cleanupDryRun')}
        </button>

        {status === 'previewed' && totalOrphans > 0 && (
          <button
            onClick={handleCleanup}
            className="soft-button soft-button-danger"
          >
            {t('settings.cleanupConfirm')}
          </button>
        )}

        <InlineNotice
          tone={
            status === 'error' ? 'error'
              : status === 'done' && totalCleaned > 0 ? 'success'
              : status === 'previewed' && totalOrphans > 0 ? 'warning'
              : 'status'
          }
          as="span"
          className={`text-sm ${
            status === 'error' ? 'text-red-600'
            : status === 'done' && totalCleaned > 0 ? 'text-green-600'
            : status === 'previewed' && totalOrphans > 0 ? 'text-amber-600'
            : 'text-text-muted'
          }`}
        >
          {msg || null}
        </InlineNotice>
      </div>

      <InlineNotice tone="status" as="div" className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
        {status === 'previewed' && orphanFiles && fileOrphanCount > 0 ? (
          <span>{t('settings.cleanupFilePreview').replace('{a}', `${orphanFiles.avatars.orphanCount}/${orphanFiles.avatars.total}`).replace('{at}', `${orphanFiles.attachments.orphanCount}/${orphanFiles.attachments.total}`).replace('{g}', `${orphanFiles.generated.orphanCount}/${orphanFiles.generated.total}`)}</span>
        ) : null}
      </InlineNotice>

      <InlineNotice tone="success" as="div" className="mt-3 text-xs text-green-600">
        {status === 'done' && fileResults && fileCleanedCount > 0
          ? t('settings.cleanupFileResult').replace('{a}', String(fileResults.avatars?.deleted ?? 0)).replace('{at}', String(fileResults.attachments?.deleted ?? 0)).replace('{g}', String(fileResults.generated?.deleted ?? 0))
          : null}
      </InlineNotice>
    </section>
  );
}

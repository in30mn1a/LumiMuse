'use client';

import { useState } from 'react';
import type { NaiAccountSummary } from '@/types';
import { API_KEY_MASK } from '@/lib/constants';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import InlineNotice from '@/components/ui/InlineNotice';

const TIER_NAMES = ['Paper', 'Tablet', 'Scroll', 'Opus'];

function formatDuration(seconds: number, t: (key: string) => string): string {
  const totalMinutes = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0
    ? t('settings.naiAccountDurationHm').replace('{h}', String(hours)).replace('{m}', String(minutes))
    : t('settings.naiAccountDurationM').replace('{m}', String(minutes));
}

/**
 * 官方 NAI 账户的订阅档位、Anlas 余额与 Opus 免费额度。
 * 只在点按钮时查询；父组件以 Key 为 React key 挂载本组件，换 Key 后旧结果随之清掉，
 * 不会把上一个账户的余额显示在新 Key 下面。
 */
export function NaiAccountBalance({ apiKey, t }: { apiKey: string; t: (key: string) => string }) {
  const [account, setAccount] = useState<NaiAccountSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const query = async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/image-gen/nai-account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // 掩码代表「用已保存的 Key」，不发给服务端
        body: JSON.stringify(apiKey && apiKey !== API_KEY_MASK ? { api_key: apiKey } : {}),
      });
      const data = await parseJsonResponse<{ account: NaiAccountSummary }>(response);
      setAccount(data.account);
    } catch (err) {
      // 刷新失败时不留旧数字，免得被当成最新余额
      setAccount(null);
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const tierName = account ? TIER_NAMES[account.tier] ?? `Tier ${account.tier}` : '';
  const usage = account?.opus_usage;

  return (
    <div className="rounded-xl border border-border-light bg-surface/60 px-3 py-2.5 text-xs">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium text-text-secondary">{t('settings.naiAccountTitle')}</span>
        <button
          type="button"
          onClick={() => void query()}
          disabled={loading || !apiKey.trim()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent-dark transition hover:bg-accent/20 disabled:opacity-40"
        >
          {loading && <span className="spinner-sm" aria-hidden="true" />}
          {t(account ? 'settings.naiAccountRefresh' : 'settings.naiAccountQuery')}
        </button>
      </div>

      {account ? (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-text-secondary">
          <dt className="text-text-muted">{t('settings.naiAccountTier')}</dt>
          <dd>
            {tierName}
            {' · '}
            {account.active
              ? (account.expires_at ? t('settings.naiAccountExpires').replace('{date}', account.expires_at) : t('settings.naiAccountActive'))
              : t('settings.naiAccountInactive')}
          </dd>

          <dt className="text-text-muted">{t('settings.naiAccountAnlas')}</dt>
          <dd>
            {account.anlas ? (
              <>
                <span className="font-medium text-text-primary">
                  {(account.anlas.subscription + account.anlas.purchased).toLocaleString()}
                </span>
                <span className="text-text-muted">
                  {t('settings.naiAccountAnlasBreakdown')
                    .replace('{subscription}', account.anlas.subscription.toLocaleString())
                    .replace('{purchased}', account.anlas.purchased.toLocaleString())}
                </span>
              </>
            ) : t('settings.naiAccountUnknown')}
          </dd>

          {usage && (
            <>
              <dt className="text-text-muted">{t('settings.naiAccountOpusUsage')}</dt>
              <dd>
                <span className="font-medium text-text-primary">
                  {Math.round(usage.remaining_percent * 10) / 10}%
                </span>
                {usage.is_negative && <span className="text-status-danger">{' · '}{t('settings.naiAccountOpusNegative')}</span>}
                {usage.remaining_percent < 100 && usage.seconds_until_next_percent > 0 && (
                  <span className="text-text-muted">
                    {' · '}
                    {t('settings.naiAccountOpusRefill').replace('{duration}', formatDuration(usage.seconds_until_next_percent, t))}
                  </span>
                )}
              </dd>
            </>
          )}
        </dl>
      ) : !error && (
        <p className="mt-1.5 leading-relaxed text-text-muted">{t('settings.naiAccountHint')}</p>
      )}

      <InlineNotice tone="error" as="p" className="mt-1.5 text-status-danger">
        {error || null}
      </InlineNotice>
    </div>
  );
}

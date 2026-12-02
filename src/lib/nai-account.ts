import type { NaiAccountSummary } from '@/types';

/**
 * 官方账户订阅接口。image 域名的 /user/subscription 直接返回订阅对象，
 * 不像 /user/data 那样连带 keystore 和账户设置一起返回。
 */
export const NAI_OFFICIAL_SUBSCRIPTION_URL = 'https://image.novelai.net/user/subscription';

const OPUS_TIER = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function expiryDate(seconds: number | null): string | null {
  // 没有订阅时上游给 0
  if (!seconds) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

/** 解析 /user/subscription 响应；形状对不上（没有整数 tier）时返回 null。 */
export function parseNaiSubscription(data: unknown): NaiAccountSummary | null {
  if (!isRecord(data)) return null;
  const tier = data.tier;
  if (typeof tier !== 'number' || !Number.isInteger(tier) || tier < 0) return null;
  const active = data.active === true;

  const steps = isRecord(data.trainingStepsLeft) ? data.trainingStepsLeft : null;
  const subscription = nonNegativeNumber(steps?.fixedTrainingStepsLeft);
  const purchased = nonNegativeNumber(steps?.purchasedTrainingSteps);

  // 非 Opus 账户也会返回 usage（实测 Paper 账户 percent=100），只有 Opus 生效时才有意义
  const usage = isRecord(data.usage) ? data.usage : null;
  const percent = typeof usage?.percent === 'number' && Number.isFinite(usage.percent) ? usage.percent : null;
  const seconds = nonNegativeNumber(usage?.timeUntilNextPercent);
  const isNegative = usage?.isNegative === true;
  const opusUsage = active && tier >= OPUS_TIER && percent !== null && seconds !== null
    ? {
      remaining_percent: isNegative ? 0 : Math.min(100, Math.max(0, percent)),
      is_negative: isNegative,
      seconds_until_next_percent: seconds,
    }
    : null;

  return {
    tier,
    active,
    expires_at: expiryDate(nonNegativeNumber(data.expiresAt)),
    anlas: subscription !== null && purchased !== null ? { subscription, purchased } : null,
    opus_usage: opusUsage,
  };
}

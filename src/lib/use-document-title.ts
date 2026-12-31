'use client';

import { useEffect } from 'react';
import { useTranslation } from '@/lib/i18n-context';

const APP_TITLE = 'LumiMuse';
// Next.js 流式 metadata 可能在首屏 effect 之后写入 <title>，做有限次数的延迟复查兜底。
// 不使用 MutationObserver，避免 observer 监听自身写入造成自触发循环。
const TITLE_RECHECK_DELAYS_MS = [100, 350, 1000] as const;

// document.title 的 getter 会合并连续空白并去掉首尾空白；写入前做同样的规范化，
// 保证标题里含连续空格、换行或制表符时比较结果稳定。
function normalizeTitlePart(part: string): string {
  return part.replace(/\s+/g, ' ').trim();
}

export function formatDocumentTitle(routeTitle: string, entityName?: string | null): string {
  const normalizedEntity = normalizeTitlePart(entityName ?? '');
  const normalizedRoute = normalizeTitlePart(routeTitle);
  if (normalizedEntity && normalizedRoute) {
    return `${normalizedEntity} - ${normalizedRoute} - ${APP_TITLE}`;
  }
  if (normalizedEntity) {
    return `${normalizedEntity} - ${APP_TITLE}`;
  }
  if (normalizedRoute) {
    return `${normalizedRoute} - ${APP_TITLE}`;
  }
  return APP_TITLE;
}

export function useDocumentTitle(titleKey: string, entityName?: string | null): void {
  const { t, lang } = useTranslation();

  useEffect(() => {
    const nextTitle = formatDocumentTitle(t(titleKey), entityName);
    const applyTitle = () => {
      if (document.title !== nextTitle) {
        document.title = nextTitle;
      }
    };

    applyTitle();

    const timers = TITLE_RECHECK_DELAYS_MS.map(delay => window.setTimeout(applyTitle, delay));
    return () => {
      for (const timer of timers) {
        window.clearTimeout(timer);
      }
    };
  }, [t, lang, titleKey, entityName]);
}

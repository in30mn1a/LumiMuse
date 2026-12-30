'use client';

import { useEffect } from 'react';
import { useTranslation } from '@/lib/i18n-context';

const APP_TITLE = 'LumiMuse';

export function formatDocumentTitle(routeTitle: string, entityName?: string | null): string {
  const trimmedEntity = entityName?.trim();
  const trimmedRoute = routeTitle.trim();
  if (trimmedEntity && trimmedRoute) {
    return `${trimmedEntity} - ${trimmedRoute} - ${APP_TITLE}`;
  }
  if (trimmedEntity) {
    return `${trimmedEntity} - ${APP_TITLE}`;
  }
  if (trimmedRoute) {
    return `${trimmedRoute} - ${APP_TITLE}`;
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

    if (typeof MutationObserver === 'undefined' || !document.head) {
      return;
    }

    // Next.js 16 streaming metadata can insert or update <title> after initial client effects.
    const observer = new MutationObserver(applyTitle);
    observer.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    return () => {
      observer.disconnect();
    };
  }, [t, lang, titleKey, entityName]);
}

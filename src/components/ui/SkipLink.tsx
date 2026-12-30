'use client';

import { useTranslation } from '@/lib/i18n-context';

export default function SkipLink() {
  const { t } = useTranslation();

  const handleClick = () => {
    const target = document.getElementById('main-content');
    if (target instanceof HTMLElement) {
      target.focus();
    }
  };

  return (
    <a
      href="#main-content"
      onClick={handleClick}
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-xl focus:border focus:border-accent focus:bg-surface focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-text-primary focus:shadow-lg focus:outline-2 focus:outline-offset-2 focus:outline-accent"
    >
      {t('a11y.skipToMain')}
    </a>
  );
}

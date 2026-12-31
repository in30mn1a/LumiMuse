'use client';

import Link from 'next/link';
import { useTranslation } from '@/lib/i18n-context';
import { useDocumentTitle } from '@/lib/use-document-title';
import { ArrowLeftIcon } from '@/components/ui/icons';
import RegexScriptsManager from '@/components/regex/RegexScriptsManager';

export default function GlobalRegexScriptsPage() {
  const { t } = useTranslation();
  useDocumentTitle('regex.pageTitle');

  return (
    <div className="min-h-screen bg-bg">
      <header className="sticky top-0 z-10 border-b border-border-light bg-surface/90 backdrop-blur">
        <div className="mx-auto flex max-w-4xl items-center gap-3 px-4 py-3 sm:px-6">
          <Link
            href="/settings"
            className="flex min-h-10 min-w-10 items-center justify-center rounded-xl text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary"
            aria-label={t('common.back')}
          >
            <ArrowLeftIcon className="h-5 w-5" />
          </Link>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold text-text-primary">{t('regex.pageTitle')}</h1>
            <p className="text-xs text-text-muted">{t('regex.pageSubtitle')}</p>
          </div>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="mx-auto max-w-4xl px-4 py-6 sm:px-6">
        <section className="surface-panel p-5">
          <RegexScriptsManager
            scope="global"
            title={t('regex.pageTitle')}
            subtitle={t('regex.sectionHint')}
          />
        </section>
      </main>
    </div>
  );
}

'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { applyFontSize, applyFontStyle } from '@/lib/font-stacks';
import { useRouter } from 'next/navigation';
import { useTranslation } from '@/lib/i18n-context';
import { useDocumentTitle } from '@/lib/use-document-title';
import { useToast } from '@/components/ui/Toast';
import { ArrowLeftIcon } from '@/components/ui/icons';
import ErrorBoundary from '@/components/ui/ErrorBoundary';
import { useModelList } from '@/hooks/useModelList';
import { mergeSettingsWithMemoryEngine, useSettingsDraft } from '@/hooks/settings/useSettingsDraft';
import { useSettingsSave } from '@/hooks/settings/useSettingsSave';
import { useSettingsMemoryPanels } from '@/hooks/settings/useSettingsMemoryPanels';
import { MEMORY_PAGES, SETTINGS_TABS, useSettingsNavigation } from '@/hooks/settings/useSettingsNavigation';
import { MemoryIndexPanel } from '@/components/settings/memory/MemoryIndexPanel';
import { MemoryEngineSection } from '@/components/settings/memory/MemoryEngineSection';
import { MemoryProfilePanel } from '@/components/settings/memory/MemoryProfilePanel';
import { MemoryArchivePanel } from '@/components/settings/memory/MemoryArchivePanel';
import { SettingsNav } from '@/components/settings/SettingsNav';
import { GenerationSettingsSection } from '@/components/settings/GenerationSettingsSection';
import { MaintenanceSection } from '@/components/settings/MaintenanceSection';
import { ImageGenSettingsSection } from '@/components/settings/ImageGenSettingsSection';
import { WebSearchSettingsSection } from '@/components/settings/WebSearchSettingsSection';
import { DisplaySettingsSection } from '@/components/settings/DisplaySettingsSection';
import { ApiSettingsSection } from '@/components/settings/ApiSettingsSection';
import { ProviderSettingsSection } from '@/components/settings/ProviderSettingsSection';
import ConfirmModal from '@/components/ui/ConfirmModal';
import { useSettingsAuth } from '@/hooks/settings/useSettingsAuth';
import { useSettingsProviders } from '@/hooks/settings/useSettingsProviders';

function parseNumber(value: string): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export default function SettingsPage() {
  const router = useRouter();
  const { t, setLang } = useTranslation();
  useDocumentTitle('title.settings');
  const { showToast } = useToast();
  const { authEnabled, handleLogout } = useSettingsAuth({
    t,
    showToast,
    replaceRoute: router.replace,
  });
  const navigation = useSettingsNavigation();
  const { activeTab, memoryPage, mobileDetail, backToList } = navigation;

  const draft = useSettingsDraft({ t, showToast });
  const { settings, settingsLoading, settingsError, hasUnsavedChanges, update, updateMemoryEngine } = draft;

  const chatModels = useModelList();
  const embeddingModels = useModelList();
  const rerankerModels = useModelList();
  const { reset: resetChatModels } = chatModels;
  const resetProviderModels = useCallback(() => resetChatModels(), [resetChatModels]);
  const providerPanel = useSettingsProviders({
    settings,
    setSettings: draft.applyServerSettings,
    mergeSettings: mergeSettingsWithMemoryEngine,
    t,
    showToast,
    resetModels: resetProviderModels,
  });
  const {
    providers,
    activeProviderId,
    editingProvider,
    setEditingProvider,
    handleActivateProvider,
    handleDeleteProvider,
    handleSaveProvider,
    handleSaveCurrentAsProvider,
    providerBusy,
    providersLoading,
    providersError,
    loadProviders,
    isProviderOperationPending,
  } = providerPanel;
  const { saving, savingRef, providerSyncPending, handleSave, restoreSavedSettings } = useSettingsSave({
    draft,
    providers: providerPanel,
    t,
    setLang,
    showToast,
  });
  const {
    memoryManagementPanel,
    memoryIndexPanel,
    memoryProfilePanel,
    memoryArchivePanel,
    characterChangePending,
    requestCharacterChange,
    confirmCharacterChange,
    cancelCharacterChange,
  } = useSettingsMemoryPanels({ active: activeTab === 'memory', t, showToast });

  const [pendingSettingsAction, setPendingSettingsAction] = useState<{ message: string; run: () => void; discard?: boolean } | null>(null);
  const providerDraftDirty = Boolean(editingProvider && JSON.stringify(editingProvider) !== JSON.stringify(providers.find(provider => provider.id === editingProvider.id)));
  const hasUnsavedDrafts = hasUnsavedChanges || providerSyncPending || providerDraftDirty || memoryProfilePanel.isProfileDraftDirty;
  const settingsUnavailable = settingsLoading || Boolean(settingsError);
  const providersUnavailable = providersLoading || Boolean(providersError);

  const discardDrafts = () => {
    const restored = restoreSavedSettings();
    // 地址或密钥被还原时，用临时凭证取到的模型列表也不再适用
    const draftEngine = settings.memory_engine;
    const restoredEngine = restored.memory_engine;
    if (restored.api_base !== settings.api_base || restored.api_key !== settings.api_key) chatModels.reset();
    if (restoredEngine.embedding_api_base !== draftEngine.embedding_api_base || restoredEngine.embedding_api_key !== draftEngine.embedding_api_key) embeddingModels.reset();
    if (restoredEngine.reranker_api_base !== draftEngine.reranker_api_base || restoredEngine.reranker_api_key !== draftEngine.reranker_api_key) rerankerModels.reset();
    setEditingProvider(null);
    memoryProfilePanel.cancelEditingProfile?.();
  };
  const guardDrafts = (run: () => void, message = t('settings.leaveUnsavedConfirm'), options: { ignoreProviderDraft?: boolean; discardBeforeRun?: boolean } = {}) => {
    if (savingRef.current || isProviderOperationPending()) return;
    if (hasUnsavedChanges || providerSyncPending || memoryProfilePanel.isProfileDraftDirty || (!options.ignoreProviderDraft && providerDraftDirty)) setPendingSettingsAction({ message, run, discard: options.discardBeforeRun !== false });
    else run();
  };

  const fetchEmbeddingModels = () => {
    const { embedding_api_base: apiBase, embedding_api_key: apiKey } = settings.memory_engine;
    if (!apiBase) embeddingModels.reset(t('settings.memoryEmbeddingApiBaseRequired'));
    else void embeddingModels.load({ refresh: true, apiBase, apiKey, credentialSource: 'embedding' });
  };
  const fetchRerankerModels = () => {
    const { reranker_api_base: apiBase, reranker_api_key: apiKey } = settings.memory_engine;
    if (!apiBase) rerankerModels.reset(t('settings.memoryRerankerApiBaseRequired'));
    else void rerankerModels.load({ refresh: true, apiBase, apiKey, credentialSource: 'reranker' });
  };

  useEffect(() => {
    if (!hasUnsavedDrafts) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasUnsavedDrafts]);

  return (
    <div className="app-shell flex min-h-dvh flex-col">
      <header className="sticky top-0 z-20 border-b border-border-light bg-surface">
        <div className="mx-auto flex h-14 max-w-5xl items-center gap-1 px-1 sm:px-3">
          <button
            onClick={() => guardDrafts(() => router.push('/'))}
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-xl text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary sm:px-2.5"
          >
            <ArrowLeftIcon className="h-5 w-5 sm:h-4 sm:w-4" />
            <span className="sr-only text-sm sm:not-sr-only">{t('settings.back')}</span>
          </button>
          <h1 className="min-w-0 flex-1 truncate px-1 text-base font-semibold text-text-primary">{t('settings.title')}</h1>
          {authEnabled && (
            <button onClick={() => guardDrafts(() => void handleLogout())} className="soft-button soft-button-danger mr-2 text-sm">
              {t('auth.logout')}
            </button>
          )}
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="mx-auto flex w-full max-w-5xl flex-1 flex-col lg:flex-row lg:gap-8 lg:px-4 lg:py-6">
        <SettingsNav navigation={navigation} t={t} />

        <div className={`${mobileDetail ? 'block' : 'hidden'} min-w-0 flex-1 space-y-4 px-3 py-4 sm:px-4 lg:block lg:max-w-[45rem] lg:p-0`}>
            <div className="flex items-center gap-2 lg:hidden">
              <button type="button" onClick={backToList} aria-label={t('settings.backToList')} className="flex min-h-11 min-w-11 items-center justify-center rounded-xl text-text-secondary hover:bg-surface-2"><ArrowLeftIcon className="h-5 w-5" /></button>
              <h2 className="text-base font-semibold text-text-primary">{t(activeTab === 'memory' ? MEMORY_PAGES.find(panel => panel.key === memoryPage)!.label : SETTINGS_TABS.find(tab => tab.key === activeTab)!.label)}</h2>
            </div>
            {settingsLoading && <p role="status" className="flex items-center gap-2 text-sm text-text-secondary"><span className="spinner-sm" aria-hidden="true" />{t('common.loading')}</p>}
            {settingsError && <div role="alert" className="space-y-2 text-sm text-danger"><p>{t('settings.loadFailed')}: {settingsError}</p><button type="button" onClick={draft.retryLoadSettings} className="soft-button soft-button-secondary">{t('common.retry')}</button></div>}
            <fieldset disabled={settingsUnavailable} className="min-w-0 space-y-4">
            <div hidden={activeTab !== 'api'} className="space-y-4">
            {/* 切换导航只重置菜单；供应商编辑内容仍由上层 hook 保留。 */}
            <ProviderSettingsSection
              key={`${activeTab}-${mobileDetail}`}
              providers={providers}
              activeProviderId={activeProviderId}
              editingProvider={editingProvider}
              setEditingProvider={action => {
                if (typeof action !== 'function' && action && providerDraftDirty) {
                  setPendingSettingsAction({ message: t('settings.discardConfirm'), run: () => setEditingProvider(action), discard: false });
                } else setEditingProvider(action);
              }}
              onActivateProvider={id => guardDrafts(() => void handleActivateProvider(id), t('settings.providerSwitchUnsavedConfirm'))}
              onDeleteProvider={handleDeleteProvider}
              onSaveProvider={() => guardDrafts(() => void handleSaveProvider(), t('settings.providerSwitchUnsavedConfirm'), { ignoreProviderDraft: true })}
              onSaveCurrentAsProvider={() => guardDrafts(() => void handleSaveCurrentAsProvider(), t('settings.providerSwitchUnsavedConfirm'))}
              busy={providerBusy || saving || settingsUnavailable || providersUnavailable}
              loading={providersLoading}
              error={providersError}
              onRetry={() => void loadProviders()}
              t={t}
            />
            <ApiSettingsSection
              settings={settings}
              activeProviderId={activeProviderId}
              modelList={chatModels.models}
              modelLoading={chatModels.loading}
              modelError={chatModels.error}
              update={update}
              onFetchModels={() => void chatModels.load({ refresh: true, apiBase: settings.api_base, apiKey: settings.api_key })}
              onClearModelList={() => chatModels.reset()}
              t={t}
            />
            <WebSearchSettingsSection settings={settings} update={update} t={t} />
            </div>

            <div hidden={activeTab !== 'generation'} className="space-y-4">
            <Link
              href="/settings/prompt-presets"
              onClick={event => {
                if (!hasUnsavedDrafts && !savingRef.current && !isProviderOperationPending()) return;
                event.preventDefault();
                guardDrafts(() => router.push('/settings/prompt-presets'));
              }}
              className="surface-panel flex items-center justify-between gap-4 px-5 py-4 transition-shadow hover:shadow-md"
            >
              <div>
                <h2 className="text-base font-semibold text-text-primary">{t('preset.pageTitle')}</h2>
                <p className="mt-1 text-sm text-text-muted">{t('preset.pageSubtitle')}</p>
              </div>
              <span className="soft-button soft-button-primary shrink-0 whitespace-nowrap">
                {t('preset.manage')}
              </span>
            </Link>
            <GenerationSettingsSection settings={settings} update={update} t={t} />
            </div>

            <div hidden={activeTab !== 'memory'} className="space-y-4">
            <MemoryEngineSection
              showEngineParameters={memoryPage === 'engine'}
              settings={settings}
              embeddingModelList={embeddingModels.models}
              embeddingModelLoading={embeddingModels.loading}
              embeddingModelError={embeddingModels.error}
              rerankerModelList={rerankerModels.models}
              rerankerModelLoading={rerankerModels.loading}
              rerankerModelError={rerankerModels.error}
              update={update}
              updateMemoryEngine={updateMemoryEngine}
              onFetchEmbeddingModels={fetchEmbeddingModels}
              onFetchRerankerModels={fetchRerankerModels}
              onClearEmbeddingModelList={() => embeddingModels.reset()}
              onClearRerankerModelList={() => rerankerModels.reset()}
              parseNumber={parseNumber}
              t={t}
            >
              <div hidden={memoryPage !== 'index'}>
              <MemoryIndexPanel
                t={t}
                status={memoryIndexPanel.status}
                loading={memoryIndexPanel.loading}
                rebuilding={memoryIndexPanel.rebuilding}
                retrying={memoryIndexPanel.retrying}
                indexingUnindexed={memoryIndexPanel.indexingUnindexed}
                clearing={memoryIndexPanel.clearing}
                clearingOther={memoryIndexPanel.clearingOther}
                stopping={memoryIndexPanel.stopping}
                error={memoryIndexPanel.error}
                activeTasks={memoryIndexPanel.activeTasks}
                blockedReason={memoryIndexPanel.blockedReason}
                embeddingModel={settings.memory_engine.embedding_model}
                onRetryFailed={memoryIndexPanel.handleRetryFailedMemoryIndex}
                onRebuild={memoryIndexPanel.handleRebuildMemoryIndex}
                onIndexUnindexed={memoryIndexPanel.handleIndexUnindexedMemoryIndex}
                onClear={memoryIndexPanel.handleClearMemoryIndex}
                onClearOtherTargets={memoryIndexPanel.handleClearOtherTargetMemoryIndex}
                onStopCurrent={memoryIndexPanel.handleStopCurrentMemoryTask}
              />
              </div>

              <div hidden={memoryPage !== 'profile'}>
              <MemoryProfilePanel
                t={t}
                management={memoryManagementPanel}
                profile={memoryProfilePanel}
                onCharacterChange={requestCharacterChange}
              />
              </div>

              <div hidden={memoryPage !== 'archive'}>
              <MemoryArchivePanel
                t={t}
                archive={memoryArchivePanel}
                memoryManagementCharacterId={memoryManagementPanel.memoryManagementCharacterId}
              />
              </div>
            </MemoryEngineSection>
            </div>

            <div hidden={activeTab !== 'appearance'} className="space-y-4">
              <DisplaySettingsSection
                settings={settings}
                update={update}
                t={t}
                applyFontStyle={applyFontStyle}
                applyFontSize={applyFontSize}
              />
            </div>

            <div hidden={activeTab !== 'advanced'} className="space-y-4">
            <ErrorBoundary>
              <ImageGenSettingsSection settings={settings} update={update} t={t} />
            </ErrorBoundary>

            <MaintenanceSection t={t} />
            </div>
            </fieldset>
        </div>
      </main>

      <footer className={`${mobileDetail || hasUnsavedDrafts ? 'block' : 'hidden'} sticky bottom-0 z-20 border-t border-border-light bg-surface lg:block`}>
        <div className="mx-auto flex max-w-5xl items-center gap-3 px-4 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-2.5">
          <p className="flex min-w-0 flex-1 items-center gap-2 text-sm text-text-secondary" aria-live="polite">
            {hasUnsavedDrafts && <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
            <span className={`truncate ${hasUnsavedDrafts ? '' : 'text-text-muted'}`}>
              {hasUnsavedDrafts ? t('common.unsavedChanges') : t('common.noUnsavedChanges')}
            </span>
          </p>
          <button type="button" onClick={() => guardDrafts(discardDrafts, t('settings.discardConfirm'), { discardBeforeRun: false })} disabled={!hasUnsavedDrafts || saving || providerBusy} className="soft-button soft-button-secondary shrink-0 disabled:cursor-not-allowed disabled:opacity-50">{t('settings.discard')}</button>
          <button
            onClick={handleSave}
            disabled={saving || providerBusy || settingsUnavailable || providersUnavailable}
            className="soft-button soft-button-primary shrink-0 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {saving && <span className="spinner-sm" aria-hidden="true" />}
            {saving ? t('settings.saving') : t('settings.save')}
          </button>
        </div>
      </footer>

      <ConfirmModal
        open={pendingSettingsAction !== null}
        title={t('common.unsavedChanges')}
        message={pendingSettingsAction?.message || ''}
        danger
        confirmLabel={t('settings.discard')}
        onConfirm={() => {
          const action = pendingSettingsAction;
          setPendingSettingsAction(null);
          if (action?.discard !== false) discardDrafts();
          action?.run();
        }}
        onCancel={() => setPendingSettingsAction(null)}
      />

      <ConfirmModal
        open={characterChangePending}
        title={t('settings.memoryProfileTitle')}
        message={t('settings.memoryProfileDiscardConfirm')}
        danger
        confirmLabel={t('common.confirm')}
        onConfirm={confirmCharacterChange}
        onCancel={cancelCharacterChange}
      />
    </div>
  );
}

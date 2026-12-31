import type { ReactNode } from 'react';
import type { MemoryEngineSettings, Settings } from '@/types';
import NumberInput from '@/components/ui/NumberInput';
import InlineNotice from '@/components/ui/InlineNotice';

type SettingsWithMemoryEngine = Settings & {
  memory_engine: MemoryEngineSettings;
};

interface MemoryEngineSectionProps {
  settings: SettingsWithMemoryEngine;
  embeddingModelList: string[];
  embeddingModelLoading: boolean;
  embeddingModelError: string | null;
  rerankerModelList: string[];
  rerankerModelLoading: boolean;
  rerankerModelError: string | null;
  update: <K extends keyof SettingsWithMemoryEngine>(key: K, value: SettingsWithMemoryEngine[K]) => void;
  updateMemoryEngine: <K extends keyof MemoryEngineSettings>(key: K, value: MemoryEngineSettings[K]) => void;
  onFetchEmbeddingModels: () => void;
  onFetchRerankerModels: () => void;
  onClearEmbeddingModelList: () => void;
  onClearRerankerModelList: () => void;
  parseNumber: (value: string) => number;
  t: (key: string) => string;
  children: ReactNode;
  showEngineParameters?: boolean;
}

export function MemoryEngineSection({
  settings,
  embeddingModelList,
  embeddingModelLoading,
  embeddingModelError,
  rerankerModelList,
  rerankerModelLoading,
  rerankerModelError,
  update,
  updateMemoryEngine,
  onFetchEmbeddingModels,
  onFetchRerankerModels,
  onClearEmbeddingModelList,
  onClearRerankerModelList,
  parseNumber,
  t,
  children,
  showEngineParameters = true,
}: MemoryEngineSectionProps) {
  return (
    <section className="surface-panel p-5">
      <div hidden={!showEngineParameters} className="mb-4">
        <h2 className="section-title text-lg">{t('settings.memoryEngine')}</h2>
      </div>

      <div className="space-y-3">
        <div hidden={!showEngineParameters} className="space-y-3">
        <label className="flex items-start gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input
            id="settings-memory-index-enabled"
            type="checkbox"
            checked={settings.memory_engine.index_enabled}
            onChange={e => updateMemoryEngine('index_enabled', e.target.checked)}
            className="mt-1"
          />
          <span>
            <span className="block font-medium text-text-primary">{t('settings.memoryIndexEnabled')}</span>
            <span className="mt-1 block text-xs leading-relaxed text-text-muted">{t('settings.memoryIndexEnabledHint')}</span>
          </span>
        </label>

        <div className="space-y-4 rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
          <div>
            <label htmlFor="settings-memory-background-timeout" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryBackgroundTimeout')}</label>
            <NumberInput
              id="settings-memory-background-timeout"
              min="0"
              step="1"
              value={Math.round(settings.memory_background_timeout_ms / 60_000)}
              onValueChange={v => {
                const minutes = Math.max(0, Math.round(v || 0));
                update('memory_background_timeout_ms', minutes * 60_000);
              }}
              className="input-rich"
            />
            <p className="mt-1.5 text-xs leading-relaxed text-text-muted">{t('settings.memoryBackgroundTimeoutHint')}</p>
          </div>
          <div>
            <label htmlFor="settings-memory-package-token-budget" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryPackageTokenBudget')}</label>
            <input
              id="settings-memory-package-token-budget"
              type="number"
              min="1"
              step="500"
              value={settings.memory_engine.memory_package_token_budget || ''}
              onChange={e => updateMemoryEngine('memory_package_token_budget', parseNumber(e.target.value))}
              onBlur={e => {
                const parsed = Math.round(parseNumber(e.target.value) || 0);
                updateMemoryEngine('memory_package_token_budget', parsed > 0 ? parsed : 12000);
              }}
              className="input-rich"
            />
            <p className="mt-1.5 text-xs leading-relaxed text-text-muted">{t('settings.memoryPackageTokenBudgetHint')}</p>
          </div>
        </div>

        <div className="space-y-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
          <h3 className="text-sm font-medium text-text-primary">{t('settings.memoryEmbedding')}</h3>
          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <label htmlFor="settings-memory-embedding-api-base" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryEmbeddingApiBase')}</label>
              <input
                id="settings-memory-embedding-api-base"
                value={settings.memory_engine.embedding_api_base}
                onChange={e => { updateMemoryEngine('embedding_api_base', e.target.value); onClearEmbeddingModelList(); }}
                className="input-rich"
                placeholder={t('settings.apiBasePlaceholder')}
              />
            </div>
            <div>
              <label htmlFor="settings-memory-embedding-api-key" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryEmbeddingApiKey')}</label>
              <input
                id="settings-memory-embedding-api-key"
                type="password"
                value={settings.memory_engine.embedding_api_key}
                onChange={e => { updateMemoryEngine('embedding_api_key', e.target.value); onClearEmbeddingModelList(); }}
                className="input-rich"
              />
            </div>
            <div>
              <label htmlFor="settings-memory-embedding-model" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryEmbeddingModel')}</label>
              <div className="flex gap-2">
                {embeddingModelList.length > 0 ? (
                  <select
                    id="settings-memory-embedding-model"
                    value={settings.memory_engine.embedding_model}
                    onChange={e => updateMemoryEngine('embedding_model', e.target.value)}
                    className="select-rich flex-1"
                  >
                    <option value="">{t('settings.modelSelectPlaceholder')}</option>
                    {embeddingModelList.map(model => (
                      <option key={model} value={model}>{model}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="settings-memory-embedding-model"
                    value={settings.memory_engine.embedding_model}
                    onChange={e => updateMemoryEngine('embedding_model', e.target.value)}
                    className="input-rich flex-1"
                    placeholder={t('settings.modelPlaceholder')}
                  />
                )}
                <button
                  type="button"
                  onClick={onFetchEmbeddingModels}
                  disabled={embeddingModelLoading}
                  className="soft-button soft-button-secondary shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {embeddingModelLoading ? t('common.loading') : t('settings.fetchModels')}
                </button>
              </div>
              <InlineNotice tone="error" as="p" className="mt-1 text-xs text-status-danger">
                {embeddingModelError || null}
              </InlineNotice>
            </div>
            <div>
              <label htmlFor="settings-memory-embedding-dimension" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryEmbeddingDimension')}</label>
              <NumberInput
                id="settings-memory-embedding-dimension"
                min="0"
                value={settings.memory_engine.embedding_dimension || ''}
                onValueChange={v => updateMemoryEngine('embedding_dimension', v)}
                className="input-rich"
                placeholder="0"
              />
              <p className="mt-1 text-xs text-text-muted">{t('settings.memoryEmbeddingDimensionHint')}</p>
            </div>
          </div>
        </div>

        <div className="space-y-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
          <h3 className="text-sm font-medium text-text-primary">{t('settings.memoryReranker')}</h3>
          <p className="text-xs leading-relaxed text-text-muted">{t('settings.memoryRerankerHint')}</p>
          <label className="flex items-center gap-3 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={settings.memory_engine.reranker_enabled}
              onChange={e => updateMemoryEngine('reranker_enabled', e.target.checked)}
            />
            {t('settings.memoryRerankerEnabled')}
          </label>
          {settings.memory_engine.reranker_enabled && (
            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <label htmlFor="settings-memory-reranker-api-base" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryRerankerApiBase')}</label>
                <input
                  id="settings-memory-reranker-api-base"
                  value={settings.memory_engine.reranker_api_base}
                  onChange={e => { updateMemoryEngine('reranker_api_base', e.target.value); onClearRerankerModelList(); }}
                  className="input-rich"
                  placeholder={t('settings.apiBasePlaceholder')}
                />
              </div>
              <div>
                <label htmlFor="settings-memory-reranker-api-key" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryRerankerApiKey')}</label>
                <input
                  id="settings-memory-reranker-api-key"
                  type="password"
                  value={settings.memory_engine.reranker_api_key}
                  onChange={e => { updateMemoryEngine('reranker_api_key', e.target.value); onClearRerankerModelList(); }}
                  className="input-rich"
                />
              </div>
              <div className="md:col-span-2">
                <label htmlFor="settings-memory-reranker-model" className="mb-1.5 block text-sm font-medium text-text-secondary">{t('settings.memoryRerankerModel')}</label>
                <div className="flex gap-2">
                  {rerankerModelList.length > 0 ? (
                    <select
                      id="settings-memory-reranker-model"
                      value={settings.memory_engine.reranker_model}
                      onChange={e => updateMemoryEngine('reranker_model', e.target.value)}
                      className="select-rich flex-1"
                    >
                      <option value="">{t('settings.modelSelectPlaceholder')}</option>
                      {rerankerModelList.map(model => (
                        <option key={model} value={model}>{model}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="settings-memory-reranker-model"
                      value={settings.memory_engine.reranker_model}
                      onChange={e => updateMemoryEngine('reranker_model', e.target.value)}
                      className="input-rich flex-1"
                      placeholder={t('settings.modelPlaceholder')}
                    />
                  )}
                  <button
                    type="button"
                    onClick={onFetchRerankerModels}
                    disabled={rerankerModelLoading}
                    className="soft-button soft-button-secondary shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {rerankerModelLoading ? t('common.loading') : t('settings.fetchModels')}
                  </button>
                </div>
                <InlineNotice tone="error" as="p" className="mt-1 text-xs text-status-danger">
                  {rerankerModelError || null}
                </InlineNotice>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
          <h3 className="text-sm font-medium text-text-primary">{t('settings.memoryPrivacy')}</h3>
          <label className="flex items-center gap-3 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={settings.memory_engine.allow_memory_context_in_chat}
              onChange={e => updateMemoryEngine('allow_memory_context_in_chat', e.target.checked)}
            />
            {t('settings.memoryAllowChatContext')}
          </label>
          <label className="flex items-center gap-3 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={settings.memory_engine.allow_external_memory_payloads}
              onChange={e => updateMemoryEngine('allow_external_memory_payloads', e.target.checked)}
            />
            {t('settings.memoryAllowExternalPayloads')}
          </label>
        </div>
        </div>
        {children}

        <div hidden={!showEngineParameters} className="space-y-3">
        <div className="border-t border-border-light pt-3" />

        <label className="flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input
            type="checkbox"
            checked={settings.memory_trigger_interval_enabled}
            onChange={e => update('memory_trigger_interval_enabled', e.target.checked)}
          />
          {t('settings.triggerInterval')}
        </label>

        {settings.memory_trigger_interval_enabled && (
          <div className="rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
            <label htmlFor="settings-memory-extraction-interval" className="mb-2 block text-sm font-medium text-text-secondary">{t('settings.extractionInterval')}</label>
            <NumberInput
              id="settings-memory-extraction-interval"
              min="1"
              max="50"
              value={settings.memory_interval}
              onValueChange={v => update('memory_interval', v)}
              className="input-rich"
            />
          </div>
        )}

        <label className="flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input
            type="checkbox"
            checked={settings.memory_trigger_time_enabled}
            onChange={e => update('memory_trigger_time_enabled', e.target.checked)}
          />
          {t('settings.triggerTime')}
        </label>

        {settings.memory_trigger_time_enabled && (
          <div className="rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
            <label htmlFor="settings-memory-trigger-time" className="mb-2 block text-sm font-medium text-text-secondary">{t('settings.triggerTimeHours')}</label>
            <NumberInput
              id="settings-memory-trigger-time"
              min="1"
              max="72"
              value={settings.memory_trigger_time_hours}
              onValueChange={v => update('memory_trigger_time_hours', v)}
              className="input-rich"
            />
          </div>
        )}

        <label className="flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input
            type="checkbox"
            checked={settings.memory_trigger_keyword_enabled}
            onChange={e => update('memory_trigger_keyword_enabled', e.target.checked)}
          />
          {t('settings.triggerKeyword')}
        </label>

        {settings.memory_trigger_keyword_enabled && (
          <div className="rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
            <label htmlFor="settings-memory-trigger-keywords" className="mb-2 block text-sm font-medium text-text-secondary">{t('settings.triggerKeywords')}</label>
            <p className="mb-2 text-xs leading-relaxed text-text-muted">{t('settings.triggerKeywordsHint')}</p>
            <input
              id="settings-memory-trigger-keywords"
              type="text"
              value={settings.memory_trigger_keywords}
              onChange={e => update('memory_trigger_keywords', e.target.value)}
              placeholder={t('settings.triggerKeywordsPlaceholder')}
              className="input-rich"
            />
          </div>
        )}

        <label className="flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input
            type="checkbox"
            checked={settings.memory_inject}
            onChange={e => update('memory_inject', e.target.checked)}
          />
          {t('settings.memoryInject')}
        </label>

        <label className="flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input
            type="checkbox"
            checked={settings.limit_inject}
            onChange={e => update('limit_inject', e.target.checked)}
          />
          {t('settings.limitInject')}
        </label>

        {settings.limit_inject && (
          <div className="rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
            <label htmlFor="settings-memory-max-inject" className="mb-2 block text-sm font-medium text-text-secondary">{t('settings.maxMemoriesInject')}</label>
            <p className="mb-3 text-xs leading-relaxed text-text-muted">{t('settings.limitInjectHint')}</p>
            <NumberInput
              id="settings-memory-max-inject"
              min="5"
              max="100"
              value={settings.memory_max_inject}
              onValueChange={v => update('memory_max_inject', v)}
              className="input-rich"
            />
          </div>
        )}
        </div>
      </div>
    </section>
  );
}

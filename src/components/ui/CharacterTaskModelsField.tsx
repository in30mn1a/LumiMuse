'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { parseJsonResponse } from '@/lib/http';
import {
  planModelReasoningSwitch,
  rememberReasoningEffortForModel,
  resolveReasoningEffortForModel,
} from '@/lib/reasoning-effort';
import type { ReasoningEffort } from '@/types';

const EFFORTS: ReasoningEffort[] = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
/** 浏览器 fetch keepalive 上限通常为 64KB，预留开销仅在 60KB 以内启用。 */
const SAFE_KEEPALIVE_BYTES = 60 * 1024;

type TaskPromptKind = 'background' | 'image_prompt';
type PromptMaps = Record<TaskPromptKind, Record<string, string>>;
type PromptLoadStatus = 'loading' | 'ready' | 'error';
type PromptSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

interface TaskModelValue {
  background_provider_id: string;
  background_model: string;
  image_prompt_model: string;
  background_reasoning_by_model: Record<string, ReasoningEffort>;
  image_prompt_reasoning_by_model: Record<string, ReasoningEffort>;
}

interface ProviderOption {
  id: string;
  name: string;
  model: string;
}

interface Props {
  value: TaskModelValue;
  onChange: (next: TaskModelValue) => void;
  /** 外部数据变更（如导入角色备份）时递增，触发重新拉取全局系统提示词。 */
  refreshKey?: number;
}

export default function CharacterTaskModelsField({ value, onChange, refreshKey = 0 }: Props) {
  const { t } = useTranslation();
  const [models, setModels] = useState<string[]>([]);
  const [providers, setProviders] = useState<ProviderOption[]>([]);
  const [mainModel, setMainModel] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // 系统提示词按模型全局共享：这里只缓存两套全局映射，编辑即写全局。
  const [promptMaps, setPromptMaps] = useState<PromptMaps>({ background: {}, image_prompt: {} });
  const [promptsStatus, setPromptsStatus] = useState<PromptLoadStatus>('loading');
  const [promptsLoadError, setPromptsLoadError] = useState('');
  const [saveStatus, setSaveStatus] = useState<Record<TaskPromptKind, PromptSaveStatus>>({
    background: 'idle',
    image_prompt: 'idle',
  });
  const [saveError, setSaveError] = useState<Record<TaskPromptKind, string>>({
    background: '',
    image_prompt: '',
  });
  const providerId = value.background_provider_id.trim();

  // 去抖写入全局，避免每次按键都打一次请求；失焦/切模型/卸载时兜底 flush。
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const mountedRef = useRef(true);
  const putTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const putPending = useRef<{ kind: TaskPromptKind; model: string; prompt: string } | null>(null);
  const promptsRequestIdRef = useRef(0);
  const saveSeqRef = useRef<Record<TaskPromptKind, number>>({ background: 0, image_prompt: 0 });
  const saveChainRef = useRef<Record<TaskPromptKind, Promise<void>>>({
    background: Promise.resolve(),
    image_prompt: Promise.resolve(),
  });

  const executePutPrompt = useCallback(async (
    kind: TaskPromptKind,
    model: string,
    prompt: string,
    keepalive: boolean,
  ) => {
    const seq = ++saveSeqRef.current[kind];
    if (mountedRef.current) {
      setSaveStatus(prev => ({ ...prev, [kind]: 'saving' }));
      setSaveError(prev => (prev[kind] ? { ...prev, [kind]: '' } : prev));
    }

    const body = JSON.stringify({ kind, model, prompt });
    const canKeepalive = keepalive && new TextEncoder().encode(body).length <= SAFE_KEEPALIVE_BYTES;
    try {
      const res = await fetch('/api/task-model-prompts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
        ...(canKeepalive ? { keepalive: true } : {}),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error || tRef.current('editor.saveFailed'));
      }
      if (
        mountedRef.current
        && saveSeqRef.current[kind] === seq
        && putPending.current?.kind !== kind
      ) {
        setSaveStatus(prev => ({ ...prev, [kind]: 'saved' }));
        setSaveError(prev => (prev[kind] ? { ...prev, [kind]: '' } : prev));
      }
    } catch (err) {
      if (mountedRef.current && saveSeqRef.current[kind] === seq) {
        setSaveStatus(prev => ({ ...prev, [kind]: 'error' }));
        setSaveError(prev => ({
          ...prev,
          [kind]: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  }, []);

  const sendPrompt = useCallback((
    kind: TaskPromptKind,
    model: string,
    prompt: string,
    options?: { keepalive?: boolean },
  ) => {
    if (options?.keepalive) {
      // 页面/组件卸载时直接发送，不等前置 Promise 链，尽可能在页面关闭前发出。
      void executePutPrompt(kind, model, prompt, true);
      return;
    }
    // 同一类别的 PUT 串行发出，避免快速连续保存时网络乱序导致旧值覆写新值。
    saveChainRef.current[kind] = saveChainRef.current[kind]
      .catch(() => {})
      .then(() => executePutPrompt(kind, model, prompt, false));
  }, [executePutPrompt]);

  const sendPromptRef = useRef(sendPrompt);
  useEffect(() => {
    sendPromptRef.current = sendPrompt;
  }, [sendPrompt]);

  const flushPrompt = useCallback(() => {
    if (putTimer.current) {
      clearTimeout(putTimer.current);
      putTimer.current = null;
    }
    const pending = putPending.current;
    if (!pending) return;
    putPending.current = null;
    sendPrompt(pending.kind, pending.model, pending.prompt);
  }, [sendPrompt]);

  const queuePrompt = useCallback((kind: TaskPromptKind, model: string, prompt: string) => {
    const previous = putPending.current;
    // 切换了要写的模型时，先把上一条待写的先落库，避免被覆盖丢掉。
    if (previous && (previous.kind !== kind || previous.model !== model)) flushPrompt();
    putPending.current = { kind, model, prompt };
    if (putTimer.current) clearTimeout(putTimer.current);
    putTimer.current = setTimeout(() => {
      putTimer.current = null;
      flushPrompt();
    }, 500);
  }, [flushPrompt]);

  // 仅在真正卸载时 flush，依赖保持为空数组，避免切换语言等重渲染误触发卸载清理。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (putTimer.current) {
        clearTimeout(putTimer.current);
        putTimer.current = null;
      }
      const pending = putPending.current;
      putPending.current = null;
      if (pending) {
        sendPromptRef.current(pending.kind, pending.model, pending.prompt, { keepalive: true });
      }
    };
  }, []);

  const loadTaskPrompts = useCallback(async () => {
    const requestId = ++promptsRequestIdRef.current;
    setPromptsStatus('loading');
    setPromptsLoadError('');
    try {
      // 若有待发修改先刷出并等待在途写入完成，避免读到覆盖前的旧快照。
      flushPrompt();
      await Promise.allSettled([saveChainRef.current.background, saveChainRef.current.image_prompt]);
      const promptsData = await parseJsonResponse<PromptMaps>(await fetch('/api/task-model-prompts'));
      if (!mountedRef.current || promptsRequestIdRef.current !== requestId) return;
      setPromptMaps({
        background: promptsData?.background ?? {},
        image_prompt: promptsData?.image_prompt ?? {},
      });
      setPromptsStatus('ready');
    } catch (err) {
      if (!mountedRef.current || promptsRequestIdRef.current !== requestId) return;
      setPromptsStatus('error');
      setPromptsLoadError(err instanceof Error ? err.message : tRef.current('editor.taskModelSystemPromptLoadFailed'));
    }
  }, [flushPrompt]);

  const loadModels = useCallback(async (refresh: boolean, selectedProviderId: string) => {
    const body: Record<string, unknown> = { refresh };
    if (selectedProviderId) body.provider_id = selectedProviderId;
    return parseJsonResponse<{ models?: string[]; error?: string }>(await fetch('/api/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
  }, []);

  // 主模型与供应商列表独立并行拉取，任一失败都不影响全局提示词加载。
  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([
      fetch('/api/settings').then(res => parseJsonResponse<{ model?: string }>(res)),
      fetch('/api/providers').then(res => parseJsonResponse<{ providers?: ProviderOption[] }>(res)),
    ]).then(([settingsResult, providerResult]) => {
      if (cancelled) return;
      if (settingsResult.status === 'fulfilled') {
        setMainModel((settingsResult.value.model || '').trim());
      }
      if (providerResult.status === 'fulfilled') {
        setProviders(Array.isArray(providerResult.value.providers) ? providerResult.value.providers : []);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void loadTaskPrompts();
  }, [loadTaskPrompts, refreshKey]);

  useEffect(() => {
    let cancelled = false;
    void loadModels(false, providerId)
      .then(data => {
        if (cancelled) return;
        if (data.error) setError(data.error);
        setModels(Array.isArray(data.models) ? data.models : []);
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadModels, providerId]);

  const refreshModels = () => {
    setLoading(true);
    setError('');
    void loadModels(true, providerId)
      .then(data => {
        if (data.error) setError(data.error);
        setModels(Array.isArray(data.models) ? data.models : []);
      })
      .catch(err => {
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setLoading(false));
  };

  const editPrompt = (kind: TaskPromptKind) => (model: string, text: string) => {
    if (!model || promptsStatus !== 'ready') return;
    setPromptMaps(prev => {
      const nextKind = { ...prev[kind] };
      if (text === '') delete nextKind[model];
      else nextKind[model] = text;
      return { ...prev, [kind]: nextKind };
    });
    setSaveStatus(prev => ({ ...prev, [kind]: 'saving' }));
    setSaveError(prev => (prev[kind] ? { ...prev, [kind]: '' } : prev));
    queuePrompt(kind, model, text);
  };

  return (
    <div>
      <h2 className="mb-1 text-base font-semibold text-text-primary">{t('editor.taskModels')}</h2>
      <p className="mb-4 text-xs leading-relaxed text-text-muted">{t('editor.taskModelsHint')}</p>
      <div className="mb-4">
        <label htmlFor="character-task-provider" className="mb-1.5 block text-sm font-medium text-text-secondary">
          {t('editor.taskProvider')}
        </label>
        <select
          id="character-task-provider"
          value={providerId}
          onChange={event => {
            setLoading(true);
            setError('');
            onChange({ ...value, background_provider_id: event.target.value });
          }}
          className="select-rich w-full"
        >
          <option value="">{t('editor.taskProviderInheritMain')}</option>
          {providers.map(provider => (
            <option key={provider.id} value={provider.id}>
              {provider.name}{provider.model ? ` (${provider.model})` : ''}
            </option>
          ))}
        </select>
        <p className="mt-1.5 text-xs leading-relaxed text-text-muted">{t('editor.taskProviderHint')}</p>
      </div>
      {promptsStatus === 'error' && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-500">
          <span>{promptsLoadError || t('editor.taskModelSystemPromptLoadFailed')}</span>
          <button
            type="button"
            onClick={() => void loadTaskPrompts()}
            className="soft-button soft-button-secondary px-2.5 py-1 text-xs"
          >
            {t('common.retry')}
          </button>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <ModelEffortField
          idPrefix="character-background"
          label={t('editor.backgroundModel')}
          hint={t('editor.backgroundModelHint')}
          emptyLabel={t('editor.taskModelInheritSettings')}
          model={value.background_model}
          inheritedModel={mainModel}
          byModel={value.background_reasoning_by_model}
          promptByModel={promptMaps.background}
          promptsStatus={promptsStatus}
          promptSaveStatus={saveStatus.background}
          promptSaveError={saveError.background}
          models={models}
          onModelChange={(model, byModel) => {
            flushPrompt();
            onChange({
              ...value,
              background_model: model,
              background_reasoning_by_model: byModel,
            });
          }}
          onEffortChange={byModel => onChange({ ...value, background_reasoning_by_model: byModel })}
          onPromptEdit={editPrompt('background')}
          onPromptBlur={flushPrompt}
        />
        <ModelEffortField
          idPrefix="character-image-prompt"
          label={t('editor.imagePromptModel')}
          hint={t('editor.imagePromptModelHint')}
          emptyLabel={t('editor.taskModelInheritBackground')}
          model={value.image_prompt_model}
          inheritedModel=""
          byModel={value.image_prompt_reasoning_by_model}
          promptByModel={promptMaps.image_prompt}
          promptsStatus={promptsStatus}
          promptSaveStatus={saveStatus.image_prompt}
          promptSaveError={saveError.image_prompt}
          models={models}
          onModelChange={(model, byModel) => {
            flushPrompt();
            onChange({
              ...value,
              image_prompt_model: model,
              image_prompt_reasoning_by_model: byModel,
            });
          }}
          onEffortChange={byModel => onChange({ ...value, image_prompt_reasoning_by_model: byModel })}
          onPromptEdit={editPrompt('image_prompt')}
          onPromptBlur={flushPrompt}
        />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={refreshModels}
          disabled={loading}
          className="soft-button soft-button-secondary disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading ? t('common.loading') : t('settings.fetchModels')}
        </button>
        {error && <p className="text-xs text-red-500">{error}</p>}
      </div>
    </div>
  );
}

function ModelEffortField({
  idPrefix,
  label,
  hint,
  emptyLabel,
  model,
  inheritedModel,
  byModel,
  promptByModel,
  promptsStatus,
  promptSaveStatus,
  promptSaveError,
  models,
  onModelChange,
  onEffortChange,
  onPromptEdit,
  onPromptBlur,
}: {
  idPrefix: string;
  label: string;
  hint: string;
  emptyLabel: string;
  model: string;
  inheritedModel: string;
  byModel: Record<string, ReasoningEffort>;
  promptByModel: Record<string, string>;
  promptsStatus: PromptLoadStatus;
  promptSaveStatus: PromptSaveStatus;
  promptSaveError: string;
  models: string[];
  onModelChange: (
    model: string,
    byModel: Record<string, ReasoningEffort>,
  ) => void;
  onEffortChange: (byModel: Record<string, ReasoningEffort>) => void;
  onPromptEdit: (model: string, text: string) => void;
  onPromptBlur: () => void;
}) {
  const { t } = useTranslation();
  const trimmed = model.trim();
  const boundModel = trimmed || inheritedModel.trim();
  const effort = resolveReasoningEffortForModel(boundModel, byModel, 'default');
  const prompt = boundModel ? (promptByModel[boundModel] ?? '') : '';
  const promptDisabled = !boundModel || promptsStatus !== 'ready';
  const focusedModelRef = useRef(trimmed);
  const options = useMemo(() => {
    const next = new Set(models);
    if (trimmed) next.add(trimmed);
    return [...next];
  }, [models, trimmed]);

  const changeModel = (nextModel: string) => {
    const nextTrimmed = nextModel.trim();
    const plannedEffort = planModelReasoningSwitch({
      previousModel: trimmed,
      previousEffort: resolveReasoningEffortForModel(trimmed, byModel, 'default'),
      nextModel: nextTrimmed,
      byModel,
    });
    onModelChange(nextTrimmed, plannedEffort.byModel);
  };

  return (
    <div className="rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
      <label htmlFor={`${idPrefix}-model`} className="mb-1.5 block text-sm font-medium text-text-secondary">
        {label}
      </label>
      {options.length > 0 ? (
        <select
          id={`${idPrefix}-model`}
          value={trimmed}
          onChange={event => changeModel(event.target.value)}
          className="select-rich w-full"
        >
          <option value="">{emptyLabel}</option>
          {options.map(item => (
            <option key={item} value={item}>{item}</option>
          ))}
        </select>
      ) : (
        <input
          id={`${idPrefix}-model`}
          value={model}
          onFocus={() => { focusedModelRef.current = trimmed; }}
          onChange={event => onModelChange(event.target.value, byModel)}
          onBlur={event => {
            const nextModel = event.target.value.trim();
            const previousModel = focusedModelRef.current;
            const plannedEffort = planModelReasoningSwitch({
              previousModel,
              previousEffort: resolveReasoningEffortForModel(previousModel, byModel, 'default'),
              nextModel,
              byModel,
            });
            onModelChange(nextModel, plannedEffort.byModel);
          }}
          className="input-rich w-full"
          placeholder={emptyLabel}
        />
      )}
      <label htmlFor={`${idPrefix}-effort`} className="mb-1.5 mt-3 block text-sm font-medium text-text-secondary">
        {t('input.reasoningEffort')}
      </label>
      <select
        id={`${idPrefix}-effort`}
        value={boundModel ? effort : 'default'}
        disabled={!boundModel}
        onChange={event => {
          onEffortChange(rememberReasoningEffortForModel(
            byModel,
            boundModel,
            event.target.value as ReasoningEffort,
          ));
        }}
        className="select-rich w-full disabled:cursor-not-allowed disabled:opacity-60"
      >
        {EFFORTS.map(item => (
          <option key={item} value={item}>
            {item === 'default' ? t('input.reasoningEffortDefault') : item}
          </option>
        ))}
      </select>
      <div className="mb-1.5 mt-3 flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={`${idPrefix}-prompt`} className="block text-sm font-medium text-text-secondary">
          {t('editor.taskModelSystemPrompt')}
          {boundModel ? <span className="ml-1.5 font-normal text-text-muted">({boundModel} · {t('editor.taskModelSystemPromptGlobalBadge')})</span> : null}
        </label>
        {boundModel && promptSaveStatus === 'saving' && (
          <span className="text-xs text-text-muted">{t('editor.taskModelSystemPromptSaving')}</span>
        )}
        {boundModel && promptSaveStatus === 'saved' && (
          <span className="text-xs text-text-muted">{t('editor.taskModelSystemPromptSaved')}</span>
        )}
      </div>
      <textarea
        id={`${idPrefix}-prompt`}
        rows={4}
        value={boundModel ? prompt : ''}
        disabled={promptDisabled}
        onChange={event => {
          if (!promptDisabled) onPromptEdit(boundModel, event.target.value);
        }}
        onBlur={onPromptBlur}
        className="textarea-rich w-full resize-y font-mono text-sm disabled:cursor-not-allowed disabled:opacity-60"
        placeholder={promptsStatus === 'loading' ? t('common.loading') : t('editor.taskModelSystemPromptPlaceholder')}
      />
      {promptSaveError && <p className="mt-1 text-xs text-red-500">{promptSaveError}</p>}
      <p className="mt-1.5 text-xs leading-relaxed text-text-muted">{t('editor.taskModelSystemPromptHint')}</p>
      <p className="mt-1.5 text-xs leading-relaxed text-text-muted">{hint}</p>
    </div>
  );
}

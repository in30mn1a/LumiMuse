'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { getErrorMessage } from '@/lib/http';
import { fetchDefaultModelsCached, fetchPromptPresetsCached } from '@/lib/client-fetch-cache';
import type { CharacterModelPresetBinding } from '@/types';
import { PlusIcon, TrashIcon, XIcon } from '@/components/ui/icons';

const PRESET_ID_NONE = '__none__';

interface PresetSummary {
  id: string;
  name: string;
  entry_count?: number;
}

export interface ModelPresetBindingGroup {
  preset_id: string;
  models: string[];
}

interface Props {
  value: CharacterModelPresetBinding[];
  onChange: (next: CharacterModelPresetBinding[]) => void;
  refreshKey?: number;
}

function normalizePresetId(presetId: string | null | undefined): string {
  const trimmed = typeof presetId === 'string' ? presetId.trim() : '';
  return trimmed || PRESET_ID_NONE;
}

/**
 * 将后端平铺的 (model -> preset_id) 列表按 preset_id 归组，保持首次出现顺序。
 * model 为空的占位行用于在 UI 中保留尚未添加模型的空预设分组。
 */
export function groupModelPresetBindings(
  bindings: CharacterModelPresetBinding[],
): ModelPresetBindingGroup[] {
  const groupMap = new Map<string, ModelPresetBindingGroup>();
  for (const row of bindings) {
    const presetId = normalizePresetId(row.preset_id);
    let group = groupMap.get(presetId);
    if (!group) {
      group = { preset_id: presetId, models: [] };
      groupMap.set(presetId, group);
    }
    const trimmedModel = row.model.trim();
    if (trimmedModel) {
      group.models.push(trimmedModel);
    }
  }
  return [...groupMap.values()];
}

/**
 * 将按预设分组的视图还原回平铺数组。
 * 空分组保留一条 model='' 的占位记录，既能让卡片继续显示，也能在保存前提示补选模型或删除空分组。
 */
export function flattenModelPresetBindingGroups(
  groups: ModelPresetBindingGroup[],
): CharacterModelPresetBinding[] {
  const result: CharacterModelPresetBinding[] = [];
  for (const group of groups) {
    const presetId = normalizePresetId(group.preset_id);
    const nonEmpty = group.models.map(model => model.trim()).filter(Boolean);
    if (nonEmpty.length === 0) {
      result.push({ model: '', preset_id: presetId });
      continue;
    }
    for (const model of nonEmpty) {
      result.push({ model, preset_id: presetId });
    }
  }
  return result;
}

/** 优先挑选尚未建立分组的自定义预设；若全部已建组再回退到「不使用预设」，都已占满返回 null。 */
export function pickNextUnusedPresetId(
  presets: Array<{ id: string }>,
  usedPresetIds: ReadonlySet<string>,
): string | null {
  for (const preset of presets) {
    if (!usedPresetIds.has(preset.id)) return preset.id;
  }
  if (!usedPresetIds.has(PRESET_ID_NONE)) return PRESET_ID_NONE;
  return null;
}

export function addModelToBindingGroup(
  groups: ModelPresetBindingGroup[],
  groupIndex: number,
  model: string,
): ModelPresetBindingGroup[] {
  const trimmed = model.trim();
  if (!trimmed || groupIndex < 0 || groupIndex >= groups.length) return groups;
  if (groups.some(group => group.models.includes(trimmed))) return groups;
  return groups.map((group, idx) => (
    idx === groupIndex
      ? { ...group, models: [...group.models, trimmed] }
      : group
  ));
}

export function removeModelFromBindingGroup(
  groups: ModelPresetBindingGroup[],
  groupIndex: number,
  modelIndex: number,
): ModelPresetBindingGroup[] {
  if (groupIndex < 0 || groupIndex >= groups.length) return groups;
  return groups.map((group, idx) => (
    idx === groupIndex
      ? { ...group, models: group.models.filter((_, idxInGroup) => idxInGroup !== modelIndex) }
      : group
  ));
}

export function changeBindingGroupPreset(
  groups: ModelPresetBindingGroup[],
  groupIndex: number,
  nextPresetId: string,
): ModelPresetBindingGroup[] {
  if (groupIndex < 0 || groupIndex >= groups.length) return groups;
  const normalized = normalizePresetId(nextPresetId);
  if (groups[groupIndex].preset_id === normalized) return groups;

  const existingIndex = groups.findIndex((group, idx) => idx !== groupIndex && group.preset_id === normalized);
  if (existingIndex === -1) {
    return groups.map((group, idx) => (
      idx === groupIndex ? { ...group, preset_id: normalized } : group
    ));
  }

  // 防御性合并：即便通过非下拉方式切到已有预设，也合并其模型而非制造重复分组。
  const movingModels = groups[groupIndex].models;
  return groups
    .map((group, idx) => {
      if (idx !== existingIndex) return group;
      const merged = [...group.models];
      for (const model of movingModels) {
        if (!merged.includes(model)) merged.push(model);
      }
      return { ...group, models: merged };
    })
    .filter((_, idx) => idx !== groupIndex);
}

export default function ModelPresetBindingsField({ value, onChange, refreshKey = 0 }: Props) {
  const { t } = useTranslation();
  const [presets, setPresets] = useState<PresetSummary[]>([]);
  const [models, setModels] = useState<string[]>([]);
  // 记录本次编辑期间刚被移除的旧模型，换供应商后移除也能立刻改绑到其他预设而不丢失选项。
  const [removedModels, setRemovedModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      setLoading(true);
      setError(null);
      setModelError(null);
      try {
        const bypassCache = refreshKey > 0;
        const [presetData, modelResult] = await Promise.all([
          fetchPromptPresetsCached<{ presets?: PresetSummary[] }>({
            signal: controller.signal,
            bypassCache,
          }),
          fetchDefaultModelsCached<{ models?: unknown[]; error?: string | null }>({
            signal: controller.signal,
            bypassCache,
          })
            .then(data => ({ ok: true as const, data }))
            .catch(err => ({ ok: false as const, error: err })),
        ]);
        // 模型列表拉取失败不阻塞预设选择：已保存的模型标签与预设切换仍可用。
        let modelList: string[] = [];
        let modelFailure: string | null = null;
        if (modelResult.ok) {
          if (Array.isArray(modelResult.data.models)) {
            modelList = modelResult.data.models
              .filter(model => typeof model === 'string')
              .map(model => model.trim())
              .filter(Boolean);
          }
          if (modelResult.data.error) modelFailure = modelResult.data.error;
        } else if (!(controller.signal.aborted || (modelResult.error instanceof Error && modelResult.error.name === 'AbortError'))) {
          modelFailure = getErrorMessage(modelResult.error);
        }
        if (!cancelled) {
          setPresets(Array.isArray(presetData.presets) ? presetData.presets : []);
          setModels(modelList);
          setModelError(modelList.length === 0 ? modelFailure : null);
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [refreshKey]);

  const groups = useMemo(() => groupModelPresetBindings(value), [value]);

  const usedPresetIds = useMemo(
    () => new Set(groups.map(group => group.preset_id)),
    [groups],
  );

  const nextUnusedPresetId = useMemo(
    () => pickNextUnusedPresetId(presets, usedPresetIds),
    [presets, usedPresetIds],
  );

  /**
   * 模型候选池 = 上游模型列表 ∪ 当前已绑定模型 ∪ 本次编辑中移除过的模型。
   * 已绑定的跨供应商/旧名称模型直接以标签保留，不会因不在当前上游列表里而静默丢失。
   */
  const modelPool = useMemo(() => {
    const options = new Set(models);
    for (const row of value) {
      const trimmed = row.model.trim();
      if (trimmed) options.add(trimmed);
    }
    for (const model of removedModels) {
      const trimmed = model.trim();
      if (trimmed) options.add(trimmed);
    }
    return [...options];
  }, [models, value, removedModels]);

  const duplicateModels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of value) {
      const key = row.model.trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([model]) => model));
  }, [value]);

  const rememberRemovedModels = (removed: string[]) => {
    const cleaned = removed.map(model => model.trim()).filter(Boolean);
    if (cleaned.length === 0) return;
    setRemovedModels(prev => {
      const merged = new Set(prev);
      let changed = false;
      for (const model of cleaned) {
        if (!merged.has(model)) {
          merged.add(model);
          changed = true;
        }
      }
      return changed ? [...merged] : prev;
    });
  };

  const commitGroups = (nextGroups: ModelPresetBindingGroup[]) => {
    onChange(flattenModelPresetBindingGroups(nextGroups));
  };

  const handleAddGroup = () => {
    if (!nextUnusedPresetId) return;
    commitGroups([...groups, { preset_id: nextUnusedPresetId, models: [] }]);
  };

  const handleChangeGroupPreset = (groupIndex: number, nextPresetId: string) => {
    commitGroups(changeBindingGroupPreset(groups, groupIndex, nextPresetId));
  };

  const handleRemoveGroup = (groupIndex: number) => {
    const target = groups[groupIndex];
    if (target) rememberRemovedModels(target.models);
    commitGroups(groups.filter((_, idx) => idx !== groupIndex));
  };

  const handleAddModel = (groupIndex: number, model: string) => {
    if (!model.trim()) return;
    commitGroups(addModelToBindingGroup(groups, groupIndex, model));
  };

  const handleRemoveModel = (groupIndex: number, modelIndex: number) => {
    const target = groups[groupIndex]?.models[modelIndex];
    if (target) rememberRemovedModels([target]);
    commitGroups(removeModelFromBindingGroup(groups, groupIndex, modelIndex));
  };

  const presetIdSet = useMemo(() => new Set(presets.map(preset => preset.id)), [presets]);

  return (
    <div className="mt-5 border-t border-border-light pt-5">
      <h3 className="mb-1 text-sm font-medium text-text-secondary">{t('preset.modelBindTitle')}</h3>
      <p className="mb-3 text-xs leading-relaxed text-text-muted">{t('preset.modelBindHint')}</p>

      {groups.length === 0 && (
        <p className="mb-3 text-xs text-text-muted">{t('preset.modelBindEmpty')}</p>
      )}

      <div className="space-y-3">
        {groups.map((group, groupIndex) => {
          const otherPresetIds = new Set(
            groups
              .filter((_, idx) => idx !== groupIndex)
              .map(other => other.preset_id),
          );
          const boundInThisGroup = new Set(group.models);
          const boundInOtherGroups = new Set(
            groups
              .filter((_, idx) => idx !== groupIndex)
              .flatMap(other => other.models),
          );
          const availableToAdd = modelPool.filter(
            model => !boundInThisGroup.has(model) && !boundInOtherGroups.has(model),
          );
          const boundElsewhere = modelPool.filter(
            model => !boundInThisGroup.has(model) && boundInOtherGroups.has(model),
          );
          const hasUnknownPreset = group.preset_id !== PRESET_ID_NONE
            && !presetIdSet.has(group.preset_id);

          return (
            <div
              key={groupIndex}
              className="rounded-2xl border border-border-light bg-surface-raised/70 p-3.5 sm:p-4"
            >
              <div className="flex items-end gap-2">
                <label className="min-w-0 flex-1">
                  <span className="mb-1 block text-xs text-text-muted">{t('preset.modelBindPreset')}</span>
                  <select
                    className="select-rich w-full"
                    disabled={loading || !!error}
                    value={group.preset_id}
                    onChange={e => handleChangeGroupPreset(groupIndex, e.target.value)}
                  >
                    <option
                      value={PRESET_ID_NONE}
                      disabled={otherPresetIds.has(PRESET_ID_NONE)}
                    >
                      {t('preset.optionDisablePreset')}
                    </option>
                    {hasUnknownPreset && (
                      <option value={group.preset_id}>{group.preset_id}</option>
                    )}
                    {presets.map(presetSummary => (
                      <option
                        key={presetSummary.id}
                        value={presetSummary.id}
                        disabled={otherPresetIds.has(presetSummary.id)}
                      >
                        {presetSummary.name}{typeof presetSummary.entry_count === 'number' ? ` (${presetSummary.entry_count})` : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="soft-button soft-button-secondary inline-flex min-h-[2.75rem] shrink-0 items-center justify-center px-3"
                  title={t('preset.modelBindRemove')}
                  aria-label={t('preset.modelBindRemove')}
                  onClick={() => handleRemoveGroup(groupIndex)}
                >
                  <TrashIcon className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-3 space-y-2">
                <div className="flex items-center justify-between text-xs text-text-muted">
                  <span>
                    {t('preset.modelBindModel')}
                    {group.models.length > 0 ? ` (${group.models.length})` : ''}
                  </span>
                </div>

                {group.models.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {group.models.map((model, modelIndex) => {
                      const isDuplicate = duplicateModels.has(model);
                      return (
                        <span
                          key={`${model}-${modelIndex}`}
                          aria-invalid={isDuplicate || undefined}
                          className={`inline-flex max-w-full items-center gap-1 rounded-xl border px-2.5 py-1 text-xs font-medium ${
                            isDuplicate
                              ? 'border-red-300 bg-red-50 text-red-700'
                              : 'border-accent/25 bg-accent/10 text-accent-dark'
                          }`}
                        >
                          <span className="truncate" title={model}>{model}</span>
                          <button
                            type="button"
                            onClick={() => handleRemoveModel(groupIndex, modelIndex)}
                            title={`${t('preset.modelBindRemoveModel')} ${model}`}
                            aria-label={`${t('preset.modelBindRemoveModel')} ${model}`}
                            className={`shrink-0 rounded-full p-0.5 transition-colors ${
                              isDuplicate
                                ? 'text-red-600/80 hover:bg-red-100 hover:text-red-700'
                                : 'text-accent-dark/70 hover:bg-accent/20 hover:text-accent-dark'
                            }`}
                          >
                            <XIcon className="h-3 w-3" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <p className="rounded-xl border border-dashed border-border-light bg-surface/60 px-3 py-2 text-xs text-text-muted">
                    {t('preset.modelBindGroupEmpty')}
                  </p>
                )}

                <label className="block">
                  <span className="mb-1 block text-xs text-text-muted">{t('preset.modelBindAddModel')}</span>
                  <select
                    className="select-rich w-full"
                    disabled={loading || availableToAdd.length === 0}
                    value=""
                    onChange={e => handleAddModel(groupIndex, e.target.value)}
                  >
                    <option value="">
                      {availableToAdd.length > 0
                        ? t('preset.modelBindModelPlaceholder')
                        : t('preset.modelBindNoMoreModels')}
                    </option>
                    {availableToAdd.map(model => (
                      <option key={model} value={model}>{model}</option>
                    ))}
                    {boundElsewhere.map(model => (
                      <option key={model} value={model} disabled>
                        {model} ({t('preset.modelBindBoundElsewhere')})
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>
          );
        })}
      </div>

      {duplicateModels.size > 0 && (
        <p className="mt-2 text-xs text-red-500">{t('preset.modelBindDuplicate')}</p>
      )}
      {!loading && modelError && (
        <p className="mt-2 text-xs text-red-500">{t('preset.modelBindLoadModelsError')}: {modelError}</p>
      )}
      {loading && (
        <p className="mt-2 text-xs text-text-muted">{t('preset.loading')}</p>
      )}
      {error && (
        <p className="mt-2 text-xs text-red-500">{t('preset.loadError')}: {error}</p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="soft-button soft-button-secondary inline-flex items-center gap-1.5 px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-60"
          disabled={loading || !!error || !nextUnusedPresetId}
          onClick={handleAddGroup}
        >
          <PlusIcon className="h-4 w-4" />
          {t('preset.modelBindAdd')}
        </button>
        {!loading && !error && !nextUnusedPresetId && groups.length > 0 && (
          <span className="text-xs text-text-muted">{t('preset.modelBindAllPresetsUsed')}</span>
        )}
      </div>
    </div>
  );
}

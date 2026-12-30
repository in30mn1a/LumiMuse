'use client';

import { useMemo, useState } from 'react';
import type { CharacterMemoryProfile } from '@/lib/memory-profile';
import type { MemoryProfileVersionItem } from '@/hooks/settings/useMemoryProfilePanel';
import {
  diffMemoryProfileSnapshots,
  type ProfileDiffFieldKey,
  type ProfileFieldDiff,
  type ProfileFieldDiffStatus,
} from '@/lib/memory-profile-diff';
import { formatTemplate } from '@/lib/i18n';
import { TrashIcon } from '@/components/ui/icons';

interface Props {
  t: (key: string) => string;
  currentProfile: CharacterMemoryProfile | null;
  versions: MemoryProfileVersionItem[];
  actionLoading: boolean;
  onRollback: (versionId: number) => void | Promise<void>;
  onDeleteVersion: (versionId: number) => void | Promise<void>;
  /** Compact mode hides the standalone version list when embedded inside Settings alongside its existing list */
  compact?: boolean;
}

const FIELD_LABEL_KEYS: Record<ProfileDiffFieldKey, string> = {
  relationship_state: 'settings.memoryProfileFieldRelationship',
  recent_story_state: 'settings.memoryProfileFieldStory',
  emotional_baseline: 'settings.memoryProfileFieldEmotion',
  open_threads: 'settings.memoryProfileFieldThreads',
  user_profile_summary: 'settings.memoryProfileFieldUser',
  pinned_summary: 'settings.memoryProfileFieldPinned',
};

const STATUS_BADGE_STYLES: Record<ProfileFieldDiffStatus, string> = {
  added: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  removed: 'border-rose-200 bg-rose-50 text-rose-700',
  changed: 'border-amber-200 bg-amber-50 text-amber-800',
  unchanged: 'border-border-light bg-surface-2 text-text-muted',
};

const STATUS_LABEL_KEYS: Record<ProfileFieldDiffStatus, string> = {
  added: 'profileView.diffAdded',
  removed: 'profileView.diffRemoved',
  changed: 'profileView.diffChanged',
  unchanged: 'profileView.diffUnchanged',
};

function formatShortDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function versionDisplayLabel(version: MemoryProfileVersionItem): string {
  const name = version.snapshot?.profile_name?.trim();
  return name ? `v${version.version_number} · ${name}` : `v${version.version_number}`;
}

export default function MemoryProfileVersionDiff({
  t,
  currentProfile,
  versions,
  actionLoading,
  onRollback,
  onDeleteVersion,
  compact = false,
}: Props) {
  const [selectedPreviewId, setSelectedPreviewId] = useState<number | null>(null);
  const [baseSelection, setBaseSelection] = useState<string>('');
  const [targetSelection, setTargetSelection] = useState<string>('current');
  const [onlyChanges, setOnlyChanges] = useState(false);

  const versionById = useMemo(
    () => new Map(versions.map(v => [String(v.id), v])),
    [versions],
  );

  // Derive valid selections cleanly without resetting state in effects
  const effectivePreviewVersion = useMemo(() => {
    if (selectedPreviewId !== null) {
      const found = versions.find(v => v.id === selectedPreviewId);
      if (found) return found;
    }
    return versions[0] ?? null;
  }, [selectedPreviewId, versions]);

  const effectiveBaseKey = useMemo(() => {
    if (baseSelection === 'current') return 'current';
    if (baseSelection && versionById.has(baseSelection)) return baseSelection;
    if (versions.length > 0) return String(versions[0].id);
    return 'current';
  }, [baseSelection, versionById, versions]);

  const effectiveTargetKey = useMemo(() => {
    if (targetSelection === 'current') return 'current';
    if (targetSelection && versionById.has(targetSelection)) return targetSelection;
    return 'current';
  }, [targetSelection, versionById]);

  const resolveSnapshot = (key: string): Partial<CharacterMemoryProfile> | null => {
    if (key === 'current') return currentProfile;
    return versionById.get(key)?.snapshot ?? null;
  };

  const resolveLabel = (key: string): string => {
    if (key === 'current') return t('profileView.currentOption');
    const version = versionById.get(key);
    return version ? `${versionDisplayLabel(version)} (${version.reason})` : key;
  };

  const baseSnapshot = resolveSnapshot(effectiveBaseKey);
  const targetSnapshot = resolveSnapshot(effectiveTargetKey);

  const diffs: ProfileFieldDiff[] = useMemo(
    () => diffMemoryProfileSnapshots(baseSnapshot, targetSnapshot),
    [baseSnapshot, targetSnapshot],
  );

  const visibleDiffs = useMemo(
    () => (onlyChanges ? diffs.filter(item => item.status !== 'unchanged') : diffs),
    [diffs, onlyChanges],
  );

  const changedCount = useMemo(
    () => diffs.filter(item => item.status !== 'unchanged').length,
    [diffs],
  );

  const handleSelectVersion = (version: MemoryProfileVersionItem) => {
    setSelectedPreviewId(version.id);
    setBaseSelection(String(version.id));
    setTargetSelection('current');
  };

  if (versions.length === 0) {
    return (
      <div className="rounded-xl border border-border-light bg-surface/60 px-4 py-4 text-xs text-text-muted">
        {t('profileView.noVersions')}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className={compact ? 'space-y-4' : 'grid gap-4 lg:grid-cols-[minmax(16rem,20rem)_1fr]'}>
        {/* Version List */}
        {!compact && (
          <div className="rounded-xl border border-border-light bg-surface/60 p-3">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-semibold text-text-primary">
                {formatTemplate(t('profileView.versionsHeading'), { count: versions.length })}
              </h3>
            </div>
            <div className="max-h-[30rem] space-y-1.5 overflow-y-auto pr-1">
              {versions.map(version => {
                const isSelected = effectivePreviewVersion?.id === version.id;
                return (
                  <div
                    key={version.id}
                    className={`flex items-stretch gap-1 rounded-xl border transition-colors ${
                      isSelected
                        ? 'border-accent bg-accent/10'
                        : 'border-border-light bg-surface/80 hover:bg-surface-2/60'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectVersion(version)}
                      aria-pressed={isSelected}
                      className="min-w-0 flex-1 px-2.5 py-2 text-left text-xs"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-text-primary">
                          {versionDisplayLabel(version)}
                        </span>
                        {version.superseded === 1 && (
                          <span className="chip min-h-0 px-1.5 py-0 text-[10px]">
                            {t('profileView.supersededTag')}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-text-muted">
                        {version.reason} · {formatShortDateTime(version.created_at)}
                      </div>
                    </button>
                    <button
                      type="button"
                      title={t('settings.memoryProfileDeleteVersion')}
                      aria-label={t('settings.memoryProfileDeleteVersion')}
                      onClick={() => void onDeleteVersion(version.id)}
                      disabled={actionLoading}
                      className="flex w-8 shrink-0 items-center justify-center border-l border-border-light text-red-500 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <TrashIcon className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Right Column: Snapshot Preview + Side-by-Side Diff */}
        <div className="min-w-0 space-y-4">
          {/* Snapshot Preview */}
          {effectivePreviewVersion && (
            <div className="rounded-xl border border-border-light bg-surface/60 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-light pb-2.5">
                <div>
                  <h3 className="text-xs font-semibold text-text-primary">
                    {t('profileView.previewTitle')} · {versionDisplayLabel(effectivePreviewVersion)}
                  </h3>
                  <p className="mt-0.5 text-[11px] text-text-muted">
                    {effectivePreviewVersion.reason} · {formatShortDateTime(effectivePreviewVersion.created_at)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void onRollback(effectivePreviewVersion.id)}
                    disabled={actionLoading}
                    className="soft-button soft-button-primary min-h-8 px-3 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t('profileView.rollbackToSelected')}
                  </button>
                </div>
              </div>

              <dl className="mt-3 grid gap-2.5 text-xs md:grid-cols-2">
                {(['relationship_state', 'recent_story_state', 'emotional_baseline', 'user_profile_summary', 'pinned_summary'] as const).map(field => {
                  const val = effectivePreviewVersion.snapshot?.[field]?.trim();
                  return (
                    <div key={field} className="rounded-lg border border-border-light bg-surface-2/40 px-2.5 py-2">
                      <dt className="font-medium text-text-secondary">{t(FIELD_LABEL_KEYS[field])}</dt>
                      <dd className="mt-1 whitespace-pre-wrap leading-relaxed text-text-primary [overflow-wrap:anywhere]">
                        {val || <span className="text-text-muted">{t('profileView.emptyField')}</span>}
                      </dd>
                    </div>
                  );
                })}
                <div className="rounded-lg border border-border-light bg-surface-2/40 px-2.5 py-2 md:col-span-2">
                  <dt className="font-medium text-text-secondary">{t(FIELD_LABEL_KEYS.open_threads)}</dt>
                  <dd className="mt-1">
                    {Array.isArray(effectivePreviewVersion.snapshot?.open_threads)
                    && effectivePreviewVersion.snapshot.open_threads.length > 0 ? (
                      <ul className="list-disc space-y-0.5 pl-4 text-text-primary">
                        {effectivePreviewVersion.snapshot.open_threads.map((thread, idx) => (
                          <li key={`${thread}-${idx}`} className="[overflow-wrap:anywhere]">{thread}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="text-text-muted">{t('profileView.emptyField')}</span>
                    )}
                  </dd>
                </div>
              </dl>
            </div>
          )}

          {/* Side-by-Side Diff */}
          <div className="rounded-xl border border-border-light bg-surface/60 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-light pb-3">
              <h3 className="text-xs font-semibold text-text-primary">{t('profileView.compareTitle')}</h3>
              <label className="flex items-center gap-1.5 text-xs text-text-muted">
                <input
                  type="checkbox"
                  checked={onlyChanges}
                  onChange={e => setOnlyChanges(e.target.checked)}
                />
                {t('profileView.onlyChanges')}
              </label>
            </div>

            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="block text-xs text-text-muted">
                <span className="mb-1 block font-medium text-text-secondary">{t('profileView.compareBase')}</span>
                <select
                  aria-label={t('profileView.compareBase')}
                  value={effectiveBaseKey}
                  onChange={e => {
                    const next = e.target.value;
                    setBaseSelection(next);
                    if (next !== 'current') {
                      const num = Number(next);
                      if (Number.isInteger(num)) setSelectedPreviewId(num);
                    }
                  }}
                  className="select-rich w-full text-xs"
                >
                  <option value="current">{t('profileView.currentOption')}</option>
                  {versions.map(v => (
                    <option key={v.id} value={String(v.id)}>
                      {versionDisplayLabel(v)} · {v.reason}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block text-xs text-text-muted">
                <span className="mb-1 block font-medium text-text-secondary">{t('profileView.compareTarget')}</span>
                <select
                  aria-label={t('profileView.compareTarget')}
                  value={effectiveTargetKey}
                  onChange={e => setTargetSelection(e.target.value)}
                  className="select-rich w-full text-xs"
                >
                  <option value="current">{t('profileView.currentOption')}</option>
                  {versions.map(v => (
                    <option key={v.id} value={String(v.id)}>
                      {versionDisplayLabel(v)} · {v.reason}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {changedCount === 0 && (
              <p className="mt-3 rounded-lg bg-surface-2/60 px-3 py-2 text-xs text-text-muted">
                {t('profileView.noDifferences')}
              </p>
            )}

            <div className="mt-3 space-y-3">
              {visibleDiffs.map(fieldDiff => (
                <div
                  key={fieldDiff.key}
                  data-diff-field={fieldDiff.key}
                  data-diff-status={fieldDiff.status}
                  className="rounded-xl border border-border-light bg-surface/80 p-3 text-xs"
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="font-semibold text-text-primary">{t(FIELD_LABEL_KEYS[fieldDiff.key])}</span>
                    <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${STATUS_BADGE_STYLES[fieldDiff.status]}`}>
                      {t(STATUS_LABEL_KEYS[fieldDiff.status])}
                    </span>
                  </div>

                  {fieldDiff.kind === 'text' ? (
                    <div className="grid gap-2.5 md:grid-cols-2">
                      <div className="rounded-lg border border-border-light bg-surface-2/50 p-2.5">
                        <div className="mb-1 text-[11px] font-medium text-text-muted">
                          {resolveLabel(effectiveBaseKey)}
                        </div>
                        <p className="whitespace-pre-wrap leading-relaxed text-text-primary [overflow-wrap:anywhere]">
                          {fieldDiff.before ? (
                            fieldDiff.status === 'unchanged' ? (
                              fieldDiff.before
                            ) : (
                              <>
                                {fieldDiff.textDiff.prefix}
                                {fieldDiff.textDiff.removed && (
                                  <del className="rounded bg-rose-100 px-0.5 text-rose-800 no-underline line-through">
                                    {fieldDiff.textDiff.removed}
                                  </del>
                                )}
                                {fieldDiff.textDiff.suffix}
                              </>
                            )
                          ) : (
                            <span className="text-text-muted">{t('profileView.emptyField')}</span>
                          )}
                        </p>
                      </div>
                      <div className="rounded-lg border border-border-light bg-surface-2/50 p-2.5">
                        <div className="mb-1 text-[11px] font-medium text-text-muted">
                          {resolveLabel(effectiveTargetKey)}
                        </div>
                        <p className="whitespace-pre-wrap leading-relaxed text-text-primary [overflow-wrap:anywhere]">
                          {fieldDiff.after ? (
                            fieldDiff.status === 'unchanged' ? (
                              fieldDiff.after
                            ) : (
                              <>
                                {fieldDiff.textDiff.prefix}
                                {fieldDiff.textDiff.added && (
                                  <ins className="rounded bg-emerald-100 px-0.5 text-emerald-800 no-underline">
                                    {fieldDiff.textDiff.added}
                                  </ins>
                                )}
                                {fieldDiff.textDiff.suffix}
                              </>
                            )
                          ) : (
                            <span className="text-text-muted">{t('profileView.emptyField')}</span>
                          )}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="grid gap-2.5 md:grid-cols-2">
                      <div className="rounded-lg border border-border-light bg-surface-2/50 p-2.5">
                        <div className="mb-1 text-[11px] font-medium text-text-muted">
                          {resolveLabel(effectiveBaseKey)}
                        </div>
                        {fieldDiff.before.length === 0 ? (
                          <span className="text-text-muted">{t('profileView.emptyField')}</span>
                        ) : (
                          <ul className="space-y-1">
                            {fieldDiff.before.map((thread, idx) => {
                              const isRemoved = fieldDiff.removed.includes(thread);
                              return (
                                <li
                                  key={`${thread}-${idx}`}
                                  className={`rounded px-1.5 py-0.5 [overflow-wrap:anywhere] ${
                                    isRemoved ? 'bg-rose-100 text-rose-800 line-through' : 'text-text-primary'
                                  }`}
                                >
                                  {isRemoved ? '− ' : '· '}
                                  {thread}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                      <div className="rounded-lg border border-border-light bg-surface-2/50 p-2.5">
                        <div className="mb-1 text-[11px] font-medium text-text-muted">
                          {resolveLabel(effectiveTargetKey)}
                        </div>
                        {fieldDiff.after.length === 0 ? (
                          <span className="text-text-muted">{t('profileView.emptyField')}</span>
                        ) : (
                          <ul className="space-y-1">
                            {fieldDiff.after.map((thread, idx) => {
                              const isAdded = fieldDiff.added.includes(thread);
                              return (
                                <li
                                  key={`${thread}-${idx}`}
                                  className={`rounded px-1.5 py-0.5 [overflow-wrap:anywhere] ${
                                    isAdded ? 'bg-emerald-100 text-emerald-800 font-medium' : 'text-text-primary'
                                  }`}
                                >
                                  {isAdded ? '+ ' : '· '}
                                  {thread}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

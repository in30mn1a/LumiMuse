'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Memory, MEMORY_KINDS, MemoryKind } from '@/types';
import type { MemoryProfileResponse } from '@/hooks/settings/useMemoryProfilePanel';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { useToast } from '@/components/ui/Toast';
import ContentState from '@/components/ui/ContentState';
import { CalendarIcon, ChatIcon, PinIcon, SparkIcon } from '@/components/ui/icons';
import { EmotionalWeightBadge, MemoryKindBadge, memoryKindLabelKey } from './MemoryBadges';
import MemorySourcesDrawer from './MemorySourcesDrawer';

interface Props {
  characterId: string;
}

type TimelineSort = 'newest' | 'oldest' | 'emotional_weight';
type WeightThreshold = '' | '0.5' | '0.7';

interface MemoriesPageResponse {
  memories: Memory[];
  total: number;
  hasMore: boolean;
}

interface DayGroup {
  dayKey: string;
  label: string;
  items: Memory[];
}

interface MonthGroup {
  monthKey: string;
  label: string;
  days: DayGroup[];
  count: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toMonthAndDayKeys(iso: string): { monthKey: string; dayKey: string; timeLabel: string } {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { monthKey: 'unknown', dayKey: 'unknown', timeLabel: iso };
  }
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mm = pad2(date.getMinutes());
  return {
    monthKey: `${year}-${month}`,
    dayKey: `${year}-${month}-${day}`,
    timeLabel: `${hh}:${mm}`,
  };
}

function groupMemoriesByDate(memories: readonly Memory[]): MonthGroup[] {
  const months: MonthGroup[] = [];
  const monthMap = new Map<string, MonthGroup>();

  for (const memory of memories) {
    const { monthKey, dayKey } = toMonthAndDayKeys(memory.created_at);
    let monthGroup = monthMap.get(monthKey);
    if (!monthGroup) {
      monthGroup = { monthKey, label: monthKey, days: [], count: 0 };
      monthMap.set(monthKey, monthGroup);
      months.push(monthGroup);
    }
    let dayGroup = monthGroup.days.find(day => day.dayKey === dayKey);
    if (!dayGroup) {
      dayGroup = { dayKey, label: dayKey, items: [] };
      monthGroup.days.push(dayGroup);
    }
    dayGroup.items.push(memory);
    monthGroup.count += 1;
  }

  return months;
}

export default function RelationshipTimelineView({ characterId }: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [kindFilter, setKindFilter] = useState<'' | MemoryKind>('');
  const [minWeight, setMinWeight] = useState<WeightThreshold>('');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [sortOrder, setSortOrder] = useState<TimelineSort>('newest');

  const [memories, setMemories] = useState<Memory[]>([]);
  const [total, setTotal] = useState(0);
  const [timelineAttempt, setTimelineAttempt] = useState(0);
  const timelineKey = JSON.stringify([characterId, kindFilter, minWeight, pinnedOnly, sortOrder, timelineAttempt]);
  const [loadedTimelineKey, setLoadedTimelineKey] = useState('');
  const [error, setError] = useState('');

  const [trackedMemories, setTrackedMemories] = useState<Memory[]>([]);
  const [profileOpenThreads, setProfileOpenThreads] = useState<string[]>([]);
  const [trackerAttempt, setTrackerAttempt] = useState(0);
  const trackerKey = `${characterId}:${trackerAttempt}`;
  const [loadedTrackerKey, setLoadedTrackerKey] = useState('');
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const [drawerMemory, setDrawerMemory] = useState<Memory | null>(null);
  const activeDrawerMemory = drawerMemory && drawerMemory.character_id === characterId ? drawerMemory : null;
  const loading = loadedTimelineKey !== timelineKey;
  const trackerLoading = loadedTrackerKey !== trackerKey;
  const requestSeqRef = useRef(0);
  const trackerSeqRef = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++requestSeqRef.current;
    const params = new URLSearchParams({
      character_id: characterId,
      sort: sortOrder,
      limit: '200',
      offset: '0',
    });
    if (kindFilter) params.set('memory_kind', kindFilter);
    if (minWeight) params.set('min_emotional_weight', minWeight);
    if (pinnedOnly) params.set('pinned', '1');

    void (async () => {
      try {
        const data = await parseJsonResponse<MemoriesPageResponse>(
          await fetch(`/api/memories?${params}`, { signal: controller.signal }),
        );
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setMemories(data.memories);
        setTotal(data.total);
        setError('');
        setLoadedTimelineKey(timelineKey);
      } catch (err) {
        if (controller.signal.aborted || seq !== requestSeqRef.current || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setError(getErrorMessage(err));
        setLoadedTimelineKey(timelineKey);
      }
    })();

    return () => controller.abort();
  }, [characterId, kindFilter, minWeight, pinnedOnly, sortOrder, timelineKey]);

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++trackerSeqRef.current;
    const trackerParams = new URLSearchParams({
      character_id: characterId,
      memory_kind: 'character_promise,open_thread',
      status: 'active',
      sort: 'newest',
      limit: '100',
      offset: '0',
    });

    void (async () => {
      try {
        const [memoriesRes, profileRes] = await Promise.all([
          fetch(`/api/memories?${trackerParams}`, { signal: controller.signal }),
          fetch(`/api/memory-profile?character_id=${encodeURIComponent(characterId)}&versions_limit=1`, { signal: controller.signal }),
        ]);
        const trackedData = await parseJsonResponse<MemoriesPageResponse>(memoriesRes);
        let threads: string[] = [];
        if (profileRes.ok) {
          const profileData = await parseJsonResponse<MemoryProfileResponse>(profileRes);
          threads = Array.isArray(profileData.profile?.open_threads) ? profileData.profile.open_threads : [];
        }
        if (controller.signal.aborted || seq !== trackerSeqRef.current) return;
        setTrackedMemories(trackedData.memories);
        setProfileOpenThreads(threads);
        setLoadedTrackerKey(trackerKey);
      } catch (err) {
        if (controller.signal.aborted || seq !== trackerSeqRef.current || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setTrackedMemories([]);
        setProfileOpenThreads([]);
        setLoadedTrackerKey(trackerKey);
      }
    })();

    return () => controller.abort();
  }, [characterId, trackerKey]);

  const handleResolveTracked = async (memory: Memory, nextStatus: 'archived' | 'superseded') => {
    if (resolvingId) return;
    setResolvingId(memory.id);
    try {
      await parseJsonResponse<Memory>(await fetch(`/api/memories/${encodeURIComponent(memory.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus, character_id: characterId }),
      }));
      showToast(t('timeline.resolveSuccess'), 'success');
      setTrackerAttempt(prev => prev + 1);
      setTimelineAttempt(prev => prev + 1);
    } catch (err) {
      showToast(`${t('common.operationFailed')}: ${getErrorMessage(err)}`, 'error');
    } finally {
      setResolvingId(null);
    }
  };

  const monthGroups = useMemo(() => groupMemoriesByDate(memories), [memories]);

  const hasTrackedItems = trackedMemories.length > 0 || profileOpenThreads.length > 0;

  return (
    <div className="space-y-4">
      {/* Promises & Open Threads Tracker */}
      <section className="surface-panel px-4 py-4 md:px-5" aria-label={t('timeline.trackerTitle')}>
        <div className="flex flex-col gap-1 border-b border-border-light pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-text-primary">{t('timeline.trackerTitle')}</h2>
            <span className="chip text-xs">
              {formatTemplate(t('timeline.groupCount'), { count: trackedMemories.length + profileOpenThreads.length })}
            </span>
          </div>
          <p className="text-xs text-text-muted">{t('timeline.trackerSubtitle')}</p>
        </div>

        <div className="mt-3">
          {trackerLoading ? (
            <p role="status" className="text-xs text-text-muted">{t('common.loading')}</p>
          ) : !hasTrackedItems ? (
            <p className="text-xs text-text-muted">{t('timeline.trackerEmpty')}</p>
          ) : (
            <div className="grid gap-4 lg:grid-cols-2">
              {trackedMemories.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-medium text-text-secondary">
                    {formatTemplate(t('timeline.trackerMemoriesTitle'), { count: trackedMemories.length })}
                  </h3>
                  <ul className="space-y-2">
                    {trackedMemories.map(item => {
                      const isResolving = resolvingId === item.id;
                      const sourceCount = Array.isArray(item.source_msg_ids) ? item.source_msg_ids.length : 0;
                      return (
                        <li
                          key={item.id}
                          className="rounded-xl border border-border-light bg-surface-2/60 px-3 py-2.5"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <MemoryKindBadge kind={item.memory_kind} />
                            <EmotionalWeightBadge weight={item.emotional_weight} />
                            <span className="text-xs text-text-muted">
                              {toMonthAndDayKeys(item.created_at).dayKey}
                            </span>
                          </div>
                          <p className="mt-1.5 text-sm leading-relaxed text-text-primary [overflow-wrap:anywhere]">
                            {item.content}
                          </p>
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setDrawerMemory(item)}
                              className="soft-button soft-button-secondary min-h-8 px-2.5 py-1 text-xs"
                            >
                              <ChatIcon className="h-3.5 w-3.5" />
                              {sourceCount > 0
                                ? formatTemplate(t('timeline.viewSourcesCount'), { count: sourceCount })
                                : t('timeline.viewSources')}
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(resolvingId)}
                              onClick={() => void handleResolveTracked(item, 'archived')}
                              className="soft-button soft-button-secondary min-h-8 px-2.5 py-1 text-xs disabled:opacity-50"
                            >
                              {isResolving ? t('timeline.resolving') : t('timeline.markArchived')}
                            </button>
                            <button
                              type="button"
                              disabled={Boolean(resolvingId)}
                              onClick={() => void handleResolveTracked(item, 'superseded')}
                              className="soft-button soft-button-secondary min-h-8 px-2.5 py-1 text-xs disabled:opacity-50"
                            >
                              {isResolving ? t('timeline.resolving') : t('timeline.markSuperseded')}
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {profileOpenThreads.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-medium text-text-secondary">
                    {formatTemplate(t('timeline.trackerProfileThreadsTitle'), { count: profileOpenThreads.length })}
                  </h3>
                  <ul className="space-y-1.5 rounded-xl border border-border-light bg-surface-2/40 p-3">
                    {profileOpenThreads.map((thread, index) => (
                      <li
                        key={`${thread}-${index}`}
                        className="flex items-start gap-2 text-sm leading-relaxed text-text-primary [overflow-wrap:anywhere]"
                      >
                        <span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                        <span>{thread}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Filter Controls */}
      <section className="surface-panel px-4 py-4 md:px-5">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold text-text-primary">{t('timeline.title')}</h2>
            <p className="text-xs text-text-muted">{t('timeline.subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-label={t('memory.kind')}
              value={kindFilter}
              onChange={e => setKindFilter(e.target.value as '' | MemoryKind)}
              className="select-rich sm:w-48"
            >
              <option value="">{t('timeline.allKinds')}</option>
              {MEMORY_KINDS.map(kind => (
                <option key={kind} value={kind}>{t(memoryKindLabelKey(kind))}</option>
              ))}
            </select>

            <select
              aria-label={t('timeline.weightFilterLabel')}
              value={minWeight}
              onChange={e => setMinWeight(e.target.value as WeightThreshold)}
              className="select-rich sm:w-48"
            >
              <option value="">{t('timeline.weightAll')}</option>
              <option value="0.5">{t('timeline.weightMedium')}</option>
              <option value="0.7">{t('timeline.weightHigh')}</option>
            </select>

            <select
              aria-label={t('timeline.sortLabel')}
              value={sortOrder}
              onChange={e => setSortOrder(e.target.value as TimelineSort)}
              className="select-rich sm:w-44"
            >
              <option value="newest">{t('memory.sortNewest')}</option>
              <option value="oldest">{t('memory.sortOldest')}</option>
              <option value="emotional_weight">{t('memory.sortEmotionalWeight')}</option>
            </select>

            <label className="flex min-h-11 items-center gap-1.5 text-xs text-text-muted whitespace-nowrap">
              <input
                type="checkbox"
                checked={pinnedOnly}
                onChange={e => setPinnedOnly(e.target.checked)}
              />
              {t('timeline.pinnedOnly')}
            </label>

            <span className="chip ml-auto text-xs">
              {total} {t('memory.count')}
            </span>
          </div>
        </div>
      </section>

      {/* Chronological Grouped Feed */}
      <section className="surface-panel overflow-hidden" aria-busy={loading}>
        {loading ? (
          <ContentState mode="loading" title={t('common.loading')} />
        ) : error ? (
          <ContentState
            mode="error"
            title={`${t('common.loadFailed')}: ${error}`}
            action={(
              <button type="button" onClick={() => setTimelineAttempt(prev => prev + 1)} className="soft-button soft-button-secondary">
                {t('common.retry')}
              </button>
            )}
          />
        ) : monthGroups.length === 0 ? (
          <ContentState
            mode="empty"
            title={t('timeline.empty')}
            description={t('timeline.emptyHint')}
            icon={<SparkIcon className="h-5 w-5" />}
          />
        ) : (
          <div className="divide-y divide-border-light">
            {monthGroups.map(month => (
              <div key={month.monthKey} className="px-4 py-4 md:px-5">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CalendarIcon className="h-4 w-4 text-accent-dark" />
                    <h3 className="text-sm font-semibold text-text-primary">{month.label}</h3>
                  </div>
                  <span className="chip text-xs">
                    {formatTemplate(t('timeline.groupCount'), { count: month.count })}
                  </span>
                </div>

                <div className="space-y-4 border-l-2 border-border-light pl-4">
                  {month.days.map(day => (
                    <div key={day.dayKey} className="space-y-2">
                      <div className="text-xs font-medium text-text-muted">{day.label}</div>
                      <ol className="space-y-2.5">
                        {day.items.map(memory => {
                          const sourceCount = Array.isArray(memory.source_msg_ids) ? memory.source_msg_ids.length : 0;
                          const tags = Array.isArray(memory.tags) ? memory.tags : [];
                          return (
                            <li
                              key={memory.id}
                              className="rounded-xl border border-border-light bg-surface-2/40 px-3.5 py-3 transition-colors hover:bg-surface-2/80"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <MemoryKindBadge kind={memory.memory_kind} />
                                <EmotionalWeightBadge weight={memory.emotional_weight} />
                                <span className="chip text-xs">{memory.category}</span>
                                {memory.pinned && (
                                  <span className="chip chip-pinned text-xs">
                                    <PinIcon className="mr-0.5 inline h-3 w-3" />
                                    {t('memory.pin')}
                                  </span>
                                )}
                                <span className="ml-auto text-xs text-text-muted">
                                  {toMonthAndDayKeys(memory.created_at).timeLabel}
                                </span>
                              </div>

                              <p className="mt-2 text-sm leading-relaxed text-text-primary [overflow-wrap:anywhere]">
                                {memory.content}
                              </p>

                              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap gap-1.5">
                                  {tags.map(tag => (
                                    <span key={tag} className="chip px-2 py-0.5 text-xs">
                                      #{tag}
                                    </span>
                                  ))}
                                </div>
                                <button
                                  type="button"
                                  onClick={() => setDrawerMemory(memory)}
                                  className="soft-button soft-button-secondary min-h-8 px-2.5 py-1 text-xs"
                                >
                                  <ChatIcon className="h-3.5 w-3.5" />
                                  {sourceCount > 0
                                    ? formatTemplate(t('timeline.viewSourcesCount'), { count: sourceCount })
                                    : t('timeline.viewSources')}
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <MemorySourcesDrawer
        memory={activeDrawerMemory}
        characterId={characterId}
        onClose={() => setDrawerMemory(null)}
      />
    </div>
  );
}

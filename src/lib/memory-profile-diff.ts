import type { CharacterMemoryProfile } from '@/lib/memory-profile';
import { diffText, type TextDiff } from '@/lib/text-diff';

export const PROFILE_DIFF_FIELDS = [
  'relationship_state',
  'recent_story_state',
  'emotional_baseline',
  'open_threads',
  'user_profile_summary',
  'pinned_summary',
] as const;

export type ProfileDiffFieldKey = typeof PROFILE_DIFF_FIELDS[number];
export type ProfileFieldDiffStatus = 'added' | 'removed' | 'changed' | 'unchanged';

export interface ProfileTextFieldDiff {
  key: Exclude<ProfileDiffFieldKey, 'open_threads'>;
  kind: 'text';
  status: ProfileFieldDiffStatus;
  before: string;
  after: string;
  textDiff: TextDiff;
}

export interface ProfileThreadsFieldDiff {
  key: 'open_threads';
  kind: 'threads';
  status: ProfileFieldDiffStatus;
  before: string[];
  after: string[];
  added: string[];
  removed: string[];
  unchanged: string[];
}

export type ProfileFieldDiff = ProfileTextFieldDiff | ProfileThreadsFieldDiff;

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeThreads(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function classifyTextStatus(before: string, after: string): ProfileFieldDiffStatus {
  if (before === after) return 'unchanged';
  if (!before && after) return 'added';
  if (before && !after) return 'removed';
  return 'changed';
}

function classifyThreadsStatus(
  before: readonly string[],
  after: readonly string[],
  added: readonly string[],
  removed: readonly string[],
): ProfileFieldDiffStatus {
  if (added.length === 0 && removed.length === 0) return 'unchanged';
  if (before.length === 0 && after.length > 0) return 'added';
  if (before.length > 0 && after.length === 0) return 'removed';
  return 'changed';
}

export function diffMemoryProfileSnapshots(
  beforeProfile: Partial<CharacterMemoryProfile> | null | undefined,
  afterProfile: Partial<CharacterMemoryProfile> | null | undefined,
): ProfileFieldDiff[] {
  return PROFILE_DIFF_FIELDS.map(field => {
    if (field === 'open_threads') {
      const before = normalizeThreads(beforeProfile?.open_threads);
      const after = normalizeThreads(afterProfile?.open_threads);
      const beforeSet = new Set(before);
      const afterSet = new Set(after);
      const added = after.filter(item => !beforeSet.has(item));
      const removed = before.filter(item => !afterSet.has(item));
      const unchanged = after.filter(item => beforeSet.has(item));
      return {
        key: 'open_threads',
        kind: 'threads',
        status: classifyThreadsStatus(before, after, added, removed),
        before,
        after,
        added,
        removed,
        unchanged,
      };
    }

    const before = normalizeText(beforeProfile?.[field]);
    const after = normalizeText(afterProfile?.[field]);
    return {
      key: field,
      kind: 'text',
      status: classifyTextStatus(before, after),
      before,
      after,
      textDiff: diffText(before, after),
    };
  });
}

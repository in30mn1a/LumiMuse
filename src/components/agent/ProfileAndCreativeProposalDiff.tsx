'use client';

import type React from 'react';
import {
  assertNever,
  type CreativeItemCreateAfter,
  type CreativeItemCreationBefore,
  type CreativeItemDeletionBefore,
  type CreativeItemSnapshot,
  type CreativeItemUpdateAfter,
  type CreativeKind,
  type MemoryProfileAfter,
  type MemoryProfileBusinessSnapshot,
  type MemoryProfileRollbackBefore,
  type MemoryProfileUpdateBefore,
  type ProposalItemDescriptor,
} from '@/lib/agent/proposal-descriptor';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { parseStoredTimestamp } from '@/lib/memory-time-cutoff';

export type ProfileAndCreativeDescriptor = Extract<ProposalItemDescriptor, {
  kind:
    | 'memory_profile_update'
    | 'memory_profile_rollback'
    | 'creative_item_create'
    | 'creative_item_update'
    | 'creative_item_delete';
}>;

/** 由 ProposalCardItem 传入的共用小组件，复用同一套样式且不产生循环依赖。 */
export interface ProfileAndCreativeDiffShared {
  Labeled: (props: { label: string; children: React.ReactNode }) => React.ReactElement;
  ContentDiff: (props: { before: string; after: string }) => React.ReactElement;
}

const BOX_CLASS = 'whitespace-pre-wrap rounded-lg border border-border-light bg-surface px-2.5 py-2 leading-relaxed [overflow-wrap:anywhere]';

const PROFILE_TEXT_FIELDS = [
  'profile_name',
  'relationship_state',
  'recent_story_state',
  'emotional_baseline',
  'user_profile_summary',
  'pinned_summary',
] as const;

const PROFILE_FIELD_LABEL_KEYS: Record<string, string> = {
  profile_name: 'settings.memoryProfileFieldName',
  relationship_state: 'settings.memoryProfileFieldRelationship',
  recent_story_state: 'settings.memoryProfileFieldStory',
  emotional_baseline: 'settings.memoryProfileFieldEmotion',
  open_threads: 'settings.memoryProfileFieldThreads',
  user_profile_summary: 'settings.memoryProfileFieldUser',
  pinned_summary: 'settings.memoryProfileFieldPinned',
};

type ThreadEntry = { text: string; state: 'kept' | 'added' | 'removed' };

function ThreadList({ entries, order }: { entries: readonly ThreadEntry[]; order: 'before' | 'after' }) {
  return (
    <ul className="space-y-0.5" data-threads-order={order}>
      {entries.map((entry, index) => (
        <li key={`${index}:${entry.state}:${entry.text}`} data-thread-state={entry.state}>
          {entry.state === 'added' ? (
            <ins className="font-medium text-emerald-800 no-underline dark:text-emerald-200">+ {entry.text}</ins>
          ) : entry.state === 'removed' ? (
            <del className="text-text-muted decoration-danger/60">− {entry.text}</del>
          ) : (
            <span>{entry.text}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function OpenThreadsDiff({
  before,
  after,
  shared,
}: {
  before: readonly string[];
  after: readonly string[];
  shared: ProfileAndCreativeDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled } = shared;
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const beforeKept = before.filter(text => afterSet.has(text));
  const afterKept = after.filter(text => beforeSet.has(text));
  const reordered = !sameStringList(beforeKept, afterKept);

  const afterOrdered: ThreadEntry[] = [
    ...after.map(text => ({ text, state: beforeSet.has(text) ? 'kept' as const : 'added' as const })),
    ...before.filter(text => !afterSet.has(text)).map(text => ({ text, state: 'removed' as const })),
  ];
  const beforeOrdered: ThreadEntry[] = before.map(text => ({
    text,
    state: afterSet.has(text) ? 'kept' : 'removed',
  }));

  return (
    <Labeled label={t('settings.memoryProfileFieldThreads')}>
      <div className="space-y-1.5 leading-relaxed [overflow-wrap:anywhere]" data-open-threads="" data-threads-reordered={reordered ? 'true' : 'false'}>
        {reordered ? (
          <>
            <p className="text-[11px] font-medium text-amber-700 dark:text-amber-300" data-threads-reorder-note="">
              {t('agent.proposal.profile.threadsReordered')}
            </p>
            <div className="space-y-0.5">
              <p className="text-[11px] text-text-muted">{t('agent.proposal.profile.threadsBeforeOrder')}</p>
              <ThreadList entries={beforeOrdered} order="before" />
            </div>
            <div className="space-y-0.5">
              <p className="text-[11px] text-text-muted">{t('agent.proposal.profile.threadsAfterOrder')}</p>
              <ThreadList entries={afterOrdered} order="after" />
            </div>
          </>
        ) : afterOrdered.length > 0 ? (
          <ThreadList entries={afterOrdered} order="after" />
        ) : (
          <p className="text-text-muted">{t('agent.proposal.none')}</p>
        )}
      </div>
    </Labeled>
  );
}

function SnapshotFieldsDiff({
  before,
  after,
  shared,
}: {
  before: MemoryProfileBusinessSnapshot;
  after: MemoryProfileBusinessSnapshot;
  shared: ProfileAndCreativeDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled, ContentDiff } = shared;
  return (
    <div className="space-y-2">
      {PROFILE_TEXT_FIELDS.map(field => (
        before[field] !== after[field] && (
          <Labeled key={field} label={t(PROFILE_FIELD_LABEL_KEYS[field])}>
            <div data-profile-field={field}>
              <ContentDiff before={before[field]} after={after[field]} />
            </div>
          </Labeled>
        )
      ))}
      {!sameStringList(before.open_threads, after.open_threads) && (
        <OpenThreadsDiff before={before.open_threads} after={after.open_threads} shared={shared} />
      )}
    </div>
  );
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function MemoryProfileUpdateDiff({
  before,
  after,
  shared,
}: {
  before: MemoryProfileUpdateBefore;
  after: MemoryProfileAfter;
  shared: ProfileAndCreativeDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled, ContentDiff } = shared;
  const base = before.snapshot;
  return (
    <div className="space-y-2" data-memory-profile-update={before.character_id}>
      <p className="font-medium [overflow-wrap:anywhere]">
        {formatTemplate(t('agent.proposal.character'), { name: before.character_name || before.character_id })}
      </p>
      {!before.existed && (
        <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-1.5 text-[11px] text-emerald-800 dark:text-emerald-200" data-profile-init="">
          {t('agent.proposal.profile.initHint')}
        </p>
      )}
      {!before.existed ? (
        <div className="space-y-2">
          {PROFILE_TEXT_FIELDS.map(field => (
            after[field] !== undefined && (
              <Labeled key={field} label={t(PROFILE_FIELD_LABEL_KEYS[field])}>
                <p className={BOX_CLASS} data-profile-field={field}>{after[field] || '—'}</p>
              </Labeled>
            )
          ))}
          {after.open_threads !== undefined && (
            <Labeled label={t('settings.memoryProfileFieldThreads')}>
              <ul className="space-y-0.5 rounded-lg border border-border-light bg-surface px-2.5 py-2 leading-relaxed [overflow-wrap:anywhere]" data-open-threads="">
                {after.open_threads.length > 0
                  ? after.open_threads.map((text, index) => <li key={index}><ins className="text-emerald-800 no-underline dark:text-emerald-200">{text}</ins></li>)
                  : <li className="text-text-muted">{t('agent.proposal.none')}</li>}
              </ul>
            </Labeled>
          )}
        </div>
      ) : base ? (
        <div className="space-y-2">
          {PROFILE_TEXT_FIELDS.map(field => (
            after[field] !== undefined && (
              <Labeled key={field} label={t(PROFILE_FIELD_LABEL_KEYS[field])}>
                <div data-profile-field={field}>
                  <ContentDiff before={base[field]} after={after[field] ?? ''} />
                </div>
              </Labeled>
            )
          ))}
          {after.open_threads !== undefined && (
            <OpenThreadsDiff before={base.open_threads} after={after.open_threads} shared={shared} />
          )}
        </div>
      ) : null}
    </div>
  );
}

function MemoryProfileRollbackDiff({
  before,
  shared,
}: {
  before: MemoryProfileRollbackBefore;
  shared: ProfileAndCreativeDiffShared;
}) {
  const { t } = useTranslation();
  const { target_version: version } = before;
  const createdAtMs = parseStoredTimestamp(version.created_at);
  const timeText = createdAtMs !== null ? new Date(createdAtMs).toLocaleString() : version.created_at;
  return (
    <div className="space-y-2" data-memory-profile-rollback={before.character_id}>
      <p className="font-medium [overflow-wrap:anywhere]">
        {formatTemplate(t('agent.proposal.character'), { name: before.character_name || before.character_id })}
        {' · '}
        <span data-profile-target-version={version.version_number}>
          {formatTemplate(t('agent.proposal.profile.rollbackTarget'), { version: version.version_number, id: version.id })}
        </span>
      </p>
      <p className="text-[11px] leading-relaxed text-text-muted">
        {formatTemplate(t('agent.proposal.profile.versionTime'), { time: timeText })}
        {version.reason && ` · ${formatTemplate(t('agent.proposal.profile.versionReason'), { reason: version.reason })}`}
      </p>
      <SnapshotFieldsDiff before={before.current} after={version.snapshot} shared={shared} />
      <p className="text-[11px] text-text-muted">{t('agent.proposal.profile.rollbackHint')}</p>
    </div>
  );
}

function creativeKindLabel(kind: CreativeKind, t: (key: string) => string): string {
  return kind === 'behavior_pill' ? t('agent.proposal.creative.pillKind') : t('agent.proposal.creative.artistKind');
}

function creativeBody(item: { content?: string; tags?: string }, kind: CreativeKind): string {
  return kind === 'behavior_pill' ? (item.content ?? '') : (item.tags ?? '');
}

function CreativeItemCreateDiff({
  before,
  after,
  shared,
}: {
  before: CreativeItemCreationBefore;
  after: CreativeItemCreateAfter;
  shared: ProfileAndCreativeDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled } = shared;
  return (
    <div className="space-y-2" data-creative-create={before.id}>
      <p className="font-medium [overflow-wrap:anywhere]" data-creative-title="">
        {formatTemplate(t('agent.proposal.creative.kindTitle'), { kind: creativeKindLabel(before.kind, t), name: after.name })}
      </p>
      <Labeled label={before.kind === 'behavior_pill' ? t('agent.proposal.field.content') : t('agent.proposal.field.tags')}>
        <p className={BOX_CLASS} data-creative-body="">{creativeBody(after, before.kind) || '—'}</p>
      </Labeled>
      <p className="text-[11px] text-text-muted">{t('agent.proposal.creative.createHint')}</p>
    </div>
  );
}

function CreativeItemUpdateDiff({
  before,
  after,
  shared,
}: {
  before: { kind: CreativeKind; item: CreativeItemSnapshot };
  after: CreativeItemUpdateAfter;
  shared: ProfileAndCreativeDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled, ContentDiff } = shared;
  const kindLabel = creativeKindLabel(before.kind, t);
  return (
    <div className="space-y-2" data-creative-update={before.item.id}>
      {after.name !== undefined ? (
        <Labeled label={`${kindLabel} · ${t('agent.proposal.field.name')}`}>
          <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]" data-creative-name="">
            <del className="text-text-muted decoration-danger/60">{before.item.name || '—'}</del>
            <span className="px-1.5 text-text-muted" aria-hidden="true">→</span>
            <ins className="font-medium text-emerald-800 no-underline dark:text-emerald-200">{after.name}</ins>
          </p>
        </Labeled>
      ) : (
        <p className="font-medium [overflow-wrap:anywhere]" data-creative-title="">
          {formatTemplate(t('agent.proposal.creative.kindTitle'), { kind: kindLabel, name: before.item.name })}
        </p>
      )}
      {(before.kind === 'behavior_pill' ? after.content !== undefined : after.tags !== undefined) && (
        <Labeled label={before.kind === 'behavior_pill' ? t('agent.proposal.field.content') : t('agent.proposal.field.tags')}>
          <div data-creative-body="">
            <ContentDiff before={creativeBody(before.item, before.kind)} after={creativeBody(after, before.kind)} />
          </div>
        </Labeled>
      )}
    </div>
  );
}

function CreativeItemDeleteDiff({
  before,
}: {
  before: CreativeItemDeletionBefore;
}) {
  const { t } = useTranslation();
  const { item } = before;
  return (
    <div className="space-y-1.5" data-creative-delete={item.id}>
      <div className="space-y-1 rounded-lg border border-border-light bg-surface-2/40 px-2.5 py-2 text-text-secondary">
        <p className="font-medium text-text-primary [overflow-wrap:anywhere]" data-creative-title="">
          {formatTemplate(t('agent.proposal.creative.kindTitle'), { kind: creativeKindLabel(before.kind, t), name: item.name || '—' })}
        </p>
        <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{creativeBody(item, before.kind) || '—'}</p>
      </div>
      <p className="text-[11px] text-text-muted">{t('agent.proposal.creative.deleteHint')}</p>
    </div>
  );
}

export function ProfileAndCreativeProposalDiff({
  descriptor,
  shared,
}: {
  descriptor: ProfileAndCreativeDescriptor;
  shared: ProfileAndCreativeDiffShared;
}) {
  switch (descriptor.kind) {
    case 'memory_profile_update':
      return <MemoryProfileUpdateDiff before={descriptor.before} after={descriptor.after} shared={shared} />;
    case 'memory_profile_rollback':
      return <MemoryProfileRollbackDiff before={descriptor.before} shared={shared} />;
    case 'creative_item_create':
      return <CreativeItemCreateDiff before={descriptor.before} after={descriptor.after} shared={shared} />;
    case 'creative_item_update':
      return <CreativeItemUpdateDiff before={descriptor.before} after={descriptor.after} shared={shared} />;
    case 'creative_item_delete':
      return <CreativeItemDeleteDiff before={descriptor.before} />;
    default:
      return assertNever(descriptor);
  }
}

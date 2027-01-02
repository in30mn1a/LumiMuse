'use client';

import type React from 'react';
import {
  assertNever,
  type CharacterConfigAfter,
  type CharacterConfigBefore,
  type CharacterGroupLayoutBefore,
  type CharacterLayoutSnapshotEntry,
  type ConversationAfter,
  type ConversationBefore,
  type PresetCreationAfter,
  type PresetInfoAfter,
  type PresetInfoBefore,
  type ProposalItemDescriptor,
} from '@/lib/agent/proposal-descriptor';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import type { MemoryChatInjectionMode } from '@/types';

type WorkspaceDescriptor = Extract<ProposalItemDescriptor, {
  kind:
    | 'preset_info_update'
    | 'preset_create'
    | 'character_config_update'
    | 'character_group_rename'
    | 'character_group_layout'
    | 'conversation_update';
}>;

/** 由 ProposalCardItem 传入的共用小组件，保证样式一致且不产生循环依赖。 */
export interface WorkspaceDiffShared {
  Labeled: (props: { label: string; children: React.ReactNode }) => React.ReactElement;
  ContentDiff: (props: { before: string; after: string }) => React.ReactElement;
}

const BOX_CLASS = 'whitespace-pre-wrap rounded-lg border border-border-light bg-surface px-2.5 py-2 leading-relaxed [overflow-wrap:anywhere]';

function ScalarArrow({
  shared,
  label,
  before,
  after,
  dataAttr,
}: {
  shared: WorkspaceDiffShared;
  label: string;
  before: string;
  after: string;
  dataAttr: string;
}) {
  const { Labeled } = shared;
  return (
    <Labeled label={label}>
      <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]" data-workspace-field={dataAttr}>
        <del className="text-text-muted decoration-danger/60">{before}</del>
        <span className="px-1.5 text-text-muted" aria-hidden="true">→</span>
        <ins className="font-medium text-emerald-800 no-underline dark:text-emerald-200">{after}</ins>
      </p>
    </Labeled>
  );
}

/** 备用开场白：修改时逐条编号对比修改前/修改后；新建角色（before 省略）时逐条列出。空列表显示「无」。 */
export function AlternateGreetingsDiff({
  before,
  after,
  shared,
}: {
  before?: string[];
  after: string[];
  shared: WorkspaceDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled } = shared;
  const none = t('agent.proposal.none');
  return (
    <Labeled label={t('agent.proposal.field.alternate_greetings')}>
      <div className="space-y-1.5 leading-relaxed [overflow-wrap:anywhere]" data-alternate-greetings="">
        {before === undefined ? (
          after.length > 0 ? (
            <ol className="space-y-1">
              {after.map((text, index) => (
                <li key={index} data-alt-greeting={index + 1} className="rounded-lg border border-border-light bg-surface px-2.5 py-1.5">
                  <span className="mr-1.5 text-[11px] text-text-muted">#{index + 1}</span>
                  <span className="whitespace-pre-wrap">{text || '—'}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-text-muted">{none}</p>
          )
        ) : before.length === 0 && after.length === 0 ? (
          <p className="text-text-muted">{none}</p>
        ) : (
          <ul className="space-y-1.5">
            {Array.from({ length: Math.max(before.length, after.length) }, (_, index) => {
              const b = before[index];
              const a = after[index];
              return (
                <li key={index} data-alt-greeting={index + 1} className="rounded-lg border border-border-light bg-surface px-2.5 py-1.5">
                  <div className="mb-0.5 text-[11px] text-text-muted">#{index + 1}</div>
                  {b === a ? (
                    <p className="whitespace-pre-wrap">{a}</p>
                  ) : (
                    <p className="whitespace-pre-wrap">
                      <del className="text-text-muted decoration-danger/60">{b !== undefined ? (b || '—') : none}</del>
                      <span className="px-1.5 text-text-muted" aria-hidden="true">→</span>
                      <ins className="font-medium text-emerald-800 no-underline dark:text-emerald-200">{a !== undefined ? (a || '—') : none}</ins>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Labeled>
  );
}

function PresetInfoChange({ before, after, shared }: { before: PresetInfoBefore; after: PresetInfoAfter; shared: WorkspaceDiffShared }) {
  const { t } = useTranslation();
  const none = t('agent.proposal.none');
  return (
    <div className="space-y-2" data-preset-info={before.preset_id}>
      <p className="font-medium [overflow-wrap:anywhere]">{formatTemplate(t('agent.proposal.preset'), { name: before.preset_name })}</p>
      {after.name !== undefined && (
        <ScalarArrow shared={shared} label={t('agent.proposal.field.name')} before={before.name} after={after.name} dataAttr="name" />
      )}
      {after.description !== undefined && (
        <ScalarArrow
          shared={shared}
          label={t('agent.proposal.presetDescription')}
          before={before.description || none}
          after={after.description || none}
          dataAttr="description"
        />
      )}
    </div>
  );
}

function PresetCreateChange({ after, shared }: { after: PresetCreationAfter; shared: WorkspaceDiffShared }) {
  const { t } = useTranslation();
  const { Labeled } = shared;
  const onOff = (value: boolean) => (value ? t('agent.proposal.presetEnabledOn') : t('agent.proposal.presetEnabledOff'));
  return (
    <div className="space-y-2" data-preset-create="">
      <p className="font-medium [overflow-wrap:anywhere]">{formatTemplate(t('agent.proposal.preset'), { name: after.name })}</p>
      <p className="text-[11px] leading-relaxed text-text-muted">{t('agent.proposal.presetCreateHint')}</p>
      <Labeled label={t('agent.proposal.presetDescription')}>
        <p className={BOX_CLASS}>{after.description || '—'}</p>
      </Labeled>
      <Labeled label={t('agent.proposal.presetStripTags')}>
        <p className={BOX_CLASS} data-preset-strip="">
          {`${t('agent.proposal.presetStoryPlotStrip')}：${onOff(after.story_plot_strip)} · ${after.strip_tags.length > 0 ? after.strip_tags.join(', ') : t('agent.proposal.presetStripTagsEmpty')}`}
        </p>
      </Labeled>
      <Labeled label={formatTemplate(t('agent.proposal.presetCreateEntries'), { count: after.entries.length })}>
        {after.entries.length > 0 ? (
          <div className="space-y-1.5" data-preset-create-entries="">
            {after.entries.map((entry, index) => {
              const metaParts = [
                `${t('agent.proposal.presetRole')}：${entry.role}`,
                `${t('agent.proposal.presetEnabled')}：${onOff(entry.enabled)}`,
                `${t('agent.proposal.presetSortOrder')}：#${entry.sort_order}`,
                `${t('agent.proposal.presetInjectionPosition')}：${entry.injection_position === 1 ? t('agent.proposal.presetPosInChat') : t('agent.proposal.presetPosRelative')}`,
              ];
              if (entry.injection_position === 1) {
                metaParts.push(`${t('agent.proposal.presetInjectionDepth')}：${entry.injection_depth}`);
                metaParts.push(`${t('agent.proposal.presetInjectionOrder')}：${entry.injection_order}`);
              }
              if (entry.is_marker) {
                metaParts.push(`${t('agent.proposal.presetMarkerKey')}：${entry.marker_key ?? '—'}`);
              }
              return (
                <div key={index} className="space-y-1 rounded-lg border border-border-light bg-surface px-2.5 py-2" data-preset-initial-entry={index + 1}>
                  <p className="font-medium [overflow-wrap:anywhere]">{`${index + 1}. ${entry.name}`}</p>
                  <p className="text-[11px] leading-relaxed text-text-muted" data-preset-entry-meta={index + 1}>{metaParts.join(' · ')}</p>
                  {!entry.is_marker && (
                    <p className="whitespace-pre-wrap leading-relaxed text-text-secondary [overflow-wrap:anywhere]">{entry.content || '—'}</p>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-text-muted">{t('agent.proposal.presetNoEntries')}</p>
        )}
      </Labeled>
    </div>
  );
}

// 与 prompt-presets.ts 的 PRESET_ID_NONE 一致；不运行时 import 该文件以免把 better-sqlite3 带进客户端 bundle
const PRESET_NONE_SENTINEL = '__none__';

function presetDisplayName(id: string | null | undefined, presetNames: Record<string, string>, noneLabel: string): string {
  const trimmed = (id ?? '').trim();
  if (!trimmed || trimmed === PRESET_NONE_SENTINEL) return noneLabel;
  const name = Object.hasOwn(presetNames, trimmed) ? presetNames[trimmed] : undefined;
  return name ? `${name}（${trimmed.slice(0, 8)}…）` : trimmed;
}

function CharacterConfigChange({
  before,
  after,
  shared,
}: {
  before: CharacterConfigBefore;
  after: CharacterConfigAfter;
  shared: WorkspaceDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled } = shared;
  const presetNames = before.preset_names ?? {};
  const noneLabel = t('agent.proposal.config.noPreset');
  const presetLabel = (id: string | null | undefined) => presetDisplayName(id, presetNames, noneLabel);
  const modeLabel = (mode: MemoryChatInjectionMode) => t(`editor.memoryChatInjectionMode${mode[0].toUpperCase()}${mode.slice(1)}`);
  const renderBindings = (bindings: Array<{ model: string; preset_id: string }>) => (
    bindings.length > 0 ? (
      <ul className="space-y-0.5">
        {bindings.map(binding => (
          <li key={binding.model} data-binding-model={binding.model}>
            {`${binding.model} → ${presetLabel(binding.preset_id)}`}
          </li>
        ))}
      </ul>
    ) : (
      <span className="text-text-muted">{t('agent.proposal.none')}</span>
    )
  );
  return (
    <div className="space-y-2" data-character-config={before.id}>
      <p className="font-medium [overflow-wrap:anywhere]">{formatTemplate(t('agent.proposal.character'), { name: before.name || before.id })}</p>
      {after.active_preset_id !== undefined && (
        <ScalarArrow
          shared={shared}
          label={t('agent.proposal.config.activePreset')}
          before={presetLabel(before.snapshot.active_preset_id)}
          after={presetLabel(after.active_preset_id)}
          dataAttr="active_preset_id"
        />
      )}
      {after.model_preset_bindings !== undefined && (
        <Labeled label={t('agent.proposal.config.modelPresetBindings')}>
          <div className="space-y-1 leading-relaxed [overflow-wrap:anywhere]" data-workspace-field="model_preset_bindings">
            <div className="rounded-lg border border-border-light bg-surface-2/40 px-2.5 py-1.5 text-text-muted">{renderBindings(before.snapshot.model_preset_bindings)}</div>
            <div className="rounded-lg border border-border-light bg-surface px-2.5 py-1.5 text-emerald-800 dark:text-emerald-200">{renderBindings(after.model_preset_bindings)}</div>
          </div>
        </Labeled>
      )}
      {after.memory_chat_injection_mode !== undefined && (
        <ScalarArrow
          shared={shared}
          label={t('editor.memoryChatInjectionMode')}
          before={modeLabel(before.snapshot.memory_chat_injection_mode)}
          after={modeLabel(after.memory_chat_injection_mode)}
          dataAttr="memory_chat_injection_mode"
        />
      )}
      {after.reply_suggestions_enabled !== undefined && (
        <ScalarArrow
          shared={shared}
          label={t('editor.replySuggestions')}
          before={before.snapshot.reply_suggestions_enabled ? t('agent.proposal.presetEnabledOn') : t('agent.proposal.presetEnabledOff')}
          after={after.reply_suggestions_enabled ? t('agent.proposal.presetEnabledOn') : t('agent.proposal.presetEnabledOff')}
          dataAttr="reply_suggestions_enabled"
        />
      )}
    </div>
  );
}

function LayoutEntries({
  layout,
  characterNames,
}: {
  layout: CharacterLayoutSnapshotEntry[];
  characterNames: Record<string, string>;
}) {
  const { t } = useTranslation();
  const nameOf = (id: string) => (Object.hasOwn(characterNames, id) ? characterNames[id] : id);
  return (
    <ul className="space-y-0.5 rounded-lg border border-border-light bg-surface px-2.5 py-1.5 leading-relaxed [overflow-wrap:anywhere]">
      {layout.map((entry, index) => (
        entry.type === 'group' ? (
          <li key={`group:${entry.id}`} data-layout-group={entry.id}>
            <span className="mr-1 text-[11px] text-text-muted">[{t('agent.proposal.config.groupTag')}]</span>
            <span className="font-medium">{entry.name}</span>
            {`：${entry.members.map(nameOf).join('、')}`}
          </li>
        ) : (
          <li key={`char:${entry.id}`} data-layout-character={entry.id}>
            <span className="mr-1 text-[11px] text-text-muted">[{t('agent.proposal.config.topLevelTag')}]</span>
            {nameOf(entry.id)}
          </li>
        )
      ))}
      {layout.length === 0 && <li className="text-text-muted">{t('agent.proposal.none')}</li>}
    </ul>
  );
}

function GroupLayoutChange({
  before,
  after,
  shared,
}: {
  before: CharacterGroupLayoutBefore;
  after: { layout: CharacterLayoutSnapshotEntry[] };
  shared: WorkspaceDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled } = shared;
  const characterNames = before.character_names ?? {};
  const movedIds = before.moved_character_ids ?? Object.keys(characterNames);
  const names = movedIds
    .map(id => (Object.hasOwn(characterNames, id) ? characterNames[id] : id))
    .filter(Boolean);
  const action = before.action;
  const summaryText = action
    ? action.kind === 'move_to_group'
      ? formatTemplate(t('agent.proposal.config.actionMoveToGroup'), { count: action.count, name: action.group_name })
      : action.kind === 'create_group'
      ? formatTemplate(t('agent.proposal.config.actionCreateGroup'), { count: action.count, name: action.group_name })
      : formatTemplate(t('agent.proposal.config.actionMoveToTop'), { count: action.count })
    : (before.summary_action ?? '');
  return (
    <div className="space-y-2" data-character-group-layout="">
      <p className="font-medium">{t('agent.proposal.op.characterGroupLayout')}</p>
      <p className="text-text-secondary" data-layout-summary-action="">{summaryText}</p>
      {names.length > 0 && (
        <p className="text-[11px] text-text-muted [overflow-wrap:anywhere]">
          {formatTemplate(t('agent.proposal.config.affectedCharacters'), { count: names.length, names: names.join('、') })}
        </p>
      )}
      <Labeled label={t('agent.proposal.config.layoutBefore')}>
        <div data-layout-view="before"><LayoutEntries layout={before.layout} characterNames={characterNames} /></div>
      </Labeled>
      <Labeled label={t('agent.proposal.config.layoutAfter')}>
        <div data-layout-view="after"><LayoutEntries layout={after.layout} characterNames={characterNames} /></div>
      </Labeled>
    </div>
  );
}

function ConversationChange({
  before,
  after,
  shared,
}: {
  before: ConversationBefore;
  after: ConversationAfter;
  shared: WorkspaceDiffShared;
}) {
  const { t } = useTranslation();
  const onOff = (value: boolean) => (value ? t('agent.proposal.presetEnabledOn') : t('agent.proposal.presetEnabledOff'));
  return (
    <div className="space-y-2" data-conversation-update={before.id}>
      <p className="font-medium [overflow-wrap:anywhere]">
        {formatTemplate(t('agent.proposal.conversationTitle'), { title: before.title || before.id })}
        {' · '}
        {formatTemplate(t('agent.proposal.character'), { name: before.character_name || before.character_id })}
      </p>
      {after.title !== undefined && (
        <ScalarArrow
          shared={shared}
          label={t('agent.proposal.conversationTitleLabel')}
          before={before.title || '—'}
          after={after.title}
          dataAttr="title"
        />
      )}
      {after.ignore_memory !== undefined && (
        <ScalarArrow
          shared={shared}
          label={t('agent.proposal.conversationIgnoreMemory')}
          before={onOff(before.ignore_memory)}
          after={onOff(after.ignore_memory)}
          dataAttr="ignore_memory"
        />
      )}
      {after.ignore_memory === true && (
        <p className="text-[11px] text-text-muted">{t('agent.proposal.conversationIgnoreHint')}</p>
      )}
    </div>
  );
}

export function WorkspaceProposalDiff({ descriptor, shared }: { descriptor: WorkspaceDescriptor; shared: WorkspaceDiffShared }) {
  const { t } = useTranslation();
  switch (descriptor.kind) {
    case 'preset_info_update':
      return <PresetInfoChange before={descriptor.before} after={descriptor.after} shared={shared} />;
    case 'preset_create':
      return <PresetCreateChange after={descriptor.after} shared={shared} />;
    case 'character_config_update':
      return <CharacterConfigChange before={descriptor.before} after={descriptor.after} shared={shared} />;
    case 'character_group_rename':
      return (
        <div className="space-y-2" data-character-group-rename={descriptor.before.id}>
          <p className="font-medium [overflow-wrap:anywhere]">
            {formatTemplate(t('agent.proposal.config.groupLabel'), { name: descriptor.before.name })}
          </p>
          <ScalarArrow
            shared={shared}
            label={t('agent.proposal.field.name')}
            before={descriptor.before.name}
            after={descriptor.after.name}
            dataAttr="group_name"
          />
        </div>
      );
    case 'character_group_layout':
      return <GroupLayoutChange before={descriptor.before} after={descriptor.after} shared={shared} />;
    case 'conversation_update':
      return <ConversationChange before={descriptor.before} after={descriptor.after} shared={shared} />;
    default:
      return assertNever(descriptor);
  }
}

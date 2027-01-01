'use client';

import type React from 'react';
import type {
  CharacterTaskModelsAfter,
  CharacterTaskModelsBefore,
  PresetTextEdit,
  TaskModelPromptAfter,
  TaskModelPromptBefore,
} from '@/lib/agent/proposal-descriptor';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';

/** 由 ProposalCardItem 传入的共用小组件，保证与记忆/预设卡片一致的样式且不产生循环依赖。 */
export interface TaskModelDiffShared {
  Labeled: (props: { label: string; children: React.ReactNode }) => React.ReactElement;
  ContentDiff: (props: { before: string; after: string }) => React.ReactElement;
  PresetEdits: (props: { edits: readonly PresetTextEdit[] }) => React.ReactElement;
}

function ScalarArrow({
  Labeled,
  label,
  before,
  after,
  dataAttr,
}: {
  Labeled: TaskModelDiffShared['Labeled'];
  label: string;
  before: string;
  after: string;
  dataAttr?: string;
}) {
  return (
    <Labeled label={label}>
      <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]" data-task-model-field={dataAttr}>
        <del className="text-text-muted decoration-danger/60">{before}</del>
        <span className="px-1.5 text-text-muted" aria-hidden="true">→</span>
        <ins className="font-medium text-emerald-800 no-underline dark:text-emerald-200">{after}</ins>
      </p>
    </Labeled>
  );
}

function ReasoningMapDiff({
  shared,
  label,
  beforeMap,
  patch,
  fieldKey,
}: {
  shared: TaskModelDiffShared;
  label: string;
  beforeMap: Record<string, string>;
  patch: Record<string, string | null>;
  fieldKey: string;
}) {
  const { t } = useTranslation();
  const { Labeled } = shared;
  const formatEffort = (value: string | null | undefined, isBefore: boolean) => {
    if (value === null || value === undefined) {
      if (isBefore) return t('agent.taskModel.reasoningUnset');
      return t('agent.taskModel.reasoningRemove');
    }
    return value;
  };
  return (
    <Labeled label={label}>
      <ul className="space-y-1 leading-relaxed [overflow-wrap:anywhere]" data-task-model-field={fieldKey}>
        {Object.entries(patch).map(([model, effort]) => {
          // 只用自有属性：模型名为 toString / valueOf 时不得读到原型链上的函数
          const beforeEffort = Object.hasOwn(beforeMap, model) ? beforeMap[model] : undefined;
          return (
            <li key={model} data-reasoning-model={model}>
              <span className="font-medium text-text-primary">{model}</span>
              <span className="px-1.5 text-text-muted">:</span>
              <del className="text-text-muted decoration-danger/60">{formatEffort(beforeEffort, true)}</del>
              <span className="px-1.5 text-text-muted" aria-hidden="true">→</span>
              <ins className="font-medium text-emerald-800 no-underline dark:text-emerald-200">{formatEffort(effort, false)}</ins>
            </li>
          );
        })}
      </ul>
    </Labeled>
  );
}

function CharacterTaskModelsChange({
  before,
  after,
  shared,
}: {
  before: CharacterTaskModelsBefore;
  after: CharacterTaskModelsAfter;
  shared: TaskModelDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled } = shared;
  const providerLabel = (id: string) => {
    const trimmed = id.trim();
    if (!trimmed) return t('agent.taskModel.useMainProvider');
    const name = before.provider_names && Object.hasOwn(before.provider_names, trimmed)
      ? before.provider_names[trimmed]
      : undefined;
    return name ? `${name}（${trimmed}）` : trimmed;
  };
  const modelLabel = (value: string, fallbackKey: string) => {
    const trimmed = value.trim();
    return trimmed || t(fallbackKey);
  };
  return (
    <div className="space-y-2" data-character-task-models={before.id}>
      <p className="font-medium [overflow-wrap:anywhere]">
        {formatTemplate(t('agent.proposal.character'), { name: before.name || before.id })}
      </p>
      {after.background_provider_id !== undefined && (
        <ScalarArrow
          Labeled={Labeled}
          label={t('editor.taskProvider')}
          before={providerLabel(before.snapshot.background_provider_id)}
          after={providerLabel(after.background_provider_id)}
          dataAttr="background_provider_id"
        />
      )}
      {after.background_model !== undefined && (
        <ScalarArrow
          Labeled={Labeled}
          label={t('editor.backgroundModel')}
          before={modelLabel(before.snapshot.background_model, 'agent.taskModel.useMainModel')}
          after={modelLabel(after.background_model, 'agent.taskModel.useMainModel')}
          dataAttr="background_model"
        />
      )}
      {after.image_prompt_model !== undefined && (
        <ScalarArrow
          Labeled={Labeled}
          label={t('editor.imagePromptModel')}
          before={modelLabel(before.snapshot.image_prompt_model, 'agent.taskModel.followBackgroundModel')}
          after={modelLabel(after.image_prompt_model, 'agent.taskModel.followBackgroundModel')}
          dataAttr="image_prompt_model"
        />
      )}
      {after.background_reasoning_by_model && Object.keys(after.background_reasoning_by_model).length > 0 && (
        <ReasoningMapDiff
          shared={shared}
          label={t('agent.taskModel.reasoningBackground')}
          beforeMap={before.snapshot.background_reasoning_by_model}
          patch={after.background_reasoning_by_model}
          fieldKey="background_reasoning_by_model"
        />
      )}
      {after.image_prompt_reasoning_by_model && Object.keys(after.image_prompt_reasoning_by_model).length > 0 && (
        <ReasoningMapDiff
          shared={shared}
          label={t('agent.taskModel.reasoningImagePrompt')}
          beforeMap={before.snapshot.image_prompt_reasoning_by_model}
          patch={after.image_prompt_reasoning_by_model}
          fieldKey="image_prompt_reasoning_by_model"
        />
      )}
    </div>
  );
}

function TaskModelPromptChange({
  before,
  after,
  shared,
}: {
  before: TaskModelPromptBefore;
  after: TaskModelPromptAfter;
  shared: TaskModelDiffShared;
}) {
  const { t } = useTranslation();
  const { Labeled, ContentDiff, PresetEdits } = shared;
  const affected = before.affected_characters ?? [];
  const affectedNames = affected.map(character => character.name || character.id).join('、');
  const isClear = after.content === '' && (before.existed || before.content.length > 0);
  return (
    <div className="space-y-2" data-task-model-prompt={`${before.kind}:${before.model}`}>
      <p className="font-medium [overflow-wrap:anywhere]">
        {t(`agent.taskModel.promptKind.${before.kind}`)}
        {' · '}
        {formatTemplate(t('agent.taskModel.modelLabel'), { model: before.model })}
      </p>
      {/* 「按模型全局共享」警告统一由上方 flags.globalTaskPrompt 琥珀警告条展示，这里只紧凑列出受影响角色 */}
      <p className="text-[11px] leading-relaxed text-text-muted [overflow-wrap:anywhere]" data-task-model-affected="">
        {affected.length > 0
          ? formatTemplate(t('agent.taskModel.affectedCharacters'), { count: affected.length, names: affectedNames })
          : t('agent.taskModel.noAffectedCharacters')}
      </p>
      {isClear && (
        <p className="text-[11px] font-medium text-danger" data-task-model-clear-hint="">
          {formatTemplate(t('agent.taskModel.promptClearNotice'), { model: before.model })}
        </p>
      )}
      {Array.isArray(after.edits) && after.edits.length > 0 ? (
        <PresetEdits edits={after.edits} />
      ) : (
        <Labeled label={!before.existed ? t('agent.taskModel.promptNewLabel') : t('agent.proposal.field.content')}>
          <ContentDiff before={before.existed ? before.content : ''} after={after.content} />
        </Labeled>
      )}
    </div>
  );
}

export function CharacterTaskModelsProposalDiff(props: {
  before: CharacterTaskModelsBefore;
  after: CharacterTaskModelsAfter;
  shared: TaskModelDiffShared;
}) {
  return <CharacterTaskModelsChange {...props} />;
}

export function TaskModelPromptProposalDiff(props: {
  before: TaskModelPromptBefore;
  after: TaskModelPromptAfter;
  shared: TaskModelDiffShared;
}) {
  return <TaskModelPromptChange {...props} />;
}

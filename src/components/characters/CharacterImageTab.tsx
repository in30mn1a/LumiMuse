'use client';

import FormField from '@/components/ui/FormField';
import TagChipInput from '@/components/ui/TagChipInput';
import { FIELD_LABEL, type CharacterEditorTabProps } from '@/components/characters/character-editor-tab';
import type { TagDraftField } from '@/hooks/characters/useCharacterDraft';
import { formatTemplate } from '@/lib/i18n';
import { useTranslation } from '@/lib/i18n-context';

interface CharacterImageTabProps extends CharacterEditorTabProps {
  /** 数值变化时重建标签输入框，清掉未提交的输入 */
  tagResetRevision: number;
  onTagDraftChange: (field: TagDraftField, value: string) => void;
}

export function CharacterImageTab({ character, update, tagResetRevision, onTagDraftChange }: CharacterImageTabProps) {
  const { t } = useTranslation();

  return (
    <>
      <FormField
        label={t('editor.imageTags')}
        hint={t('editor.imageTagsHint')}
        labelClassName={FIELD_LABEL}
      >
        <TagChipInput
          key={`image-tags-${tagResetRevision}`}
          rawLabel={formatTemplate(t('editor.rawTagInputFor'), { label: t('editor.imageTags') })}
          value={character.image_tags || ''}
          onChange={val => update('image_tags', val)}
          onDraftChange={value => onTagDraftChange('image_tags', value)}
          placeholder="1girl, silver hair, short hair, orange eyes, slender..."
        />
      </FormField>
      <FormField
        label={t('editor.userImageTags')}
        hint={t('editor.userImageTagsHint')}
        labelClassName={FIELD_LABEL}
      >
        <TagChipInput
          key={`user-image-tags-${tagResetRevision}`}
          rawLabel={formatTemplate(t('editor.rawTagInputFor'), { label: t('editor.userImageTags') })}
          value={character.user_image_tags || ''}
          onChange={val => update('user_image_tags', val)}
          onDraftChange={value => onTagDraftChange('user_image_tags', value)}
          placeholder="1boy, black hair, brown eyes, glasses..."
        />
      </FormField>
      <div>
        <label htmlFor="editor-image-prompt-other-requirements" className={FIELD_LABEL}>{t('editor.imagePromptOtherRequirements')}</label>
        <p id="editor-image-prompt-other-requirements-hint" className="mb-2 text-xs leading-relaxed text-text-muted">{t('editor.imagePromptOtherRequirementsHint')}</p>
        <textarea
          id="editor-image-prompt-other-requirements"
          aria-describedby="editor-image-prompt-other-requirements-hint"
          value={character.image_prompt_other_requirements ?? ''}
          onChange={e => update('image_prompt_other_requirements', e.target.value)}
          rows={4}
          placeholder={t('editor.imagePromptOtherRequirementsPlaceholder')}
          className="textarea-rich"
        />
      </div>
    </>
  );
}

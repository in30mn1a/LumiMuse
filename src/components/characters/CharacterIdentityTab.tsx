'use client';

import { useRef, type ChangeEvent } from 'react';
import { CameraIcon } from '@/components/ui/icons';
import FormField from '@/components/ui/FormField';
import { FIELD_LABEL, type CharacterEditorTabProps } from '@/components/characters/character-editor-tab';
import { useTranslation } from '@/lib/i18n-context';

interface CharacterIdentityTabProps extends CharacterEditorTabProps {
  onAvatarUpload: (event: ChangeEvent<HTMLInputElement>) => void;
}

export function CharacterIdentityTab({ character, update, onAvatarUpload }: CharacterIdentityTabProps) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement>(null);

  return (
    <>
      <div className="flex items-center gap-4">
        <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-3xl bg-accent/12">
          {character.avatar_url ? (
            <img src={character.avatar_url} alt={character.name} className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-3xl font-semibold text-accent-dark">
              {character.name[0]}
            </div>
          )}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="absolute inset-0 flex items-center justify-center bg-black/20 text-white opacity-0 transition hover:opacity-100 focus-visible:opacity-100"
            title={t('editor.changeAvatar')}
            aria-label={t('editor.changeAvatar')}
          >
            <CameraIcon className="h-6 w-6" />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={onAvatarUpload}
            className="hidden"
          />
        </div>

        <FormField label={t('editor.name')} className="min-w-0 flex-1" labelClassName={FIELD_LABEL}>
          <input
            value={character.name}
            onChange={e => update('name', e.target.value)}
            className="input-rich"
            placeholder={t('editor.namePlaceholder')}
          />
        </FormField>
      </div>
      <FormField label={t('editor.basicInfo')} labelClassName={FIELD_LABEL}>
        <textarea
          value={character.basic_info || ''}
          onChange={e => update('basic_info', e.target.value)}
          rows={6}
          placeholder={t('editor.basicInfoPlaceholder')}
          className="textarea-rich"
        />
      </FormField>
      <FormField label={t('editor.personality')} labelClassName={FIELD_LABEL}>
        <textarea
          value={character.personality}
          onChange={e => update('personality', e.target.value)}
          rows={6}
          placeholder={t('editor.personalityPlaceholder')}
          className="textarea-rich"
        />
      </FormField>
    </>
  );
}

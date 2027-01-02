'use client';

import type { Character } from '@/types';
import FormField from '@/components/ui/FormField';
import PresetSelectField from '@/components/ui/PresetSelectField';
import ModelPresetBindingsField from '@/components/ui/ModelPresetBindingsField';
import { FIELD_LABEL, type CharacterEditorTabProps } from '@/components/characters/character-editor-tab';
import type { PatchCharacter } from '@/hooks/characters/useCharacterDraft';
import { useTranslation } from '@/lib/i18n-context';

interface CharacterPromptTabProps extends CharacterEditorTabProps {
  patch: PatchCharacter;
  /** 导入可能带来新预设：数值变化时下拉框重新拉取列表 */
  refreshKey: number;
}

export function CharacterPromptTab({ character, update, patch, refreshKey }: CharacterPromptTabProps) {
  const { t } = useTranslation();
  const memoryChatInjectionMode = character.memory_chat_injection_mode ?? 'full';
  const memoryChatInjectionModeHint = {
    full: t('editor.memoryChatInjectionModeFullHint'),
    local: t('editor.memoryChatInjectionModeLocalHint'),
    hybrid: t('editor.memoryChatInjectionModeHybridHint'),
    vector: t('editor.memoryChatInjectionModeVectorHint'),
  }[memoryChatInjectionMode];

  return (
    <>
      <FormField label={t('editor.systemPrompt')} labelClassName={FIELD_LABEL}>
        <textarea
          value={character.system_prompt}
          onChange={e => update('system_prompt', e.target.value)}
          rows={8}
          placeholder={t('editor.systemPromptPlaceholder')}
          className="textarea-rich font-mono"
        />
      </FormField>
      <label className="flex cursor-pointer items-center justify-between gap-4 rounded-2xl border border-border-light bg-surface/70 px-4 py-3">
        <span>
          <span id="editor-reply-suggestions" className="block text-sm font-medium text-text-secondary">{t('editor.replySuggestions')}</span>
          <span id="editor-reply-suggestions-hint" className="mt-1 block text-xs leading-relaxed text-text-muted">{t('editor.replySuggestionsHint')}</span>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-labelledby="editor-reply-suggestions"
          aria-describedby="editor-reply-suggestions-hint"
          checked={character.reply_suggestions_enabled ?? false}
          onChange={event => update('reply_suggestions_enabled', event.target.checked)}
          className="peer sr-only"
        />
        <span aria-hidden="true" className="h-6 w-11 shrink-0 rounded-full bg-text-muted/50 p-1 transition-colors after:block after:size-4 after:rounded-full after:bg-white after:shadow-sm after:transition-transform peer-checked:bg-accent-solid peer-checked:after:translate-x-5 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent" />
      </label>
      <div className="grid gap-5 sm:grid-cols-2 sm:items-start">
        <PresetSelectField
          value={character.active_preset_id ?? null}
          refreshKey={refreshKey}
          onChange={v => patch({ active_preset_id: v })}
        />
        <div>
          <label htmlFor="character-memory-chat-injection-mode" className={FIELD_LABEL}>
            {t('editor.memoryChatInjectionMode')}
          </label>
          <p className="mb-2 text-xs leading-relaxed text-text-muted">
            {t('editor.memoryChatInjectionModeHint')}
          </p>
          <select
            id="character-memory-chat-injection-mode"
            className="select-rich w-full"
            value={memoryChatInjectionMode}
            onChange={(event) => {
              patch({
                memory_chat_injection_mode: event.target.value as Character['memory_chat_injection_mode'],
              });
            }}
          >
            <option value="full">{t('editor.memoryChatInjectionModeFull')}</option>
            <option value="local">{t('editor.memoryChatInjectionModeLocal')}</option>
            <option value="hybrid">{t('editor.memoryChatInjectionModeHybrid')}</option>
            <option value="vector">{t('editor.memoryChatInjectionModeVector')}</option>
          </select>
          <p className="mt-1.5 text-xs leading-relaxed text-text-muted">
            {memoryChatInjectionModeHint}
          </p>
        </div>
      </div>
      <ModelPresetBindingsField
        value={character.model_preset_bindings ?? []}
        refreshKey={refreshKey}
        onChange={bindings => patch({ model_preset_bindings: bindings })}
      />
    </>
  );
}

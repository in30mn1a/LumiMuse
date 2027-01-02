'use client';

import FormField from '@/components/ui/FormField';
import { FIELD_LABEL, type CharacterEditorTabProps } from '@/components/characters/character-editor-tab';
import { normalizeAlternateGreetings } from '@/lib/alternate-greetings';
import { useTranslation } from '@/lib/i18n-context';

export function CharacterWorldTab({ character, update }: CharacterEditorTabProps) {
  const { t } = useTranslation();
  const alternateGreetings = normalizeAlternateGreetings(character.alternate_greetings);

  return (
    <>
      <FormField label={t('editor.scenario')} labelClassName={FIELD_LABEL}>
        <textarea
          value={character.scenario}
          onChange={e => update('scenario', e.target.value)}
          rows={6}
          placeholder={t('editor.scenarioPlaceholder')}
          className="textarea-rich"
        />
      </FormField>
      <FormField label={t('editor.greeting')} labelClassName={FIELD_LABEL}>
        <textarea
          value={character.greeting}
          onChange={e => update('greeting', e.target.value)}
          rows={5}
          placeholder={t('editor.greetingPlaceholder')}
          className="textarea-rich"
        />
      </FormField>
      <div>
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <div className="block text-sm font-medium text-text-secondary">{t('editor.alternateGreetings')}</div>
            <p className="mt-0.5 text-xs text-text-muted">{t('editor.alternateGreetingsHint')}</p>
          </div>
          <button
            type="button"
            onClick={() => update('alternate_greetings', [...alternateGreetings, ''])}
            className="soft-button soft-button-secondary shrink-0 px-3 py-1.5 text-xs"
          >
            + {t('editor.addAlternateGreeting')}
          </button>
        </div>
        {alternateGreetings.length > 0 && (
          <div className="space-y-3">
            {alternateGreetings.map((altGreeting, index, list) => (
              <div key={index} className="rounded-2xl border border-border-light bg-surface/60 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <label htmlFor={`alternate-greeting-${index}`} className="text-xs font-medium text-text-muted">
                    {t('editor.alternateGreetingLabel').replace('{index}', String(index + 1))}
                  </label>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => {
                        const next = [...list];
                        [next[index - 1], next[index]] = [next[index], next[index - 1]];
                        update('alternate_greetings', next);
                      }}
                      className="soft-button soft-button-secondary px-2 py-1 text-xs disabled:opacity-40"
                      aria-label={t('editor.moveUp')}
                      title={t('editor.moveUp')}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={index === list.length - 1}
                      onClick={() => {
                        const next = [...list];
                        [next[index], next[index + 1]] = [next[index + 1], next[index]];
                        update('alternate_greetings', next);
                      }}
                      className="soft-button soft-button-secondary px-2 py-1 text-xs disabled:opacity-40"
                      aria-label={t('editor.moveDown')}
                      title={t('editor.moveDown')}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const next = list.filter((_, i) => i !== index);
                        update('alternate_greetings', next);
                      }}
                      className="soft-button soft-button-secondary px-2 py-1 text-xs text-danger"
                      aria-label={t('editor.removeAlternateGreeting')}
                      title={t('editor.removeAlternateGreeting')}
                    >
                      ×
                    </button>
                  </div>
                </div>
                <textarea
                  id={`alternate-greeting-${index}`}
                  value={altGreeting}
                  onChange={e => {
                    const next = [...list];
                    next[index] = e.target.value;
                    update('alternate_greetings', next);
                  }}
                  rows={3}
                  placeholder={t('editor.alternateGreetingPlaceholder')}
                  className="textarea-rich"
                />
              </div>
            ))}
          </div>
        )}
      </div>
      <FormField label={t('editor.other')} labelClassName={FIELD_LABEL}>
        <textarea
          value={character.other_info || ''}
          onChange={e => update('other_info', e.target.value)}
          rows={6}
          placeholder={t('editor.otherPlaceholder')}
          className="textarea-rich"
        />
      </FormField>
      <FormField label={t('editor.exampleDialogue')} labelClassName={FIELD_LABEL}>
        <textarea
          value={character.example_dialogue}
          onChange={e => update('example_dialogue', e.target.value)}
          rows={8}
          placeholder={t('editor.dialoguePlaceholder')}
          className="textarea-rich font-mono"
        />
      </FormField>
    </>
  );
}

'use client';

import { useEffect, useRef } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { useToast } from '@/components/ui/Toast';
import { useMemoryProfilePanel } from '@/hooks/settings/useMemoryProfilePanel';
import ContentState from '@/components/ui/ContentState';
import FormField from '@/components/ui/FormField';
import { PencilIcon, RefreshIcon, SparkIcon } from '@/components/ui/icons';
import MemoryProfileVersionDiff from './MemoryProfileVersionDiff';

interface Props {
  characterId: string;
}

const EDIT_FIELDS = [
  { key: 'profile_name', labelKey: 'settings.memoryProfileFieldName', singleLine: true },
  { key: 'relationship_state', labelKey: 'settings.memoryProfileFieldRelationship' },
  { key: 'recent_story_state', labelKey: 'settings.memoryProfileFieldStory' },
  { key: 'emotional_baseline', labelKey: 'settings.memoryProfileFieldEmotion' },
  { key: 'user_profile_summary', labelKey: 'settings.memoryProfileFieldUser' },
  { key: 'pinned_summary', labelKey: 'settings.memoryProfileFieldPinned' },
  { key: 'open_threads', labelKey: 'settings.memoryProfileFieldThreads', rows: 3 },
] as const;

export default function RelationshipProfileView({ characterId }: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const characterIdRef = useRef(characterId);

  const profilePanel = useMemoryProfilePanel({
    characterId,
    memoryManagementCharacterIdRef: characterIdRef,
    t,
    showToast,
  });

  const { loadMemoryProfile, resetProfile } = profilePanel;

  useEffect(() => {
    characterIdRef.current = characterId;
    resetProfile();
    if (characterId) {
      void loadMemoryProfile(characterId);
    }
  }, [characterId, loadMemoryProfile, resetProfile]);

  const data = profilePanel.memoryProfile;
  const current = data?.profile ?? null;
  const versions = data?.versions ?? [];

  return (
    <div className="space-y-4">
      {/* Header & Actions */}
      <section className="surface-panel px-4 py-4 md:px-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div>
            <h2 className="text-base font-semibold text-text-primary">{t('profileView.title')}</h2>
            <p className="mt-1 text-xs text-text-muted">{t('profileView.subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void profilePanel.loadMemoryProfile(characterId)}
              disabled={profilePanel.memoryProfileLoading}
              className="soft-button soft-button-secondary text-xs disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
              {profilePanel.memoryProfileLoading ? t('common.loading') : t('settings.memoryProfileRefresh')}
            </button>
            <button
              type="button"
              onClick={() => void profilePanel.handleMemoryProfileAction('init_from_memories')}
              disabled={profilePanel.memoryProfileActionLoading}
              className="soft-button soft-button-primary text-xs disabled:cursor-not-allowed disabled:opacity-50"
            >
              <SparkIcon className="h-3.5 w-3.5" />
              {t('settings.memoryProfileInitFromMemories')}
            </button>
            {current && !profilePanel.editingProfile && (
              <button
                type="button"
                onClick={profilePanel.startEditingProfile}
                disabled={profilePanel.memoryProfileActionLoading}
                className="soft-button soft-button-secondary text-xs disabled:cursor-not-allowed disabled:opacity-50"
              >
                <PencilIcon className="h-3.5 w-3.5" />
                {t('common.edit')}
              </button>
            )}
          </div>
        </div>
        {profilePanel.memoryProfileError && (
          <p role="alert" className="mt-3 text-xs text-danger">{profilePanel.memoryProfileError}</p>
        )}
      </section>

      {profilePanel.memoryProfileLoading && !data ? (
        <div className="surface-panel">
          <ContentState mode="loading" title={t('common.loading')} />
        </div>
      ) : !current && !profilePanel.editingProfile ? (
        <div className="surface-panel">
          <ContentState
            mode="empty"
            title={t('profileView.noProfile')}
            description={t('profileView.noProfileHint')}
            icon={<SparkIcon className="h-5 w-5" />}
          />
        </div>
      ) : (
        <>
          {/* Current Profile or Manual Edit Form */}
          <section className="surface-panel px-4 py-4 md:px-5">
            {profilePanel.editingProfile ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-border-light pb-3">
                  <h3 className="text-sm font-semibold text-text-primary">{t('settings.memoryProfileEditTitle')}</h3>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void profilePanel.saveEditingProfile()}
                      disabled={profilePanel.memoryProfileActionLoading}
                      className="soft-button soft-button-primary text-xs disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {t('common.save')}
                    </button>
                    <button
                      type="button"
                      onClick={profilePanel.cancelEditingProfile}
                      disabled={profilePanel.memoryProfileActionLoading}
                      className="soft-button soft-button-secondary text-xs disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  {EDIT_FIELDS.map(field => (
                    <FormField
                      key={field.key}
                      label={t(field.labelKey)}
                      className={field.key === 'open_threads' || field.key === 'pinned_summary' ? 'md:col-span-2' : undefined}
                      labelClassName="mb-1 block text-xs font-medium text-text-primary"
                    >
                      {'singleLine' in field && field.singleLine ? (
                        <input
                          value={profilePanel.editingProfileDraft[field.key] ?? ''}
                          onChange={e => profilePanel.setEditingProfileDraft(prev => ({ ...prev, [field.key]: e.target.value }))}
                          className="input-rich w-full text-xs"
                        />
                      ) : (
                        <textarea
                          value={profilePanel.editingProfileDraft[field.key] ?? ''}
                          onChange={e => profilePanel.setEditingProfileDraft(prev => ({ ...prev, [field.key]: e.target.value }))}
                          rows={'rows' in field ? field.rows : 2}
                          className="textarea-rich w-full resize-y text-xs"
                        />
                      )}
                    </FormField>
                  ))}
                </div>
              </div>
            ) : current && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-light pb-3">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-text-primary">{t('settings.memoryProfileCurrent')}</h3>
                    {current.profile_name?.trim() && (
                      <span className="chip chip-active text-xs">{current.profile_name.trim()}</span>
                    )}
                  </div>
                  {current.updated_at && (
                    <span className="text-xs text-text-muted">{current.updated_at}</span>
                  )}
                </div>

                <dl className="grid gap-3 text-xs md:grid-cols-2">
                  {(
                    [
                      { key: 'relationship_state', labelKey: 'settings.memoryProfileFieldRelationship' },
                      { key: 'recent_story_state', labelKey: 'settings.memoryProfileFieldStory' },
                      { key: 'emotional_baseline', labelKey: 'settings.memoryProfileFieldEmotion' },
                      { key: 'user_profile_summary', labelKey: 'settings.memoryProfileFieldUser' },
                      { key: 'pinned_summary', labelKey: 'settings.memoryProfileFieldPinned' },
                    ] as const
                  ).map(({ key, labelKey }) => (
                    <div key={key} className="rounded-xl border border-border-light bg-surface-2/40 px-3 py-2.5">
                      <dt className="font-medium text-text-secondary">{t(labelKey)}</dt>
                      <dd className="mt-1 whitespace-pre-wrap leading-relaxed text-text-primary [overflow-wrap:anywhere]">
                        {current[key]?.trim() || <span className="text-text-muted">{t('profileView.emptyField')}</span>}
                      </dd>
                    </div>
                  ))}
                  <div className="rounded-xl border border-border-light bg-surface-2/40 px-3 py-2.5 md:col-span-2">
                    <dt className="font-medium text-text-secondary">{t('settings.memoryProfileFieldThreads')}</dt>
                    <dd className="mt-1">
                      {Array.isArray(current.open_threads) && current.open_threads.length > 0 ? (
                        <ul className="list-disc space-y-1 pl-4 text-text-primary">
                          {current.open_threads.map((thread, idx) => (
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
          </section>

          {/* Version History, Snapshot Preview, and Side-by-Side Diff */}
          <section className="surface-panel px-4 py-4 md:px-5">
            <MemoryProfileVersionDiff
              t={t}
              currentProfile={current}
              versions={versions}
              actionLoading={profilePanel.memoryProfileActionLoading}
              onRollback={profilePanel.handleMemoryProfileRollback}
              onDeleteVersion={profilePanel.handleMemoryProfileDeleteVersion}
            />
          </section>
        </>
      )}
    </div>
  );
}

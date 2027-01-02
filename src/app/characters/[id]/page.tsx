'use client';

import { useState, use } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { useDocumentTitle } from '@/lib/use-document-title';
import { ArrowLeftIcon } from '@/components/ui/icons';
import ConfirmModal from '@/components/ui/ConfirmModal';
import DropdownMenu from '@/components/ui/DropdownMenu';
import InlineNotice from '@/components/ui/InlineNotice';
import CharacterTaskModelsField from '@/components/ui/CharacterTaskModelsField';
import { CharacterExportDialog } from '@/components/characters/CharacterExportDialog';
import { CharacterImportDialog } from '@/components/characters/CharacterImportDialog';
import { CharacterIdentityTab } from '@/components/characters/CharacterIdentityTab';
import { CharacterWorldTab } from '@/components/characters/CharacterWorldTab';
import { CharacterPromptTab } from '@/components/characters/CharacterPromptTab';
import { CharacterImageTab } from '@/components/characters/CharacterImageTab';
import { useCreationFlow } from '@/hooks/characters/useCreationFlow';
import { useCharacterDraft } from '@/hooks/characters/useCharacterDraft';
import { useCharacterImport } from '@/hooks/characters/useCharacterImport';
import { useCharacterAvatarUpload } from '@/hooks/characters/useCharacterAvatarUpload';
import { useCharacterEditorActions } from '@/hooks/characters/useCharacterEditorActions';

interface Props {
  params: Promise<{ id: string }>;
}

type EditorTab = 'identity' | 'world' | 'prompt' | 'models' | 'image';

const EDITOR_TABS: Array<{ id: EditorTab; label: string }> = [
  { id: 'identity', label: 'editor.tabIdentity' },
  { id: 'world', label: 'editor.tabWorld' },
  { id: 'prompt', label: 'editor.tabPrompt' },
  { id: 'models', label: 'editor.tabModels' },
  { id: 'image', label: 'editor.tabImage' },
];

const ICON_BUTTON = 'flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50';
const MENU_ITEM = 'flex min-h-11 w-full items-center px-4 text-left text-sm text-text-primary transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50';
const PANEL = 'surface-panel space-y-5 p-4 sm:p-5';

export default function CharacterEditor({ params }: Props) {
  const { id } = use(params);
  const { t } = useTranslation();
  const [exportOpen, setExportOpen] = useState(false);
  const [tab, setTab] = useState<EditorTab>('identity');
  // 先登记新建标记，再载入角色：两边的 effect 按这里的调用顺序执行
  const creationFlow = useCreationFlow(id);
  const draft = useCharacterDraft(id);
  const { character, loadError, hasUnsavedChanges, update, patch } = draft;
  useDocumentTitle('title.characterEdit', character?.name);
  const {
    characterImportRef,
    importMsg,
    importDroppedWarning,
    dismissDroppedWarning,
    pendingImport,
    cancelPendingImport,
    importing,
    presetRefreshKey,
    handleImportCharacterCard,
    applyPendingImport,
  } = useCharacterImport(draft);
  const handleAvatarUpload = useCharacterAvatarUpload(draft);
  const {
    saving,
    deleting,
    duplicating,
    busy,
    confirmAction,
    confirmPendingAction,
    dismissConfirm,
    handleCancel,
    requestReset,
    handleSave,
    handleDelete,
    handleDuplicate,
  } = useCharacterEditorActions({ id, draft, creationFlow, onInvalidBindings: () => setTab('prompt') });

  if (!character) {
    if (loadError) {
      return (
        <main id="main-content" tabIndex={-1} className="px-6 py-10 text-text-muted" role="alert">
          <p>{t('common.loadFailed')}: {loadError}</p>
          <button
            type="button"
            className="soft-button soft-button-secondary mt-4 px-3 py-1.5 text-sm"
            onClick={draft.retryLoad}
          >
            {t('common.retry')}
          </button>
        </main>
      );
    }
    return <main id="main-content" tabIndex={-1} className="px-6 py-10 text-text-muted">{t('editor.loading')}</main>;
  }

  return (
    <div className="app-shell flex min-h-dvh flex-col">
      {exportOpen && (
        <CharacterExportDialog
          characterId={id}
          avatarUrl={character.avatar_url}
          onClose={() => setExportOpen(false)}
        />
      )}
      {pendingImport && (
        <CharacterImportDialog
          fileName={pendingImport.fileName}
          busy={importing}
          onCancel={cancelPendingImport}
          onConfirm={applyPendingImport}
        />
      )}
      <ConfirmModal
        open={confirmAction !== null}
        title={
          confirmAction === 'delete'
            ? t('editor.delete')
            : confirmAction === 'duplicate'
            ? t('editor.duplicate')
            : confirmAction === 'reset'
            ? t('common.discardChanges')
            : t('editor.cancel')
        }
        message={
          confirmAction === 'delete'
            ? t('editor.deleteConfirm')
            : confirmAction === 'duplicate'
            ? t('editor.duplicateConfirm')
            : confirmAction === 'reset'
            ? t('common.discardChangesConfirm')
            : t('editor.confirmDiscard')
        }
        danger={confirmAction === 'delete' || confirmAction === 'discard' || confirmAction === 'reset'}
        busy={busy}
        confirmLabel={
          confirmAction === 'delete'
            ? t('editor.delete')
            : confirmAction === 'duplicate'
            ? t('editor.duplicate')
            : t('common.confirm')
        }
        onConfirm={confirmPendingAction}
        onCancel={dismissConfirm}
      />
      <header className="sticky top-0 z-20 border-b border-border-light bg-surface">
        <div className="mx-auto flex h-14 max-w-3xl items-center gap-1 px-1 sm:px-3">
          <button
            onClick={handleCancel}
            disabled={busy}
            className={`${ICON_BUTTON} gap-1.5 sm:px-2.5`}
          >
            <ArrowLeftIcon className="h-5 w-5 sm:h-4 sm:w-4" />
            <span className="sr-only text-sm sm:not-sr-only">{t('editor.cancel')}</span>
          </button>
          <div className="min-w-0 flex-1 px-1">
            <h1 className="truncate text-base font-semibold leading-tight text-text-primary">{t('editor.title')}</h1>
            <p className="truncate text-xs text-text-muted">{character.name}</p>
          </div>
          <input ref={characterImportRef} type="file" accept=".png,image/png,.json,application/json" onChange={handleImportCharacterCard} className="hidden" />
          <DropdownMenu
            wrapperDataRole="headerActions"
            triggerClassName={ICON_BUTTON}
            triggerTitle={t('common.more')}
            triggerLabel={t('common.more')}
            triggerContent={<span aria-hidden="true" className="text-xl leading-none">⋯</span>}
          >
            <button type="button" role="menuitem" onClick={handleDuplicate} disabled={duplicating} className={MENU_ITEM}>
              {duplicating ? t('editor.duplicating') : t('editor.duplicate')}
            </button>
            <button type="button" role="menuitem" onClick={() => characterImportRef.current?.click()} className={MENU_ITEM}>
              {t('editor.importTitle')}
            </button>
            <button type="button" role="menuitem" onClick={() => setExportOpen(true)} className={MENU_ITEM}>
              {t('editor.export')}
            </button>
            <div role="separator" className="my-1 border-t border-border-light" />
            <button type="button" role="menuitem" onClick={handleDelete} disabled={deleting} className={`${MENU_ITEM} !text-danger`}>
              {deleting ? t('editor.deleting') : t('editor.delete')}
            </button>
          </DropdownMenu>
        </div>
        <div role="tablist" className="mx-auto flex max-w-3xl gap-1 overflow-x-auto px-2 sm:px-4">
          {EDITOR_TABS.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`editor-tab-${item.id}`}
              aria-selected={tab === item.id}
              aria-controls={`editor-panel-${item.id}`}
              onClick={() => setTab(item.id)}
              className={`min-h-11 shrink-0 border-b-2 px-3 text-sm transition-colors ${
                tab === item.id
                  ? 'border-accent font-medium text-accent-dark'
                  : 'border-transparent text-text-secondary hover:text-text-primary'
              }`}
            >
              {t(item.label)}
            </button>
          ))}
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-3xl flex-1 px-3 py-4 sm:px-4 sm:py-5">
        <InlineNotice
          tone={importMsg?.type === 'ok' ? 'success' : 'error'}
          as="div"
          className={`mb-4 rounded-2xl px-4 py-3 text-sm ${importMsg?.type === 'ok' ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}
        >
          {importMsg?.text || null}
        </InlineNotice>
        {importDroppedWarning && (
          <div role="status" data-testid="import-dropped-fields-warning" className="mb-4 flex items-start justify-between gap-3 rounded-2xl border border-amber-200/80 bg-amber-50/90 px-4 py-3 text-sm text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200">
            <span>{importDroppedWarning}</span>
            <button
              type="button"
              onClick={dismissDroppedWarning}
              className="shrink-0 text-xs underline underline-offset-2"
            >
              {t('common.close')}
            </button>
          </div>
        )}
        {/* 非当前页签只隐藏不卸载：标签输入框的草稿、预设下拉的加载状态都留在原处 */}
        <section role="tabpanel" id="editor-panel-identity" aria-labelledby="editor-tab-identity" hidden={tab !== 'identity'} className={PANEL}>
          <CharacterIdentityTab character={character} update={update} onAvatarUpload={handleAvatarUpload} />
        </section>

        <section role="tabpanel" id="editor-panel-world" aria-labelledby="editor-tab-world" hidden={tab !== 'world'} className={PANEL}>
          <CharacterWorldTab character={character} update={update} />
        </section>

        <section role="tabpanel" id="editor-panel-prompt" aria-labelledby="editor-tab-prompt" hidden={tab !== 'prompt'} className={PANEL}>
          <CharacterPromptTab character={character} update={update} patch={patch} refreshKey={presetRefreshKey} />
        </section>

        <section role="tabpanel" id="editor-panel-models" aria-labelledby="editor-tab-models" hidden={tab !== 'models'} className={PANEL}>
          <CharacterTaskModelsField
            value={{
              background_provider_id: character.background_provider_id ?? '',
              background_model: character.background_model ?? '',
              image_prompt_model: character.image_prompt_model ?? '',
              background_reasoning_by_model: character.background_reasoning_by_model ?? {},
              image_prompt_reasoning_by_model: character.image_prompt_reasoning_by_model ?? {},
            }}
            refreshKey={presetRefreshKey}
            onChange={patch}
          />
        </section>

        <section role="tabpanel" id="editor-panel-image" aria-labelledby="editor-tab-image" hidden={tab !== 'image'} className={PANEL}>
          <CharacterImageTab
            character={character}
            update={update}
            tagResetRevision={draft.tagResetRevision}
            onTagDraftChange={draft.setTagDraft}
          />
        </section>
      </main>

      <footer className="sticky bottom-0 z-20 border-t border-border-light bg-surface">
        <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-2.5">
          <p className="flex min-w-0 flex-1 items-center gap-2 text-sm text-text-secondary" aria-live="polite">
            {hasUnsavedChanges && <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
            <span className={`truncate ${hasUnsavedChanges ? '' : 'text-text-muted'}`}>
              {hasUnsavedChanges ? t('common.unsavedChanges') : t('common.noUnsavedChanges')}
            </span>
          </p>
          <button
            type="button"
            onClick={requestReset}
            disabled={!hasUnsavedChanges || busy}
            className="soft-button soft-button-ghost shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('common.discardChanges')}
          </button>
          <button onClick={handleSave} disabled={busy} className="soft-button soft-button-primary shrink-0 disabled:cursor-not-allowed disabled:opacity-50">
            {saving ? t('editor.saving') : t('editor.save')}
          </button>
        </div>
      </footer>
    </div>
  );
}

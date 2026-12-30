'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import type { Persona } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { useToast } from '@/components/ui/Toast';
import { CameraIcon, PencilIcon, PlusIcon, TrashIcon, UserIcon } from '@/components/ui/icons';
import Modal from '@/components/ui/Modal';
import ConfirmModal from '@/components/ui/ConfirmModal';

interface PersonaDraft {
  id: string | null;
  name: string;
  description: string;
  avatar_url: string | null;
  is_default: boolean;
}

const EMPTY_DRAFT: PersonaDraft = {
  id: null,
  name: '',
  description: '',
  avatar_url: null,
  is_default: false,
};

export function PersonasSettingsSection() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<PersonaDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [settingDefaultId, setSettingDefaultId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Persona | null>(null);
  const [deleting, setDeleting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadPersonas = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/personas');
      const data = await parseJsonResponse<{ personas: Persona[] }>(res);
      setPersonas(Array.isArray(data.personas) ? data.personas : []);
    } catch (err) {
      setLoadError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/personas')
      .then(res => parseJsonResponse<{ personas: Persona[] }>(res))
      .then(data => {
        if (!cancelled) {
          setPersonas(Array.isArray(data.personas) ? data.personas : []);
          setLoadError(null);
        }
      })
      .catch(err => {
        if (!cancelled) {
          setLoadError(getErrorMessage(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  const openCreate = () => {
    setDraft({
      ...EMPTY_DRAFT,
      is_default: personas.length === 0,
    });
    setEditorOpen(true);
  };

  const openEdit = (persona: Persona) => {
    setDraft({
      id: persona.id,
      name: persona.name,
      description: persona.description,
      avatar_url: persona.avatar_url,
      is_default: persona.is_default,
    });
    setEditorOpen(true);
  };

  const handleAvatarUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingAvatar(true);
    try {
      const formData = new FormData();
      formData.append('avatar', file);
      const res = await fetch('/api/upload', { method: 'POST', body: formData });
      const data = await parseJsonResponse<{ url: string }>(res);
      setDraft(prev => ({ ...prev, avatar_url: data.url }));
      showToast(t('persona.avatarUploaded'), 'success');
    } catch (err) {
      showToast(`${t('persona.avatarUploadFailed')}: ${getErrorMessage(err)}`, 'error');
    } finally {
      setUploadingAvatar(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSave = async () => {
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      showToast(t('persona.nameRequired'), 'error');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: trimmedName,
        description: draft.description,
        avatar_url: draft.avatar_url,
        is_default: draft.is_default,
      };
      const isEdit = Boolean(draft.id);
      const res = await fetch(isEdit ? `/api/personas/${draft.id}` : '/api/personas', {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      await parseJsonResponse<Persona>(res);
      setEditorOpen(false);
      showToast(isEdit ? t('persona.saveSuccess') : t('persona.createSuccess'), 'success');
      await loadPersonas();
    } catch (err) {
      showToast(`${t('persona.saveError')}: ${getErrorMessage(err)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSetDefault = async (persona: Persona) => {
    if (persona.is_default || settingDefaultId) return;
    setSettingDefaultId(persona.id);
    try {
      const res = await fetch(`/api/personas/${persona.id}/default`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      await parseJsonResponse<Persona>(res);
      showToast(t('persona.defaultUpdated'), 'success');
      await loadPersonas();
    } catch (err) {
      showToast(`${t('persona.saveError')}: ${getErrorMessage(err)}`, 'error');
    } finally {
      setSettingDefaultId(null);
    }
  };

  const handleDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/personas/${pendingDelete.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      await parseJsonResponse<{ ok: boolean }>(res);
      setPendingDelete(null);
      showToast(t('persona.deleteSuccess'), 'success');
      await loadPersonas();
    } catch (err) {
      showToast(`${t('persona.deleteError')}: ${getErrorMessage(err)}`, 'error');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className="surface-panel p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="section-title text-lg">{t('persona.title')}</h2>
          <p className="mt-1 text-xs leading-relaxed text-text-muted">{t('persona.hint')}</p>
        </div>
        <button
          type="button"
          onClick={openCreate}
          className="soft-button soft-button-primary inline-flex shrink-0 items-center gap-1.5 px-3.5 py-2 text-sm"
        >
          <PlusIcon className="h-4 w-4" />
          <span>{t('persona.create')}</span>
        </button>
      </div>

      {loading ? (
        <p className="py-6 text-center text-sm text-text-muted">{t('persona.loading')}</p>
      ) : loadError ? (
        <div className="rounded-2xl border border-red-200/70 bg-red-50/70 px-4 py-3 text-sm text-red-700 dark:border-red-400/20 dark:bg-red-400/10 dark:text-red-200">
          <p>{t('persona.loadError')}: {loadError}</p>
          <button
            type="button"
            onClick={() => void loadPersonas()}
            className="soft-button soft-button-secondary mt-2 px-3 py-1.5 text-xs"
          >
            {t('common.retry')}
          </button>
        </div>
      ) : personas.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border-light bg-surface/50 px-4 py-8 text-center">
          <UserIcon className="mx-auto mb-2 h-8 w-8 text-text-muted/60" />
          <p className="mx-auto max-w-md text-sm text-text-muted">{t('persona.empty')}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {personas.map(persona => (
            <div
              key={persona.id}
              className={`flex flex-col gap-3 rounded-2xl border p-4 transition-colors sm:flex-row sm:items-center ${
                persona.is_default
                  ? 'border-accent/40 bg-accent/5'
                  : 'border-border-light bg-surface/70'
              }`}
            >
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-accent/12">
                  {persona.avatar_url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={persona.avatar_url} alt={persona.name} className="h-full w-full object-cover" loading="lazy" />
                  ) : (
                    <span className="text-base font-semibold text-accent-dark">{persona.name[0]}</span>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-semibold text-text-primary">{persona.name}</span>
                    {persona.is_default && (
                      <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent-dark">
                        {t('persona.defaultBadge')}
                      </span>
                    )}
                  </div>
                  {persona.description ? (
                    <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-xs leading-relaxed text-text-muted">
                      {persona.description}
                    </p>
                  ) : (
                    <p className="mt-1 text-xs italic text-text-muted/70">—</p>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
                {!persona.is_default && (
                  <button
                    type="button"
                    disabled={settingDefaultId !== null}
                    onClick={() => void handleSetDefault(persona)}
                    className="soft-button soft-button-secondary px-3 py-1.5 text-xs disabled:opacity-50"
                  >
                    {t('persona.setDefault')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => openEdit(persona)}
                  className="soft-button soft-button-secondary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
                  aria-label={`${t('persona.edit')} ${persona.name}`}
                >
                  <PencilIcon className="h-3.5 w-3.5" />
                  <span>{t('persona.edit')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPendingDelete(persona)}
                  className="soft-button soft-button-ghost inline-flex items-center gap-1 px-2.5 py-1.5 text-xs !text-danger hover:bg-red-50 dark:hover:bg-red-950/30"
                  aria-label={`${t('persona.delete')} ${persona.name}`}
                >
                  <TrashIcon className="h-3.5 w-3.5" />
                  <span>{t('persona.delete')}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <Modal
        open={editorOpen}
        onClose={() => { if (!saving && !uploadingAvatar) setEditorOpen(false); }}
        title={draft.id ? t('persona.editTitle') : t('persona.newTitle')}
        maxWidth="max-w-lg"
      >
        <div className="space-y-4">
          <div className="flex items-center gap-4">
            <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-2xl bg-accent/12">
              {draft.avatar_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={draft.avatar_url} alt={draft.name || t('persona.avatar')} className="h-full w-full object-cover" />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-2xl font-semibold text-accent-dark">
                  {draft.name.trim()[0] || <UserIcon className="h-7 w-7 text-accent-dark/70" />}
                </div>
              )}
              <button
                type="button"
                disabled={uploadingAvatar}
                onClick={() => fileInputRef.current?.click()}
                className="absolute inset-0 flex items-center justify-center bg-black/25 text-white opacity-0 transition hover:opacity-100 focus-visible:opacity-100"
                title={t('persona.uploadAvatar')}
                aria-label={t('persona.uploadAvatar')}
              >
                <CameraIcon className="h-5 w-5" />
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={handleAvatarUpload}
                className="hidden"
              />
            </div>

            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={uploadingAvatar}
                  onClick={() => fileInputRef.current?.click()}
                  className="soft-button soft-button-secondary px-3 py-1.5 text-xs disabled:opacity-50"
                >
                  {t('persona.uploadAvatar')}
                </button>
                {draft.avatar_url && (
                  <button
                    type="button"
                    disabled={uploadingAvatar}
                    onClick={() => setDraft(prev => ({ ...prev, avatar_url: null }))}
                    className="soft-button soft-button-ghost px-3 py-1.5 text-xs !text-danger"
                  >
                    {t('persona.clearAvatar')}
                  </button>
                )}
              </div>
            </div>
          </div>

          <div>
            <label htmlFor="persona-name-input" className="mb-1.5 block text-sm font-medium text-text-secondary">
              {t('persona.name')}
            </label>
            <input
              id="persona-name-input"
              value={draft.name}
              onChange={e => setDraft(prev => ({ ...prev, name: e.target.value }))}
              placeholder={t('persona.namePlaceholder')}
              maxLength={100}
              className="input-rich"
            />
          </div>

          <div>
            <label htmlFor="persona-desc-input" className="mb-1.5 block text-sm font-medium text-text-secondary">
              {t('persona.description')}
            </label>
            <textarea
              id="persona-desc-input"
              value={draft.description}
              onChange={e => setDraft(prev => ({ ...prev, description: e.target.value }))}
              placeholder={t('persona.descriptionPlaceholder')}
              rows={5}
              className="textarea-rich"
            />
          </div>

          <label className="flex cursor-pointer items-start gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={draft.is_default}
              onChange={e => setDraft(prev => ({ ...prev, is_default: e.target.checked }))}
              className="mt-0.5"
            />
            <span>
              <span className="block font-medium text-text-primary">{t('persona.isDefault')}</span>
              <span className="mt-0.5 block text-xs text-text-muted">{t('persona.isDefaultHint')}</span>
            </span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={saving || uploadingAvatar}
              onClick={() => setEditorOpen(false)}
              className="soft-button soft-button-secondary px-4 py-2 text-sm"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={saving || uploadingAvatar || !draft.name.trim()}
              onClick={() => void handleSave()}
              className="soft-button soft-button-primary px-4 py-2 text-sm disabled:opacity-50"
            >
              {saving ? t('persona.saving') : t('persona.save')}
            </button>
          </div>
        </div>
      </Modal>

      <ConfirmModal
        open={pendingDelete !== null}
        title={t('persona.deleteConfirmTitle')}
        message={pendingDelete ? formatTemplate(t('persona.deleteConfirm'), { name: pendingDelete.name }) : ''}
        danger
        busy={deleting}
        confirmLabel={t('persona.delete')}
        onConfirm={() => void handleDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </section>
  );
}

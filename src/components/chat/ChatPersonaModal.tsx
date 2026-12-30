'use client';

import Link from 'next/link';
import type { Persona } from '@/types';
import type { ResolvedPersona } from '@/lib/persona-resolution';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import Modal from '@/components/ui/Modal';
import { CheckIcon, UserIcon } from '@/components/ui/icons';

interface Props {
  open: boolean;
  onClose: () => void;
  personas: readonly Persona[];
  selectedPersonaId: string | null;
  inheritedPersona: ResolvedPersona;
  busy?: boolean;
  onSelect: (personaId: string | null) => void;
}

export default function ChatPersonaModal({
  open,
  onClose,
  personas,
  selectedPersonaId,
  inheritedPersona,
  busy = false,
  onSelect,
}: Props) {
  const { t } = useTranslation();

  return (
    <Modal open={open} onClose={onClose} title={t('persona.chatSwitchTitle')} maxWidth="max-w-md">
      <p className="mb-4 text-xs leading-relaxed text-text-muted">
        {t('persona.chatSwitchHint')}
      </p>

      <div className="space-y-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => onSelect(null)}
          className={`flex w-full items-center gap-3 rounded-2xl border px-3.5 py-3 text-left transition-colors disabled:opacity-50 ${
            selectedPersonaId === null
              ? 'border-accent bg-accent/8'
              : 'border-border-light bg-surface/70 hover:bg-surface-2'
          }`}
        >
          <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-accent/12">
            {inheritedPersona.avatar_url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={inheritedPersona.avatar_url} alt="" className="h-full w-full object-cover" />
            ) : (
              <UserIcon className="h-5 w-5 text-accent-dark" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-text-primary">{t('persona.chatInherit')}</div>
            <div className="truncate text-xs text-text-muted">
              {formatTemplate(t('persona.chatInheritResolved'), { name: inheritedPersona.name })}
            </div>
          </div>
          {selectedPersonaId === null && <CheckIcon className="h-4 w-4 shrink-0 text-accent-dark" />}
        </button>

        {personas.map(persona => {
          const isSelected = selectedPersonaId === persona.id;
          return (
            <button
              key={persona.id}
              type="button"
              disabled={busy}
              onClick={() => onSelect(persona.id)}
              className={`flex w-full items-center gap-3 rounded-2xl border px-3.5 py-3 text-left transition-colors disabled:opacity-50 ${
                isSelected
                  ? 'border-accent bg-accent/8'
                  : 'border-border-light bg-surface/70 hover:bg-surface-2'
              }`}
            >
              <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-accent/12">
                {persona.avatar_url ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={persona.avatar_url} alt={persona.name} className="h-full w-full object-cover" />
                ) : (
                  <span className="text-sm font-semibold text-accent-dark">{persona.name[0]}</span>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-text-primary">{persona.name}</span>
                  {persona.is_default && (
                    <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent-dark">
                      {t('persona.defaultBadge')}
                    </span>
                  )}
                </div>
                {persona.description && (
                  <div className="truncate text-xs text-text-muted">{persona.description}</div>
                )}
              </div>
              {isSelected && <CheckIcon className="h-4 w-4 shrink-0 text-accent-dark" />}
            </button>
          );
        })}
      </div>

      <div className="mt-4 flex items-center justify-between border-t border-border-light pt-3">
        <Link
          href="/settings?tab=personas"
          onClick={onClose}
          className="text-xs font-medium text-accent-dark hover:underline"
        >
          {t('persona.manageLink')}
        </Link>
        <button
          type="button"
          onClick={onClose}
          className="soft-button soft-button-secondary px-3.5 py-1.5 text-xs"
        >
          {t('common.close')}
        </button>
      </div>
    </Modal>
  );
}

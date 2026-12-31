'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import Modal from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';
import { useTranslation } from '@/lib/i18n-context';
import { expectOkResponse, getErrorMessage, parseJsonArrayResponse, parseJsonResponse } from '@/lib/http';
import { TrashIcon } from '@/components/ui/icons';
import { CHAT_ROOM_TURN_MODES, type Character, type ChatRoom, type ChatRoomTurnMode } from '@/types';

interface Props {
  open: boolean;
  room?: ChatRoom | null;
  onClose: () => void;
  onSaved: (room: ChatRoom) => void;
  onDeleted?: (roomId: string) => void;
}

interface DraftMember {
  characterId: string;
  muted: boolean;
}

function ChatRoomEditorForm({
  room,
  onClose,
  onSaved,
  onDeleted,
}: Omit<Props, 'open'>) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const isEdit = Boolean(room);
  const nameId = useId();
  const scenarioId = useId();
  const turnModeId = useId();
  const maxTurnsId = useId();

  const [characters, setCharacters] = useState<Character[]>([]);
  const [loadingChars, setLoadingChars] = useState(true);
  const [name, setName] = useState(room?.name ?? '');
  const [scenario, setScenario] = useState(room?.scenario ?? '');
  const [turnMode, setTurnMode] = useState<ChatRoomTurnMode>(room?.turn_mode ?? 'auto');
  const [maxAutoTurns, setMaxAutoTurns] = useState(room?.max_auto_turns ?? 3);
  const [members, setMembers] = useState<DraftMember[]>(() => (
    room?.members.map(m => ({
      characterId: m.character_id,
      muted: Boolean(m.muted),
    })) ?? []
  ));
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/characters')
      .then(res => parseJsonArrayResponse<Character>(res))
      .then(list => {
        if (!cancelled) setCharacters(list);
      })
      .catch(err => {
        if (!cancelled) showToast(`${t('common.loadFailed')}: ${getErrorMessage(err)}`, 'error');
      })
      .finally(() => {
        if (!cancelled) setLoadingChars(false);
      });
    return () => { cancelled = true; };
  }, [showToast, t]);

  const charById = useMemo(
    () => new Map(characters.map(c => [c.id, c])),
    [characters],
  );
  const selectedIds = useMemo(() => new Set(members.map(m => m.characterId)), [members]);
  const availableChars = useMemo(
    () => characters.filter(c => !selectedIds.has(c.id)),
    [characters, selectedIds],
  );

  const addMember = (characterId: string) => {
    if (selectedIds.has(characterId)) return;
    setMembers(prev => [...prev, { characterId, muted: false }]);
  };

  const removeMember = (characterId: string) => {
    setMembers(prev => prev.filter(m => m.characterId !== characterId));
  };

  const moveMember = (index: number, delta: -1 | 1) => {
    setMembers(prev => {
      const nextIndex = index + delta;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(nextIndex, 0, item);
      return copy;
    });
  };

  const toggleMute = (characterId: string) => {
    setMembers(prev => prev.map(m => (
      m.characterId === characterId ? { ...m, muted: !m.muted } : m
    )));
  };

  const canSave = name.trim().length > 0 && members.length >= 2 && !saving && !deleting;

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const clampedMaxTurns = Math.max(1, Math.min(5, Math.round(maxAutoTurns) || 3));
      if (!room) {
        const created = await parseJsonResponse<ChatRoom>(await fetch('/api/chat-rooms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: name.trim(),
            scenario: scenario.trim(),
            turn_mode: turnMode,
            max_auto_turns: clampedMaxTurns,
            member_ids: members.map(m => m.characterId),
          }),
        }));
        for (const member of members) {
          if (member.muted) {
            await expectOkResponse(await fetch(
              `/api/chat-rooms/${encodeURIComponent(created.id)}/members/${encodeURIComponent(member.characterId)}`,
              {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ muted: true }),
              },
            ));
          }
        }
        const fresh = members.some(m => m.muted)
          ? await parseJsonResponse<ChatRoom>(await fetch(`/api/chat-rooms/${encodeURIComponent(created.id)}`))
          : created;
        onSaved(fresh);
        onClose();
        return;
      }

      const updated = await parseJsonResponse<ChatRoom>(await fetch(`/api/chat-rooms/${encodeURIComponent(room.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          scenario: scenario.trim(),
          turn_mode: turnMode,
          max_auto_turns: clampedMaxTurns,
          members: members.map((m, idx) => ({
            character_id: m.characterId,
            muted: m.muted,
            sort_order: idx,
          })),
        }),
      }));
      onSaved(updated);
      onClose();
    } catch (err) {
      showToast(`${t('common.operationFailed')}: ${getErrorMessage(err)}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!room || deleting) return;
    setDeleting(true);
    try {
      await expectOkResponse(await fetch(`/api/chat-rooms/${encodeURIComponent(room.id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      }));
      onDeleted?.(room.id);
      onClose();
    } catch (err) {
      showToast(`${t('common.operationFailed')}: ${getErrorMessage(err)}`, 'error');
    } finally {
      setDeleting(false);
    }
  };

  const turnModeLabel = (mode: ChatRoomTurnMode) => {
    if (mode === 'mention') return t('room.modeMention');
    if (mode === 'round_robin') return t('room.modeRoundRobin');
    return t('room.modeAuto');
  };

  return (
    <>
      <div className="flex items-center justify-between gap-2 pb-3">
        <h2 className="text-base font-semibold text-text-primary">
          {isEdit ? t('room.editTitle') : t('room.createTitle')}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted hover:bg-surface-2 hover:text-text-primary"
          aria-label={t('common.cancel')}
        >
          ×
        </button>
      </div>

      <div className="space-y-4">
        <div>
          <label htmlFor={nameId} className="mb-1 block text-xs font-medium text-text-secondary">
            {t('room.nameLabel')}
          </label>
          <input
            id={nameId}
            type="text"
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder={t('room.namePlaceholder')}
            className="w-full rounded-xl border border-border-light bg-surface-2 px-3 py-2 text-sm text-text-primary outline-none focus:border-accent/50"
          />
        </div>

        <div>
          <label htmlFor={scenarioId} className="mb-1 block text-xs font-medium text-text-secondary">
            {t('room.scenarioLabel')}
          </label>
          <textarea
            id={scenarioId}
            value={scenario}
            onChange={e => setScenario(e.target.value)}
            placeholder={t('room.scenarioPlaceholder')}
            rows={3}
            className="w-full resize-none rounded-xl border border-border-light bg-surface-2 px-3 py-2 text-sm text-text-primary outline-none focus:border-accent/50"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={turnModeId} className="mb-1 block text-xs font-medium text-text-secondary">
              {t('room.turnModeLabel')}
            </label>
            <select
              id={turnModeId}
              value={turnMode}
              onChange={e => setTurnMode(e.target.value as ChatRoomTurnMode)}
              className="w-full rounded-xl border border-border-light bg-surface-2 px-3 py-2 text-sm text-text-primary outline-none focus:border-accent/50"
            >
              {CHAT_ROOM_TURN_MODES.map(mode => (
                <option key={mode} value={mode}>{turnModeLabel(mode)}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor={maxTurnsId} className="mb-1 block text-xs font-medium text-text-secondary">
              {t('room.maxTurnsLabel')}
            </label>
            <input
              id={maxTurnsId}
              type="number"
              min={1}
              max={5}
              value={maxAutoTurns}
              onChange={e => setMaxAutoTurns(Number(e.target.value))}
              className="w-full rounded-xl border border-border-light bg-surface-2 px-3 py-2 text-sm text-text-primary outline-none focus:border-accent/50"
            />
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-medium text-text-secondary">
              {t('room.membersLabel')} ({members.length})
            </span>
            <span className="text-[11px] text-text-muted">{t('room.minMembersHint')}</span>
          </div>

          {members.length > 0 && (
            <div className="mb-2.5 space-y-1.5">
              {members.map((member, index) => {
                const char = charById.get(member.characterId);
                const existingMember = room?.members.find(m => m.character_id === member.characterId);
                const memberName = char?.name ?? existingMember?.name ?? member.characterId;
                const avatarUrl = char?.avatar_url ?? existingMember?.avatar_url ?? null;
                return (
                  <div
                    key={member.characterId}
                    className="flex items-center gap-2 rounded-xl border border-border-light bg-surface-2 px-2.5 py-1.5"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-accent/12 text-xs font-semibold text-accent-dark">
                      {avatarUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={avatarUrl} alt="" className="h-full w-full object-cover" />
                      ) : (
                        memberName[0]
                      )}
                    </span>
                    <span className={`min-w-0 flex-1 truncate text-sm ${member.muted ? 'text-text-muted line-through' : 'text-text-primary'}`}>
                      {memberName}
                    </span>
                    <button
                      type="button"
                      onClick={() => toggleMute(member.characterId)}
                      className={`rounded-lg px-2 py-1 text-xs transition-colors ${
                        member.muted
                          ? 'bg-amber-500/15 text-amber-700'
                          : 'text-text-muted hover:bg-surface hover:text-text-primary'
                      }`}
                    >
                      {member.muted ? t('room.unmute') : t('room.mute')}
                    </button>
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => moveMember(index, -1)}
                      className="rounded-lg px-1.5 py-1 text-xs text-text-muted hover:bg-surface hover:text-text-primary disabled:opacity-30"
                      aria-label={t('room.moveUp')}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={index === members.length - 1}
                      onClick={() => moveMember(index, 1)}
                      className="rounded-lg px-1.5 py-1 text-xs text-text-muted hover:bg-surface hover:text-text-primary disabled:opacity-30"
                      aria-label={t('room.moveDown')}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      onClick={() => removeMember(member.characterId)}
                      className="rounded-lg px-1.5 py-1 text-xs text-text-muted hover:bg-surface hover:text-danger"
                      aria-label={t('room.removeMember')}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="rounded-xl border border-border-light bg-surface p-2">
            <div className="mb-1.5 text-[11px] font-medium text-text-muted">
              {t('room.addMemberLabel')}
            </div>
            {loadingChars ? (
              <p className="py-2 text-center text-xs text-text-muted">{t('common.loading')}</p>
            ) : availableChars.length === 0 ? (
              <p className="py-2 text-center text-xs text-text-muted">{t('room.noMoreCharacters')}</p>
            ) : (
              <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
                {availableChars.map(char => (
                  <button
                    key={char.id}
                    type="button"
                    onClick={() => addMember(char.id)}
                    className="flex items-center gap-1.5 rounded-full border border-border-light bg-surface-2 px-2.5 py-1 text-xs text-text-primary transition-colors hover:border-accent/40 hover:bg-accent/8"
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded-full bg-accent/15 text-[10px] font-semibold text-accent-dark">
                      {char.avatar_url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={char.avatar_url} alt="" className="h-full w-full object-cover" />
                      ) : (
                        char.name[0]
                      )}
                    </span>
                    <span className="max-w-[8rem] truncate">+ {char.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="mt-5 flex items-center justify-between gap-2 border-t border-border-light pt-4">
        {isEdit ? (
          confirmDelete ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleDelete()}
                className="rounded-xl bg-danger px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {deleting ? t('common.loading') : t('room.confirmDelete')}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
                className="rounded-xl px-2.5 py-1.5 text-xs text-text-muted hover:bg-surface-2"
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs text-danger hover:bg-danger/10"
            >
              <TrashIcon className="h-3.5 w-3.5" />
              <span>{t('room.delete')}</span>
            </button>
          )
        ) : <span />}

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="soft-button soft-button-secondary px-4 py-2 text-sm"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={!canSave}
            onClick={() => void handleSave()}
            className="soft-button soft-button-primary px-4 py-2 text-sm disabled:opacity-45"
          >
            {saving ? t('common.loading') : t('common.save')}
          </button>
        </div>
      </div>
    </>
  );
}

export default function ChatRoomEditorModal({ open, room, onClose, onSaved, onDeleted }: Props) {
  const { t } = useTranslation();

  return (
    <Modal
      open={open}
      onClose={onClose}
      ariaLabel={room ? t('room.editTitle') : t('room.createTitle')}
      dialogClassName="w-full max-w-lg max-h-[88dvh] overflow-y-auto rounded-2xl border border-border-light bg-surface p-5 shadow-xl"
    >
      {open && (
        <ChatRoomEditorForm
          key={room ? `${room.id}:${room.updated_at}` : 'new'}
          room={room}
          onClose={onClose}
          onSaved={onSaved}
          onDeleted={onDeleted}
        />
      )}
    </Modal>
  );
}

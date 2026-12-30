'use client';

import type { ChatRoom, ChatRoomTurnMode } from '@/types';
import { CHAT_ROOM_TURN_MODES } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { SettingsIcon } from '@/components/ui/icons';

interface Props {
  room: ChatRoom;
  selectedSpeakerId: string | null;
  onSelectSpeaker: (characterId: string | null) => void;
  onChangeTurnMode: (mode: ChatRoomTurnMode) => void;
  onContinueTurn: () => void;
  onOpenRoomSettings: () => void;
  disabled?: boolean;
}

export default function RoomParticipantBar({
  room,
  selectedSpeakerId,
  onSelectSpeaker,
  onChangeTurnMode,
  onContinueTurn,
  onOpenRoomSettings,
  disabled = false,
}: Props) {
  const { t } = useTranslation();

  const turnModeLabel = (mode: ChatRoomTurnMode) => {
    if (mode === 'mention') return t('room.modeMention');
    if (mode === 'round_robin') return t('room.modeRoundRobin');
    return t('room.modeAuto');
  };

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border-light bg-surface/80 px-3 py-2 lg:px-5">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {room.members.map(member => {
          const isMuted = Boolean(member.muted);
          const isSelected = selectedSpeakerId === member.character_id;
          const displayName = member.name;
          return (
            <button
              key={member.character_id}
              type="button"
              disabled={disabled || isMuted}
              onClick={() => onSelectSpeaker(isSelected ? null : member.character_id)}
              title={isMuted ? t('room.mutedHint') : t('room.pickSpeakerHint')}
              className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                isSelected
                  ? 'border-accent bg-accent/15 font-medium text-accent-dark'
                  : isMuted
                    ? 'cursor-not-allowed border-border-light bg-surface-2 text-text-muted opacity-55 line-through'
                    : 'border-border-light bg-surface-2 text-text-primary hover:border-accent/40 hover:bg-accent/8'
              }`}
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded-full bg-accent/15 text-[10px] font-semibold text-accent-dark">
                {member.avatar_url ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={member.avatar_url} alt="" className="h-full w-full object-cover" />
                ) : (
                  displayName[0]
                )}
              </span>
              <span className="max-w-[7rem] truncate">{displayName}</span>
            </button>
          );
        })}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <select
          value={room.turn_mode}
          disabled={disabled}
          onChange={e => onChangeTurnMode(e.target.value as ChatRoomTurnMode)}
          aria-label={t('room.turnModeLabel')}
          className="rounded-xl border border-border-light bg-surface-2 px-2.5 py-1.5 text-xs text-text-secondary outline-none focus:border-accent/40 disabled:opacity-50"
        >
          {CHAT_ROOM_TURN_MODES.map(mode => (
            <option key={mode} value={mode}>{turnModeLabel(mode)}</option>
          ))}
        </select>

        <button
          type="button"
          disabled={disabled}
          onClick={onContinueTurn}
          className="rounded-xl border border-accent/30 bg-accent/10 px-2.5 py-1.5 text-xs font-medium text-accent-dark transition-colors hover:bg-accent/18 disabled:cursor-not-allowed disabled:opacity-45"
          title={t('room.continueHint')}
        >
          {t('room.continue')}
        </button>

        <button
          type="button"
          onClick={onOpenRoomSettings}
          className="flex h-8 w-8 items-center justify-center rounded-xl text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary"
          title={t('room.settings')}
          aria-label={t('room.settings')}
        >
          <SettingsIcon className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

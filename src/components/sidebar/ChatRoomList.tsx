'use client';

import { useEffect, useState } from 'react';
import type { ChatRoom } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { parseJsonArrayResponse } from '@/lib/http';
import { PencilIcon, PlusIcon } from '@/components/ui/icons';
import ChatRoomEditorModal from './ChatRoomEditorModal';

interface Props {
  selectedRoomId: string | null;
  onSelectRoom: (room: ChatRoom) => void;
  onRoomUpdated?: (room: ChatRoom) => void;
  onRoomDeleted?: (roomId: string) => void;
  refreshTrigger?: number;
}

export default function ChatRoomList({
  selectedRoomId,
  onSelectRoom,
  onRoomUpdated,
  onRoomDeleted,
  refreshTrigger = 0,
}: Props) {
  const { t } = useTranslation();
  const [rooms, setRooms] = useState<ChatRoom[]>([]);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRoom, setEditingRoom] = useState<ChatRoom | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/chat-rooms')
      .then(res => parseJsonArrayResponse<ChatRoom>(res))
      .then(list => {
        if (!cancelled) setRooms(list);
      })
      .catch(() => {
        // Keep previous list on transient error
      });
    return () => { cancelled = true; };
  }, [refreshTrigger]);

  const handleSaved = (saved: ChatRoom) => {
    setRooms(prev => {
      const exists = prev.some(r => r.id === saved.id);
      if (exists) return prev.map(r => (r.id === saved.id ? saved : r));
      return [saved, ...prev];
    });
    if (editingRoom) {
      onRoomUpdated?.(saved);
    } else {
      onSelectRoom(saved);
    }
  };

  const handleDeleted = (roomId: string) => {
    setRooms(prev => prev.filter(r => r.id !== roomId));
    onRoomDeleted?.(roomId);
  };

  return (
    <div className="border-b border-border-light px-3 pb-2.5 pt-1">
      <div className="mb-1.5 flex items-center justify-between px-1">
        <span className="text-xs font-semibold uppercase tracking-wider text-text-muted">
          {t('room.sectionTitle')}
        </span>
        <button
          type="button"
          onClick={() => {
            setEditingRoom(null);
            setEditorOpen(true);
          }}
          className="flex h-6 w-6 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-surface-2 hover:text-accent-dark"
          title={t('room.create')}
          aria-label={t('room.create')}
        >
          <PlusIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {rooms.length === 0 ? (
        <button
          type="button"
          onClick={() => {
            setEditingRoom(null);
            setEditorOpen(true);
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-border-light px-3 py-2 text-xs text-text-muted transition-colors hover:border-accent/40 hover:bg-accent/5 hover:text-accent-dark"
        >
          <PlusIcon className="h-3.5 w-3.5" />
          <span>{t('room.createFirst')}</span>
        </button>
      ) : (
        <div className="max-h-40 space-y-0.5 overflow-y-auto overscroll-contain">
          {rooms.map(room => {
            const isSelected = room.id === selectedRoomId;
            return (
              <div
                key={room.id}
                className={`group flex items-center gap-2 rounded-xl px-2 py-1.5 transition-colors ${
                  isSelected
                    ? 'bg-accent/12 text-accent-dark'
                    : 'text-text-primary hover:bg-surface-2'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectRoom(room)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <span className="flex shrink-0 -space-x-1.5">
                    {room.members.slice(0, 3).map(member => (
                      <span
                        key={member.character_id}
                        className="flex h-6 w-6 items-center justify-center overflow-hidden rounded-full border border-surface bg-accent/15 text-[10px] font-semibold text-accent-dark"
                      >
                        {member.avatar_url ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={member.avatar_url} alt="" className="h-full w-full object-cover" />
                        ) : (
                          (member.name ?? '?')[0]
                        )}
                      </span>
                    ))}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium leading-tight">{room.name}</span>
                    <span className="block truncate text-[11px] text-text-muted">
                      {room.members.length} {t('room.membersUnit')}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={e => {
                    e.stopPropagation();
                    setEditingRoom(room);
                    setEditorOpen(true);
                  }}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-muted opacity-0 transition-opacity hover:bg-surface hover:text-text-primary group-hover:opacity-100 focus:opacity-100"
                  title={t('room.settings')}
                  aria-label={t('room.settings')}
                >
                  <PencilIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <ChatRoomEditorModal
        open={editorOpen}
        room={editingRoom}
        onClose={() => setEditorOpen(false)}
        onSaved={handleSaved}
        onDeleted={handleDeleted}
      />
    </div>
  );
}

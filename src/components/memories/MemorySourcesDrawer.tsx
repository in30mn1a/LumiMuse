'use client';

import { useEffect, useState } from 'react';
import type { Memory } from '@/types';
import type { MemorySourceMessage, MemoryWithSources } from '@/app/api/memories/memory-route-helpers';
import { useTranslation } from '@/lib/i18n-context';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import Modal from '@/components/ui/Modal';
import ContentState from '@/components/ui/ContentState';
import { ChatIcon, XIcon } from '@/components/ui/icons';
import { EmotionalWeightBadge, MemoryKindBadge } from './MemoryBadges';

interface Props {
  memory: Memory | null;
  characterId: string;
  onClose: () => void;
}

type DrawerState =
  | { key: string; status: 'error'; message: string }
  | { key: string; status: 'ready'; messages: MemorySourceMessage[] };

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export default function MemorySourcesDrawer({ memory, characterId, onClose }: Props) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const memoryId = memory?.id ?? null;
  const requestKey = memoryId && characterId ? `${characterId}:${memoryId}:${attempt}` : '';
  const [result, setResult] = useState<DrawerState | null>(null);

  useEffect(() => {
    if (!memoryId || !characterId) return;
    const controller = new AbortController();
    const key = `${characterId}:${memoryId}:${attempt}`;
    void (async () => {
      try {
        const url = `/api/memories/${encodeURIComponent(memoryId)}?character_id=${encodeURIComponent(characterId)}&include_sources=1`;
        const data = await parseJsonResponse<MemoryWithSources>(await fetch(url, { signal: controller.signal }));
        if (!controller.signal.aborted) {
          setResult({ key, status: 'ready', messages: data.sources?.messages ?? [] });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setResult({ key, status: 'error', message: getErrorMessage(error) });
        }
      }
    })();
    return () => controller.abort();
  }, [memoryId, characterId, attempt]);

  const activeResult = result && result.key === requestKey ? result : null;

  return (
    <Modal
      open={Boolean(memory)}
      onClose={onClose}
      ariaLabel={t('timeline.sourcesDrawerTitle')}
      padded={false}
      overlayClassName="fixed inset-0 z-[80] flex justify-end bg-black/40 backdrop-blur-sm"
      dialogClassName="flex h-full w-full max-w-lg flex-col bg-surface shadow-2xl outline-none"
    >
      <div className="flex items-center justify-between border-b border-border-light px-5 py-4">
        <div className="flex items-center gap-2">
          <ChatIcon className="h-4 w-4 text-accent-dark" />
          <h2 className="text-base font-semibold text-text-primary">{t('timeline.sourcesDrawerTitle')}</h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('timeline.closeDrawer')}
          className="soft-button soft-button-secondary h-9 min-h-9 w-9 min-w-9 rounded-full px-0 py-0"
        >
          <XIcon className="h-4 w-4" />
        </button>
      </div>

      {memory && (
        <div className="border-b border-border-light bg-surface-2/70 px-5 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <MemoryKindBadge kind={memory.memory_kind} />
            <EmotionalWeightBadge weight={memory.emotional_weight} />
            <span className="chip text-xs">{memory.category}</span>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-text-primary [overflow-wrap:anywhere]">
            {memory.content}
          </p>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {!activeResult ? (
          <ContentState mode="loading" title={t('common.loading')} />
        ) : activeResult.status === 'error' ? (
          <ContentState
            mode="error"
            title={`${t('timeline.sourcesLoadFailed')}: ${activeResult.message}`}
            action={(
              <button
                type="button"
                onClick={() => setAttempt(prev => prev + 1)}
                className="soft-button soft-button-secondary text-xs"
              >
                {t('common.retry')}
              </button>
            )}
          />
        ) : activeResult.messages.length === 0 ? (
          <ContentState
            mode="empty"
            title={t('timeline.sourcesEmpty')}
            icon={<ChatIcon className="h-5 w-5" />}
          />
        ) : (
          <ol className="space-y-3">
            {activeResult.messages.map(message => (
              <li
                key={message.id}
                className="rounded-xl border border-border-light bg-surface-2/60 px-3.5 py-3 text-sm"
              >
                <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-text-muted">
                  <span className="font-medium text-text-secondary">
                    {message.role === 'user'
                      ? t('works.roleUser')
                      : message.role === 'assistant'
                        ? t('works.roleAssistant')
                        : t('works.roleSystem')}
                  </span>
                  <span>{formatTimestamp(message.created_at)}</span>
                </div>
                <p className="leading-relaxed text-text-primary [overflow-wrap:anywhere]">
                  {message.excerpt}
                </p>
              </li>
            ))}
          </ol>
        )}
      </div>
    </Modal>
  );
}

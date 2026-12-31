'use client';

import { useEffect, useId, useState } from 'react';
import { formatTemplate } from '@/lib/i18n';
import { ChevronDownIcon } from '@/components/ui/icons';
import type { PresetMarkerKey } from '@/types';

interface CharacterOption {
  id: string;
  name: string;
}

interface ConversationOption {
  id: string;
  title: string;
}

interface PreviewMessage {
  index: number;
  role: 'system' | 'user' | 'assistant';
  content: string;
  tokenCount: number;
}

interface PreviewMarkerStatus {
  key: PresetMarkerKey;
  present: boolean;
  enabled: boolean;
  hasContent: boolean;
  expanded: boolean;
}

interface PreviewResponse {
  presetId: string;
  characterId: string;
  conversationId: string | null;
  generationType: 'normal' | 'regenerate';
  messages: PreviewMessage[];
  markers: PreviewMarkerStatus[];
  totals: {
    messageCount: number;
    totalTokens: number;
    enabledEntryCount: number;
    enabledEntryTokens: number;
  };
}

interface Props {
  presetId: string;
  t: (key: string) => string;
}

function roleBadgeClass(role: 'system' | 'user' | 'assistant'): string {
  if (role === 'system') return 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300';
  if (role === 'user') return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300';
  return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300';
}

function markerStatusClass(marker: PreviewMarkerStatus): string {
  if (marker.expanded) return 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300';
  if (marker.enabled) return 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300';
  if (marker.present) return 'border-border-light bg-surface-2 text-text-muted';
  return 'border-dashed border-border-light bg-surface text-text-muted';
}

function markerStatusLabel(marker: PreviewMarkerStatus, t: (key: string) => string): string {
  if (marker.expanded) return t('preset.debuggerMarkerExpanded');
  if (marker.enabled) return t('preset.debuggerMarkerEmpty');
  if (marker.present) return t('preset.debuggerMarkerDisabled');
  return t('preset.debuggerMarkerMissing');
}

export default function AssemblyDebuggerPanel({ presetId, t }: Props) {
  const panelId = useId();
  const characterSelectId = useId();
  const conversationSelectId = useId();
  const generationTypeSelectId = useId();

  const [expanded, setExpanded] = useState(false);
  const [characters, setCharacters] = useState<CharacterOption[]>([]);
  const [charactersLoaded, setCharactersLoaded] = useState(false);
  const [selectedCharacterId, setSelectedCharacterId] = useState('');

  const [conversations, setConversations] = useState<ConversationOption[]>([]);
  const [conversationsLoadedFor, setConversationsLoadedFor] = useState<string>('');
  const [selectedConversationId, setSelectedConversationId] = useState('');
  const [generationType, setGenerationType] = useState<'normal' | 'regenerate'>('normal');

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);

  const loadingCharacters = expanded && !charactersLoaded;
  const loadingConversations = expanded && Boolean(selectedCharacterId) && conversationsLoadedFor !== selectedCharacterId;

  useEffect(() => {
    if (!expanded || charactersLoaded) return;
    const controller = new AbortController();
    fetch('/api/characters', { signal: controller.signal })
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: unknown = await res.json();
        const list = Array.isArray(data)
          ? data
          : (data && typeof data === 'object' && Array.isArray((data as { characters?: unknown }).characters))
            ? (data as { characters: unknown[] }).characters
            : [];
        const options = list
          .filter((item): item is CharacterOption => Boolean(
            item && typeof item === 'object'
            && typeof (item as { id?: unknown }).id === 'string'
            && typeof (item as { name?: unknown }).name === 'string',
          ))
          .map(item => ({ id: item.id, name: item.name }));
        setCharacters(options);
        setCharactersLoaded(true);
        if (options.length > 0) {
          setSelectedCharacterId(current => current || options[0].id);
        }
      })
      .catch(err => {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
        setCharactersLoaded(true);
        setError(`${t('preset.debuggerLoadCharactersError')}: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => controller.abort();
  }, [expanded, charactersLoaded, t]);

  useEffect(() => {
    if (!expanded || !selectedCharacterId) return;
    const controller = new AbortController();
    fetch(`/api/conversations?character_id=${encodeURIComponent(selectedCharacterId)}&limit=50`, {
      signal: controller.signal,
    })
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: unknown = await res.json();
        const list = Array.isArray(data)
          ? data
          : (data && typeof data === 'object' && Array.isArray((data as { conversations?: unknown }).conversations))
            ? (data as { conversations: unknown[] }).conversations
            : [];
        const options = list
          .filter((item): item is ConversationOption => Boolean(
            item && typeof item === 'object'
            && typeof (item as { id?: unknown }).id === 'string',
          ))
          .map(item => ({
            id: item.id,
            title: typeof item.title === 'string' && item.title.trim() ? item.title : item.id,
          }));
        setConversations(options);
        setConversationsLoadedFor(selectedCharacterId);
      })
      .catch(err => {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
        setConversations([]);
        setConversationsLoadedFor(selectedCharacterId);
        setError(`${t('preset.debuggerLoadConversationsError')}: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => controller.abort();
  }, [expanded, selectedCharacterId, t]);

  const handleRunPreview = async () => {
    if (!selectedCharacterId || running) return;
    setRunning(true);
    setError(null);
    try {
      const payload: {
        characterId: string;
        conversationId?: string;
        generationType: 'normal' | 'regenerate';
      } = {
        characterId: selectedCharacterId,
        generationType,
      };
      if (selectedConversationId) {
        payload.conversationId = selectedConversationId;
      }
      const res = await fetch(`/api/prompt-presets/${presetId}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        const detail = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${res.status}`;
        throw new Error(detail);
      }
      const result = await res.json() as PreviewResponse;
      setPreview(result);
    } catch (err) {
      setError(`${t('preset.debuggerPreviewError')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className="surface-panel min-w-0 p-5">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-base font-semibold text-text-primary">{t('preset.debuggerTitle')}</h2>
          <p className="mt-0.5 text-xs text-text-muted">{t('preset.debuggerSubtitle')}</p>
        </div>
        <button
          type="button"
          onClick={() => setExpanded(prev => !prev)}
          aria-expanded={expanded}
          aria-controls={panelId}
          className="soft-button soft-button-secondary shrink-0 self-start text-xs sm:self-auto"
        >
          <span>{expanded ? t('preset.debuggerCollapse') : t('preset.debuggerExpand')}</span>
          <ChevronDownIcon className={`h-4 w-4 transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {expanded && (
        <div id={panelId} className="mt-4 flex flex-col gap-4 border-t border-border-light pt-4">
          <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            {t('preset.debuggerScriptNotice')}
          </p>
          {charactersLoaded && characters.length === 0 ? (
            <p className="text-sm text-text-muted">{t('preset.debuggerEmptyCharacters')}</p>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-4 sm:items-end">
              <div>
                <label htmlFor={characterSelectId} className="mb-1 block text-xs font-medium text-text-secondary">
                  {t('preset.debuggerCharacter')}
                </label>
                <select
                  id={characterSelectId}
                  className="input-rich text-sm"
                  value={selectedCharacterId}
                  onChange={e => {
                    setSelectedCharacterId(e.target.value);
                    setSelectedConversationId('');
                    setConversations([]);
                  }}
                  disabled={loadingCharacters || running}
                >
                  {characters.length === 0 && (
                    <option value="">{t('preset.debuggerCharacterPlaceholder')}</option>
                  )}
                  {characters.map(character => (
                    <option key={character.id} value={character.id}>{character.name}</option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor={conversationSelectId} className="mb-1 block text-xs font-medium text-text-secondary">
                  {t('preset.debuggerConversation')}
                </label>
                <select
                  id={conversationSelectId}
                  className="input-rich text-sm"
                  value={selectedConversationId}
                  onChange={e => setSelectedConversationId(e.target.value)}
                  disabled={!selectedCharacterId || loadingConversations || running}
                >
                  <option value="">{t('preset.debuggerConversationNone')}</option>
                  {conversations.map(conversation => (
                    <option key={conversation.id} value={conversation.id}>{conversation.title}</option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor={generationTypeSelectId} className="mb-1 block text-xs font-medium text-text-secondary">
                  {t('preset.debuggerGenerationType')}
                </label>
                <select
                  id={generationTypeSelectId}
                  className="input-rich text-sm"
                  value={generationType}
                  onChange={e => setGenerationType(e.target.value === 'regenerate' ? 'regenerate' : 'normal')}
                  disabled={running}
                >
                  <option value="normal">{t('preset.triggerNormal')}</option>
                  <option value="regenerate">{t('preset.triggerRegenerate')}</option>
                </select>
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => void handleRunPreview()}
                  disabled={!selectedCharacterId || running}
                  className="soft-button soft-button-primary w-full text-sm disabled:opacity-40"
                >
                  {running ? t('preset.debuggerRunning') : t('preset.debuggerRun')}
                </button>
              </div>
            </div>
          )}

          {error && (
            <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/30 dark:text-red-300">
              {error}
            </p>
          )}

          {preview && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border-light bg-surface-2 px-3 py-2 text-xs text-text-secondary">
                <span className="font-medium text-text-primary">
                  {formatTemplate(t('preset.debuggerSummaryMessages'), { count: preview.totals.messageCount })}
                </span>
                <span>·</span>
                <span className="font-medium text-text-primary">
                  {formatTemplate(t('preset.debuggerSummaryTokens'), { tokens: preview.totals.totalTokens })}
                </span>
                <span>·</span>
                <span>
                  {formatTemplate(t('preset.debuggerSummaryEnabledEntries'), {
                    count: preview.totals.enabledEntryCount,
                    tokens: preview.totals.enabledEntryTokens,
                  })}
                </span>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-text-secondary">{t('preset.debuggerMarkersTitle')}</span>
                <div className="flex flex-wrap gap-1.5">
                  {preview.markers.map(marker => (
                    <span
                      key={marker.key}
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs ${markerStatusClass(marker)}`}
                    >
                      <code>{marker.key}</code>
                      <span>· {markerStatusLabel(marker, t)}</span>
                    </span>
                  ))}
                </div>
              </div>

              {preview.messages.length === 0 ? (
                <p className="text-xs text-text-muted">{t('preset.debuggerNoMessages')}</p>
              ) : (
                <ol className="space-y-2">
                  {preview.messages.map(message => (
                    <li
                      key={message.index}
                      className="rounded-xl border border-border-light bg-surface p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-text-muted">#{message.index + 1}</span>
                          <span className={`rounded-full px-2 py-0.5 text-xs ${roleBadgeClass(message.role)}`}>
                            {message.role}
                          </span>
                        </div>
                        <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs text-text-secondary">
                          {formatTemplate(t('preset.tokenCount'), { count: message.tokenCount })}
                        </span>
                      </div>
                      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-2.5 font-mono text-xs text-text-primary">
                        {message.content}
                      </pre>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

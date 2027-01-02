import type Database from 'better-sqlite3';
import { getPreset, listEntries } from '@/lib/prompt-presets';
import { assemblePresetPrompt } from '@/lib/prompt-preset-assembler';
import { estimateTokens } from '@/lib/token-counter';
import { serializeTypedMessages, parseMessageMetadata } from '@/lib/messages';
import { resolveMessageTokenCount } from '@/lib/message-token-provenance';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';
import { retrieveWorkingMemoryPackage } from '@/lib/memory-retrieval';
import { retrieveRelevantMemories } from '@/lib/memory-engine';
import { loadWorksCatalogText } from '@/lib/works-catalog';
import { normalizeMemoryContextText } from '@/lib/prompt-messages';
import { normalizeMemoryRow } from '@/lib/memory-normalization';
import { resolveCurrentTimeContext } from '@/lib/chat-time';
import type { ChatMessage } from '@/lib/api-client';
import type { Character, Memory, Message, PresetMarkerKey, Settings } from '@/types';

const CORE_MARKERS: PresetMarkerKey[] = [
  'charDescription',
  'charPersonality',
  'scenario',
  'dialogueExamples',
  'chatHistory',
  'memoryPackage',
  'charOtherInfo',
];

export interface PresetPreviewInput {
  characterId: string;
  conversationId?: string;
  generationType?: 'normal' | 'regenerate';
  regenerateAssistantId?: string;
  userName?: string;
}

export interface PreviewAssembledMessage {
  index: number;
  role: ChatMessage['role'];
  content: string;
  tokenCount: number;
}

export interface PresetPreviewSuccess {
  ok: true;
  presetId: string;
  presetName: string;
  characterId: string;
  conversationId: string | null;
  generationType: 'normal' | 'regenerate';
  messages: PreviewAssembledMessage[];
  markers: Array<{
    key: PresetMarkerKey;
    present: boolean;
    enabled: boolean;
    hasContent: boolean;
    expanded: boolean;
  }>;
  totals: {
    messageCount: number;
    totalTokens: number;
    enabledEntryCount: number;
    enabledEntryTokens: number;
  };
}

export type PresetPreviewErrorCode =
  | 'preset_not_found'
  | 'character_not_found'
  | 'conversation_not_found'
  | 'conversation_character_mismatch'
  | 'regenerate_conversation_required'
  | 'regenerate_target_not_found';

export interface PresetPreviewFailure {
  ok: false;
  code: PresetPreviewErrorCode;
  error: string;
}

export type PresetPreviewResult = PresetPreviewSuccess | PresetPreviewFailure;

function serializePreviewContent(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .map(part => (part.type === 'text' ? part.text : '[image]'))
    .join('\n');
}

function estimateChatMessageTokens(message: ChatMessage): number {
  if (typeof message.content === 'string') return estimateTokens(message.content);
  return message.content.reduce(
    (sum, part) => sum + (part.type === 'text' ? estimateTokens(part.text) : 0),
    0,
  );
}

/**
 * 严格只读地加载对话历史（不触发 token 修复写库）。
 * upperBoundSeq 对应 chat-engine.ts 重新生成的 historyUpperBound：只取 seq < upperBoundSeq 的消息与 summary。
 */
function loadConversationMessagesReadOnly(
  db: Database.Database,
  conversationId: string,
  upperBoundSeq?: number,
): Message[] {
  const chain = resolveConversationChain(db, conversationId);
  const scope = buildChainMessageScope(chain);
  const ascendingMessageOrder = ascendingMessageOrderSqlForChain(chain);
  const upperSql = upperBoundSeq !== undefined ? 'AND seq < ?' : '';
  const upperParams: number[] = upperBoundSeq !== undefined ? [upperBoundSeq] : [];

  const summarySql = `
    SELECT id, seq, metadata
    FROM messages
    WHERE ${scope.sql}
      ${upperSql}
      AND CASE WHEN json_valid(metadata)
               THEN json_extract(metadata, '$.isSummary') = 1
               ELSE 0 END
    ORDER BY seq DESC
    LIMIT 1
  `;
  const lastSummary = db.prepare(summarySql).get(...scope.params, ...upperParams) as
    | { id: string; seq: number; metadata: string }
    | undefined;
  const summaryMetadata = lastSummary ? parseMessageMetadata(lastSummary.metadata) : undefined;
  const coveredIds = summaryMetadata?.summaryCoverageVersion === 1 && Array.isArray(summaryMetadata.summarizedIds)
    ? new Set(summaryMetadata.summarizedIds)
    : undefined;

  const historyFilterSql = lastSummary && coveredIds
    ? `AND (
        id = ?
        OR (
          COALESCE(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.isSummary') END, 0) != 1
          AND id NOT IN (SELECT value FROM json_each(?))
        )
      )`
    : lastSummary
      ? 'AND seq >= ?'
      : '';

  const historySql = [
    `SELECT * FROM messages WHERE ${scope.sql}`,
    historyFilterSql,
    upperSql,
    `ORDER BY ${ascendingMessageOrder}`,
  ].filter(Boolean).join(' ');
  const historyParams: Array<string | number> = [...scope.params];
  if (lastSummary && coveredIds) {
    historyParams.push(lastSummary.id, JSON.stringify(coveredIds));
  } else if (lastSummary) {
    historyParams.push(lastSummary.seq);
  }
  if (upperBoundSeq !== undefined) historyParams.push(upperBoundSeq);

  let history = serializeTypedMessages(
    db.prepare(historySql).all(...historyParams) as Message[],
  );
  if (coveredIds && lastSummary) {
    const summary = history.find(message => message.id === lastSummary.id);
    const uncovered = history.filter(message => message.id !== lastSummary.id && !message.metadata.isSummary && !coveredIds.has(message.id));
    history = summary ? [summary, ...uncovered] : uncovered;
  }

  return history.map(message => {
    const resolved = resolveMessageTokenCount(message);
    return resolved.reused ? message : { ...message, token_count: resolved.tokenCount };
  });
}

/** 只读读取全部 active 记忆（指定 db，不走全局 getDb()，也不发外部请求），供本地评分或兜底使用。 */
function loadActiveMemoriesFromDb(characterId: string, db: Database.Database): Memory[] {
  const rows = db.prepare(`
    SELECT * FROM memories
    WHERE character_id = ? AND status = 'active'
    ORDER BY COALESCE(pinned, 0) DESC, COALESCE(importance, 0) DESC, updated_at DESC
  `).all(characterId) as Array<Record<string, unknown>>;
  return rows.map(row => normalizeMemoryRow(row as unknown as Memory));
}

/**
 * 只读干跑组装预览：不写库（不更新 usage_count / last_used_at / token_count）、不调外部 embedding / reranker / LLM API。
 * 所有数据读取都限定在显式传入的 db 上，可在隔离的 :memory: 库上运行。
 */
export async function buildPresetPreview(
  db: Database.Database,
  settings: Settings,
  presetId: string,
  input: PresetPreviewInput,
): Promise<PresetPreviewResult> {
  const preset = getPreset(presetId, db);
  if (!preset) return { ok: false, code: 'preset_not_found', error: 'Not found' };

  const { characterId, conversationId, regenerateAssistantId, userName } = input;
  const generationType = input.generationType ?? 'normal';

  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(characterId) as Character | undefined;
  if (!character) {
    return { ok: false, code: 'character_not_found', error: 'Character not found' };
  }

  let contextMessages: Message[] = [];
  if (conversationId) {
    const conversation = db.prepare('SELECT id, character_id FROM conversations WHERE id = ?').get(conversationId) as
      | { id: string; character_id: string }
      | undefined;
    if (!conversation) {
      return { ok: false, code: 'conversation_not_found', error: 'Conversation not found' };
    }
    if (conversation.character_id !== characterId) {
      return {
        ok: false,
        code: 'conversation_character_mismatch',
        error: 'Conversation does not belong to the selected character',
      };
    }
    contextMessages = loadConversationMessagesReadOnly(db, conversationId);
  }

  // 重新生成：与 chat-engine.ts 一致，以目标 assistant 回复的 seq 为上界（不含目标本身），截掉其后所有消息。
  // 未显式指定 regenerateAssistantId 时默认取对话中最后一条 assistant 回复作为重新生成目标。
  let regenerateTarget: { seq: number; created_at: string } | undefined;
  if (generationType === 'regenerate') {
    if (!conversationId) {
      return {
        ok: false,
        code: 'regenerate_conversation_required',
        error: 'conversationId is required for regenerate preview',
      };
    }
    const chain = resolveConversationChain(db, conversationId);
    const scope = buildChainMessageScope(chain);
    regenerateTarget = (regenerateAssistantId
      ? db.prepare(`SELECT seq, created_at FROM messages WHERE id = ? AND ${scope.sql} AND role = 'assistant'`)
          .get(regenerateAssistantId, ...scope.params)
      : db.prepare(`SELECT seq, created_at FROM messages WHERE ${scope.sql} AND role = 'assistant' ORDER BY seq DESC LIMIT 1`)
          .get(...scope.params)) as { seq: number; created_at: string } | undefined;
    if (regenerateAssistantId && !regenerateTarget) {
      return {
        ok: false,
        code: 'regenerate_target_not_found',
        error: 'Regenerate target message not found',
      };
    }
    if (regenerateTarget) {
      contextMessages = loadConversationMessagesReadOnly(db, conversationId, regenerateTarget.seq);
    }
  }

  const characterMemoryMode = normalizeCharacterMemoryChatInjectionMode(character.memory_chat_injection_mode);
  // 严格禁用一切外部 embedding / reranker 调用，仅本地只读检索。
  const previewSettings: Settings = {
    ...settings,
    memory_engine: {
      ...settings.memory_engine,
      chat_injection_mode: characterMemoryMode === 'full' ? 'full' : 'local',
      retrieval_mode: 'local',
      embedding_enabled: false,
      reranker_enabled: false,
      allow_external_memory_payloads: false,
    },
  };

  let memoryText = '';
  if (previewSettings.memory_inject) {
    const queryText = contextMessages.slice(-4).map(m => m.content).join(' ');
    const localRetrieve = (query: string, id: string, limit: number) =>
      retrieveRelevantMemories(query, id, limit, undefined, db);
    const loadLegacyMemories = (id: string) => loadActiveMemoriesFromDb(id, db);
    const loadPriorityMemories = (id: string) => loadPriorityMemoriesFromDb(id, db);
    try {
      const workingMemoryPackage = await retrieveWorkingMemoryPackage({
        characterId,
        queryText,
        settings: previewSettings,
        deps: {
          // 预览是只读干跑：注入空 markMemoriesUsed 与基于传入 db 的只读 loader，禁止写库或读别的库
          markMemoriesUsed: () => {},
          localRetrieve,
          loadPriorityMemories,
          loadLegacyMemories,
          loadMemoryProfile: id => loadProfileFromDb(id, db),
        },
      });
      memoryText = workingMemoryPackage.text;
    } catch {
      try {
        const relevant = localRetrieve(queryText, characterId, previewSettings.memory_max_inject || 30);
        if (relevant.length > 0) {
          memoryText = `### 本轮相关回忆\n${relevant.map(item => `- ${item.content}`).join('\n')}`;
        }
      } catch {
        memoryText = '';
      }
    }
  }

  let worksCatalogText = '';
  if (previewSettings.memory_inject) {
    try {
      const catalog = loadWorksCatalogText(db, characterId, {});
      if (catalog.count > 0 && catalog.text) {
        worksCatalogText = catalog.text;
      }
    } catch {
      worksCatalogText = '';
    }
  }

  const allEntries = listEntries(preset.id, db);
  const enabledEntries = allEntries.filter(
    entry => entry.enabled
      && (!entry.injection_trigger?.length || entry.injection_trigger.includes(generationType)),
  );
  const timeContext = resolveCurrentTimeContext(
    previewSettings.client_timezone ? { timeZone: previewSettings.client_timezone } : undefined,
    regenerateTarget?.created_at,
  );

  const assembled = await assemblePresetPrompt(
    character,
    contextMessages,
    previewSettings,
    memoryText,
    timeContext,
    preset,
    allEntries,
    {
      generationType,
      userName: userName?.trim() || undefined,
      ignoreRequestProcessor: true,
      worksCatalogText,
    },
  );

  const memorySlotText = [normalizeMemoryContextText(memoryText), worksCatalogText]
    .filter(Boolean)
    .join('\n\n');

  const markerContentAvailable: Record<PresetMarkerKey, boolean> = {
    charDescription: Boolean(character.system_prompt?.trim() || character.basic_info?.trim()),
    charPersonality: Boolean(character.personality?.trim()),
    scenario: Boolean(character.scenario?.trim()),
    dialogueExamples: Boolean(character.example_dialogue?.trim()),
    chatHistory: contextMessages.length > 0,
    memoryPackage: Boolean(memorySlotText),
    charOtherInfo: Boolean(character.other_info?.trim()),
  };

  const markers = CORE_MARKERS.map(key => {
    const present = allEntries.some(entry => entry.injection_position === 0 && entry.marker_key === key);
    const enabled = enabledEntries.some(entry => entry.injection_position === 0 && entry.marker_key === key);
    const hasContent = markerContentAvailable[key];
    return {
      key,
      present,
      enabled,
      hasContent,
      expanded: enabled && hasContent,
    };
  });

  const messages = assembled.map((message, index) => ({
    index,
    role: message.role,
    content: serializePreviewContent(message.content),
    tokenCount: estimateChatMessageTokens(message),
  }));

  const totalTokens = messages.reduce((sum, message) => sum + message.tokenCount, 0);
  const enabledEntryTokens = enabledEntries.reduce(
    (sum, entry) => sum + estimateTokens(entry.content),
    0,
  );

  return {
    ok: true,
    presetId: preset.id,
    presetName: preset.name,
    characterId,
    conversationId: conversationId ?? null,
    generationType,
    messages,
    markers,
    totals: {
      messageCount: messages.length,
      totalTokens,
      enabledEntryCount: enabledEntries.length,
      enabledEntryTokens,
    },
  };
}

function mapRawMemoryRows(rows: Array<Record<string, unknown>>): Memory[] {
  return rows.map(row => normalizeMemoryRow(row as unknown as Memory));
}

function loadPriorityMemoriesFromDb(characterId: string, db: Database.Database): Memory[] {
  const rows = db.prepare(`
    SELECT * FROM memories
    WHERE character_id = ?
      AND status = 'active'
      AND (
        COALESCE(pinned, 0) > 0
        OR COALESCE(importance, 0) >= 0.85
        OR memory_kind = 'character_promise'
      )
    ORDER BY COALESCE(pinned, 0) DESC, COALESCE(importance, 0) DESC, updated_at DESC
  `).all(characterId) as Array<Record<string, unknown>>;
  return mapRawMemoryRows(rows);
}

function loadProfileFromDb(characterId: string, db: Database.Database) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'character_memory_profiles'")
    .get();
  if (!exists) return null;
  const row = db.prepare('SELECT * FROM character_memory_profiles WHERE character_id = ?')
    .get(characterId) as Record<string, unknown> | undefined;
  if (!row) return null;
  let openThreads: string[] = [];
  try {
    const parsed: unknown = Array.isArray(row.open_threads)
      ? row.open_threads
      : JSON.parse(typeof row.open_threads === 'string' && row.open_threads.trim() ? row.open_threads : '[]');
    if (Array.isArray(parsed)) openThreads = parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    openThreads = [];
  }
  return {
    character_id: characterId,
    profile_name: String(row.profile_name ?? ''),
    relationship_state: String(row.relationship_state ?? ''),
    recent_story_state: String(row.recent_story_state ?? ''),
    emotional_baseline: String(row.emotional_baseline ?? ''),
    open_threads: openThreads,
    user_profile_summary: String(row.user_profile_summary ?? ''),
    pinned_summary: String(row.pinned_summary ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

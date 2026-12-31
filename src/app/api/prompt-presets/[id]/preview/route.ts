import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { getPreset, listEntries } from '@/lib/prompt-presets';
import { assemblePresetPrompt } from '@/lib/prompt-preset-assembler';
import { loadSettings } from '@/lib/settings';
import { estimateTokens } from '@/lib/token-counter';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, promptPresetPreviewSchema } from '@/lib/schemas';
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
import { resolveCurrentTimeContext } from '@/lib/chat-time';
import type { ChatMessage } from '@/lib/api-client';
import type { Character, Message, PresetMarkerKey, Settings } from '@/types';

const CORE_MARKERS: PresetMarkerKey[] = [
  'charDescription',
  'charPersonality',
  'scenario',
  'dialogueExamples',
  'chatHistory',
  'memoryPackage',
];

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
 */
function loadConversationMessagesReadOnly(
  db: ReturnType<typeof getDb>,
  conversationId: string,
): Message[] {
  const chain = resolveConversationChain(db, conversationId);
  const scope = buildChainMessageScope(chain);
  const ascendingMessageOrder = ascendingMessageOrderSqlForChain(chain);

  const summarySql = `
    SELECT id, seq, metadata
    FROM messages
    WHERE ${scope.sql}
      AND CASE WHEN json_valid(metadata)
               THEN json_extract(metadata, '$.isSummary') = 1
               ELSE 0 END
    ORDER BY seq DESC
    LIMIT 1
  `;
  const lastSummary = db.prepare(summarySql).get(...scope.params) as
    | { id: string; seq: number; metadata: string }
    | undefined;
  const summaryMetadata = lastSummary ? parseMessageMetadata(lastSummary.metadata) : undefined;
  const coveredIds = summaryMetadata?.summaryCoverageVersion === 1 && Array.isArray(summaryMetadata.summarizedIds)
    ? new Set(summaryMetadata.summarizedIds)
    : undefined;

  const historySql = [
    `SELECT * FROM messages WHERE ${scope.sql}`,
    lastSummary && !coveredIds ? 'AND seq >= ?' : '',
    `ORDER BY ${ascendingMessageOrder}`,
  ].filter(Boolean).join(' ');
  const historyParams: Array<string | number> = [...scope.params];
  if (lastSummary && !coveredIds) historyParams.push(lastSummary.seq);

  let history = serializeTypedMessages(
    db.prepare(historySql).all(...historyParams) as Message[],
  );
  if (coveredIds && lastSummary) {
    const summary = history.find(message => message.id === lastSummary.id);
    const uncovered = history.filter(message => !message.metadata.isSummary && !coveredIds.has(message.id));
    history = summary ? [summary, ...uncovered] : uncovered;
  }

  return history.map(message => {
    const resolved = resolveMessageTokenCount(message);
    return resolved.reused ? message : { ...message, token_count: resolved.tokenCount };
  });
}

/**
 * POST /api/prompt-presets/[id]/preview — 只读干跑组装预览，不写库、不调外部模型 API。
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const preset = getPreset(id);
  if (!preset) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = promptPresetPreviewSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const { characterId, conversationId, userName } = parsed.data;
  const generationType = parsed.data.generationType ?? 'normal';

  const db = getDb();
  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(characterId) as Character | undefined;
  if (!character) {
    return NextResponse.json({ error: 'Character not found' }, { status: 404 });
  }

  let contextMessages: Message[] = [];
  if (conversationId) {
    const conversation = db.prepare('SELECT id, character_id FROM conversations WHERE id = ?').get(conversationId) as
      | { id: string; character_id: string }
      | undefined;
    if (!conversation) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }
    if (conversation.character_id !== characterId) {
      return NextResponse.json(
        { error: 'Conversation does not belong to the selected character' },
        { status: 400 },
      );
    }
    contextMessages = loadConversationMessagesReadOnly(db, conversationId);
  }

  const baseSettings = loadSettings();
  const characterMemoryMode = normalizeCharacterMemoryChatInjectionMode(character.memory_chat_injection_mode);
  // 严格禁用一切外部 embedding / reranker 调用，仅本地只读检索。
  const previewSettings: Settings = {
    ...baseSettings,
    memory_engine: {
      ...baseSettings.memory_engine,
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
    try {
      const workingMemoryPackage = await retrieveWorkingMemoryPackage({
        characterId,
        queryText,
        settings: previewSettings,
      });
      memoryText = workingMemoryPackage.text;
    } catch {
      try {
        const relevant = retrieveRelevantMemories(queryText, characterId, previewSettings.memory_max_inject || 30);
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

  const allEntries = listEntries(preset.id);
  const enabledEntries = allEntries.filter(
    entry => entry.enabled
      && (!entry.injection_trigger?.length || entry.injection_trigger.includes(generationType)),
  );
  const timeContext = resolveCurrentTimeContext(
    previewSettings.client_timezone ? { timeZone: previewSettings.client_timezone } : undefined,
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

  return NextResponse.json({
    presetId: preset.id,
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
  });
}

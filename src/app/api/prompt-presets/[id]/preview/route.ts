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
import { loadActiveLorebooksForCharacter } from '@/lib/lorebooks';
import { EMPTY_LOREBOOK_EVALUATION, evaluateLorebooks } from '@/lib/lorebooks-engine';
import type { ChatMessage } from '@/lib/api-client';
import { PRESET_MARKER_KEYS, type Character, type Message, type PresetMarkerKey, type Settings } from '@/types';

const CORE_MARKERS: readonly PresetMarkerKey[] = PRESET_MARKER_KEYS;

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
  db: ReturnType<typeof getDb>,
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

  const { characterId, conversationId, userName, regenerateAssistantId } = parsed.data;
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

  // 重新生成：与 chat-engine.ts 一致，以目标 assistant 回复的 seq 为上界（不含目标本身），截掉其后所有消息。
  // 未显式指定 regenerateAssistantId 时默认取对话中最后一条 assistant 回复作为重新生成目标。
  let regenerateTarget: { seq: number; created_at: string } | undefined;
  if (generationType === 'regenerate') {
    if (!conversationId) {
      return NextResponse.json({ error: 'conversationId is required for regenerate preview' }, { status: 400 });
    }
    const chain = resolveConversationChain(db, conversationId);
    const scope = buildChainMessageScope(chain);
    regenerateTarget = (regenerateAssistantId
      ? db.prepare(`SELECT seq, created_at FROM messages WHERE id = ? AND ${scope.sql} AND role = 'assistant'`)
          .get(regenerateAssistantId, ...scope.params)
      : db.prepare(`SELECT seq, created_at FROM messages WHERE ${scope.sql} AND role = 'assistant' ORDER BY seq DESC LIMIT 1`)
          .get(...scope.params)) as { seq: number; created_at: string } | undefined;
    if (regenerateAssistantId && !regenerateTarget) {
      return NextResponse.json({ error: 'Regenerate target message not found' }, { status: 400 });
    }
    if (regenerateTarget) {
      contextMessages = loadConversationMessagesReadOnly(db, conversationId, regenerateTarget.seq);
    }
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
        // 预览是只读干跑：注入空 markMemoriesUsed，禁止更新记忆的 usage_count / last_used_at
        deps: { markMemoriesUsed: () => {} },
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
    regenerateTarget?.created_at,
  );

  let lorebookResult = EMPTY_LOREBOOK_EVALUATION;
  try {
    const activeLorebooks = loadActiveLorebooksForCharacter(characterId);
    if (activeLorebooks.length > 0) {
      const remainingContextTokens = Math.max(
        0,
        (previewSettings.context_window ?? 128000) - (previewSettings.max_tokens ?? 4096),
      );
      lorebookResult = evaluateLorebooks(activeLorebooks, contextMessages, { remainingContextTokens });
    }
  } catch {
    lorebookResult = EMPTY_LOREBOOK_EVALUATION;
  }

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
      lorebookResult,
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
    worldInfoBefore: Boolean(lorebookResult.beforeChar),
    worldInfoAfter: Boolean(lorebookResult.afterChar),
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

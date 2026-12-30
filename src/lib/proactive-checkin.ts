import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { getDb } from '@/lib/db';
import { createDbTaskQueue } from '@/lib/db-task-queue';
import { loadSettings } from '@/lib/settings';
import { prepareBackgroundTask, type BackgroundTask } from '@/lib/background-llm';
import {
  formatChatTimestamp,
  getLocalDayRangeToUtc,
  isValidClientTimezone,
  isWithinQuietHours,
} from '@/lib/chat-time';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  nextChainSeq,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import { createMessageTokenCount } from '@/lib/message-token-provenance';
import { parseMessageMetadata } from '@/lib/messages';
import { structuredLog } from '@/lib/structured-log';
import { dispatchWebPushNotifications } from '@/lib/web-push';
import type { ChatMessage } from '@/lib/api-client';
import type { Character, Settings } from '@/types';

const DEFAULT_EVALUATOR_INTERVAL_MS = 60_000;
const MAX_RECENT_MESSAGES_FOR_CHECKIN = 16;
const MAX_PROMISE_MEMORIES_FOR_CHECKIN = 8;

const proactiveTaskQueue = createDbTaskQueue({
  table: 'proactive_checkin_tasks',
  timestampMode: 'sqlite_now',
});

export type ProactiveTriggerReason = 'idle' | 'open_thread' | 'idle_and_open_thread';

export interface ProactiveCheckinTaskRow {
  id: number;
  character_id: string;
  conversation_id: string;
  trigger_reason: ProactiveTriggerReason;
  trigger_summary: string;
  dedupe_key: string;
  status: 'pending' | 'processing' | 'done' | 'failed';
  claim_token: string | null;
  lease_expires_at: string | null;
  retry_count: number;
  error_message: string | null;
  result_message_id: string | null;
  created_at: string;
  updated_at: string;
}

interface CharacterProactiveRow {
  id: string;
  name: string;
  avatar_url: string | null;
  basic_info: string;
  personality: string;
  scenario: string;
  system_prompt: string;
  proactive_enabled: number;
  proactive_idle_minutes: number;
  proactive_quiet_start: string;
  proactive_quiet_end: string;
  proactive_daily_cap: number;
  proactive_trigger_idle: number;
  proactive_trigger_open_threads: number;
}

interface LatestConversationInfo {
  id: string;
  title: string;
  lastMessageId: string;
  lastMessageRole: string;
  lastMessageCreatedAt: string;
  lastMessageMetadata: Record<string, unknown>;
}

export interface ProactiveEligibilityResult {
  eligible: boolean;
  reason?: string;
  conversationId?: string;
  triggerReason?: ProactiveTriggerReason;
  triggerSummary?: string;
  elapsedMinutes?: number;
  openThreads?: string[];
}

export interface EvaluateProactiveResult {
  evaluated: number;
  enqueued: number;
  skipped: number;
  taskIds: number[];
}

export interface ProcessProactiveBatchResult {
  claimed: number;
  sent: number;
  skipped: number;
  failed: number;
  messageIds: string[];
}

function parseOpenThreads(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map(item => String(item).trim()).filter(Boolean);
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(item => String(item).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function loadCharacterOpenThreads(db: Database.Database, characterId: string): {
  profile: {
    relationship_state: string;
    recent_story_state: string;
    emotional_baseline: string;
    user_profile_summary: string;
    open_threads: string[];
  } | null;
  promiseMemories: Array<{ memory_kind: string; category: string; content: string }>;
  allThreads: string[];
} {
  const profileRow = db.prepare(`
    SELECT relationship_state, recent_story_state, emotional_baseline, open_threads, user_profile_summary
    FROM character_memory_profiles
    WHERE character_id = ?
  `).get(characterId) as {
    relationship_state: string;
    recent_story_state: string;
    emotional_baseline: string;
    open_threads: string;
    user_profile_summary: string;
  } | undefined;

  const profileThreads = profileRow ? parseOpenThreads(profileRow.open_threads) : [];

  const promiseMemories = db.prepare(`
    SELECT memory_kind, category, content
    FROM memories
    WHERE character_id = ?
      AND status = 'active'
      AND memory_kind IN ('character_promise', 'open_thread')
    ORDER BY pinned DESC, importance DESC, updated_at DESC
    LIMIT ?
  `).all(characterId, MAX_PROMISE_MEMORIES_FOR_CHECKIN) as Array<{
    memory_kind: string;
    category: string;
    content: string;
  }>;

  const allThreads = [
    ...profileThreads,
    ...promiseMemories.map(item => item.content.trim()).filter(Boolean),
  ];

  return {
    profile: profileRow
      ? {
          relationship_state: profileRow.relationship_state || '',
          recent_story_state: profileRow.recent_story_state || '',
          emotional_baseline: profileRow.emotional_baseline || '',
          user_profile_summary: profileRow.user_profile_summary || '',
          open_threads: profileThreads,
        }
      : null,
    promiseMemories,
    allThreads,
  };
}

/** 找到该角色最近活跃且包含至少一条非 system 消息的对话。 */
function findTargetConversation(db: Database.Database, characterId: string): LatestConversationInfo | null {
  const conversations = db.prepare(`
    SELECT id, title
    FROM conversations
    WHERE character_id = ?
    ORDER BY updated_at DESC, created_at DESC, id DESC
    LIMIT 10
  `).all(characterId) as Array<{ id: string; title: string }>;

  let best: LatestConversationInfo | null = null;
  let bestTimeMs = -Infinity;

  for (const conv of conversations) {
    const chain = resolveConversationChain(db, conv.id);
    const scope = buildChainMessageScope(chain);
    const latest = db.prepare(`
      SELECT id, role, created_at, metadata
      FROM messages
      WHERE ${scope.sql} AND role IN ('user', 'assistant')
      ORDER BY created_at DESC, seq DESC
      LIMIT 1
    `).get(...scope.params) as {
      id: string;
      role: string;
      created_at: string;
      metadata: string;
    } | undefined;

    if (!latest) continue;
    const ts = Date.parse(latest.created_at);
    const score = Number.isFinite(ts) ? ts : 0;
    if (score > bestTimeMs) {
      bestTimeMs = score;
      best = {
        id: conv.id,
        title: conv.title,
        lastMessageId: latest.id,
        lastMessageRole: latest.role,
        lastMessageCreatedAt: latest.created_at,
        lastMessageMetadata: parseMessageMetadata(latest.metadata),
      };
    }
  }

  return best;
}

/**
 * 检查对话中是否存在尚未被用户回复的主动消息。
 * 只要最后一条非 system 消息之后（或最后一条用户消息之后）已经发过 proactive=true 的助手消息，
 * 就返回 true，严格遵守「用户未回复前最多 1 条主动消息」的防骚扰护栏。
 */
export function hasUnansweredProactiveMessage(db: Database.Database, conversationId: string): boolean {
  const chain = resolveConversationChain(db, conversationId);
  const scope = buildChainMessageScope(chain);
  const recent = db.prepare(`
    SELECT role, metadata
    FROM messages
    WHERE ${scope.sql} AND role IN ('user', 'assistant')
    ORDER BY seq DESC, created_at DESC
    LIMIT 20
  `).all(...scope.params) as Array<{ role: string; metadata: string }>;

  for (const msg of recent) {
    if (msg.role === 'user') return false;
    if (msg.role === 'assistant') {
      const meta = parseMessageMetadata(msg.metadata);
      if (meta.proactive === true) return true;
    }
  }
  return false;
}

/** 统计角色在本地当日已发送的主动消息数 + 排队/执行中的任务数。 */
export function countProactiveSentAndInflightToday(
  db: Database.Database,
  characterId: string,
  now: Date,
  timeZone?: string,
  excludeTaskId?: number,
): { sentToday: number; inflight: number } {
  const [dayStartUtc, dayEndUtc] = getLocalDayRangeToUtc(now, timeZone);
  const sentRow = db.prepare(`
    SELECT COUNT(*) AS count
    FROM messages m
    INNER JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id = ?
      AND m.role = 'assistant'
      AND json_extract(m.metadata, '$.proactive') = 1
      AND m.created_at >= ?
      AND m.created_at <= ?
  `).get(characterId, dayStartUtc, dayEndUtc) as { count: number };

  const inflightRow = excludeTaskId !== undefined
    ? db.prepare(`
        SELECT COUNT(*) AS count
        FROM proactive_checkin_tasks
        WHERE character_id = ?
          AND status IN ('pending', 'processing')
          AND id != ?
      `).get(characterId, excludeTaskId) as { count: number }
    : db.prepare(`
        SELECT COUNT(*) AS count
        FROM proactive_checkin_tasks
        WHERE character_id = ?
          AND status IN ('pending', 'processing')
      `).get(characterId) as { count: number };

  return {
    sentToday: sentRow.count,
    inflight: inflightRow.count,
  };
}

/** 评估单个角色此刻是否满足主动关心条件。 */
export function evaluateCharacterEligibility(
  db: Database.Database,
  character: CharacterProactiveRow,
  options: { now?: Date; timeZone?: string; conversationId?: string; excludeTaskId?: number } = {},
): ProactiveEligibilityResult {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone && isValidClientTimezone(options.timeZone) ? options.timeZone : undefined;

  if (!character.proactive_enabled) {
    return { eligible: false, reason: 'disabled' };
  }

  const triggerIdle = Boolean(character.proactive_trigger_idle);
  const triggerOpenThreads = Boolean(character.proactive_trigger_open_threads);
  if (!triggerIdle && !triggerOpenThreads) {
    return { eligible: false, reason: 'no_triggers_enabled' };
  }

  if (isWithinQuietHours(now, character.proactive_quiet_start, character.proactive_quiet_end, timeZone)) {
    return { eligible: false, reason: 'quiet_hours' };
  }

  const dailyCap = Math.max(1, Number(character.proactive_daily_cap) || 2);
  const { sentToday, inflight } = countProactiveSentAndInflightToday(
    db,
    character.id,
    now,
    timeZone,
    options.excludeTaskId,
  );
  if (sentToday + inflight >= dailyCap) {
    return { eligible: false, reason: 'daily_cap_reached' };
  }

  let targetConv: LatestConversationInfo | null = null;
  if (options.conversationId) {
    const conv = db.prepare('SELECT id, title FROM conversations WHERE id = ? AND character_id = ?')
      .get(options.conversationId, character.id) as { id: string; title: string } | undefined;
    if (!conv) return { eligible: false, reason: 'conversation_not_found' };
    const chain = resolveConversationChain(db, conv.id);
    const scope = buildChainMessageScope(chain);
    const latest = db.prepare(`
      SELECT id, role, created_at, metadata
      FROM messages
      WHERE ${scope.sql} AND role IN ('user', 'assistant')
      ORDER BY created_at DESC, seq DESC
      LIMIT 1
    `).get(...scope.params) as { id: string; role: string; created_at: string; metadata: string } | undefined;
    if (!latest) return { eligible: false, reason: 'empty_conversation' };
    targetConv = {
      id: conv.id,
      title: conv.title,
      lastMessageId: latest.id,
      lastMessageRole: latest.role,
      lastMessageCreatedAt: latest.created_at,
      lastMessageMetadata: parseMessageMetadata(latest.metadata),
    };
  } else {
    targetConv = findTargetConversation(db, character.id);
  }

  if (!targetConv) {
    return { eligible: false, reason: 'no_active_conversation' };
  }

  if (hasUnansweredProactiveMessage(db, targetConv.id)) {
    return { eligible: false, reason: 'unanswered_proactive_exists', conversationId: targetConv.id };
  }

  const lastMs = Date.parse(targetConv.lastMessageCreatedAt);
  if (!Number.isFinite(lastMs)) {
    return { eligible: false, reason: 'invalid_last_timestamp', conversationId: targetConv.id };
  }

  const idleThresholdMinutes = Math.max(1, Number(character.proactive_idle_minutes) || 240);
  const elapsedMinutes = (now.getTime() - lastMs) / 60_000;
  if (elapsedMinutes < idleThresholdMinutes) {
    return {
      eligible: false,
      reason: 'idle_threshold_not_met',
      conversationId: targetConv.id,
      elapsedMinutes,
    };
  }

  const { allThreads } = loadCharacterOpenThreads(db, character.id);
  const hasThreads = allThreads.length > 0;

  let triggerReason: ProactiveTriggerReason | null = null;
  if (triggerOpenThreads && hasThreads) {
    triggerReason = triggerIdle ? 'idle_and_open_thread' : 'open_thread';
  } else if (triggerIdle) {
    triggerReason = 'idle';
  }

  if (!triggerReason) {
    return {
      eligible: false,
      reason: 'no_open_threads',
      conversationId: targetConv.id,
      elapsedMinutes,
    };
  }

  const triggerSummary = hasThreads
    ? allThreads.slice(0, 3).join('；').slice(0, 300)
    : `空闲 ${Math.floor(elapsedMinutes)} 分钟`;

  return {
    eligible: true,
    conversationId: targetConv.id,
    triggerReason,
    triggerSummary,
    elapsedMinutes,
    openThreads: allThreads.slice(0, 5),
  };
}

/** 扫描所有开启主动关心的角色，把满足条件的入队（按 conversation_id 去重）。 */
export function evaluateProactiveCheckins(
  db: Database.Database = getDb(),
  options: { now?: Date } = {},
): EvaluateProactiveResult {
  const now = options.now ?? new Date();
  const settings = loadSettings(db);
  const timeZone = settings.client_timezone || undefined;

  const characters = db.prepare(`
    SELECT id, name, avatar_url, basic_info, personality, scenario, system_prompt,
           proactive_enabled, proactive_idle_minutes, proactive_quiet_start,
           proactive_quiet_end, proactive_daily_cap, proactive_trigger_idle,
           proactive_trigger_open_threads
    FROM characters
    WHERE proactive_enabled = 1
    ORDER BY sort_order ASC, updated_at DESC
  `).all() as CharacterProactiveRow[];

  let enqueued = 0;
  let skipped = 0;
  const taskIds: number[] = [];

  for (const character of characters) {
    const check = evaluateCharacterEligibility(db, character, { now, timeZone });
    if (!check.eligible || !check.conversationId || !check.triggerReason) {
      skipped += 1;
      continue;
    }

    const result = proactiveTaskQueue.enqueue(db, {
      columns: {
        character_id: character.id,
        conversation_id: check.conversationId,
        trigger_reason: check.triggerReason,
        trigger_summary: check.triggerSummary ?? '',
        dedupe_key: check.conversationId,
      },
      dedupeKey: { column: 'dedupe_key', value: check.conversationId },
    });

    if (result.inserted && result.id !== null) {
      enqueued += 1;
      taskIds.push(result.id);
    } else {
      skipped += 1;
    }
  }

  return {
    evaluated: characters.length,
    enqueued,
    skipped,
    taskIds,
  };
}

function formatElapsedHuman(elapsedMinutes: number): string {
  const totalMinutes = Math.max(1, Math.floor(elapsedMinutes));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (mins > 0 && days === 0) parts.push(`${mins} 分钟`);
  return parts.join(' ') || '一段时间';
}

/** 构造主动关心生成的上下文消息，不插入伪造用户消息。 */
export function buildProactiveCheckinMessages(
  db: Database.Database,
  character: CharacterProactiveRow,
  conversationId: string,
  triggerReason: ProactiveTriggerReason,
  now: Date,
  timeZone?: string,
): ChatMessage[] {
  const chain = resolveConversationChain(db, conversationId);
  const scope = buildChainMessageScope(chain);
  const orderSql = ascendingMessageOrderSqlForChain(chain);

  const recentRows = db.prepare(`
    SELECT role, content, created_at
    FROM (
      SELECT role, content, created_at, seq
      FROM messages
      WHERE ${scope.sql} AND role IN ('user', 'assistant')
      ORDER BY seq DESC, created_at DESC
      LIMIT ?
    )
    ORDER BY ${orderSql}
  `).all(...scope.params, MAX_RECENT_MESSAGES_FOR_CHECKIN) as Array<{
    role: 'user' | 'assistant';
    content: string;
    created_at: string;
  }>;

  const lastMessage = recentRows[recentRows.length - 1];
  const elapsedMinutes = lastMessage
    ? Math.max(1, (now.getTime() - Date.parse(lastMessage.created_at)) / 60_000)
    : character.proactive_idle_minutes;

  const { profile, promiseMemories } = loadCharacterOpenThreads(db, character.id);
  const timeCtx = timeZone && isValidClientTimezone(timeZone) ? { timeZone } : undefined;
  const currentTimeStr = formatChatTimestamp(now.toISOString(), timeCtx);

  const personaParts: string[] = [
    `你正在扮演角色「${character.name}」。`,
  ];
  if (character.basic_info?.trim()) personaParts.push(`【基础设定】\n${character.basic_info.trim()}`);
  if (character.personality?.trim()) personaParts.push(`【性格】\n${character.personality.trim()}`);
  if (character.scenario?.trim()) personaParts.push(`【场景】\n${character.scenario.trim()}`);
  if (character.system_prompt?.trim()) personaParts.push(`【附加指令】\n${character.system_prompt.trim()}`);

  const memoryParts: string[] = [];
  if (profile) {
    if (profile.relationship_state) memoryParts.push(`关系状态：${profile.relationship_state}`);
    if (profile.recent_story_state) memoryParts.push(`近期状态：${profile.recent_story_state}`);
    if (profile.emotional_baseline) memoryParts.push(`情绪基调：${profile.emotional_baseline}`);
    if (profile.user_profile_summary) memoryParts.push(`用户画像：${profile.user_profile_summary}`);
    if (profile.open_threads.length > 0) {
      memoryParts.push(`未完结话题/惦记的事：\n- ${profile.open_threads.join('\n- ')}`);
    }
  }
  if (promiseMemories.length > 0) {
    memoryParts.push(
      `相关约定与记忆：\n- ${promiseMemories.map(m => m.content.trim()).join('\n- ')}`,
    );
  }

  const recentTranscript = recentRows.map(msg => {
    const speaker = msg.role === 'user' ? '用户' : character.name;
    const stamp = formatChatTimestamp(msg.created_at, timeCtx);
    return `[${stamp}] ${speaker}: ${msg.content}`;
  }).join('\n');

  const triggerHint = triggerReason === 'open_thread'
    ? '重点自然地跟进对方之前提到的未完结话题、约定或计划。'
    : triggerReason === 'idle_and_open_thread'
      ? '结合距离上次聊天的经过时间，自然地问候并顺带关心对方之前提到的未完结话题或约定。'
      : '结合距离上次聊天的经过时间，以符合人设的语气发起一句简短自然的问候。';

  const systemContent = [
    personaParts.join('\n\n'),
    memoryParts.length > 0 ? `【长期记忆与上下文】\n${memoryParts.join('\n')}` : '',
    [
      '【主动关心任务说明】',
      `当前本地时间：${currentTimeStr}`,
      `距离上一条对话已过去：${formatElapsedHuman(elapsedMinutes)}`,
      triggerHint,
      '要求：',
      '1. 直接输出角色要发给用户的这一条消息正文，不要输出时间戳前缀，不要替用户说话。',
      '2. 保持简短、自然、克制（1~3 句），像熟悉的朋友发来的一句轻声问候，不施加压力。',
      '3. 严格贴合角色性格与记忆，不要编造未发生过的事件。',
    ].join('\n'),
  ].filter(Boolean).join('\n\n');

  const userContext = recentTranscript
    ? `以下是你们最近的一段对话记录（仅供参考上下文，不要重复其中的内容）：\n${recentTranscript}\n\n现在请你以「${character.name}」的身份，主动发一条简短的问候或跟进消息。`
    : `现在请你以「${character.name}」的身份，主动发一条简短的问候消息。`;

  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: userContext },
  ];
}

function stripLeadingTimestamp(text: string): string {
  return text
    .replace(/^\s*\[\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+[A-Za-z]{3})?\s+\d{1,2}:\d{2}(?::\d{2})?\]\s*/, '')
    .trim();
}

export interface ProcessProactiveOptions {
  db?: Database.Database;
  now?: Date;
  limit?: number;
  leaseSeconds?: number;
  prepareTask?: (input: { db: Database.Database; settings: Settings; characterId: string; task: 'proactive' }) => BackgroundTask | null;
  dispatchPush?: typeof dispatchWebPushNotifications;
}

/**
 * 认领并执行一批主动关心任务。
 * 写库前在事务内校验 claim_token 与未回复护栏，保证崩溃重启或并发实例下零重复消息。
 */
export async function processProactiveCheckinBatch(
  options: ProcessProactiveOptions = {},
): Promise<ProcessProactiveBatchResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const settings = loadSettings(db);
  const timeZone = settings.client_timezone || undefined;
  const prepareTask = options.prepareTask ?? prepareBackgroundTask;
  const dispatchPush = options.dispatchPush ?? dispatchWebPushNotifications;

  const claimedTasks = proactiveTaskQueue.claim<ProactiveCheckinTaskRow>(db, {
    limit: options.limit ?? 3,
    leaseSeconds: options.leaseSeconds,
  });

  if (claimedTasks.length === 0) {
    return { claimed: 0, sent: 0, skipped: 0, failed: 0, messageIds: [] };
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  const messageIds: string[] = [];

  for (const task of claimedTasks) {
    try {
      // 幂等护栏：如果该任务已经落库过消息（极少数崩溃在写入完成前），直接收尾
      if (task.result_message_id) {
        proactiveTaskQueue.complete(db, task);
        skipped += 1;
        continue;
      }

      const existingForTask = db.prepare(`
        SELECT id FROM messages
        WHERE conversation_id = ? AND json_extract(metadata, '$.proactive_task_id') = ?
        LIMIT 1
      `).get(task.conversation_id, task.id) as { id: string } | undefined;
      if (existingForTask) {
        proactiveTaskQueue.complete(db, task, { columns: { result_message_id: existingForTask.id } });
        skipped += 1;
        continue;
      }

      const character = db.prepare(`
        SELECT id, name, avatar_url, basic_info, personality, scenario, system_prompt,
               proactive_enabled, proactive_idle_minutes, proactive_quiet_start,
               proactive_quiet_end, proactive_daily_cap, proactive_trigger_idle,
               proactive_trigger_open_threads
        FROM characters
        WHERE id = ?
      `).get(task.character_id) as CharacterProactiveRow | undefined;

      if (!character) {
        proactiveTaskQueue.complete(db, task, { errorMessage: 'character_not_found' });
        skipped += 1;
        continue;
      }

      // 执行前再次核验全部护栏（免打扰 / 日上限 / 未回复限制 / 开关状态）
      const eligibility = evaluateCharacterEligibility(db, character, {
        now,
        timeZone,
        conversationId: task.conversation_id,
        excludeTaskId: task.id,
      });
      if (!eligibility.eligible) {
        proactiveTaskQueue.complete(db, task, { errorMessage: `skipped:${eligibility.reason ?? 'ineligible'}` });
        skipped += 1;
        continue;
      }

      const llmTask = prepareTask({
        db,
        settings,
        characterId: character.id,
        task: 'proactive',
      });
      if (!llmTask) {
        proactiveTaskQueue.fail(db, task, 'background_llm_not_configured');
        failed += 1;
        continue;
      }

      const promptMessages = buildProactiveCheckinMessages(
        db,
        character,
        task.conversation_id,
        task.trigger_reason,
        now,
        timeZone,
      );

      const rawReply = await llmTask.complete(promptMessages);
      const replyText = stripLeadingTimestamp(rawReply);
      if (!replyText) {
        proactiveTaskQueue.fail(db, task, 'empty_proactive_reply');
        failed += 1;
        continue;
      }

      const messageId = crypto.randomUUID().slice(0, 12);
      const createdAt = now.toISOString();
      const tokenResult = createMessageTokenCount(replyText, 'assistant');
      const metadata = {
        versions: [{ content: replyText, token_count: tokenResult.tokenCount }],
        activeVersion: 0,
        token_count_provenance: tokenResult.provenance,
        proactive: true,
        proactive_trigger: task.trigger_reason,
        proactive_task_id: task.id,
      };

      let committed = false;
      db.transaction(() => {
        // 写前确认租约仍归本 worker 持有，防止超时恢复后双写
        if (!proactiveTaskQueue.confirmClaim(db, task)) {
          return;
        }
        // 事务内再校验一次未回复护栏与任务级幂等
        if (hasUnansweredProactiveMessage(db, task.conversation_id)) {
          proactiveTaskQueue.complete(db, task, { errorMessage: 'skipped:unanswered_proactive_exists' });
          return;
        }
        const seq = nextChainSeq(db, task.conversation_id);
        db.prepare(`
          INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
          VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?)
        `).run(
          messageId,
          task.conversation_id,
          replyText,
          tokenResult.tokenCount,
          createdAt,
          seq,
          JSON.stringify(metadata),
        );
        db.prepare(`
          UPDATE conversations
          SET unread_count = COALESCE(unread_count, 0) + 1,
              updated_at = ?
          WHERE id = ?
        `).run(createdAt, task.conversation_id);
        proactiveTaskQueue.complete(db, task, {
          columns: { result_message_id: messageId },
        });
        committed = true;
      })();

      if (!committed) {
        skipped += 1;
        continue;
      }

      sent += 1;
      messageIds.push(messageId);

      // 异步尽力发送 PWA Web Push（不阻塞队列）
      void dispatchPush(db, {
        title: character.name,
        body: replyText.slice(0, 140),
        icon: character.avatar_url || '/icons/icon-192x192.png',
        tag: `proactive-${task.conversation_id}`,
        data: {
          characterId: character.id,
          conversationId: task.conversation_id,
          messageId,
          url: `/?characterId=${encodeURIComponent(character.id)}&conversationId=${encodeURIComponent(task.conversation_id)}&messageId=${encodeURIComponent(messageId)}`,
        },
      }).catch(err => {
        structuredLog('warn', 'proactive.web_push.dispatch_error', {
          operation: 'dispatch_web_push',
          status: 'failed',
          character_id: character.id,
          conversation_id: task.conversation_id,
        }, err);
      });
    } catch (error) {
      failed += 1;
      const msg = error instanceof Error ? error.message : String(error);
      proactiveTaskQueue.fail(db, task, msg.slice(0, 500));
      structuredLog('error', 'proactive.checkin.task_failed', {
        operation: 'process_proactive_checkin',
        status: 'failed',
        character_id: task.character_id,
        conversation_id: task.conversation_id,
        task_id: String(task.id),
      }, error);
    }
  }

  return { claimed: claimedTasks.length, sent, skipped, failed, messageIds };
}

export function recoverStaleProactiveTasks(db: Database.Database = getDb()): number {
  return proactiveTaskQueue.recoverStale(db);
}

const drainGate = proactiveTaskQueue.createDrainGate(
  () => processProactiveCheckinBatch(),
  {
    maxRounds: 20,
    onError: (error) => {
      structuredLog('error', 'proactive.checkin.drain_failed', {
        operation: 'drain_proactive_queue',
        status: 'failed',
      }, error);
    },
  },
);

export function triggerProactiveQueue(): void {
  drainGate.trigger();
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;

/** 启动周期性主动关心评估器（幂等，重复调用不会创建多个定时器）。 */
export function startProactiveScheduler(intervalMs = DEFAULT_EVALUATOR_INTERVAL_MS): void {
  if (schedulerTimer) return;
  const safeInterval = Math.max(5_000, Math.floor(intervalMs));

  const tick = () => {
    try {
      const db = getDb();
      recoverStaleProactiveTasks(db);
      const evalResult = evaluateProactiveCheckins(db);
      if (evalResult.enqueued > 0 || proactiveTaskQueue.countClaimable(db) > 0) {
        triggerProactiveQueue();
      }
    } catch (error) {
      structuredLog('error', 'proactive.scheduler.tick_failed', {
        operation: 'evaluate_proactive_checkins',
        status: 'failed',
      }, error);
    }
  };

  schedulerTimer = setInterval(tick, safeInterval);
  schedulerTimer.unref();
}

export function stopProactiveSchedulerForTests(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

export function markConversationAsRead(
  db: Database.Database,
  conversationId: string,
  now = new Date(),
): { updated: boolean; lastReadAt: string } {
  const lastReadAt = now.toISOString();
  const result = db.prepare(`
    UPDATE conversations
    SET unread_count = 0,
        last_read_at = ?
    WHERE id = ?
  `).run(lastReadAt, conversationId);
  return { updated: result.changes > 0, lastReadAt };
}

export type ProactiveCharacterConfig = Pick<
  Character,
  | 'proactive_enabled'
  | 'proactive_idle_minutes'
  | 'proactive_quiet_start'
  | 'proactive_quiet_end'
  | 'proactive_daily_cap'
  | 'proactive_trigger_idle'
  | 'proactive_trigger_open_threads'
>;

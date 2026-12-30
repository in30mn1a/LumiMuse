import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import { DEFAULT_SETTINGS, type Character, type Message, type Settings } from '@/types';
import { prepareBackgroundTask, type BackgroundTask } from '@/lib/background-llm';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  nextChainSeq,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import { readMemoryProfile, renderMemoryProfile } from '@/lib/memory-profile';
import { serializeTypedMessages } from '@/lib/messages';
import { createMessageTokenCount, metadataWithTokenCountProvenance } from '@/lib/message-token-provenance';
import { estimateHistoryMessageTokens } from '@/lib/prompt-messages';
import { publicErrorMessage } from '@/lib/public-error';
import { structuredLog } from '@/lib/structured-log';

export type CompactionStatus = 'idle' | 'compacting' | 'done' | 'failed';

export interface CompactionStatusSnapshot {
  status: CompactionStatus;
  mode: 'auto' | 'manual' | null;
  summaryId: string | null;
  summarizedCount: number;
  errorMessage: string | null;
  updatedAt: string | null;
}

const IDLE_STATUS: CompactionStatusSnapshot = Object.freeze({
  status: 'idle',
  mode: null,
  summaryId: null,
  summarizedCount: 0,
  errorMessage: null,
  updatedAt: null,
});

interface ActiveCompactionJob {
  mode: 'auto' | 'manual';
  token: number;
  controller: AbortController;
  promise?: Promise<void>;
}

export interface ManualCompactionHandle {
  token: number;
  controller: AbortController;
}

let nextJobToken = 1;
const activeJobs = new Map<string, ActiveCompactionJob>();
const jobStatuses = new Map<string, CompactionStatusSnapshot>();

function setJobStatus(conversationId: string, snapshot: CompactionStatusSnapshot): void {
  jobStatuses.set(conversationId, snapshot);
}

export function getCompactionStatus(conversationId: string): CompactionStatusSnapshot {
  return jobStatuses.get(conversationId) ?? IDLE_STATUS;
}

export function isCompactionActive(conversationId: string): boolean {
  return activeJobs.has(conversationId);
}

/**
 * 手动总结（POST /api/summarize）进入前调用：
 * - 若该会话存在正在进行的后台自动压缩，立即中止并取代它；
 * - 登记手动任务锁，防止期间再次触发自动压缩。
 */
export function beginManualCompaction(conversationId: string): ManualCompactionHandle {
  const existing = activeJobs.get(conversationId);
  if (existing && existing.mode === 'auto') {
    existing.controller.abort(new Error('Superseded by manual summarization'));
    activeJobs.delete(conversationId);
  }
  const token = nextJobToken++;
  const controller = new AbortController();
  activeJobs.set(conversationId, { mode: 'manual', token, controller });
  setJobStatus(conversationId, {
    status: 'compacting',
    mode: 'manual',
    summaryId: null,
    summarizedCount: 0,
    errorMessage: null,
    updatedAt: new Date().toISOString(),
  });
  return { token, controller };
}

export function endManualCompaction(
  conversationId: string,
  handle: ManualCompactionHandle,
  outcome:
    | { status: 'done'; summaryId: string; summarizedCount: number }
    | { status: 'failed'; errorMessage?: string }
    | { status: 'idle' },
): void {
  const current = activeJobs.get(conversationId);
  if (current?.token === handle.token) {
    activeJobs.delete(conversationId);
  } else {
    return;
  }
  if (outcome.status === 'done') {
    setJobStatus(conversationId, {
      status: 'done',
      mode: 'manual',
      summaryId: outcome.summaryId,
      summarizedCount: outcome.summarizedCount,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    });
  } else if (outcome.status === 'failed') {
    setJobStatus(conversationId, {
      status: 'failed',
      mode: 'manual',
      summaryId: null,
      summarizedCount: 0,
      errorMessage: outcome.errorMessage ?? null,
      updatedAt: new Date().toISOString(),
    });
  } else {
    setJobStatus(conversationId, IDLE_STATUS);
  }
}

/** 构造总结提示词，供手动总结与后台自动滚动压缩共用。 */
export function buildConversationSummaryPrompt(params: {
  character: Character;
  renderedProfile: string;
  previousSummary?: Message;
  messagesToSummarize: Message[];
}): string {
  const { character, renderedProfile, previousSummary, messagesToSummarize } = params;
  const charDetailsList = [
    character.basic_info?.trim() ? `【基本信息】\n${character.basic_info.trim()}` : '',
    character.personality?.trim() ? `【性格特征】\n${character.personality.trim()}` : '',
    character.scenario?.trim() ? `【场景与世界观】\n${character.scenario.trim()}` : '',
    character.other_info?.trim() ? `【其他信息】\n${character.other_info.trim()}` : '',
    renderedProfile.trim() ? `【当前记忆画像】\n${renderedProfile.trim()}` : '',
  ].filter(Boolean);

  const charDetailsText = charDetailsList.length > 0
    ? `### 🎭 角色设定与记忆背景：\n${charDetailsList.join('\n\n')}\n\n`
    : '';

  const convText = messagesToSummarize
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .map(m => `${m.role === 'user' ? '你' : character.name}: ${m.content}`)
    .join('\n\n');

  return `你是一个对话总结助手。请结合以下提供的人设背景和记忆画像，根据对话内容，以角色 ${character.name} 的第一人称口吻，生成一份仅供 ${character.name} 自己阅读的内心备忘日记，格式如下：

## 📖 最近发生的事
（用 2-4 句话以第一人称概括“我”最近和你发生的主要事情，重点记录“我”的内心感受、情感走向和关键交互事件）

## 💡 接下来我可以聊
（给出 2-3 条“我”接下来可以主动发起或提及的对话切入点，要自然并符合“我”的性格与人设）

注意：
- 必须全程使用角色 ${character.name} 的第一人称口吻（自称“我”或符合性格的自称，称呼用户时使用“你”）
- 这是写给 ${character.name} 自己看的备忘录，不能使用第三人称或旁观者叙事视角，也不要写成是给“你”看的内容
- 总结和后续话题建议必须深度契合人设背景和当前记忆画像
- 如有上一份总结，必须将其与新增对话合并，保留既有事实、承诺、关系和未完事项；只有新增对话明确改变的事实才更新
- 不要列举每一条消息，要提炼核心
- 建议要具体，不要太泛泛

${charDetailsText}${previousSummary ? `上一份总结：\n${previousSummary.content}\n\n` : ''}新增对话内容：
${convText}`;
}

/**
 * 事务内快照校验：确认生成总结期间没有出现更新的总结，且被覆盖消息及上一份总结均未被编辑或删除。
 * 与 POST /api/summarize 保持完全一致的冲突检测语义（SUMMARY_CONFLICT）。
 */
export function verifySummarySnapshot(
  db: Database.Database,
  conversationId: string,
  previousSummary: Message | undefined,
  messagesToSummarize: Message[],
): boolean {
  const latestChain = resolveConversationChain(db, conversationId);
  const latestScope = buildChainMessageScope(latestChain);
  const latestMessages = serializeTypedMessages(db.prepare(
    `SELECT * FROM messages WHERE ${latestScope.sql} ORDER BY ${ascendingMessageOrderSqlForChain(latestChain)}`,
  ).all(...latestScope.params) as Message[]);
  const latestSummary = latestMessages.findLast(message => message.metadata.isSummary === true);
  if (latestSummary?.id !== previousSummary?.id) return false;
  const byId = new Map(latestMessages.map(message => [message.id, message]));
  for (const snapshot of [...messagesToSummarize, ...(previousSummary ? [previousSummary] : [])]) {
    const current = byId.get(snapshot.id);
    if (!current || current.content !== snapshot.content || current.role !== snapshot.role
      || current.metadata.isSummary !== snapshot.metadata.isSummary) return false;
  }
  if (previousSummary && (latestSummary?.metadata.summaryCoverageVersion !== previousSummary.metadata.summaryCoverageVersion
    || JSON.stringify(latestSummary?.metadata.summarizedIds) !== JSON.stringify(previousSummary.metadata.summarizedIds))) {
    return false;
  }
  return true;
}

export function resolveAutoCompactThresholdPercent(settings: Settings): number {
  const raw = Number(settings.auto_compact_threshold_percent);
  return Number.isInteger(raw) && raw >= 30 && raw <= 95
    ? raw
    : DEFAULT_SETTINGS.auto_compact_threshold_percent;
}

export function resolveAutoCompactKeepTurns(settings: Settings): number {
  const raw = Number(settings.auto_compact_keep_recent_turns);
  return Number.isInteger(raw) && raw >= 1 && raw <= 50
    ? raw
    : DEFAULT_SETTINGS.auto_compact_keep_recent_turns;
}

export function shouldTriggerAutoCompaction(params: {
  settings: Settings;
  promptBaseTokens: number;
  uncoveredTokens: number;
}): boolean {
  const { settings, promptBaseTokens, uncoveredTokens } = params;
  if (settings.auto_compact_enabled === false) return false;
  const availableBudget = Math.max(0, settings.context_window - settings.max_tokens);
  const remainingHistoryBudget = Math.max(0, availableBudget - promptBaseTokens);
  if (remainingHistoryBudget <= 0) return false;
  const thresholdPercent = resolveAutoCompactThresholdPercent(settings);
  const thresholdTokens = Math.floor(remainingHistoryBudget * (thresholdPercent / 100));
  return thresholdTokens > 0 && uncoveredTokens >= thresholdTokens;
}

/**
 * 将未覆盖的对话消息切分为「待压缩的较早部分」与「保留原文的最近尾部」。
 * 按 user 消息倒数 keepRecentTurns 轮；同时限制尾部最大条数避免连续同角色消息卡死压缩。
 */
export function selectRollingCompactionSplit(
  uncovered: Message[],
  keepRecentTurns: number,
): { olderToCompact: Message[]; recentTail: Message[] } {
  const keepTurns = Math.max(1, Math.min(50, Math.floor(keepRecentTurns || DEFAULT_SETTINGS.auto_compact_keep_recent_turns)));
  const maxTailMessages = keepTurns * 2 + 2;

  let userTurns = 0;
  let splitIndex = 0;
  for (let i = uncovered.length - 1; i >= 0; i -= 1) {
    if (uncovered[i].role === 'user') {
      userTurns += 1;
      if (userTurns === keepTurns) {
        splitIndex = i;
        break;
      }
    }
    if (uncovered.length - i >= maxTailMessages) {
      splitIndex = i;
      break;
    }
  }

  return {
    olderToCompact: uncovered.slice(0, splitIndex),
    recentTail: uncovered.slice(splitIndex),
  };
}

export interface AutoCompactionDeps {
  prepareTask?: (input: { db: Database.Database; settings: Settings; characterRow: Character; task: 'summary' }) => BackgroundTask | null;
}

/**
 * 回复落库并通知前端后，在 microtask 中评估未覆盖历史 token 是否越过阈值。
 * - 不阻塞流式回复或 onDone；
 * - 同一对话最多只允许一个压缩任务在途；
 * - 后台模型未配置、设置关闭或出错时静默跳过，不影响正常聊天。
 */
export function scheduleAutoCompaction(
  db: Database.Database,
  conversationId: string,
  settings: Settings,
  promptBaseTokens: number,
  onCompacting?: () => void,
  deps?: AutoCompactionDeps,
): void {
  if (settings.auto_compact_enabled === false) return;

  queueMicrotask(() => {
    try {
      if (activeJobs.has(conversationId)) return;

      const conversation = db.prepare('SELECT character_id, title FROM conversations WHERE id = ?')
        .get(conversationId) as { character_id: string; title: string } | undefined;
      if (!conversation) return;

      const character = db.prepare('SELECT * FROM characters WHERE id = ?')
        .get(conversation.character_id) as Character | undefined;
      if (!character) return;

      const chain = resolveConversationChain(db, conversationId);
      const scope = buildChainMessageScope(chain);
      const allMessages = serializeTypedMessages(
        db.prepare(
          `SELECT * FROM messages WHERE ${scope.sql} ORDER BY ${ascendingMessageOrderSqlForChain(chain)}`,
        ).all(...scope.params) as Message[],
      );

      const lastSummaryIdx = allMessages.findLastIndex(m => m.metadata.isSummary === true);
      const previousSummary = lastSummaryIdx >= 0 ? allMessages[lastSummaryIdx] : undefined;
      const coveredIds = new Set<string>(previousSummary?.metadata.summaryCoverageVersion === 1
        && Array.isArray(previousSummary.metadata.summarizedIds)
        ? previousSummary.metadata.summarizedIds.filter((id): id is string => typeof id === 'string')
        : allMessages.slice(0, Math.max(0, lastSummaryIdx)).map(message => message.id));
      if (previousSummary) coveredIds.add(previousSummary.id);

      const uncovered = allMessages.filter(message =>
        !coveredIds.has(message.id) && (message.role === 'user' || message.role === 'assistant'));
      const uncoveredTokens = uncovered.reduce(
        (sum, message) => sum + estimateHistoryMessageTokens(message, settings),
        0,
      );

      if (!shouldTriggerAutoCompaction({ settings, promptBaseTokens, uncoveredTokens })) {
        return;
      }

      const keepTurns = resolveAutoCompactKeepTurns(settings);
      const { olderToCompact } = selectRollingCompactionSplit(uncovered, keepTurns);
      if (olderToCompact.length < 2) return;

      const task = (deps?.prepareTask ?? prepareBackgroundTask)({
        db,
        settings,
        characterRow: character,
        task: 'summary',
      });
      if (!task) return;

      const token = nextJobToken++;
      const controller = new AbortController();
      const job: ActiveCompactionJob = { mode: 'auto', token, controller };
      activeJobs.set(conversationId, job);
      setJobStatus(conversationId, {
        status: 'compacting',
        mode: 'auto',
        summaryId: null,
        summarizedCount: 0,
        errorMessage: null,
        updatedAt: new Date().toISOString(),
      });

      try {
        onCompacting?.();
      } catch {
        // SSE 已关闭等情况不影响后台压缩
      }

      const runPromise = (async () => {
        try {
          const profile = readMemoryProfile(conversation.character_id, db);
          const renderedProfile = profile ? renderMemoryProfile(profile) : '';
          const summaryPrompt = buildConversationSummaryPrompt({
            character,
            renderedProfile,
            previousSummary,
            messagesToSummarize: olderToCompact,
          });

          const summaryContent = await task.complete(
            [{ role: 'user', content: summaryPrompt }],
            controller.signal,
          );

          if (controller.signal.aborted || activeJobs.get(conversationId)?.token !== token) {
            return;
          }

          if (!summaryContent.trim()) {
            throw new Error('总结内容为空，模型未返回有效内容');
          }

          const summaryId = crypto.randomUUID().slice(0, 12);
          const now = new Date().toISOString();
          const tokenResult = createMessageTokenCount(summaryContent, 'system');
          const tokenCount = tokenResult.tokenCount;
          const summarizedIds = [...new Set([...coveredIds, ...olderToCompact.map(m => m.id)])];
          const meta = metadataWithTokenCountProvenance(
            { summarizedIds, isSummary: true, summaryCoverageVersion: 1, autoCompacted: true },
            tokenResult.provenance,
          );

          const saved = db.transaction(() => {
            if (controller.signal.aborted || activeJobs.get(conversationId)?.token !== token) {
              return false;
            }
            if (!verifySummarySnapshot(db, conversationId, previousSummary, olderToCompact)) {
              return false;
            }
            const nextSeq = nextChainSeq(db, conversationId);
            db.prepare(`
              INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
              VALUES (?, ?, 'system', ?, ?, ?, ?, ?)
            `).run(summaryId, conversationId, summaryContent, tokenCount, now, nextSeq, JSON.stringify(meta));
            db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
            return true;
          })();

          if (activeJobs.get(conversationId)?.token !== token) return;

          if (!saved) {
            structuredLog('info', 'compaction.auto_conflict', {
              conversationId,
              characterId: conversation.character_id,
              candidateCount: olderToCompact.length,
            });
            setJobStatus(conversationId, IDLE_STATUS);
            return;
          }

          structuredLog('info', 'compaction.auto_done', {
            conversationId,
            characterId: conversation.character_id,
            summaryId,
            summarizedCount: olderToCompact.length,
          });
          setJobStatus(conversationId, {
            status: 'done',
            mode: 'auto',
            summaryId,
            summarizedCount: olderToCompact.length,
            errorMessage: null,
            updatedAt: now,
          });
        } catch (error) {
          if (controller.signal.aborted || activeJobs.get(conversationId)?.token !== token) {
            return;
          }
          const reason = publicErrorMessage(error, '自动压缩失败');
          structuredLog('warn', 'compaction.auto_failed', {
            conversationId,
            characterId: conversation.character_id,
            reason,
          }, error);
          setJobStatus(conversationId, {
            status: 'failed',
            mode: 'auto',
            summaryId: null,
            summarizedCount: 0,
            errorMessage: reason,
            updatedAt: new Date().toISOString(),
          });
        } finally {
          if (activeJobs.get(conversationId)?.token === token) {
            activeJobs.delete(conversationId);
          }
        }
      })();

      job.promise = runPromise;
    } catch (error) {
      structuredLog('warn', 'compaction.auto_schedule_failed', {
        conversationId,
        reason: publicErrorMessage(error, 'unknown'),
      }, error);
    }
  });
}

/** 测试辅助：等待某对话当前在途的后台自动压缩完成。 */
export async function waitForCompactionForTests(conversationId: string): Promise<void> {
  // 先让 queueMicrotask 里的调度执行
  await Promise.resolve();
  await Promise.resolve();
  const job = activeJobs.get(conversationId);
  if (job?.promise) {
    await job.promise;
  }
}

/** 测试辅助：清空内存中的压缩任务与状态表。 */
export function __resetCompactionStateForTests(): void {
  for (const job of activeJobs.values()) {
    job.controller.abort();
  }
  activeJobs.clear();
  jobStatuses.clear();
}

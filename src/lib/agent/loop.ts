import { randomUUID } from 'node:crypto';
import type { ChatToolCall, CompletionRequestResult } from '@/lib/api-client';
import { publicErrorMessage } from '@/lib/public-error';
import { loadSettings } from '@/lib/settings';
import { structuredLog } from '@/lib/structured-log';
import { classifyLlmError } from '@/lib/upstream-error';
import type { MessageAttachment } from '@/types';
import { createAgentTurnContext, type AgentContextEvents, type AgentSessionInput } from './context';
import type { AgentEventPayload, StoredToolCall } from './messages';
import { appendAgentMessage, appendAgentUserMessage, getAgentSession, touchAgentSession } from './store';
import { parseToolArguments } from './tools/registry';
import type { AgentTool, AgentToolContext, AgentToolResult } from './tools/types';

export const AGENT_MAX_ROUNDS = 25;
/** 相同工具和参数连续调用到第几次时附加提醒。 */
const REPEAT_REMINDER_AT = 3;

export interface AgentTurnEvents extends AgentContextEvents {
  onText?(delta: string): void;
  onToolStart?(call: { id: string; name: string; arguments: string }): void;
  onToolEnd?(call: { id: string; name: string; result: AgentToolResult }): void;
}

export type AgentTurnStatus = 'done' | 'aborted' | 'round_limit' | 'terminated' | 'error';

export interface AgentTurnResult {
  status: AgentTurnStatus;
  rounds: number;
  error?: string;
}

export interface RunAgentTurnInput extends AgentSessionInput {
  userContent: string;
  userAttachments?: readonly MessageAttachment[];
  events?: AgentTurnEvents;
  maxRounds?: number;
}

export const EMPTY_REPLY_NOTE = '模型没有返回内容。如果用的是推理模型，可能是思考用完了输出长度。';
export const IMAGES_REJECTED_NOTE = '上游拒绝了带图片的请求，这一轮改为不带图片继续。要让 Agent 看图，请换一个支持图片的模型。';

/** 上游不接受这个请求本身。鉴权、限流、超时、网络、上游故障和拒答与图片无关，不算。 */
function isRequestRejected(error: unknown): boolean {
  const { category } = classifyLlmError(error);
  return category === 'upstream_client' || category === 'unknown';
}

function stableCallKey(tool: AgentTool | undefined, call: ChatToolCall): string {
  if (tool) {
    const parsed = parseToolArguments(tool, call.arguments);
    if (parsed.ok) return `${call.name}\u0000${JSON.stringify(parsed.args)}`;
  }
  return `${call.name}\u0000${call.arguments.trim()}`;
}

function serializeResult(result: AgentToolResult, repeatCount: number, name: string): string {
  const text = JSON.stringify(result);
  if (repeatCount < REPEAT_REMINDER_AT) return text;
  return `${text}\n\n[提醒] 你已经连续 ${repeatCount} 次用相同参数调用 ${name}，结果不会变化。请换个思路，或者根据已有结果回答。`;
}

function toolErrorResult(error: unknown): AgentToolResult {
  return { ok: false, error: publicErrorMessage(error, '工具执行失败') };
}

/**
 * 运行一轮 Agent 对话：先保存主人的消息，再循环「调用模型 → 执行工具」直到模型不再调用工具。
 *
 * 每个回合分两步，保证数据库里要么有完整的 assistant 和全部配对的工具结果，要么这一回合不存在：
 * 1. 只读工具串行执行，结果只放内存；中止时整回合丢弃，重读没有副作用。
 * 2. 写入工具和本回合的全部消息在同一个事务里提交；写入工具是同步函数，由类型保证。
 */
export async function runAgentTurn(input: RunAgentTurnInput): Promise<AgentTurnResult> {
  const { db, sessionId, signal, events = {} } = input;
  const now = input.now ?? (() => new Date().toISOString());
  const maxRounds = input.maxRounds ?? AGENT_MAX_ROUNDS;
  const settings = input.settings ?? loadSettings();
  const session = getAgentSession(db, sessionId);
  if (!session) return { status: 'error', rounds: 0, error: '会话不存在' };

  const userMessageId = appendAgentUserMessage(db, sessionId, input.userContent, now(), input.userAttachments);
  const context = createAgentTurnContext({ ...input, settings, now }, session, userMessageId);
  const toolsByName = new Map(input.tools.map(tool => [tool.name, tool]));
  const toolContext: AgentToolContext = { db, settings, sessionId, signal };

  let lastCallKey = '';
  let repeatCount = 0;

  const writeEvent = (payload: AgentEventPayload) => {
    try {
      appendAgentMessage(db, sessionId, { role: 'event', content: JSON.stringify(payload) }, now());
      touchAgentSession(db, sessionId, now());
    } catch {
      // 记录失败不能掩盖本轮真正的结果
    }
  };
  const saveInterruptedText = (text: string) => {
    db.transaction(() => {
      if (text) appendAgentMessage(db, sessionId, { role: 'assistant', content: text }, now());
      appendAgentMessage(db, sessionId, { role: 'event', content: JSON.stringify({ kind: 'interrupted' }) }, now());
      touchAgentSession(db, sessionId, now());
    })();
  };
  const fail = (error: unknown, rounds: number, partialText = ''): AgentTurnResult => {
    structuredLog('error', 'agent.turn_failed', context.logFields(error), error);
    if (partialText.trim()) {
      try {
        db.transaction(() => {
          appendAgentMessage(db, sessionId, { role: 'assistant', content: partialText }, now());
          touchAgentSession(db, sessionId, now());
        })();
      } catch {
        // 半截正文保存失败不掩盖原始错误
      }
    }
    const message = publicErrorMessage(error, 'Agent 运行失败');
    writeEvent({ kind: 'error', message });
    return { status: 'error', rounds, error: message };
  };

  for (let round = 1; round <= maxRounds; round += 1) {
    const request = await context.prepareRequest();
    if (!request) {
      saveInterruptedText('');
      return { status: 'aborted', rounds: round };
    }

    let streamedText = '';
    let result: CompletionRequestResult;
    try {
      result = await request.send(delta => {
        streamedText += delta;
        events.onText?.(delta);
      });
    } catch (error) {
      if (signal?.aborted) {
        saveInterruptedText(streamedText);
        return { status: 'aborted', rounds: round };
      }
      // 图片留在历史里，不支持图片的模型会让之后每一轮都失败：改为不带图片重做这一回合
      if (request.hasImages && !streamedText && isRequestRejected(error)) {
        structuredLog('warn', 'agent.images_rejected', context.logFields(error), error);
        events.onNote?.(IMAGES_REJECTED_NOTE);
        context.omitImages();
        round -= 1;
        continue;
      }
      return fail(error, round, streamedText);
    }

    if (signal?.aborted) {
      saveInterruptedText(result.text);
      return { status: 'aborted', rounds: round };
    }

    if (result.completed === false || result.finishReason === 'length') {
      structuredLog('warn', 'agent.turn_incomplete', {
        ...context.logFields(), status: result.finishReason === 'length' ? 'length' : 'incomplete',
      });
      saveInterruptedText(result.text);
      return { status: 'aborted', rounds: round };
    }

    const calls = result.toolCalls;
    if (calls.length === 0) {
      if (!result.text.trim()) return fail(new Error(EMPTY_REPLY_NOTE), round);
      db.transaction(() => {
        if (result.text) {
          appendAgentMessage(db, sessionId, {
            role: 'assistant',
            content: result.text,
            assistant_fields_json: result.assistantFields ? JSON.stringify(result.assistantFields) : null,
          }, now());
        }
        touchAgentSession(db, sessionId, now());
      })();
      return { status: 'done', rounds: round };
    }

    const seenIds = new Set<string>();
    const storedCalls: StoredToolCall[] = calls.map(call => {
      let id = call.id;
      if (!id || seenIds.has(id)) id = `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      seenIds.add(id);
      return {
        id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments || '{}' },
        ...(call.extra_content === undefined ? {} : { extra_content: call.extra_content }),
      };
    });
    const repeatCounts = calls.map(call => {
      const key = stableCallKey(toolsByName.get(call.name), call);
      repeatCount = key === lastCallKey ? repeatCount + 1 : 1;
      lastCallKey = key;
      return repeatCount;
    });

    // 第一步：只读工具，结果只放内存
    const results: (AgentToolResult | undefined)[] = new Array(calls.length);
    for (let i = 0; i < calls.length; i += 1) {
      const tool = toolsByName.get(calls[i].name);
      if (tool?.kind === 'write') continue;
      events.onToolStart?.({ id: storedCalls[i].id, name: calls[i].name, arguments: calls[i].arguments });
      if (!tool) {
        results[i] = { ok: false, error: `未知工具：${calls[i].name}` };
        continue;
      }
      const parsed = parseToolArguments(tool, calls[i].arguments);
      if (!parsed.ok) {
        results[i] = { ok: false, error: parsed.error };
        continue;
      }
      try {
        results[i] = await tool.execute(parsed.args, toolContext);
      } catch (error) {
        results[i] = toolErrorResult(error);
      }
      if (signal?.aborted) break;
    }
    if (signal?.aborted) {
      saveInterruptedText(result.text);
      return { status: 'aborted', rounds: round };
    }

    // 第二步：写入工具与本回合消息一起提交
    let terminate = false;
    try {
      db.transaction(() => {
        for (let i = 0; i < calls.length; i += 1) {
          const tool = toolsByName.get(calls[i].name);
          if (tool?.kind !== 'write') continue;
          events.onToolStart?.({ id: storedCalls[i].id, name: calls[i].name, arguments: calls[i].arguments });
          const parsed = parseToolArguments(tool, calls[i].arguments);
          if (!parsed.ok) {
            results[i] = { ok: false, error: parsed.error };
            continue;
          }
          try {
            // 嵌套事务即 SAVEPOINT：工具中途抛错时只撤销它自己的写入
            const outcome = db.transaction(() => tool.execute(parsed.args, toolContext))();
            results[i] = outcome.result;
            if (outcome.terminate) terminate = true;
          } catch (error) {
            results[i] = toolErrorResult(error);
          }
        }
        const createdAt = now();
        appendAgentMessage(db, sessionId, {
          role: 'assistant',
          content: result.text,
          tool_calls_json: JSON.stringify(storedCalls),
          assistant_fields_json: result.assistantFields ? JSON.stringify(result.assistantFields) : null,
        }, createdAt);
        for (let i = 0; i < calls.length; i += 1) {
          appendAgentMessage(db, sessionId, {
            role: 'tool',
            content: serializeResult(results[i] ?? { ok: false, error: '工具没有返回结果' }, repeatCounts[i], calls[i].name),
            tool_call_id: storedCalls[i].id,
            tool_name: calls[i].name,
          }, createdAt);
        }
        touchAgentSession(db, sessionId, createdAt);
      })();
    } catch (error) {
      return fail(error, round);
    }

    for (let i = 0; i < calls.length; i += 1) {
      events.onToolEnd?.({ id: storedCalls[i].id, name: calls[i].name, result: results[i] ?? { ok: false, error: '工具没有返回结果' } });
    }
    if (terminate) return { status: 'terminated', rounds: round };
  }

  writeEvent({ kind: 'round_limit', rounds: maxRounds });
  return { status: 'round_limit', rounds: maxRounds };
}

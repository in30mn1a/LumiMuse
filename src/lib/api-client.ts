import { Settings } from '@/types';
import { safeFetch } from './ssrf-guard';
import {
  MAX_ERROR_RESPONSE_BYTES,
  MAX_LARGE_JSON_RESPONSE_BYTES,
  readBoundedJson,
  readBoundedText,
} from './bounded-response';
import { UpstreamApiError, withLlmRequestModel } from './upstream-error';
import { parseSseStream } from './sse-parser';

// 推理模型（带 reasoning_content）会先消耗大量 token 思考。后台任务（记忆提取、画像 patch）
// 需要模型在思考之后仍能输出完整 JSON，若沿用聊天的小 max_tokens 会在思考阶段耗尽额度、
// 正式内容为空而失败。后台调用方应至少使用该值作为 max_tokens 下限。
export const REASONING_SAFE_MAX_TOKENS = 16384;

/**
 * 清理上游响应中可能回显的敏感字段（Authorization 头、API key 片段等），
 * 防止错误消息被透传到客户端日志/前端时泄漏凭据。最终长度限制 200。
 *
 * knownSecret：本次请求实际使用的 key。上游可能不带 Authorization/api_key 标记地原样回显它，
 * 模式匹配认不出来，所以先做精确替换（过短的值不替换，避免把正常诊断文本打碎）。
 */
export function sanitizeUpstreamError(text: string, knownSecret?: string): string {
  let sanitized = text;
  if (knownSecret && knownSecret.length >= 8) {
    sanitized = sanitized.split(knownSecret).join('[REDACTED]');
  }
  // Authorization: Bearer xxx（含 Bearer 后整段 token）
  sanitized = sanitized.replace(/Authorization\s*[:=]\s*Bearer\s+[\w.\-+/=]+/gi, 'Authorization: Bearer [REDACTED]');
  // Authorization: 其他认证方案（Basic/Digest/纯 token 等）
  sanitized = sanitized.replace(/Authorization\s*[:=]\s*[^\s,;"'}\]]+/gi, 'Authorization: [REDACTED]');
  // 独立出现的 Bearer xxx
  sanitized = sanitized.replace(/Bearer\s+[\w.\-+/=]+/g, 'Bearer [REDACTED]');
  // api_key=xxx / api-key=xxx / apikey=xxx（query string 或 JSON 风格）
  sanitized = sanitized.replace(/(api[_-]?key)\s*[:=]\s*["']?[\w.\-+/=]+["']?/gi, '$1=[REDACTED]');
  // OpenAI 风格的 sk-xxxxx
  sanitized = sanitized.replace(/sk-[\w-]{8,}/g, 'sk-[REDACTED]');
  return sanitized.slice(0, 200);
}

/** HTTP 200 流仍可能携带上游错误；聊天与总结共享相同脱敏边界。 */
export function upstreamStreamError(raw: unknown, knownSecret?: string): Error | undefined {
  if (!raw || typeof raw !== 'object' || !('error' in raw) || raw.error == null) return undefined;
  const error = raw.error;
  const detail = typeof error === 'object' && error && 'message' in error
    ? String(error.message)
    : typeof error === 'string' ? error : JSON.stringify(error);
  return new Error(`API error: ${sanitizeUpstreamError(detail, knownSecret)}`);
}

export type ChatMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }
    >;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: ChatMessageContent;
}

/**
 * LLM 上游返回的 token 用量统计。
 *
 * OpenAI 兼容协议下，非流式响应直接在 body.usage 返回；
 * 流式响应需要请求体带 `stream_options: { include_usage: true }`，
 * 上游会在最后一个 chunk（choices 为空数组）里附带 usage。
 *
 * 不同上游可能额外返回 prompt_cache_hit_tokens 等字段；
 * 这里保留 OpenRouter 诊断所需的 generation_id 和 cached_tokens，其他字段继续忽略。
 */
export interface LlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  generation_id?: string;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

export interface StreamCallbacks {
  onChunk: (text: string) => void;
  onDone: (fullText: string) => Promise<void> | void;
  /** 保存错误发生前的可见正文，不触发成功完成。 */
  onPartial?: (fullText: string) => Promise<void> | void;
  onError: (error: Error) => void;
  /**
   * 上游返回 usage 时触发（流式仅在最后一个 chunk 携带）。
   * 上游未返回 usage 时不会调用，调用方应保留原有估算逻辑作为 fallback。
   */
  onUsage?: (usage: LlmUsage) => void;
  signal?: AbortSignal;
}

/**
 * 从 SSE chunk 的 raw JSON 中提取 usage 字段（若存在）。
 * OpenAI 协议规定 usage 出现在最后一个 chunk，choices 为空数组。
 */
function extractUsageFromChunk(raw: unknown): LlmUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const response = raw as {
    id?: unknown;
    usage?: {
      prompt_tokens?: unknown;
      completion_tokens?: unknown;
      total_tokens?: unknown;
      prompt_tokens_details?: { cached_tokens?: unknown };
    };
  };
  const usage = response.usage;
  if (!usage) return undefined;
  const promptTokens = Number(usage.prompt_tokens);
  const completionTokens = Number(usage.completion_tokens);
  const totalTokens = Number(usage.total_tokens);
  if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) return undefined;
  const result: LlmUsage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: Number.isFinite(totalTokens) ? totalTokens : promptTokens + completionTokens,
  };
  if (typeof response.id === 'string' && response.id.trim()) {
    result.generation_id = response.id;
  }
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens;
  if (typeof cachedTokens === 'number' && Number.isFinite(cachedTokens) && cachedTokens >= 0) {
    result.prompt_tokens_details = { cached_tokens: cachedTokens };
  }
  return result;
}

function extractGenerationId(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const id = (raw as { id?: unknown }).id;
  return typeof id === 'string' && id.trim() ? id : undefined;
}

/**
 * 把用户在设置里配置的可选采样参数（top_p / frequency_penalty / presence_penalty / top_k /
 * repetition_penalty / seed）追加到请求体。
 *
 * 约定：值为 null 表示「未设置」，对应的字段不会出现在请求体里——这样兼容那些
 * 不支持其中部分参数的上游（不支持的字段若强行发送可能被某些网关直接拒绝）。
 * 非空数值才会被写入。
 */
function appendOptionalSamplingParams(body: Record<string, unknown>, settings: Settings): void {
  // 用 != null 同时兼容 null 和 undefined（旧测试数据可能不带这些字段）
  if (settings.top_p != null) body.top_p = settings.top_p;
  if (settings.frequency_penalty != null) body.frequency_penalty = settings.frequency_penalty;
  if (settings.presence_penalty != null) body.presence_penalty = settings.presence_penalty;
  if (settings.top_k != null) body.top_k = settings.top_k;
  if (settings.repetition_penalty != null) body.repetition_penalty = settings.repetition_penalty;
  if (settings.seed != null) body.seed = settings.seed;
}

type RequestPurpose = 'chat' | 'task';

/**
 * 普通对话和预设共用采样设置。其他任务即使回退到同一模型，也使用上游默认采样。
 * 思考强度由调用方单独配置，与采样无关。
 */
export function buildChatRequestBody(settings: Settings, stream: boolean, purpose: RequestPurpose = 'chat'): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: settings.model,
    messages: [],
    max_tokens: settings.max_tokens,
    ...(purpose === 'chat' ? { temperature: settings.temperature } : {}),
    stream,
  };
  if (stream) {
    // OpenAI 协议：流式默认不返回 usage，需显式开启。
    // 兼容上游会忽略未知字段，不支持的也不会报错；支持的上游会在最后一个 chunk 附带 usage。
    body.stream_options = { include_usage: true };
  }
  if (purpose === 'chat') appendOptionalSamplingParams(body, settings);
  if (settings.reasoning_effort && settings.reasoning_effort !== 'default') {
    body.reasoning_effort = settings.reasoning_effort;
  }
  return body;
}

/** 出站失败带回实际请求模型；预设可以改写 body.model，不能用 settings.model 代替。 */
async function fetchCompletionResponse(settings: Settings, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  try {
    return await safeFetch(`${settings.api_base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.api_key}`,
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    throw withLlmRequestModel(error, body.model);
  }
}

export async function chatCompletionStream(
  settings: Settings,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
): Promise<void> {
  const body = buildChatRequestBody(settings, true);
  body.messages = messages;

  const response = await fetchCompletionResponse(settings, body, callbacks.signal);

  if (!response.ok) {
    const text = await readBoundedText(response, MAX_ERROR_RESPONSE_BYTES, {
      signal: callbacks.signal,
      label: 'LLM 错误响应',
    }).catch((error: unknown) => { throw withLlmRequestModel(error, body.model); });
    callbacks.onError(withLlmRequestModel(new UpstreamApiError(response.status, `API error ${response.status}: ${sanitizeUpstreamError(text, settings.api_key)}`), body.model));
    return;
  }

  if (!response.body) {
    callbacks.onError(withLlmRequestModel(new Error('API 未返回响应体（可能是网络或代理问题）'), body.model));
    return;
  }

  const reader = response.body.getReader();
  let fullText = '';
  // 捕获最后一个 chunk 的 usage；流正常结束时通过 onUsage 回调上报。
  // abort 场景下 usage 通常尚未到达，不上报（调用方 fallback 到估算值）。
  let capturedUsage: LlmUsage | undefined;
  let capturedGenerationId: string | undefined;

  try {
    await parseSseStream(reader, ({ text, raw }) => {
      const upstreamError = upstreamStreamError(raw, settings.api_key);
      if (upstreamError) throw upstreamError;
      if (text) {
        fullText += text;
        callbacks.onChunk(text);
      }
      const generationId = extractGenerationId(raw);
      if (generationId) capturedGenerationId = generationId;
      // usage 只在最后一个 chunk 出现，每次都尝试提取，后到的覆盖先到的
      const usage = extractUsageFromChunk(raw);
      if (usage) {
        capturedUsage = {
          ...usage,
          ...(usage.generation_id || capturedGenerationId || capturedUsage?.generation_id
            ? { generation_id: usage.generation_id ?? capturedGenerationId ?? capturedUsage?.generation_id }
            : {}),
          ...(usage.prompt_tokens_details || capturedUsage?.prompt_tokens_details
            ? { prompt_tokens_details: usage.prompt_tokens_details ?? capturedUsage?.prompt_tokens_details }
            : {}),
        };
      }
    }, { signal: callbacks.signal });
  } catch (err) {
    // reader.read() 被 abort 时抛出 AbortError；若已有部分内容，先保存，避免用户可见回复丢失
    if (err instanceof Error && (err.name === 'AbortError' || callbacks.signal?.aborted)) {
      try { await reader.cancel(); } catch { /* ignore */ }
      if (fullText) {
        await callbacks.onDone(fullText);
      }
      return;
    }
    // 非 abort 错误：若已累积部分内容，先保存再向上抛出，避免用户已看到的回复丢失
    if (fullText) {
      try {
        await callbacks.onPartial?.(fullText);
      } catch {
        // 保存失败不应掩盖原始错误
      }
    }
    try { await reader.cancel(); } catch { /* 释放失败流 */ }
    callbacks.onError(withLlmRequestModel(err instanceof Error ? err : new Error(String(err)), body.model));
    return;
  }

  // parseSseStream 在 abort 时静默返回；已有部分内容时仍保存，空内容则不写入空回复
  if (callbacks.signal?.aborted && !fullText) return;
  if (!fullText.trim()) {
    callbacks.onError(withLlmRequestModel(new Error('API 未返回有效正文（可能仅返回了推理内容）'), body.model));
    return;
  }

  // 正常结束：先上报 usage（若有），再触发 onDone
  if (capturedUsage && callbacks.onUsage) {
    try {
      callbacks.onUsage(capturedUsage);
    } catch {
      // usage 上报失败不应影响主流程
    }
  }
  await callbacks.onDone(fullText);
}

/**
 * 一次函数调用请求。`arguments` 是上游给的 JSON 字符串（流式时会分片到达）。
 */
export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
  /** 上游的不透明字段（如 Gemini 的 thought_signature），工具回灌时必须原样带回。 */
  extra_content?: unknown;
}

export interface CompletionRequestResult {
  text: string;
  toolCalls: ChatToolCall[];
  finishReason?: string;
  /** 流收到了 finish_reason 或 [DONE]，且没有因 length/abort 提前结束；完整 JSON 响应亦为 true。 */
  completed?: boolean;
  /** 工具回灌时要带回 assistant 消息的上游字段；上游没给时不存在。 */
  assistantFields?: Record<string, unknown>;
}

/** 回灌字段白名单：思考链由上游校验，其余字段不回传。 */
function replayFields(reasoningContent: unknown, reasoningDetails: unknown): Pick<CompletionRequestResult, 'assistantFields'> {
  const fields: Record<string, unknown> = {};
  if (typeof reasoningContent === 'string' && reasoningContent) fields.reasoning_content = reasoningContent;
  if (Array.isArray(reasoningDetails) && reasoningDetails.length > 0) fields.reasoning_details = reasoningDetails;
  return Object.keys(fields).length > 0 ? { assistantFields: fields } : {};
}

export interface CompletionRequestOptions {
  signal?: AbortSignal;
  /** 流式时逐段回调可见正文；非流式时整段回调一次。 */
  onText?: (text: string) => void;
  onUsage?: (usage: LlmUsage) => void;
}

interface RawToolCallDelta {
  index?: unknown;
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
  extra_content?: unknown;
}

/**
 * 按调用方给的**完整请求体**发一次请求，并把正文与 tool_calls 一起收回来。
 *
 * 这是给「预设运行时」用的低层入口：请求体可能已经被预设脚本整个换掉
 * （自定义 messages / tools / tool_choice），因此不再接受 `ChatMessage[]`。
 */
export async function completeRequest(
  settings: Settings,
  body: Record<string, unknown>,
  options: CompletionRequestOptions = {},
): Promise<CompletionRequestResult> {
  const response = await fetchCompletionResponse(settings, body, options.signal);

  if (!response.ok) {
    const text = await readBoundedText(response, MAX_ERROR_RESPONSE_BYTES, {
      signal: options.signal,
      label: 'LLM 错误响应',
    }).catch((error: unknown) => { throw withLlmRequestModel(error, body.model); });
    throw withLlmRequestModel(new UpstreamApiError(response.status, `API error ${response.status}: ${sanitizeUpstreamError(text, settings.api_key)}`), body.model);
  }

  const streaming = body.stream === true;

  if (!streaming) {
    try {
      const data = await readBoundedJson<{
        choices?: Array<{
          finish_reason?: string;
          message?: { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown; reasoning_details?: unknown };
        }>;
        usage?: unknown;
      }>(response, MAX_LARGE_JSON_RESPONSE_BYTES, {
        signal: options.signal,
        label: 'LLM 响应',
      });
      const choice = data.choices?.[0];
      const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
      const toolCalls = parseToolCalls(choice?.message?.tool_calls);
      if (text) options.onText?.(text);
      const usage = extractUsageFromChunk(data);
      if (usage && options.onUsage) options.onUsage(usage);
      return {
        text,
        toolCalls,
        finishReason: choice?.finish_reason,
        completed: choice?.finish_reason !== 'length' && !options.signal?.aborted,
        ...replayFields(choice?.message?.reasoning_content, choice?.message?.reasoning_details),
      };
    } catch (error) {
      throw withLlmRequestModel(error, body.model);
    }
  }

  if (!response.body) throw withLlmRequestModel(new Error('API 未返回响应体（可能是网络或代理问题）'), body.model);

  const reader = response.body.getReader();
  let text = '';
  let finishReason: string | undefined;
  let doneSeen = false;
  let capturedUsage: LlmUsage | undefined;
  // tool_calls 按 index 分片到达：id/name 只来一次，arguments 逐片追加。
  const partial = new Map<number, ChatToolCall>();
  let reasoningContent = '';
  const reasoningDetails: unknown[] = [];

  try {
    await parseSseStream(reader, ({ text: deltaText, raw }) => {
      const upstreamError = upstreamStreamError(raw, settings.api_key);
      if (upstreamError) throw upstreamError;

      if (deltaText) {
        text += deltaText;
        options.onText?.(deltaText);
      }

      const choice = (raw as { choices?: Array<{
        finish_reason?: unknown;
        delta?: { tool_calls?: unknown; reasoning_content?: unknown; reasoning_details?: unknown };
      }> })?.choices?.[0];
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      if (typeof choice?.delta?.reasoning_content === 'string') reasoningContent += choice.delta.reasoning_content;
      if (Array.isArray(choice?.delta?.reasoning_details)) reasoningDetails.push(...choice.delta.reasoning_details);

      const deltas = choice?.delta?.tool_calls;
      if (Array.isArray(deltas)) {
        for (const value of deltas) {
          const delta = value as RawToolCallDelta;
          const index = typeof delta.index === 'number' ? delta.index : 0;
          const current = partial.get(index) ?? { id: '', name: '', arguments: '' };
          if (typeof delta.id === 'string' && delta.id) current.id = delta.id;
          const fn = delta.function;
          if (typeof fn?.name === 'string' && fn.name) current.name = fn.name;
          if (typeof fn?.arguments === 'string' && fn.arguments) current.arguments += fn.arguments;
          if (delta.extra_content !== undefined) current.extra_content = delta.extra_content;
          partial.set(index, current);
        }
      }

      const usage = extractUsageFromChunk(raw);
      if (usage) capturedUsage = usage;
    }, { signal: options.signal, onDone: () => { doneSeen = true; } });
  } catch (error) {
    throw withLlmRequestModel(error, body.model);
  } finally {
    // 无条件释放：流内报错或回调抛错时上游连接也不能悬着；正常读完时 cancel 是空操作。
    // abort 时已收到的部分仍保留，交由调用方决定是否落库。
    try { await reader.cancel(); } catch { /* ignore */ }
  }

  if (capturedUsage && options.onUsage) options.onUsage(capturedUsage);

  return {
    text,
    toolCalls: [...partial.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => call)
      .filter(call => call.name),
    finishReason,
    completed: finishReason !== 'length' && (doneSeen || Boolean(finishReason)) && !options.signal?.aborted,
    ...replayFields(reasoningContent, reasoningDetails),
  };
}

/** 非流式响应里的 tool_calls → 统一结构。 */
function parseToolCalls(value: unknown): ChatToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: ChatToolCall[] = [];
  for (const item of value) {
    const record = item as { id?: unknown; function?: { name?: unknown; arguments?: unknown }; extra_content?: unknown };
    const name = typeof record?.function?.name === 'string' ? record.function.name : '';
    if (!name) continue;
    calls.push({
      id: typeof record.id === 'string' ? record.id : '',
      name,
      arguments: typeof record.function?.arguments === 'string' ? record.function.arguments : '',
      ...(record.extra_content === undefined ? {} : { extra_content: record.extra_content }),
    });
  }
  return calls;
}

export async function chatCompletion(
  settings: Settings,
  messages: ChatMessage[],
  signal?: AbortSignal,
  extraBody?: Record<string, unknown>,
  onUsage?: (usage: LlmUsage) => void,
  purpose: RequestPurpose = 'chat',
): Promise<string> {
  const body = buildChatRequestBody(settings, false, purpose);
  body.messages = messages;

  if (settings.json_mode) {
    body.response_format = { type: 'json_object' };
  }
  if (extraBody) {
    Object.assign(body, extraBody);
  }

  const response = await fetchCompletionResponse(settings, body, signal);

  if (!response.ok) {
    const text = await readBoundedText(response, MAX_ERROR_RESPONSE_BYTES, {
      signal,
      label: 'LLM 错误响应',
    }).catch((error: unknown) => { throw withLlmRequestModel(error, body.model); });
    throw withLlmRequestModel(new UpstreamApiError(response.status, `API error ${response.status}: ${sanitizeUpstreamError(text, settings.api_key)}`), body.model);
  }

  try {
    const data = await readBoundedJson<{
      choices?: Array<{
        finish_reason?: string;
        message?: { content?: string; reasoning_content?: unknown };
      }>;
      usage?: unknown;
    }>(response, MAX_LARGE_JSON_RESPONSE_BYTES, {
      signal,
      label: 'LLM 响应',
    });
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    if (!content || (typeof content === 'string' && content.trim() === '')) {
      const reason = choice?.finish_reason;
      const hasReasoning = !!choice?.message?.reasoning_content;
      if (reason === 'length' && hasReasoning) {
        throw new Error(`推理模型思考消耗了全部 token，最终未生成内容。请增大 max_tokens（建议 ≥${REASONING_SAFE_MAX_TOKENS}）`);
      }
      throw new Error('LLM 返回了空内容，请检查模型是否支持当前请求格式');
    }

    // 非流式响应直接在 body.usage 返回；提取后通过回调上报（调用方可选消费）
    if (onUsage) {
      const usage = extractUsageFromChunk(data);
      if (usage) {
        try {
          onUsage(usage);
        } catch {
          // usage 上报失败不应影响主流程
        }
      }
    }

    return content;
  } catch (error) {
    throw withLlmRequestModel(error, body.model);
  }
}

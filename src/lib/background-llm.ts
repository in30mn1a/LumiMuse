import type Database from 'better-sqlite3';
import type { Settings } from '@/types';
import {
  buildChatRequestBody,
  chatCompletion,
  completeRequest,
  REASONING_SAFE_MAX_TOKENS,
  sanitizeUpstreamError,
  upstreamStreamError,
  type ChatMessage,
  type CompletionRequestOptions,
  type CompletionRequestResult,
} from '@/lib/api-client';
import { runWithBackgroundLlmDeadline } from '@/lib/background-llm-deadline';
import {
  loadCharacterTaskModels,
  normalizeCharacterTaskModels,
  resolveCharacterTaskSelection,
  withGlobalTaskModelPrompts,
} from '@/lib/character-task-models';
import { parseSseStream } from '@/lib/sse-parser';
import { safeFetch } from '@/lib/ssrf-guard';

type TaskName = 'extract' | 'profile' | 'works' | 'archive' | 'image_prompt' | 'summary' | 'reply_suggestions';

const CHAT_SAMPLING_KEYS = [
  'temperature',
  'top_p',
  'top_k',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'seed',
] as const;

type TaskInput = {
  db: Database.Database;
  settings: Settings;
} & ({ characterId: string } | { characterRow: unknown });

export interface BackgroundRequestSession {
  signal?: AbortSignal;
  settings: Settings;
  complete(messages: ChatMessage[]): Promise<string>;
  completeRequest(
    body: Record<string, unknown>,
    options?: CompletionRequestOptions,
  ): Promise<CompletionRequestResult>;
}

export interface BackgroundTask {
  readonly model: string;
  readonly maxTokens: number;
  readonly systemPrompt: string;
  complete(messages: ChatMessage[], signal?: AbortSignal): Promise<string>;
  runRequestSession<T>(
    run: (session: BackgroundRequestSession) => Promise<T>,
    externalSignal?: AbortSignal,
  ): Promise<T>;
}

export interface BackgroundSearchSession {
  signal?: AbortSignal;
  request(messages: Record<string, unknown>[], tools?: readonly unknown[]): Promise<CompletionRequestResult>;
}

/** 角色、供应商和全局模型提示词都从同一数据库读取。已查过角色的路由直接传行。 */
function resolveTask(input: TaskInput, task: TaskName | 'search') {
  const { db, settings: base } = input;
  const character = 'characterId' in input
    ? loadCharacterTaskModels(db, input.characterId)
    : withGlobalTaskModelPrompts(db, normalizeCharacterTaskModels(input.characterRow));
  const selection = resolveCharacterTaskSelection(character, task === 'image_prompt' ? 'image_prompt' : 'background');
  const model = selection.model || base.model;
  const providerId = character.background_provider_id.trim();
  const provider = providerId
    ? db.prepare('SELECT api_base, api_key FROM api_providers WHERE id = ?').get(providerId) as
      | Pick<Settings, 'api_base' | 'api_key'>
      | undefined
    : undefined;
  // 空串沿用主接口。已填写但全为空白的地址交给下一步拒绝，不能改送到其他供应商。
  const endpoint = provider?.api_base ? provider : base;
  if (!endpoint.api_base?.trim() || !model?.trim()) return null;

  // 生图未指定独立模型时，思考强度和提示词也跟随后台模型。即使回退到主模型，
  // 也不沿用聊天的思考强度。
  const image = selection.source === 'image_prompt';
  const efforts = image
    ? character.image_prompt_reasoning_by_model
    : character.background_reasoning_by_model;
  const prompts = image
    ? character.image_prompt_system_prompt_by_model
    : character.background_system_prompt_by_model;
  const effort = Object.hasOwn(efforts, model) ? efforts[model] : 'default';
  const promptKey = model.trim();
  const json = task === 'profile' || task === 'works' || task === 'archive';
  const floor = task === 'archive' ? REASONING_SAFE_MAX_TOKENS * 2 : REASONING_SAFE_MAX_TOKENS;
  // 刷新建议复用聊天历史，小窗口下若把 max_tokens 固定抬到 16384 会把历史裁光并超窗，故将其下限约束在窗口的一半。
  const effectiveFloor = task === 'reply_suggestions'
    && Number.isFinite(base.context_window)
    && base.context_window > 0
    ? Math.min(floor, Math.floor(base.context_window / 2))
    : floor;
  const settings: Settings = {
    ...base,
    api_base: endpoint.api_base,
    api_key: endpoint.api_key,
    model,
    reasoning_effort: 'default',
    max_tokens: task === 'image_prompt' ? REASONING_SAFE_MAX_TOKENS : Math.max(base.max_tokens || 0, effectiveFloor),
    json_mode: task === 'extract' ? base.json_mode : json,
    streaming: task === 'summary',
  };
  return {
    settings,
    extraBody: effort === 'default' ? undefined : { reasoning_effort: effort },
    systemPrompt: Object.hasOwn(prompts, promptKey) ? prompts[promptKey].trim() : '',
  };
}

/** 保留已有消息及工具回放字段，不改写调用方的历史。 */
function withSystemPrompt<T extends ChatMessage | Record<string, unknown>>(
  messages: T[],
  prompt: string,
): (T | { role: 'system'; content: string })[] {
  if (!prompt) return messages;
  const first = messages[0];
  if (first?.role === 'system' && typeof first.content === 'string') {
    const content = first.content.trim() ? `${prompt}\n\n${first.content}` : prompt;
    return [{ ...first, content }, ...messages.slice(1)];
  }
  return [{ role: 'system', content: prompt }, ...messages];
}

// 总结只发送原有的流式字段，不附加主聊天的采样参数或 stream_options。
async function collectSummary(
  settings: Settings,
  messages: ChatMessage[],
  signal: AbortSignal | undefined,
  extraBody: Record<string, unknown> | undefined,
  fetcher: typeof safeFetch,
): Promise<string> {
  const response = await fetcher(`${settings.api_base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.api_key}`,
    },
    body: JSON.stringify({
      model: settings.model,
      messages,
      max_tokens: settings.max_tokens,
      stream: true,
      ...extraBody,
    }),
    signal,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`LLM API error ${response.status}: ${sanitizeUpstreamError(text, settings.api_key)}`);
  }
  if (!response.body) throw new Error('LLM 未返回响应体');

  const reader = response.body.getReader();
  let content = '';
  try {
    await parseSseStream(reader, ({ text, raw }) => {
      const error = upstreamStreamError(raw, settings.api_key);
      if (error) throw error;
      if (text) content += text;
    }, { signal });
    // 关闭超时时，流解析器可能在取消后正常返回，不能把半截总结交给写库逻辑。
    signal?.throwIfAborted();
    return content;
  } finally {
    try { await reader.cancel(); } catch { /* 已关闭 */ }
  }
}

/** 把预设构造的原始请求体改写成后台任务请求：替换模型/思考强度/max_tokens、关闭流式、去除聊天采样并前置全局后台提示词。 */
function adaptRequestBodyForTask(
  body: Record<string, unknown>,
  resolved: { settings: Settings; extraBody?: Record<string, unknown>; systemPrompt: string },
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...body };
  for (const key of CHAT_SAMPLING_KEYS) {
    delete next[key];
  }
  delete next.stream_options;
  delete next.reasoning_effort;
  delete next.max_completion_tokens;
  next.model = resolved.settings.model;
  next.max_tokens = resolved.settings.max_tokens;
  next.stream = false;
  if (resolved.extraBody) {
    Object.assign(next, resolved.extraBody);
  }
  if (Array.isArray(next.messages)) {
    next.messages = withSystemPrompt(next.messages as Record<string, unknown>[], resolved.systemPrompt);
  }
  return next;
}

/** 一次解析配置，缺少接口或模型时返回 null。记忆提取的两阶段复用配置，分别计时。 */
export function prepareBackgroundTask(
  input: TaskInput & { task: TaskName },
  transport: {
    chatCompletion?: typeof chatCompletion;
    completeRequest?: typeof completeRequest;
    safeFetch?: typeof safeFetch;
  } = {},
): BackgroundTask | null {
  const resolved = resolveTask(input, input.task);
  if (!resolved) return null;
  const { settings, systemPrompt, extraBody } = resolved;
  const completeMessages = (messages: ChatMessage[], signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const prompted = withSystemPrompt(messages, systemPrompt);
    if (input.task === 'summary') {
      return collectSummary(settings, prompted, signal, extraBody, transport.safeFetch ?? safeFetch);
    }
    return (transport.chatCompletion ?? chatCompletion)(settings, prompted, signal, extraBody, undefined, 'task');
  };
  return {
    model: settings.model,
    maxTokens: settings.max_tokens,
    systemPrompt,
    complete(messages, externalSignal) {
      return runWithBackgroundLlmDeadline(
        settings.memory_background_timeout_ms,
        signal => completeMessages(messages, signal),
        externalSignal,
      );
    },
    runRequestSession(run, externalSignal) {
      return runWithBackgroundLlmDeadline(settings.memory_background_timeout_ms, async signal => {
        const result = await run({
          signal,
          settings,
          complete(messages) {
            return completeMessages(messages, signal);
          },
          completeRequest(body, options) {
            signal?.throwIfAborted();
            return (transport.completeRequest ?? completeRequest)(
              settings,
              adaptRequestBodyForTask(body, resolved),
              { ...options, signal },
            );
          },
        });
        signal?.throwIfAborted();
        return result;
      }, externalSignal);
    },
  };
}

/** 搜索的工具调用、读网页和最后一次无工具合成共用一次超时，提示词不写回工具历史。 */
export async function runBackgroundSearch<T>(
  input: TaskInput & { signal?: AbortSignal },
  run: (session: BackgroundSearchSession) => Promise<T>,
  transport: { completeRequest: typeof completeRequest } = { completeRequest },
): Promise<T> {
  const resolved = resolveTask(input, 'search');
  if (!resolved) throw new Error('后台模型未配置');
  const { settings, systemPrompt, extraBody } = resolved;
  return runWithBackgroundLlmDeadline(settings.memory_background_timeout_ms, signal => {
    signal?.throwIfAborted();
    return run({
      signal,
      request(messages, tools) {
        signal?.throwIfAborted();
        return transport.completeRequest(settings, {
          ...buildChatRequestBody(settings, false, 'task'),
          messages: withSystemPrompt(messages, systemPrompt),
          ...(tools ? { tools } : {}),
          ...extraBody,
        }, { signal });
      },
    });
  }, input.signal);
}

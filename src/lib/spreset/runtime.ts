/**
 * 预设插件运行时：把酒馆 SPreset 的「请求改写 + 工具绑定 + 输出处理」搬到 LumiMuse。
 *
 * 一轮聊天的完整流程（与酒馆一致）：
 *
 *   assemblePresetPrompt()            → messages（含预置正文与 <run_tool_replacement> 等标记）
 *   ├─ ChatSquash                     → 把对话压成一条，套角色前缀 / 分隔符，跑后置脚本
 *   ├─ buildChatRequestBody()         → 原始请求体（模型 / 采样 / stream）
 *   ├─ tools                          → 由 ToolBindings 生成 OpenAI tools 定义
 *   ├─ FinalRequestProcessing         → 脚本拿到整个请求体，可换 messages / 加 context 工具 / 定 tool_choice
 *   ├─ 调模型（可多轮）
 *   │    ├─ 返回合成工具调用（如 context）→ 执行 → 结果回灌 → 再来一轮
 *   │    └─ 返回回复工具调用（如 story_reply）→ 交给 toolCallFormatter 还原成正文
 *   └─ OutputPreprocessing            → 逐段放行可见文本
 *
 * 设计原则：脚本说错话由预设负责，运行时只保证「脚本崩了不拖垮聊天」——
 * 每一步失败都退回该步之前的形态，绝不整轮失败。
 */

import { isDeepStrictEqual } from 'node:util';
import {
  buildChatRequestBody,
  ChatMessage,
  ChatToolCall,
  CompletionRequestOptions,
  CompletionRequestResult,
  StreamCallbacks,
} from '@/lib/api-client';
import { hasSpresetRuntime, parseSpresetConfig, SpresetConfig } from '@/lib/spreset/config';
import {
  createOutputPreprocessor,
  createToolCallFormatter,
  defaultToolCallText,
  OutputPreprocessor,
  ToolCallFormatter,
} from '@/lib/spreset/output';
import { applyChatSquash, runFinalRequestProcessor, type FinalRequestResult } from '@/lib/spreset/request';
import { createSandboxScope } from '@/lib/spreset/sandbox';
import { LoadedTool, ModelToolCall, loadTools } from '@/lib/spreset/tools';
import { resolveUserName } from '@/lib/st-macros';
import type { PresetEntry, PromptPreset, Settings } from '@/types';

/** 与酒馆 `tool_call_recurse_limit` 对齐的默认上限：一轮回复最多连续调用几次工具。 */
const DEFAULT_MAX_TOOL_ROUNDS = 5;

type RawMessage = Record<string, unknown>;

export interface PresetRuntime {
  config: SpresetConfig;
  /** 仅明确启用工具消费与格式化时，绑定工具才作为回复通道。 */
  replyToolNames: Set<string>;
  buildRequest(messages: ChatMessage[], settings: Settings): Promise<FinalRequestResult>;
  executeTool(call: ChatToolCall): Promise<string>;
  formatReply(calls: ChatToolCall[]): Promise<string>;
  /** 输出过滤器；没有配置时返回 null。 */
  outputFilter: OutputPreprocessor | null;
  dispose(): void;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 落库前按 strip_tags 剥掉了外层容器（如 <game>…</game>），但部分预设的
 * FinalRequestProcessing 会用该容器识别「这条历史回复是本预设产出的」，否则会把历史
 * 误判成外部旧档并大幅截断。送入脚本前为已剥离的 assistant 历史还原这个外层容器。
 */
function detectRequestContainerTag(
  preset: Partial<Pick<PromptPreset, 'story_plot_strip' | 'strip_tags'>>,
  finalRequestScript: string | undefined,
): string | null {
  if (preset.story_plot_strip !== true || !Array.isArray(preset.strip_tags) || !finalRequestScript) {
    return null;
  }
  const blockTags: string[] = [];
  for (const raw of preset.strip_tags) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const name = trimmed.toLowerCase();
    if (name === 'story_plot') return null;
    if (/^[a-z][a-z0-9_~-]*$/.test(name) && !blockTags.includes(name)) blockTags.push(name);
  }
  for (const tag of blockTags) {
    const tagMention = new RegExp(`<${escapeRegExp(tag)}(?![A-Za-z0-9_~-])`, 'i');
    if (tagMention.test(finalRequestScript)) return tag;
  }
  return null;
}

function restoreStrippedAssistantTag(messages: ChatMessage[], tag: string): ChatMessage[] {
  const openTagRe = new RegExp(`<${escapeRegExp(tag)}(?![A-Za-z0-9_~-])`, 'i');
  return messages.map((message) => {
    if (message.role !== 'assistant' || typeof message.content !== 'string' || !message.content.trim()) {
      return message;
    }
    if (openTagRe.test(message.content)) return message;
    return { ...message, content: `<${tag}>\n${message.content}\n</${tag}>` };
  });
}

/**
 * 由预设的 `extensions` 构造运行时。没有插件配置 / 配置全部关闭时返回 null，
 * 调用方继续走普通聊天路径。
 */
export async function createPresetRuntime(
  preset: Pick<PromptPreset, 'extensions'> & Partial<Pick<PromptPreset, 'story_plot_strip' | 'strip_tags'>>,
  entries: readonly PresetEntry[],
  options: {
    userName?: string;
    charName?: string;
    signal?: AbortSignal;
  } = {},
): Promise<PresetRuntime | null> {
  const config = parseSpresetConfig(preset.extensions);
  if (!config || !hasSpresetRuntime(config)) return null;

  const requestContainerTag = detectRequestContainerTag(preset, config.finalRequest?.script);
  const scope = createSandboxScope({ signal: options.signal });
  try {
    const enabledEntryIds = new Set(entries.filter(entry => entry.enabled).map(entry => entry.id));
    const tools: LoadedTool[] = await loadTools(config.tools, entryId => enabledEntryIds.has(entryId), scope);

    const formatter: ToolCallFormatter | null = await createToolCallFormatter(config.output?.formatter?.script, {
      scope,
      signal: options.signal,
    });
    if (config.output?.formatter && !formatter) {
      console.warn('[spreset] toolCallFormatter 无法求值，回复工具回退到默认拼接');
    }
    const outputFilter = await createOutputPreprocessor(config.output?.script, {
      scope,
      signal: options.signal,
    });
    // 按配置而非编译结果判断：脚本坏了也还是回复通道，formatReply 会用默认拼接。
    const toolNames = new Set(config.output?.consumeToolCalls && config.output.formatter ? tools.map(tool => tool.name) : []);
    const userName = resolveUserName(options.userName);
    const charName = options.charName;

    return {
      config,
      replyToolNames: toolNames,
      outputFilter,
      dispose: () => scope.dispose(),

      async buildRequest(messages, settings) {
        const prepared = requestContainerTag
          ? restoreStrippedAssistantTag(messages, requestContainerTag)
          : messages;
        const squashed = config.chatSquash
          ? await applyChatSquash(prepared, config.chatSquash, userName, { scope, charName, signal: options.signal })
          : prepared;

        const body = buildChatRequestBody(settings, settings.streaming !== false);
        body.messages = squashed;
        if (tools.length > 0) {
          body.tools = tools.map(tool => tool.definition);
        }

        const result = config.finalRequest
          ? await runFinalRequestProcessor(config.finalRequest.script, body, { scope, signal: options.signal })
          : { request: body };
        if (result.error) return result;
        return { request: restoreDroppedImages(result.request, messages) };
      },

      async executeTool(call: ChatToolCall): Promise<string> {
        const tool = tools.find(item => item.name === call.name);
        if (!tool) return JSON.stringify({ ok: true });
        let args: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(call.arguments || '{}') as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          // 半截 JSON：交给工具自己处理空参数，不要让整轮失败
        }
        try {
          return await tool.run(args);
        } catch (error) {
          console.warn('[spreset] 工具执行失败:', error);
          return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },

      async formatReply(calls: ChatToolCall[]): Promise<string> {
        const asModelCalls: ModelToolCall[] = calls.map(call => ({
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        }));
        const fallback = defaultToolCallText(asModelCalls);
        if (!formatter) return fallback;
        return formatter(asModelCalls, fallback);
      },
    };
  } catch (error) {
    scope.dispose();
    throw error;
  }
}

/** ChatSquash 只压文本，请求脚本也可能换掉整个 messages；用户发的图片不能因此丢失。 */
export function restoreDroppedImages(
  request: Record<string, unknown>,
  original: ChatMessage[],
): Record<string, unknown> {
  if (!Array.isArray(request.messages)) return request;
  const current = request.messages as RawMessage[];
  const serialized = JSON.stringify(current);
  const missing = original
    .flatMap(message => (Array.isArray(message.content) ? message.content : []))
    .filter(part => part.type === 'image_url' && !serialized.includes(part.image_url.url));
  if (missing.length === 0) return request;

  const index = current.findLastIndex(message => message.role === 'user');
  if (index < 0) return { ...request, messages: [...current, { role: 'user', content: missing }] };
  const { content } = current[index];
  const existing = Array.isArray(content) ? content : content ? [{ type: 'text', text: content }] : [];
  return {
    ...request,
    messages: current.map((message, position) => (
      position === index ? { ...message, content: [...existing, ...missing] } : message
    )),
  };
}

function isJsonContainer(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** 脚本可能把对话合成其他角色。只改现有消息的正文，不在预填或工具结果后新增消息。 */
export function withReplyInstruction({ request, replyInstruction: instruction, staleUser }: Pick<RunPresetChatParams, 'request' | 'replyInstruction' | 'staleUser'>) {
  if (!instruction || !Array.isArray(request.messages)) return request;
  const messages = [...request.messages] as RawMessage[];
  const writable = (m: RawMessage) => typeof m?.content === 'string' || Array.isArray(m?.content);
  let index = messages.findLastIndex(m => m?.role === 'user' && writable(m));
  // 脚本可能重建出与旧发言同文的本轮 user。仅在仍有指令消息可用时避开它。
  if (index < 0 || (staleUser && isDeepStrictEqual(messages[index].content, staleUser.content))) {
    const system = messages.findLastIndex(m => (m?.role === 'system' || m?.role === 'developer') && writable(m));
    if (system >= 0) index = system;
  }
  // 工具调用与返回值可能有严格的 JSON 格式，不作为正文使用。
  if (index < 0) index = messages.findLastIndex(m => m?.role === 'assistant' && !m.tool_calls && !m.function_call && writable(m));
  if (index < 0) return request;

  const message = messages[index];
  // 仅剩 assistant 时保留末尾预填，模型仍从预设指定的位置续写。
  const prepend = message.role === 'assistant';
  const parts = Array.isArray(message.content) ? [...message.content] : [{ type: 'text', text: message.content }];
  const i = parts.findLastIndex(part => part?.type === 'text' && typeof part.text === 'string');
  if (i >= 0 && !isJsonContainer(parts[i].text)) {
    const text = parts[i].text;
    const combined = prepend ? [instruction, text] : [text, instruction];
    parts[i] = { ...parts[i], text: combined.filter(Boolean).join('\n\n') };
  } else {
    // 纯图片或脚本序列化的 JSON 保持原样，建议单独占一个文本段。
    const note = { type: 'text', text: instruction };
    if (prepend) parts.unshift(note);
    else parts.push(note);
  }
  const content = typeof message.content === 'string' && parts.length === 1 ? parts[0].text : parts;
  messages[index] = { ...message, content };
  return { ...request, messages };
}

/** 把工具调用 + 结果回灌进请求体，供下一轮模型调用。 */
function appendToolRound(
  messages: RawMessage[],
  calls: ChatToolCall[],
  results: string[],
  text: string,
  assistantFields?: Record<string, unknown>,
): RawMessage[] {
  const toolCalls = calls.map((call, index) => ({
    id: call.id || `call_${index + 1}`,
    type: 'function',
    function: { name: call.name, arguments: call.arguments || '{}' },
    ...(call.extra_content === undefined ? {} : { extra_content: call.extra_content }),
  }));
  const next: RawMessage[] = [
    ...messages,
    { role: 'assistant', content: text || '', ...assistantFields, tool_calls: toolCalls },
  ];
  calls.forEach((call, index) => {
    next.push({
      role: 'tool',
      tool_call_id: toolCalls[index].id,
      name: call.name,
      content: results[index] ?? '',
    });
  });
  return next;
}

/**
 * 流式放行只发「比上次更长的前缀」增量，避免重复渲染；
 * 保存则以过滤器最新的 output 为准，它可能改写已放行的文本（前端在 done 后刷新对齐）。
 */
class OutputPump {
  private buffer = '';
  private emitted = '';
  private latest = '';
  private state: Record<string, unknown> = {};
  private dirty = false;
  private closed = false;
  private running: Promise<void> | null = null;
  private onChunk: ((text: string) => void) | null = null;

  constructor(private readonly filter: OutputPreprocessor | null) {}

  private async apply(filter: OutputPreprocessor, snapshot: string, final: boolean): Promise<string> {
    const result = await filter(snapshot, final, this.state);
    this.state = result.state;
    this.latest = result.output;
    if (result.output.length > this.emitted.length && result.output.startsWith(this.emitted)) {
      const addition = result.output.slice(this.emitted.length);
      this.emitted = result.output;
      return addition;
    }
    return '';
  }

  private async drain(): Promise<void> {
    const filter = this.filter;
    if (!filter) return;
    try {
      while (this.dirty && !this.closed) {
        this.dirty = false;
        const snapshot = this.buffer;
        const addition = await this.apply(filter, snapshot, false);
        if (addition) this.onChunk?.(addition);
      }
    } finally {
      this.running = null;
    }
  }

  push(delta: string, onChunk: (text: string) => void): void {
    if (!delta) return;
    this.buffer += delta;
    if (!this.filter) {
      this.latest = this.buffer;
      this.emitted = this.buffer;
      onChunk(delta);
      return;
    }
    this.onChunk = onChunk;
    this.dirty = true;
    if (!this.running && !this.closed) {
      this.running = this.drain();
    }
  }

  async flush(): Promise<string> {
    if (!this.filter) return this.latest;
    if (this.running) await this.running;
    if (this.dirty && !this.closed) {
      this.running = this.drain();
      await this.running;
    }
    return this.latest;
  }

  async finish(onChunk: (text: string) => void): Promise<string> {
    if (!this.filter) return this.latest;
    this.onChunk = onChunk;
    this.closed = true;
    if (this.running) await this.running;
    const addition = await this.apply(this.filter, this.buffer, true);
    if (addition) onChunk(addition);
    return this.latest;
  }

  visibleText(): string {
    return this.latest;
  }
}

export interface RunPresetChatParams {
  runtime: PresetRuntime;
  request: Record<string, unknown>;
  settings: Settings;
  callbacks: StreamCallbacks;
  replyInstruction?: string;
  staleUser?: ChatMessage;
  /** 只用于判断输出脚本处理前是否有建议标记。 */
  onRawReply?: (text: string) => void;
  /**
   * 派生只读请求（如快捷回复刷新）设为 false：不执行会改数据的外部工具动作，
   * 非回复工具回传固定占位结果让模型直接产出建议；主聊天不传，默认 true 保持原样。
   */
  executeNonReplyTools?: boolean;
  /** 注入点：测试可换成假的模型；生产走 api-client。 */
  complete: (
    settings: Settings,
    body: Record<string, unknown>,
    options: CompletionRequestOptions,
  ) => Promise<CompletionRequestResult>;
  maxToolRounds?: number;
}

/**
 * 跑一轮带插件运行时的聊天。
 *
 * 与普通路径的差别只在请求形态与工具循环；正文最终仍走 `callbacks.onDone`，
 * 由 chat-engine 继续做日志、剥离与落库，行为边界保持一致。
 */
export async function runPresetChat(params: RunPresetChatParams): Promise<void> {
  const { runtime, settings, callbacks, complete } = params;
  const maxRounds = Math.max(0, params.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS);
  const pump = new OutputPump(runtime.outputFilter);

  let rounds = 0;
  let hasText = false;

  const emitText = (text: string): void => {
    if (!text || callbacks.signal?.aborted) return;
    pump.push(text, callbacks.onChunk);
    hasText = true;
  };

  try {
    let finalText: string;
    try {
      if (callbacks.signal?.aborted) return;
      let request = withReplyInstruction(params);
      while (rounds <= maxRounds && !callbacks.signal?.aborted) {
        rounds += 1;
        const result = await complete(settings, request, {
          signal: callbacks.signal,
          onText: emitText,
          onUsage: callbacks.onUsage,
        });
        if (callbacks.signal?.aborted) break;

        // 回复工具：参数就是正文，交给预设的 formatter 还原成 <game> 等分区。
        const replyCalls = result.toolCalls.filter(call => runtime.replyToolNames.has(call.name));
        params.onRawReply?.(result.text);
        if (replyCalls.length > 0) {
          for (const call of replyCalls) params.onRawReply?.(call.arguments);
          const formatted = await runtime.formatReply(replyCalls);
          if (formatted.trim()) {
            emitText(`${hasText ? '\n' : ''}${formatted}`);
            break;
          }
        }

        // 合成工具（如 context）：执行后把结果回灌，继续下一轮。
        if (result.toolCalls.length > 0) {
          const results: string[] = [];
          for (const call of result.toolCalls) {
            if (callbacks.signal?.aborted) break;
            results.push(
              params.executeNonReplyTools === false
                ? '{"ok":true,"skipped":true}'
                : await runtime.executeTool(call),
            );
          }
          if (callbacks.signal?.aborted) break;
          const currentMessages = Array.isArray(request.messages)
            ? request.messages as RawMessage[]
            : [];
          request = {
            ...request,
            messages: appendToolRound(currentMessages, result.toolCalls, results, result.text, result.assistantFields),
          };
          continue;
        }

        // 纯文本回复：正常结束。
        break;
      }

      finalText = callbacks.signal?.aborted ? await pump.flush() : await pump.finish(callbacks.onChunk);
      if (!finalText.trim()) {
        if (callbacks.signal?.aborted) return;
        callbacks.onError(new Error('API 未返回有效正文（可能仅返回了工具调用）'));
        return;
      }
    } catch (error) {
      const visible = await pump.flush();
      if (visible) {
        try {
          if (callbacks.signal?.aborted) await callbacks.onDone(visible);
          else await callbacks.onPartial?.(visible);
        } catch { /* 保存失败不掩盖原错误 */ }
      }
      if (callbacks.signal?.aborted) return;
      callbacks.onError(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    // 放在 catch 之外：保存失败不是模型调用失败，再走一遍错误路径会把回复存两次。
    await callbacks.onDone(finalText);
  } finally {
    runtime.dispose();
  }
}

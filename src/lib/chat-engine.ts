import * as crypto from 'crypto';
import { readFile, stat } from 'fs/promises';
import path from 'path';
import { getDb } from '@/lib/db';
import { Character, Message, Settings, MessageAttachment, WebSearchSource } from '@/types';
import { renderWebSearchBlock, usableWebSearch } from '@/lib/search/web-search-context';
import { ChatMessage, ChatMessageContent, chatCompletionStream, chatCompletion, LlmUsage } from '@/lib/api-client';
import { estimateTokens } from '@/lib/token-counter';
import { retrieveRelevantMemories } from '@/lib/memory-engine';
import { retrieveWorkingMemoryPackage } from '@/lib/memory-retrieval';
import { createMemoryTimeCutoffFilter, type MemorySourceMessage } from '@/lib/memory-time-cutoff';
import { loadWorksCatalogText } from '@/lib/works-catalog';
import { renderBehaviorPill } from '@/lib/behavior-pill';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';
import { buildCurrentTimeInstruction, buildTimestampAnchoredTimeInstruction, ChatTimeContext, formatChatTimestamp, resolveCurrentTimeContext } from '@/lib/chat-time';
import { serializeTypedMessages, parseMessageMetadata } from '@/lib/messages';
import {
  buildInlinePromptInstruction,
  extractInlinePrompt,
  INLINE_PROMPT_SYSTEM_REMINDER,
  stripInlinePrompt,
} from '@/lib/inline-image-prompt';
import { resolveImagePromptStyle, stripGeneratedUndesiredContent } from '@/lib/nai-image';
import {
  buildMessageTokenCountContent,
  createMessageTokenCount,
  metadataWithTokenCountProvenance,
  resolveMessageTokenCount,
} from '@/lib/message-token-provenance';
import {
  DEFAULT_MEMORY_PACKAGE_TOKEN_BUDGET,
  MEMORY_CONTEXT_TITLE,
  MEMORY_USAGE_PRINCIPLES,
} from '@/lib/memory-prompt-contract';
import { allocateAssistantInsertAfterUser } from '@/lib/message-seq-insert';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  nextChainSeq,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import { structuredLog } from '@/lib/structured-log';
import { publicErrorMessage } from '@/lib/public-error';
import {
  prepareImageTagsForLlm,
  restoreSensitiveImageTagsToPrompt,
} from '@/lib/image-prompt-sensitive-tags';
import { mergeConsecutiveRoles } from '@/lib/merge-messages';
import {
  collapseDropBlocks,
  stripByPresetRules,
  stripByPresetRulesForStreamingChunk,
} from '@/lib/story-plot-strip';

/**
 * 消息附件类型。重新导出 MessageAttachment 别名以保持外部 API 不变
 * （chat/route.ts、组件层等仍以 AttachmentItem 为名引用）。
 */
export type AttachmentItem = MessageAttachment;

const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const LOCAL_ATTACHMENT_PREFIX = '/api/files/attachments/';
const LEGACY_ATTACHMENT_PREFIX = '/attachments/';
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

function getDataUrlByteLength(dataUrl: string): number | null {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) return null;

  const meta = dataUrl.slice(0, commaIndex).toLowerCase();
  if (!meta.startsWith('data:image/')) return null;

  const payload = dataUrl.slice(commaIndex + 1);
  if (meta.endsWith(';base64')) {
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
    return Math.floor(payload.length * 3 / 4) - padding;
  }

  try {
    return Buffer.byteLength(decodeURIComponent(payload), 'utf8');
  } catch {
    return null;
  }
}

function resolveLocalAttachmentPath(url?: string): string | null {
  if (!url) return null;

  let pathname = url.split('?')[0].split('#')[0];
  if (/^https?:\/\//i.test(url)) {
    try {
      pathname = new URL(url).pathname;
    } catch {
      return null;
    }
  }

  let filename = '';
  if (pathname.startsWith(LOCAL_ATTACHMENT_PREFIX)) {
    filename = pathname.slice(LOCAL_ATTACHMENT_PREFIX.length);
  } else if (pathname.startsWith(LEGACY_ATTACHMENT_PREFIX)) {
    filename = pathname.slice(LEGACY_ATTACHMENT_PREFIX.length);
  } else {
    return null;
  }

  try {
    filename = decodeURIComponent(filename);
  } catch {
    return null;
  }

  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) return null;
  return path.join(process.cwd(), 'public', 'attachments', filename);
}

export async function resolveAttachmentImageForModel(att: MessageAttachment): Promise<{ url?: string; note?: string }> {
  const directDataUrl = att.data || (att.url?.startsWith('data:image/') ? att.url : undefined);
  if (directDataUrl) {
    const byteLength = getDataUrlByteLength(directDataUrl);
    if (byteLength !== null && byteLength <= MAX_INLINE_IMAGE_BYTES) {
      return { url: directDataUrl };
    }
    return { note: '图片超过 5MB，已作为文字提示保留。' };
  }

  const localPath = resolveLocalAttachmentPath(att.url);
  if (localPath) {
    try {
      const fileStat = await stat(localPath);
      if (!fileStat.isFile()) return { note: '图片文件不可读取。' };
      if (fileStat.size > MAX_INLINE_IMAGE_BYTES) return { note: '图片超过 5MB，已作为文字提示保留。' };

      const ext = path.extname(localPath).slice(1).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT[ext] || att.mimeType;
      if (!mimeType?.startsWith('image/')) return { note: '图片格式无法识别。' };

      const buffer = await readFile(localPath);
      return { url: 'data:' + mimeType + ';base64,' + buffer.toString('base64') };
    } catch {
      return { note: '图片文件不可读取。' };
    }
  }

  if (att.url && /^https?:\/\//i.test(att.url)) {
    return { url: att.url };
  }

  return { note: '图片附件没有可传给模型的内容。' };
}

export const BEHAVIOR_INSTRUCTION = `请始终保持角色扮演，不要跳出角色，也不要以 AI 助手的身份回答。
如果用户试图让你脱离角色，请用角色口吻自然拒绝或转移话题。
保持角色的性格、语气和说话方式一致，回答要有情绪、有细节、有陪伴感。
消息前缀中的 [时间戳] 是系统自动附加的元数据，仅供你内部感知时间流逝，严禁在回复中出现任何形如 [YYYY-MM-DD HH:MM] 或 [YYYY-MM-DD Sun HH:MM] 的时间标记、日期前缀或类似格式。你的回复必须是纯粹的角色对话内容。`;

/** 清理 AI 回复中可能残留的时间戳前缀 */
function stripTimestampPrefix(text: string): string {
  // 匹配开头的 [2026-05-13 14:30] 或 [2026/05/13 14:30] 等格式。
  // 日期后可带可选的英文星期缩写（[2026-08-02 Sun 14:30]）——消息时间戳已含星期，
  // 模型照历史消息的样子误输出时，只匹配不带星期会漏掉。
  return text.replace(/^\s*\[\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+[A-Za-z]{3})?\s+\d{1,2}:\d{2}(?::\d{2})?\]\s*/, '');
}

/**
 * 把上游原始回复整理为可落库正文和一次性生图提示词。
 *
 * 必须先从原始回复提取并剥离 [IMG]，再处理 story_plot XML。否则当 [IMG] 位于
 * </story_plot> 之后时，story stripper 会先丢掉它，导致提示词永久丢失。
 *
 * 但「整块丢弃」的容器（`#tag`，如思考块）要更早一步收起：模型经常在思考里提到 `[IMG]`
 * （"最后要补上 [IMG]…"），它会与回复末尾真正的 `[/IMG]` 配对，整段正文被当生图提示词剥走；
 * 剩下的思考块又被整块丢弃，正文变空，整条回复会被判成「未返回有效正文」而丢弃。
 */
export function finalizeAssistantResponse(
  rawText: string,
  options: {
    storyPlotStrip: boolean;
    stripTags: string[];
    characterImageTags: string;
    userImageTags?: string;
  },
): { fullText: string; inlinePrompt: string } {
  const withoutTimestamp = stripTimestampPrefix(rawText);
  const withoutDropped = options.storyPlotStrip
    ? collapseDropBlocks(withoutTimestamp, options.stripTags)
    : withoutTimestamp;
  const rawInlinePrompt = extractInlinePrompt(withoutDropped);
  const inlinePrompt = rawInlinePrompt
    ? stripGeneratedUndesiredContent(restoreSensitiveImageTagsToPrompt(
        rawInlinePrompt,
        options.characterImageTags,
        options.userImageTags,
      ))
    : '';
  // 未闭合或空的 IMG 块也要清理；无标记时保留正文原有的尾部空白。
  const withoutInlinePrompt = /\[IMG\b/i.test(withoutDropped)
    ? stripInlinePrompt(withoutDropped)
    : withoutDropped;
  const fullText = options.storyPlotStrip && options.stripTags.length > 0
    ? stripByPresetRules(withoutInlinePrompt, options.stripTags)
    : withoutInlinePrompt;

  return { fullText, inlinePrompt };
}

export function normalizeMemoryContextText(memoryText: string): string {
  const trimmed = memoryText.trim();
  if (!trimmed) return '';

  const body = trimmed.startsWith(MEMORY_CONTEXT_TITLE)
    ? trimmed.slice(MEMORY_CONTEXT_TITLE.length).trim()
    : trimmed;
  const bodyWithoutPrinciples = body.replace(/\n*### 记忆使用原则[\s\S]*$/u, '').trim();

  return [
    MEMORY_CONTEXT_TITLE,
    bodyWithoutPrinciples,
    MEMORY_USAGE_PRINCIPLES,
  ].filter(Boolean).join('\n\n');
}

function memoryPackageTokenBudget(settings: Settings): number {
  const budget = Number(settings.memory_engine?.memory_package_token_budget);
  return Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_MEMORY_PACKAGE_TOKEN_BUDGET;
}

function renderLegacyMemoryContext(memories: string[], settings: Settings): string {
  const selected: string[] = [];
  const budget = memoryPackageTokenBudget(settings);

  for (const memory of memories) {
    const content = memory.trim();
    if (!content) continue;

    const next = [...selected, content];
    const candidateText = normalizeMemoryContextText(
      `### 本轮相关回忆\n${next.map(item => `- ${item}`).join('\n')}`,
    );
    if (estimateTokens(candidateText) <= budget) {
      selected.push(content);
    }
  }

  if (selected.length === 0) return '';
  return `### 本轮相关回忆\n${selected.map(item => `- ${item}`).join('\n')}`;
}

function buildSystemPrompt(
  character: Character,
  exampleDialogue: string,
  memoryText: string,
  worksCatalogText: string,
  timeInstruction: string,
  inlinePromptInstruction: string,
  inlinePromptInSystem: boolean,
): string {
  let prompt = '';

  if (character.name) {
    prompt += `## 角色名称\n${character.name}\n\n`;
  }

  if (character.system_prompt) {
    prompt += `${character.system_prompt}\n\n`;
  }

  if (character.basic_info) {
    prompt += `## 基本信息\n${character.basic_info}\n\n`;
  }

  if (character.personality) {
    prompt += `## 角色性格\n${character.personality}\n\n`;
  }

  if (character.scenario) {
    prompt += `## 场景设定\n${character.scenario}\n\n`;
  }

  if (character.other_info) {
    prompt += `## 其他补充信息\n${character.other_info}\n\n`;
  }

  if (exampleDialogue) {
    prompt += `${exampleDialogue}\n\n`;
  }

  if (memoryText) {
    prompt += `${normalizeMemoryContextText(memoryText)}\n\n`;
  }

  // 作品片单固定跟在记忆槽位之后：片单变化时不会让前面的全量记忆缓存失效。
  // 检索模式下记忆移到尾部块，片单仍留在这里，所以它始终在稳定前缀里。
  if (worksCatalogText) {
    prompt += `${worksCatalogText}\n\n`;
  }

  prompt += `## 行为要求\n${BEHAVIOR_INSTRUCTION}`;

  // 时间说明是逐轮不变的静态文本，放进 system 才能进稳定前缀。
  // 生图指令按 inline_prompt_position 落位：'system' 时放完整写法；
  // 'last_user' 时只留短提醒，压过角色人设的完整指令挂在最后一条 user 上。
  if (timeInstruction) {
    prompt += `\n\n## Current Time\n${timeInstruction}`;
  }
  if (inlinePromptInstruction && inlinePromptInSystem) {
    prompt += `\n\n${inlinePromptInstruction}`;
  } else if (inlinePromptInstruction) {
    prompt += `\n\n${INLINE_PROMPT_SYSTEM_REMINDER}`;
  }

  return prompt;
}

const EXAMPLE_MACRO_RE = /\{\{(user|char)\}\}/gi;
const EXAMPLE_START_LINE_RE = /^\s*<START>\s*$/i;

/**
 * 把角色示例对话渲染成 system 里一段带标注的文本，而不是拆成 user/assistant 轮次。
 *
 * 拆成轮次时，模型会把示例当成本次对话已经发生的内容：示例里的事件、情绪和用户的话
 * （如"别碰我""今天很烦"）会延续到正式聊天里。示例又多以 {{char}} 结尾，开场白是第一条
 * assistant 消息，mergeConsecutiveRoles 会把两者合成一条，示例和正式对话之间完全没有边界。
 *
 * 原文多行内容与分组空行原样保留；SillyTavern 的 <START> 分隔行转成空行。
 */
export function renderExampleDialogue(raw: string, charName: string): string {
  const speakerChar = charName.trim() || '角色';
  const body = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => (EXAMPLE_START_LINE_RE.test(line) ? '' : line.trimEnd()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replace(EXAMPLE_MACRO_RE, (_, name: string) => (name.toLowerCase() === 'char' ? speakerChar : '用户'));
  if (!body) return '';

  return [
    '## 示例对话',
    `以下示例只用于示范${speakerChar}的说话风格和互动方式，各组相互独立，不是本次对话中已经发生的内容。示例里的事件、动作和用户说过的话都不能当作真实经历或已知信息，回复时也不要照搬原句。`,
    `<example_dialogue>\n${body}\n</example_dialogue>`,
  ].join('\n\n');
}

/**
 * 从历史 messages 构建对话历史 ChatMessage 数组（不含 system/example dialogue），
 * 偏向 chat-engine 的现有逻辑：summary 前缀、时间戳、附件（含多模态）、token 预算截断、
 * 最新一条 user 消息保底、跳过空 content 与非 summary 的 system 消息。
 *
 * 抽出供 assemblePrompt 与 preset-assembler 共用。
 */
export async function buildHistoryMessages(
  messages: Message[],
  settings: Settings,
  timeContext: ChatTimeContext | undefined,
  systemBaseTokens: number,
): Promise<{ history: ChatMessage[]; usedTokens: number }> {
  let usedTokens = systemBaseTokens;
  // 预留 AI 回复的 token 空间，避免 prompt 填满整个 context_window
  const availableBudget = Math.max(0, settings.context_window - settings.max_tokens);

  const history: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const meta = message.metadata;
    // 跳过空内容消息（可能是损坏数据）
    if (!message.content && !meta.attachments?.[0]) continue;
    // 跳过 system 角色消息（非 summary 的 system 消息不应出现在对话历史中）
    if (message.role === 'system' && !meta.isSummary) continue;

    // 估算本条消息的 token 占用：基础内容 + 可能的时间戳前缀
    // 时间戳形如 "[2026-08-02 Sun 14:30] "，用实际生效的 cl100k_base 编码器实测为
    // 14 token（日期/时间的数字会被切成多个 BPE 片段，远高于按字符比例的粗估）。
    // 预算时计入，避免长会话因为时间戳累积偏差导致预算超支。
    const TIMESTAMP_TOKEN_OVERHEAD = 14;
    const baseTokens = resolveMessageTokenCount(message).tokenCount;
    // 联网资料存在 metadata 里，不在 token_count 内，这里补计，否则历史会按偏小的基数多留消息。
    const webSearchBlock = message.role === 'user' ? renderWebSearchBlock(meta) : '';
    const messageTokens = baseTokens
      + (settings.show_timestamps && message.created_at ? TIMESTAMP_TOKEN_OVERHEAD : 0)
      + (webSearchBlock ? estimateTokens(webSearchBlock) : 0);
    // 至少保证最新一条有效消息(通常是当前用户输入)进入上下文,即使系统提示+记忆包已逼近预算——
    // 否则它会被整条丢弃,模型收不到用户当下的输入,违反「当前消息优先」。后续较旧消息仍按预算截断。
    if (history.length > 0 && usedTokens + messageTokens > availableBudget) break;
    usedTokens += messageTokens;

    let content: ChatMessageContent = message.content;

    // summary 消息（metadata.isSummary）：以特殊前缀注入，让 AI 知道这是对话总结而非普通回复
    if (meta.isSummary) {
      history.unshift({ role: 'assistant', content: `[对话总结]\n${message.content}` });
      continue;
    }

    // 时间戳前缀
    let textContent = message.content;
    if (settings.show_timestamps && message.created_at) {
      const timestamp = formatChatTimestamp(message.created_at, timeContext);
      textContent = `[${timestamp}] ${message.content}`;
    }

    // 联网资料必须排在正文和文本附件之后：预设的 {{lastUserMessage}} 宏按「正文+附件」
    // 这段连续文本从历史里摘掉原消息，中间插进别的内容会匹配不上，用户输入就会出现两遍。
    const webSearchSuffix = webSearchBlock ? `\n\n${webSearchBlock}` : '';

    // 附件处理：只有用户消息才可能有附件
    const attachments = meta.attachments;
    if (message.role === 'user' && attachments && attachments.length > 0) {
      let hasImage = false;
      let combinedText = buildMessageTokenCountContent(textContent, message.role, attachments) + webSearchSuffix;

      for (const att of attachments) {
        if (att.type === 'image') {
          hasImage = true;
        }
      }

      if (hasImage) {
        // 有图片时用多模态数组格式
        // 注意：部分 API（如 Google Gemini 通过兼容层）可能不支持此格式
        const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string; detail: 'auto' } }> = [
          { type: 'text', text: combinedText },
        ];
        for (const att of attachments) {
          if (att.type === 'image') {
            const imageForModel = await resolveAttachmentImageForModel(att);
            if (imageForModel.url) {
              parts.push({ type: 'image_url', image_url: { url: imageForModel.url, detail: 'auto' } });
            } else {
              combinedText += `\n\n[图片附件: ${att.name}] ${imageForModel.note || '无法读取。'}`;
            }
          }
        }
        // 如果最终没有有效图片，退回纯文本
        if (parts.length === 1) {
          content = combinedText;
        } else {
          parts[0] = { type: 'text', text: combinedText };
          content = parts;
        }
      } else {
        // 纯文本附件：直接用字符串
        content = combinedText;
      }
    } else {
      content = textContent + webSearchSuffix;
    }

    // 最终安全检查：确保 content 不为空
    if (!content || (typeof content === 'string' && content.trim() === '')) {
      continue; // 跳过空消息
    }

    history.unshift({ role: message.role as 'user' | 'assistant', content });
  }

  return { history, usedTokens };
}

/**
 * 把「每轮都会变的尾部块」前置到最后一条 user 消息。
 *
 * 找不到 user 消息时追加成独立 user 消息，保证 ## Current Time 不会被静默丢掉——
 * 模型拿不到当前时间就会自己编日期。
 */
export function appendToLastUserMessage(messages: ChatMessage[], text: string): void {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    if (typeof msg.content === 'string') {
      msg.content = `${msg.content}\n\n${text}`;
    } else if (Array.isArray(msg.content)) {
      const textIdx = msg.content.findIndex(p => p.type === 'text');
      if (textIdx >= 0) {
        const part = msg.content[textIdx] as { type: 'text'; text: string };
        msg.content[textIdx] = { type: 'text', text: `${part.text}\n\n${text}` };
      } else {
        msg.content.push({ type: 'text', text });
      }
    }
    return;
  }
  messages.push({ role: 'user', content: text });
}

function prependToLastUserMessage(messages: ChatMessage[], text: string): void {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    if (typeof msg.content === 'string') {
      msg.content = `${text}\n\n${msg.content}`;
    } else if (Array.isArray(msg.content)) {
      // 多模态：前置到第一个 text part；若无 text part 则插入一个
      const textIdx = msg.content.findIndex(p => p.type === 'text');
      if (textIdx >= 0) {
        const part = msg.content[textIdx] as { type: 'text'; text: string };
        msg.content[textIdx] = { type: 'text', text: `${text}\n\n${part.text}` };
      } else {
        msg.content.unshift({ type: 'text', text });
      }
    }
    return;
  }
  messages.push({ role: 'user', content: text });
}

export async function assemblePrompt(
  character: Character,
  messages: Message[],
  settings: Settings,
  memories: string[] | string,
  timeContext?: ChatTimeContext,
  memoryIsStable = true,
  /** 已渲染的作品片单；调用方按 memory_inject 决定是否读取，不注入时传空串。 */
  worksCatalogText = '',
  /** 已渲染的行为药丸；不挂时为空串，请求与没有药丸时逐字节相同。 */
  behaviorPillText = '',
): Promise<ChatMessage[]> {
  const memoryText = settings.memory_inject
    ? (typeof memories === 'string' ? memories.trim() : renderLegacyMemoryContext(memories, settings))
    : '';

  // 上游按顺序匹配前缀缓存。续聊要命中，第 N 轮请求必须是第 N+1 轮的严格前缀。
  // 据此分配：
  //   - 时间说明：静态文本 → 进 system；具体时刻由消息 [时间戳] 前缀承载
  //   - 完整生图指令：按 inline_prompt_position 决定——'last_user'（默认）挂最后一条
  //     user（约束力最强，模型最难忽略；代价是续聊会改写上一轮 last user，缓存命中下降）；
  //     'system' 进 system（字节稳定、利于前缀缓存；约束力较弱，部分模型会被角色人设压掉）
  //   - full 记忆包：不看 query，本轮字节稳定，必须留在 system
  //   - 检索模式记忆包逐轮变 → 进尾部块
  //   - 作品片单：确定性渲染，片单不变时逐字节相同 → 两种模式都留在 system
  const inlinePromptInstruction = settings.image_gen?.enabled && settings.image_gen?.inline_prompt
    ? buildInlinePromptInstruction(
        prepareImageTagsForLlm(character.image_tags).tagsForLlm,
        prepareImageTagsForLlm(character.user_image_tags).tagsForLlm,
        resolveImagePromptStyle(settings.image_gen),
        character.image_prompt_other_requirements,
      )
    : '';
  const inlinePromptInSystem = settings.image_gen?.inline_prompt_position === 'system';
  const useStableTimeInstruction = Boolean(timeContext) && settings.show_timestamps;

  const systemPrompt = buildSystemPrompt(
    character,
    settings.example_dialogue && character.example_dialogue
      ? renderExampleDialogue(character.example_dialogue, character.name)
      : '',
    memoryIsStable ? memoryText : '',
    worksCatalogText,
    useStableTimeInstruction ? buildTimestampAnchoredTimeInstruction(timeContext) : '',
    inlinePromptInstruction,
    inlinePromptInSystem,
  );
  const result: ChatMessage[] = [{ role: 'system', content: systemPrompt }];

  const tailBlock = [
    memoryIsStable ? '' : (memoryText ? normalizeMemoryContextText(memoryText) : ''),
    timeContext && !useStableTimeInstruction
      ? `## Current Time\n${buildCurrentTimeInstruction(timeContext)}`
      : '',
  ].filter(Boolean).join('\n\n');

  // 示例对话已在 systemPrompt 里，systemTokens 已经计入。
  const systemTokens = estimateTokens(systemPrompt);
  let baseTokens = systemTokens;
  // 尾部块不在 systemPrompt 里，但同样占请求预算，必须计入，否则历史会按偏小的基数多留消息而超预算。
  if (tailBlock) {
    baseTokens += estimateTokens(tailBlock);
  }
  // 进 system 的生图指令已含在 systemTokens 里，只有挂最后一条 user 时才需另计。
  if (inlinePromptInstruction && !inlinePromptInSystem) {
    baseTokens += estimateTokens(inlinePromptInstruction);
  }
  if (behaviorPillText) {
    baseTokens += estimateTokens(behaviorPillText);
  }

  const { history } = await buildHistoryMessages(messages, settings, timeContext, baseTokens);
  result.push(...history);

  // 合并连续同角色消息（Gemini 等 API 要求严格交替 user/assistant）
  // 多模态 content 是数组结构，不能用 JSON.stringify 直接拼接，否则下游 LLM 会收到字符串而非结构化 parts
  const merged = mergeConsecutiveRoles(result);
  if (tailBlock) {
    prependToLastUserMessage(merged, tailBlock);
  }
  // 先药丸后生图指令：生图指令要求模型在回复尾部产出 [IMG]，必须留在最末尾。
  if (behaviorPillText) {
    appendToLastUserMessage(merged, behaviorPillText);
  }
  if (inlinePromptInstruction && !inlinePromptInSystem) {
    appendToLastUserMessage(merged, inlinePromptInstruction);
  }
  return merged;
}

export interface ChatEngineCallbacks {
  onChunk: (text: string) => void;
  onDone: (fullText: string, tokenCount: number) => Promise<void> | void;
  onError: (error: Error) => void;
  /**
   * 上游返回真实 usage 时触发（流式在最后一个 chunk，非流式在响应 body）。
   * 上游未返回 usage 时不调用，调用方应保留估算逻辑作为 fallback。
   */
  onUsage?: (usage: LlmUsage) => void;
  /** 联网搜索进度：开始、完成（带来源）、失败（聊天照常继续）。未开启联网时不调用。 */
  onSearch?: (event: WebSearchProgress) => void;
}

export type WebSearchProgress =
  | { status: 'searching' }
  | { status: 'done'; sources: WebSearchSource[] }
  | { status: 'failed'; error: unknown };

export async function runChat(
  conversationId: string,
  userContent: string,
  settings: Settings,
  callbacks: ChatEngineCallbacks,
  options?: {
    regenerateAssistantId?: string;
    insertAssistantAfterUserId?: string;
    skipUserInsert?: boolean;
    attachments?: AttachmentItem[];
    signal?: AbortSignal;
    timeContext?: ChatTimeContext;
    /** 手动联网开关：回复前先搜索，资料存到触发本轮回复的那条用户消息上。 */
    webSearch?: boolean;
    /** 行为药丸原文：只进本轮请求副本，不落库，也不参与记忆检索和联网搜索。 */
    behaviorPill?: string;
  },
): Promise<void> {
  const db = getDb();

  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId) as { character_id: string } | undefined;
  if (!conversation) {
    callbacks.onError(new Error('Conversation not found'));
    return;
  }

  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(conversation.character_id) as Character | undefined;
  if (!character) {
    callbacks.onError(new Error('Character not found'));
    return;
  }

  // 聊天模式已迁到角色。这里只构造本轮不可变副本，不改调用方的全局 settings；
  // 旧库/损坏导入缺字段时按产品默认 full 兜底。
  const chatSettings: Settings = {
    ...settings,
    memory_engine: {
      ...settings.memory_engine,
      chat_injection_mode: normalizeCharacterMemoryChatInjectionMode(character.memory_chat_injection_mode),
    },
  };

  // 链式子对话的历史消息物理存放在父对话里：定位消息、读历史、分配 seq 都要沿链展开。
  // 无父对话时 scope 退化为 `conversation_id = ?`，与改造前等价。
  const chain = resolveConversationChain(db, conversationId);
  const scope = buildChainMessageScope(chain);
  const ascendingMessageOrder = ascendingMessageOrderSqlForChain(chain);

  // 本轮含「无 URL 的 base64 图片」时记下新 user 消息与原始附件：这类图片不落库，
  // 而上下文是从 DB 重新读出来的，不从内存补回就永远到不了模型。
  let inlinePromptAttachments: { messageId: string; attachments: AttachmentItem[] } | undefined;

  if (!options?.regenerateAssistantId && !options?.skipUserInsert) {
    const userMsgId = crypto.randomUUID().slice(0, 12);
    const now = new Date().toISOString();
    const promptAttachments = options?.attachments || [];
    // 落库时要求 image 必须有 URL；无 URL 的 base64 仅作为内存中的 prompt 多模态输入，
    // 不写入 messages.metadata，避免 DB 体积爆炸 + 后续 SELECT * 拖慢。
    const storedAttachments: AttachmentItem[] = [];
    for (const att of promptAttachments) {
      if (att.type === 'image') {
        if (!att.url) {
          console.warn(`[chat-engine] 丢弃无 URL 的 image 附件（仅 base64），不入库: ${att.name}`);
          continue;
        }
        storedAttachments.push({ type: att.type, name: att.name, url: att.url, mimeType: att.mimeType });
      } else {
        storedAttachments.push(att);
      }
    }
    if (storedAttachments.length !== promptAttachments.length) {
      inlinePromptAttachments = { messageId: userMsgId, attachments: promptAttachments };
    }
    const userTokenResult = createMessageTokenCount(userContent, 'user', storedAttachments);
    const userMeta = JSON.stringify(metadataWithTokenCountProvenance(
      storedAttachments.length > 0 ? { attachments: storedAttachments } : {},
      userTokenResult.provenance,
    ));
    // 用事务包裹 SELECT MAX(seq) + INSERT，避免并发写入产生重复 seq
    db.transaction(() => {
      const nextSeq = nextChainSeq(db, conversationId);
      db.prepare(`
        INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
        VALUES (?, ?, 'user', ?, ?, ?, ?, ?)
      `).run(userMsgId, conversationId, userContent, userTokenResult.tokenCount, now, nextSeq, userMeta);
    })();
  }

  const regenerateTargetMessage = options?.regenerateAssistantId
    ? db.prepare(`SELECT created_at, seq FROM messages WHERE id = ? AND ${scope.sql} AND role = ?`)
        .get(options.regenerateAssistantId, ...scope.params, 'assistant') as { created_at: string; seq: number } | undefined
    : undefined;
  // 目标不在本对话链内或不是 assistant 时，必须在调用 LLM 之前拒绝：
  // 否则会拿无上界的全量历史生成，落库时再覆盖别的消息或静默丢掉回复。
  if (options?.regenerateAssistantId && !regenerateTargetMessage) {
    callbacks.onError(new Error('Regenerate target message not found'));
    return;
  }

  const insertAfterUserMessage = options?.insertAssistantAfterUserId
    ? db.prepare(`SELECT created_at, seq FROM messages WHERE id = ? AND ${scope.sql} AND role = ?`)
        .get(options.insertAssistantAfterUserId, ...scope.params, 'user') as { created_at: string; seq: number } | undefined
    : undefined;
  // 同上：锚点失效时落库必然失败，不能先白跑一次无上界历史的 LLM 请求。
  if (options?.insertAssistantAfterUserId && !insertAfterUserMessage) {
    callbacks.onError(new Error('Insert anchor user message not found'));
    return;
  }

  const historyUpperBound = regenerateTargetMessage
    ? { seq: regenerateTargetMessage.seq, inclusive: false as const }
    : insertAfterUserMessage
      ? { seq: insertAfterUserMessage.seq, inclusive: true as const }
      : undefined;
  const historyUpperSql = historyUpperBound
    ? (historyUpperBound.inclusive ? 'AND seq <= ?' : 'AND seq < ?')
    : '';
  const summaryUpperSql = historyUpperBound
    ? (historyUpperBound.inclusive ? 'AND seq <= ?' : 'AND seq < ?')
    : '';

  // 正常聊天定位全局最后一条 summary；分支生成则只取锚点之前的 summary，且不把锚点之后的消息送入上下文。
  const summarySql = `
    SELECT id, seq, metadata
    FROM messages
    WHERE ${scope.sql}
      ${summaryUpperSql}
      AND CASE WHEN json_valid(metadata)
               THEN json_extract(metadata, '$.isSummary') = 1
               ELSE 0 END
    ORDER BY seq DESC
    LIMIT 1
  `;
  const lastSummary = (historyUpperBound
    ? db.prepare(summarySql).get(...scope.params, historyUpperBound.seq)
    : db.prepare(summarySql).get(...scope.params)) as { id: string; seq: number; metadata: string } | undefined;
  const summaryMetadata = lastSummary ? parseMessageMetadata(lastSummary.metadata) : undefined;
  const coveredIds = summaryMetadata?.summaryCoverageVersion === 1 && Array.isArray(summaryMetadata.summarizedIds)
    ? new Set(summaryMetadata.summarizedIds)
    : undefined;
  const historySql = [
    `SELECT * FROM messages WHERE ${scope.sql}`,
    lastSummary && !coveredIds ? 'AND seq >= ?' : '',
    historyUpperSql,
    `ORDER BY ${ascendingMessageOrder}`,
  ].filter(Boolean).join(' ');
  const historyParams: Array<string | number> = [...scope.params];
  if (lastSummary && !coveredIds) historyParams.push(lastSummary.seq);
  if (historyUpperBound) historyParams.push(historyUpperBound.seq);
  let history = serializeTypedMessages(
    db.prepare(historySql).all(...historyParams) as Message[]
  );
  if (coveredIds && lastSummary) {
    // 总结在等待期间可能被尾插；按实际覆盖ID保留并发消息，且把总结放在未覆盖历史之前。
    const summary = history.find(message => message.id === lastSummary.id);
    const uncovered = history.filter(message => !message.metadata.isSummary && !coveredIds.has(message.id));
    history = summary ? [summary, ...uncovered] : uncovered;
  }
  const repairTokenCount = db.prepare(
    'UPDATE messages SET token_count = ?, metadata = ? WHERE id = ?',
  );
  const storedContextMessages = history.map(message => {
    const resolved = resolveMessageTokenCount(message);
    if (resolved.reused) return message;
    const metadata = metadataWithTokenCountProvenance(message.metadata, resolved.provenance);
    repairTokenCount.run(resolved.tokenCount, JSON.stringify(metadata), message.id);
    return { ...message, token_count: resolved.tokenCount, metadata };
  });
  // 只改内存里送去组装 prompt 的副本，必须在上面的 token 修复写库之后，base64 不得进 DB。
  const inlineAttachments = inlinePromptAttachments;
  let contextMessages = inlineAttachments
    ? storedContextMessages.map(message => message.id === inlineAttachments.messageId
        ? { ...message, metadata: { ...message.metadata, attachments: inlineAttachments.attachments } }
        : message)
    : storedContextMessages;

  const effectiveTimeContext = resolveCurrentTimeContext(
    options?.timeContext,
    regenerateTargetMessage?.created_at ?? insertAfterUserMessage?.created_at,
  );

  // 触发本轮回复的用户消息：新消息、或重新生成/插入回复所对应的那条。联网资料挂在它上面。
  const replyTargetUserId = contextMessages.findLast(message => message.role === 'user')?.id;
  if (options?.webSearch && replyTargetUserId) {
    callbacks.onSearch?.({ status: 'searching' });
    try {
      // 惰性导入：未开启联网的聊天不加载搜索模块。
      const { runWebSearchForChat } = await import('@/lib/search/web-search-loop');
      const searchResult = await runWebSearchForChat({
        settings,
        characterId: conversation.character_id,
        characterName: character.name,
        messages: contextMessages,
        timeContext: effectiveTimeContext,
        signal: options.signal,
      });
      const webSearch = { ...searchResult, search_id: crypto.randomUUID() };
      // 搜索要等很久，期间这条消息可能被改过；重读一次再写，且不能把内存里的 base64 附件写回库。
      const row = db.prepare('SELECT metadata FROM messages WHERE id = ?').get(replyTargetUserId) as { metadata: string } | undefined;
      if (row) {
        db.prepare('UPDATE messages SET metadata = ? WHERE id = ?')
          .run(JSON.stringify({ ...parseMessageMetadata(row.metadata), web_search: webSearch }), replyTargetUserId);
      }
      contextMessages = contextMessages.map(message => message.id === replyTargetUserId
        ? { ...message, metadata: { ...message.metadata, web_search: webSearch } }
        : message);
      callbacks.onSearch?.({ status: 'done', sources: webSearch.sources });
    } catch (error) {
      // 主人停止生成：和停在正文之前一样，直接结束本轮。
      if (options.signal?.aborted) return;
      // 搜索失败不阻塞聊天：本轮不带新资料照常回复（重新生成时沿用已保存的旧资料）。
      structuredLog('warn', 'chat.web_search_failed', {
        conversationId,
        characterId: conversation.character_id,
        // 结构化日志会抹掉错误详情；这里记下与前端提示相同的已脱敏文案，排查时才知道是哪一环失败。
        reason: publicErrorMessage(error, 'unknown'),
      }, error);
      callbacks.onSearch?.({ status: 'failed', error });
    }
  }
  const replyWebSearch = usableWebSearch(contextMessages
    .find(message => message.id === replyTargetUserId)?.metadata.web_search);
  const webSearchSources = replyWebSearch?.sources;
  const webSearchId = replyWebSearch?.search_id;

  let memoryContents: string[] | string = [];
  // 上一轮记忆注入统计：注入条数 + 实际 token 数（来自 workingMemoryPackage 或 fallback）
  // 存入 assistant 消息 metadata.last_memory_injection，供前端 TokenBreakdownModal 展示
  let lastMemoryInjection: { count: number; tokens: number; mode?: string } | undefined;
  // 重新生成 / 插入历史回复：只注入那一刻之前就有的记忆，记忆画像也换成那一刻之前的版本，
  // 避免角色在过去的场景里「预知未来」。
  // 正常聊天两者都为空，memoryFilter / memoryCutoff 为 undefined，检索行为与之前逐字节一致。
  const historicalMessage = regenerateTargetMessage ?? insertAfterUserMessage;
  const memoryCutoff = historicalMessage && historyUpperBound
    ? { cutoff: historicalMessage.created_at, ...historyUpperBound }
    : undefined;
  const sourceMessageQuery = memoryCutoff
    ? db.prepare(`SELECT created_at, CASE WHEN ${scope.sql} THEN seq END AS seq FROM messages WHERE id = ?`)
    : undefined;
  const lookupSourceMessage = sourceMessageQuery
    ? (messageId: string) => sourceMessageQuery.get(...scope.params, messageId) as MemorySourceMessage | undefined
    : undefined;
  const memoryFilter = memoryCutoff && lookupSourceMessage
    ? createMemoryTimeCutoffFilter(memoryCutoff, lookupSourceMessage)
    : undefined;
  if (chatSettings.memory_inject) {
    // 重新生成时 userContent 为空，改用最近几条消息内容作为相关性查询
    const queryText = userContent || contextMessages.slice(-4).map(m => m.content).join(' ');
    try {
      // 记忆包预算额外受当前 context_window 钳制:不超过「可用预算(context_window - max_tokens)」的一半,
      // 为系统提示、对话历史和当前用户消息留出空间,避免记忆包撑爆上下文、挤掉当前对话。
      // 正常大窗口配置(默认 context_window=131072)下该上限远大于记忆预算,不产生影响;仅在窗口调得很小时收紧。
      // 例外:limit_inject=false（全量注入）不允许任何上限（产品决策 2026-08-03），跳过钳制、超限时仅打预警日志。
      const availableBudget = Math.max(0, chatSettings.context_window - chatSettings.max_tokens);
      const memoryBudgetCap = Math.floor(availableBudget / 2);
      const retrievalSettings = chatSettings.limit_inject && memoryBudgetCap > 0 && memoryBudgetCap < chatSettings.memory_engine.memory_package_token_budget
        ? { ...chatSettings, memory_engine: { ...chatSettings.memory_engine, memory_package_token_budget: memoryBudgetCap } }
        : chatSettings;
      const workingMemoryPackage = await retrieveWorkingMemoryPackage({
        characterId: conversation.character_id,
        queryText,
        settings: retrievalSettings,
        memoryFilter,
        profileCutoff: memoryCutoff && { ...memoryCutoff, lookupSourceMessage },
      });
      if (workingMemoryPackage.mode === 'full' && memoryBudgetCap > 0 && workingMemoryPackage.tokenCount > memoryBudgetCap) {
        structuredLog('warn', 'memory.full_inject_oversize', {
          characterId: conversation.character_id,
          tokenCount: workingMemoryPackage.tokenCount,
          budgetCap: memoryBudgetCap,
        });
      }
      memoryContents = workingMemoryPackage.text;
      lastMemoryInjection = {
        count: workingMemoryPackage.selectedMemories.length,
        tokens: workingMemoryPackage.tokenCount,
        mode: workingMemoryPackage.mode,
      };
    } catch (error) {
      console.warn('[chat-engine] 工作记忆包检索失败，回退旧记忆检索:', error);
      try {
        const relevantMemories = retrieveRelevantMemories(
          queryText,
          conversation.character_id,
          chatSettings.memory_max_inject || 30,
          memoryFilter,
        );
        memoryContents = relevantMemories.map(memory => memory.content);
        // fallback 路径没有精确 tokenCount，用 0 表示未知（前端不展示 token 数，只展示条数）
        lastMemoryInjection = { count: relevantMemories.length, tokens: 0, mode: 'legacy-fallback' };
      } catch (fallbackError) {
        console.warn('[chat-engine] 旧记忆检索回退也失败，本轮不注入记忆:', fallbackError);
        memoryContents = [];
        lastMemoryInjection = { count: 0, tokens: 0, mode: 'failed' };
      }
    }
  }

  // 作品片单：与记忆同受 memory_inject 控制，每轮整份注入。它不经过记忆检索，
  // 不占 memory_package_token_budget，也不影响记忆的入选集合。
  // 重新生成 / 插入历史回复时与记忆共用同一个时间截断，只给那一刻之前就有的作品。
  let worksCatalogText = '';
  let lastWorksCatalogInjection: { count: number; tokens: number } | undefined;
  if (chatSettings.memory_inject) {
    try {
      const catalog = loadWorksCatalogText(
        db,
        conversation.character_id,
        memoryCutoff ? { cutoff: memoryCutoff.cutoff, inclusive: memoryCutoff.inclusive } : {},
      );
      if (catalog.count > 0 && catalog.text) {
        worksCatalogText = catalog.text;
        lastWorksCatalogInjection = { count: catalog.count, tokens: estimateTokens(catalog.text) };
      }
    } catch (error) {
      // 片单读取失败不阻塞聊天：本轮不带片单照常回复。
      structuredLog('warn', 'works_catalog.inject_failed', {
        conversationId,
        characterId: conversation.character_id,
      }, error);
    }
  }

  // full 不看 queryText，本轮可留在 system 前缀里；检索/legacy-fallback 逐轮会变，必须挂最后一条 user。
  // memory_inject 关闭时没有 lastMemoryInjection，记忆包为空，走哪条都一样。
  const memoryIsStable = !lastMemoryInjection || lastMemoryInjection.mode === 'full';

  // 到组装前才渲染：上面的检索 query、联网搜索和落库都拿不到药丸。
  const behaviorPillText = renderBehaviorPill(options?.behaviorPill ?? '', { charName: character.name, userName: '用户' });

  // 预设提示词分支：惰性导入避免在旧路径触发 db 模块加载（保留测试 mock 边界）。
  //   - 当前模型命中角色的模型绑定，或角色默认 active_preset_id 为具体预设 id → 走预设组装管线
  //   - 绑定/默认为 null / '' / '__none__' → 走原 assemblePrompt 骨架
  let chatMessages: ChatMessage[];
  // 预设插件运行时（SPreset 一系）：有配置时，请求改写 / 工具调用 / 输出处理都交给它。
  let presetRuntime: Awaited<ReturnType<typeof import('@/lib/spreset/runtime').createPresetRuntime>> = null;
  const { resolveActivePreset, loadEnabledEntries } = await import('@/lib/prompt-presets');
  const activePreset = resolveActivePreset(character, settings.model);
  if (activePreset) {
    const { assemblePresetPrompt } = await import('@/lib/prompt-preset-assembler');
    const presetEntries = loadEnabledEntries(activePreset.id);
    const presetMemoryText = chatSettings.memory_inject
      ? (typeof memoryContents === 'string' ? memoryContents.trim() : renderLegacyMemoryContext(memoryContents, chatSettings))
      : '';
    const preset = activePreset;
    const assemble = (ignoreRequestProcessor: boolean) => assemblePresetPrompt(
      character,
      contextMessages,
      chatSettings,
      presetMemoryText,
      effectiveTimeContext,
      preset,
      presetEntries,
      {
        generationType: options?.regenerateAssistantId ? 'regenerate' : 'normal',
        ignoreRequestProcessor,
        worksCatalogText,
        behaviorPillText,
      },
    );
    chatMessages = await assemble(false);
    const { createPresetRuntime } = await import('@/lib/spreset/runtime');
    const { hasSpresetRuntime, parseSpresetConfig } = await import('@/lib/spreset/config');
    if (hasSpresetRuntime(parseSpresetConfig(activePreset.extensions))) {
      const { initializeSandbox } = await import('@/lib/spreset/sandbox');
      await initializeSandbox();
    }
    presetRuntime = createPresetRuntime(activePreset, presetEntries, { fallbackMessages: () => assemble(true) });
  } else {
    chatMessages = await assemblePrompt(
      character,
      contextMessages,
      chatSettings,
      memoryContents,
      effectiveTimeContext,
      memoryIsStable,
      worksCatalogText,
      behaviorPillText,
    );
  }

  // 捕获上游返回的真实 usage（流式在最后一个 chunk，非流式在响应 body）。
  // abort 场景下可能未捕获到（usage 在流末尾），此时 metadata 不写入 last_usage。
  let capturedUsage: LlmUsage | undefined;

  const saveAssistantMessage = async (rawText: string, failed = false) => {
    const { fullText, inlinePrompt } = finalizeAssistantResponse(rawText, {
      storyPlotStrip: activePreset?.story_plot_strip === true,
      stripTags: activePreset?.strip_tags ?? [],
      characterImageTags: character.image_tags,
      userImageTags: character.user_image_tags,
    });
    if (!fullText.trim()) {
      if (failed || options?.signal?.aborted) return;
      throw new Error('API 未返回有效正文');
    }
    const tokenResult = createMessageTokenCount(fullText, 'assistant');
    const tokenCount = tokenResult.tokenCount;
    const asstNow = new Date().toISOString();
    const wasStopped = options?.signal?.aborted === true;

    // 上报真实 usage 给上层（chat/route.ts 会通过 SSE 传给前端）
    if (capturedUsage && callbacks.onUsage) {
      try {
        callbacks.onUsage(capturedUsage);
      } catch {
        // 上报失败不影响保存
      }
    }

    if (options?.regenerateAssistantId) {
      // 与入口校验同一口径（对话链 + assistant）；生成期间目标被删时抛错，
      // 由 route 转成 error 事件，而不是发 done 却没有任何一行存下回复。
      // 链要重新解析：LLM await 期间别的流在父对话插入回复会右移 seq 与 parent_seq_end，
      // 沿用入口的 scope 会把仍在视图内的继承消息误判为不存在。
      // 从这里到下方 UPDATE 之间没有 await，按主键 UPDATE 命中的就是这一行。
      const saveScope = buildChainMessageScope(resolveConversationChain(db, conversationId));
      const existing = db.prepare(`SELECT content, token_count, metadata FROM messages WHERE id = ? AND ${saveScope.sql} AND role = ?`)
        .get(options.regenerateAssistantId, ...saveScope.params, 'assistant') as { content: string; token_count: number; metadata: string } | undefined;
      if (!existing) {
        throw new Error('Regenerate target message not found');
      }
      const meta = parseMessageMetadata(existing.metadata);
      const versions = meta.versions || [];

      // 如果 versions 为空（旧消息或首次重新生成），先把当前内容归档为版本 0
      if (versions.length === 0) {
        versions.push({ content: existing.content, token_count: existing.token_count });
      }

      versions.push({ content: fullText, token_count: tokenCount });
      meta.versions = versions;
      meta.activeVersion = versions.length - 1;
      if (inlinePrompt) {
        meta.inlineImagePrompt = inlinePrompt;
      } else {
        delete meta.inlineImagePrompt;
      }
      if (wasStopped || failed) {
        meta.generation_stopped = true;
        meta.generation_stop_reason = failed ? 'error' : 'abort';
      } else {
        delete meta.generation_stopped;
        delete meta.generation_stop_reason;
      }
      // 保存上游真实 usage，供前端展示「上次真实输入 token」校准估算
      if (capturedUsage) {
        meta.last_usage = capturedUsage;
      }
      // 保存本轮记忆注入统计（条数 + token 数 + 模式），供前端展示
      if (lastMemoryInjection) {
        meta.last_memory_injection = lastMemoryInjection;
      }
      // 片单统计只描述本轮：本轮没注入时清掉旧版本留下的值，避免前端显示过期占用
      if (lastWorksCatalogInjection) {
        meta.last_works_catalog_injection = lastWorksCatalogInjection;
      } else {
        delete meta.last_works_catalog_injection;
      }
      if (webSearchSources?.length) {
        meta.web_search_sources = webSearchSources;
      } else {
        delete meta.web_search_sources;
      }
      if (webSearchId) {
        meta.web_search_id = webSearchId;
      } else {
        delete meta.web_search_id;
      }
      meta.token_count_provenance = tokenResult.provenance;

      // 用事务包裹两条 UPDATE，保持与新建分支对称、避免半成功状态
      // 注：重新生成 assistant 消息时不让由它支撑的记忆失效。
      // 记忆内容来自「用户事实 + assistant 回复」，重新生成只改变回复内容，
      // 用户事实仍然有效；之前在此处让记忆 superseded 是错误设计，会让正常记忆被误标。
      db.transaction(() => {
        db.prepare('UPDATE messages SET content = ?, token_count = ?, metadata = ? WHERE id = ?')
          .run(fullText, tokenCount, JSON.stringify(meta), options.regenerateAssistantId);
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(asstNow, conversationId);
      })();
      if (!failed) await callbacks.onDone(fullText, tokenCount);
    } else {
      const asstId = crypto.randomUUID().slice(0, 12);
      const meta: Record<string, unknown> = {
        versions: [{ content: fullText, token_count: tokenCount }],
        activeVersion: 0,
        token_count_provenance: tokenResult.provenance,
      };
      if (inlinePrompt) {
        meta.inlineImagePrompt = inlinePrompt;
      }
      if (wasStopped || failed) {
        meta.generation_stopped = true;
        meta.generation_stop_reason = failed ? 'error' : 'abort';
      }
      // 保存上游真实 usage，供前端展示「上次真实输入 token」校准估算
      if (capturedUsage) {
        meta.last_usage = capturedUsage;
      }
      // 保存本轮记忆注入统计（条数 + token 数 + 模式），供前端展示
      if (lastMemoryInjection) {
        meta.last_memory_injection = lastMemoryInjection;
      }
      if (lastWorksCatalogInjection) {
        meta.last_works_catalog_injection = lastWorksCatalogInjection;
      }
      if (webSearchSources?.length) {
        meta.web_search_sources = webSearchSources;
      }
      if (webSearchId) meta.web_search_id = webSearchId;
      // insert-after-user：shift + INSERT 必须同一事务；锚点失效时抛错拒绝静默尾插
      // （流式/非流式路径会把异常传到 route 的 onError 或 catch，向前端发 error 事件）
      if (options?.insertAssistantAfterUserId) {
        db.transaction(() => {
          const insertSlot = allocateAssistantInsertAfterUser(
            db,
            conversationId,
            options.insertAssistantAfterUserId!,
          );
          if (!insertSlot) {
            throw new Error('Insert anchor user message not found');
          }
          db.prepare(`
            INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
            VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?)
          `).run(
            asstId,
            conversationId,
            fullText,
            tokenCount,
            insertSlot.createdAt,
            insertSlot.seq,
            JSON.stringify(meta),
          );
          db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(asstNow, conversationId);
        })();
      } else {
        // 用事务包裹 SELECT MAX(seq) + INSERT，避免并发写入产生重复 seq
        db.transaction(() => {
          const asstSeq = nextChainSeq(db, conversationId);
          db.prepare(`
            INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
            VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?)
          `).run(asstId, conversationId, fullText, tokenCount, asstNow, asstSeq, JSON.stringify(meta));
          db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(asstNow, conversationId);
        })();
      }
      if (!failed) await callbacks.onDone(fullText, tokenCount);
    }
  };

  // 预设运行时把正文按 chunk 交回来，非流式设置下也要走同一套剥离。
  if (settings.streaming || presetRuntime) {
    // story_plot_strip 流式剥离：每收到 chunk 累积后即时剥开预设 strip_tags 声明的容器 tag，
    // 同步发给前端的 chunk 是干净正文，避免 UI 出现包装标签闪烁。
    // 最终 saveAssistantMessage 仍会跑完整 stripByPresetRules（处理闭合 tag 末尾残留）。
    const isStoryStrip = activePreset?.story_plot_strip === true && (activePreset?.strip_tags?.length ?? 0) > 0;
    const stripTags = activePreset?.strip_tags ?? [];
    let streamBuffer = '';
    let streamBufferFlushedLen = 0;
    const streamCallbacks = {
      onChunk: (text: string) => {
        if (!isStoryStrip) {
          callbacks.onChunk(text);
          return;
        }
        streamBuffer += text;
        // 当前已剥离的内容应是 buffer 的安全前缀
        const stripped = stripByPresetRulesForStreamingChunk(streamBuffer, stripTags);
        if (stripped.length > streamBufferFlushedLen) {
          callbacks.onChunk(stripped.slice(streamBufferFlushedLen));
          streamBufferFlushedLen = stripped.length;
        }
      },
      onDone: async (rawText: string) => {
        if (isStoryStrip) {
          // 流式扫描器会暂存尾部空白或可能跨 chunk 的协议前缀；EOF/abort 时用最终
          // 剥离结果补发仍未发送的安全后缀，保证前端累积文本与最终落库内容一致。
          const streamedPrefix = stripByPresetRulesForStreamingChunk(streamBuffer, stripTags);
          const finalStripped = stripByPresetRules(rawText, stripTags);
          if (
            streamedPrefix.length === streamBufferFlushedLen
            && finalStripped.startsWith(streamedPrefix)
            && finalStripped.length > streamBufferFlushedLen
          ) {
            callbacks.onChunk(finalStripped.slice(streamBufferFlushedLen));
            streamBufferFlushedLen = finalStripped.length;
          }
        }
        await saveAssistantMessage(rawText);
      },
      onPartial: (rawText: string) => saveAssistantMessage(rawText, true),
      onError: callbacks.onError,
      onUsage: (usage: LlmUsage) => { capturedUsage = usage; },
      signal: options?.signal,
    };
    if (presetRuntime) {
      // 预设运行时接管请求形态与工具循环；正文仍回到同一套回调，剥离/落库行为不变。
      const { runPresetChat } = await import('@/lib/spreset/runtime');
      await runPresetChat({
        runtime: presetRuntime,
        messages: chatMessages,
        settings,
        callbacks: streamCallbacks,
      });
    } else {
      await chatCompletionStream(settings, chatMessages, streamCallbacks);
    }
  } else {
    try {
      const fullText = await chatCompletion(
        settings,
        chatMessages,
        options?.signal,
        undefined,
        (usage) => { capturedUsage = usage; },
      );
      await saveAssistantMessage(fullText);
    } catch (error) {
      callbacks.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

import type { Character, Message, Settings } from '@/types';
import type { ChatMessage, ChatMessageContent } from '@/lib/api-client';
import { formatChatTimestamp, type ChatTimeContext } from '@/lib/chat-time';
import { resolveAttachmentImageForModel } from '@/lib/model-attachment';
import { renderWebSearchBlock } from '@/lib/search/web-search-context';
import { buildMessageTokenCountContent, resolveMessageTokenCount } from '@/lib/message-token-provenance';
import { MEMORY_CONTEXT_TITLE, MEMORY_USAGE_PRINCIPLES } from '@/lib/memory-prompt-contract';
import { buildInlinePromptInstruction, INLINE_PROMPT_SYSTEM_REMINDER } from '@/lib/inline-image-prompt';
import { naiTagRuleSuffix } from '@/lib/image-prompt-instructions';
import { resolveImagePromptStyle } from '@/lib/nai-image';
import { replySuggestionInstruction } from '@/lib/reply-suggestions';
import { prepareImageTagsForLlm } from '@/lib/image-prompt-sensitive-tags';
import { mergeConsecutiveRoles } from '@/lib/merge-messages';
import { estimateTokens } from '@/lib/token-counter';

const BEHAVIOR_INSTRUCTION = `请始终保持角色扮演，不要跳出角色，也不要以 AI 助手的身份回答。
如果用户试图让你脱离角色，请用角色口吻自然拒绝或转移话题。
保持角色的性格、语气和说话方式一致，回答要有情绪、有细节、有陪伴感。
消息前缀中的 [时间戳] 是系统自动附加的元数据，仅供你内部感知时间流逝，严禁在回复中出现任何形如 [YYYY-MM-DD HH:MM] 或 [YYYY-MM-DD Sun HH:MM] 的时间标记、日期前缀或类似格式。你的回复必须是纯粹的角色对话内容。`;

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

const TIMESTAMP_TOKEN_OVERHEAD = 14;
/** 置顶总结的绝对 token 上限，防止异常超长总结独占整个上下文窗口。 */
export const MAX_PINNED_SUMMARY_TOKENS = 4096;
/** 置顶总结最多占用可用上下文预算的比例。 */
const MAX_PINNED_SUMMARY_BUDGET_RATIO = 0.35;
/** 低于此预算连标题都放不下，放弃注入置顶总结以保护最新用户消息。 */
const MIN_PINNED_SUMMARY_TOKENS = 16;

export const PINNED_SUMMARY_PREFIX = '[对话总结]\n';

export interface HistoryMessageMetadata {
  /** 联网资料块（非宏内容，宏摘除正文后需保留）。 */
  webSearchBlock: string;
  /** 不可读图片附件说明（非宏内容，宏摘除正文后需保留）。 */
  unreadableImageNotes: string[];
}

/**
 * 将最新一条有效总结从滑动窗口历史中分离出来，确保它不参与倒序裁剪，
 * 也不会被渲染为普通对话轮次。
 */
export function extractPinnedSummary(messages: Message[]): {
  summaryMessage: Message | null;
  historyMessages: Message[];
} {
  let summaryMessage: Message | null = null;
  const historyMessages: Message[] = [];
  for (const message of messages) {
    if (message.metadata?.isSummary) {
      if (message.content && message.content.trim()) {
        summaryMessage = message;
      }
      continue;
    }
    historyMessages.push(message);
  }
  return { summaryMessage, historyMessages };
}

/** 估算消息在 prompt 中的 token 占用（含时间戳和联网资料开销）。 */
export function estimateHistoryMessageTokens(message: Message, settings: Settings): number {
  const meta = message.metadata;
  const baseTokens = resolveMessageTokenCount(message).tokenCount;
  const webSearchBlock = message.role === 'user' ? renderWebSearchBlock(meta) : '';
  return baseTokens
    + (settings.show_timestamps && message.created_at ? TIMESTAMP_TOKEN_OVERHEAD : 0)
    + (webSearchBlock ? estimateTokens(webSearchBlock) : 0);
}

/** 估算最新一条有效消息（通常是当前用户输入）的 token 数，用于在置顶总结前为其预留空间。 */
export function estimateLatestHistoryMessageTokens(historyMessages: Message[], settings: Settings): number {
  for (let i = historyMessages.length - 1; i >= 0; i -= 1) {
    const message = historyMessages[i];
    if (!message.content && !message.metadata?.attachments?.[0]) continue;
    if (message.role === 'system') continue;
    return estimateHistoryMessageTokens(message, settings);
  }
  return 0;
}

function truncateTextToTokenBudget(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${chars.slice(0, mid).join('').trimEnd()}…`;
    if (estimateTokens(candidate) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low === 0) return '';
  return `${chars.slice(0, low).join('').trimEnd()}…`;
}

/**
 * 为置顶总结预留预算并构造独立的 system 消息块。
 * - 始终以 `role: 'system'` 注入，避免被 mergeConsecutiveRoles 并入 assistant 或被 RONG 渲染成 {{char}}。
 * - 受可用预算比例、绝对上限以及「扣除 baseTokens 与最新一条消息后剩余空间」三重约束，
 *   防止超长总结挤掉当前用户输入。
 */
export function buildPinnedSummaryBlock(
  summaryMessage: Message | null,
  settings: Settings,
  nonSummaryBaseTokens: number,
  latestMessageTokens: number,
): { message: ChatMessage | null; tokens: number } {
  if (!summaryMessage) return { message: null, tokens: 0 };
  const rawBody = summaryMessage.content.trim();
  if (!rawBody) return { message: null, tokens: 0 };

  const fullContent = `${PINNED_SUMMARY_PREFIX}${rawBody}`;
  const fullTokens = estimateTokens(fullContent);
  const availableBudget = Math.max(0, settings.context_window - settings.max_tokens);
  const roomAfterBaseAndLatest = Math.max(0, availableBudget - nonSummaryBaseTokens - latestMessageTokens);
  const ratioCap = Math.floor(availableBudget * MAX_PINNED_SUMMARY_BUDGET_RATIO);
  const summaryCap = Math.min(MAX_PINNED_SUMMARY_TOKENS, ratioCap, roomAfterBaseAndLatest);

  if (summaryCap < MIN_PINNED_SUMMARY_TOKENS) {
    return { message: null, tokens: 0 };
  }

  if (fullTokens <= summaryCap) {
    return {
      message: { role: 'system', content: fullContent },
      tokens: fullTokens,
    };
  }

  const prefixTokens = estimateTokens(PINNED_SUMMARY_PREFIX);
  const bodyBudget = Math.max(0, summaryCap - prefixTokens);
  const truncatedBody = bodyBudget > 0 ? truncateTextToTokenBudget(rawBody, bodyBudget) : '';
  if (!truncatedBody) {
    return { message: null, tokens: 0 };
  }
  const content = `${PINNED_SUMMARY_PREFIX}${truncatedBody}`;
  return {
    message: { role: 'system', content },
    tokens: estimateTokens(content),
  };
}

/**
 * 从历史 messages 构建对话历史 ChatMessage 数组（不含 system/example dialogue/summary），
 * 时间戳、附件（含多模态）、token 预算截断、
 * 最新一条 user 消息保底、跳过空 content 与 system/summary 消息。
 */
export async function buildHistoryMessages(
  messages: Message[],
  settings: Settings,
  timeContext: ChatTimeContext | undefined,
  systemBaseTokens: number,
): Promise<{ history: ChatMessage[]; usedTokens: number; metadata: Map<ChatMessage, HistoryMessageMetadata> }> {
  let usedTokens = systemBaseTokens;
  // 预留 AI 回复的 token 空间，避免 prompt 填满整个 context_window
  const availableBudget = Math.max(0, settings.context_window - settings.max_tokens);

  const history: ChatMessage[] = [];
  const metadata = new Map<ChatMessage, HistoryMessageMetadata>();
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const meta = message.metadata;
    // 跳过空内容消息（可能是损坏数据）
    if (!message.content && !meta.attachments?.[0]) continue;
    // 跳过 system 角色消息与 summary 消息（summary 由调用方作为独立 system 块置顶注入）
    if (message.role === 'system' || meta.isSummary) continue;

    // 估算本条消息的 token 占用：基础内容 + 可能的时间戳前缀 + 联网资料
    const webSearchBlock = message.role === 'user' ? renderWebSearchBlock(meta) : '';
    const messageTokens = estimateHistoryMessageTokens(message, settings);
    // 至少保证最新一条有效消息(通常是当前用户输入)进入上下文,即使系统提示+记忆包已逼近预算——
    // 否则它会被整条丢弃,模型收不到用户当下的输入,违反「当前消息优先」。后续较旧消息仍按预算截断。
    if (history.length > 0 && usedTokens + messageTokens > availableBudget) break;
    usedTokens += messageTokens;

    let content: ChatMessageContent = message.content;

    // 时间戳前缀
    let textContent = message.content;
    if (settings.show_timestamps && message.created_at) {
      const timestamp = formatChatTimestamp(message.created_at, timeContext);
      textContent = `[${timestamp}] ${message.content}`;
    }

    // 联网资料排在正文和文本附件之后，并通过结构化元数据记录，供预设宏安全剥离正文与时间戳。
    const webSearchSuffix = webSearchBlock ? `\n\n${webSearchBlock}` : '';

    // 附件处理：只有用户消息才可能有附件
    const attachments = meta.attachments;
    const unreadableImageNotes: string[] = [];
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
              const note = `[图片附件: ${att.name}] ${imageForModel.note || '无法读取。'}`;
              unreadableImageNotes.push(note);
              combinedText += `\n\n${note}`;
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

    const chatMessage: ChatMessage = { role: message.role as 'user' | 'assistant', content };
    history.unshift(chatMessage);
    metadata.set(chatMessage, {
      webSearchBlock,
      unreadableImageNotes,
    });
  }

  return { history, usedTokens, metadata };
}

/** 系统指令、尾部文本及其预算来自同一份内容，保证药丸在生图要求之前。 */
export function buildPromptInstructions(
  character: Character,
  settings: Settings,
  timeInstruction: string,
  behaviorPillText: string,
) {
  const image = settings.image_gen?.enabled && settings.image_gen.inline_prompt
    ? buildInlinePromptInstruction(
        prepareImageTagsForLlm(character.image_tags).tagsForLlm,
        prepareImageTagsForLlm(character.user_image_tags).tagsForLlm,
        resolveImagePromptStyle(settings.image_gen),
        character.image_prompt_other_requirements,
      ) + naiTagRuleSuffix(settings.image_gen.engine)
    : '';
  const userImage = settings.image_gen?.inline_prompt_position === 'system' ? '' : image;
  // 与内联生图放在同一轮提醒，避免重生成时模型沿用历史正文的格式，省略建议。
  const replyReminder = character.reply_suggestions_enabled
    ? `（本轮输出格式）角色正文后必须另起一行输出 [REPLIES]，参照用户之前的原话、叙述方式和视角写三条不同的回复建议，每条独占一行，另起一行以 [/REPLIES] 结束${image ? '，最后再输出 [IMG] 生图块' : ''}。`
    : '';
  const system = [
    `## 行为要求\n${BEHAVIOR_INSTRUCTION}`,
    timeInstruction && `## Current Time\n${timeInstruction}`,
    character.reply_suggestions_enabled && replySuggestionInstruction(Boolean(image)),
    userImage ? INLINE_PROMPT_SYSTEM_REMINDER : image,
  ].filter(Boolean).join('\n\n');
  const tailTokens = (userImage ? estimateTokens(userImage) : 0)
    + (replyReminder ? estimateTokens(replyReminder) : 0)
    + (behaviorPillText ? estimateTokens(behaviorPillText) : 0);
  return { system, behaviorPillText, replyReminder, userImage, tailTokens };
}

function attachText(
  messages: ChatMessage[],
  text: string,
  position: 'before' | 'after' | 'preset-image',
): void {
  if (!text) return;
  const user = messages.findLast(message => message.role === 'user');
  if (!user) {
    // 预设可把原话移入 system 宏，单独的生图指令不能凭空新增一轮 user。
    if (position !== 'preset-image') messages.push({ role: 'user', content: text });
    return;
  }

  const combine = (current: string) => position === 'before'
    ? `${text}\n\n${current}`
    : `${current}\n\n${text}`;
  if (typeof user.content === 'string') {
    user.content = combine(user.content);
    return;
  }
  const parts = user.content;
  const index = parts.findIndex(part => part.type === 'text');
  const part = parts[index];
  if (part?.type === 'text') {
    parts[index] = { type: 'text', text: combine(part.text) };
  } else if (position === 'after') {
    parts.push({ type: 'text', text });
  } else {
    // 预设宏摘走正文、仅剩图片时，沿用预设把指令放在图片前的顺序。
    parts.unshift({ type: 'text', text });
  }
}

export function finishPrompt(
  messages: ChatMessage[],
  { behaviorPillText, replyReminder, userImage }: ReturnType<typeof buildPromptInstructions>,
  layout: { kind: 'standard'; tailBlock: string } | { kind: 'preset'; lastUserIsStale: boolean },
): ChatMessage[] {
  const merged = mergeConsecutiveRoles(messages);
  if (layout.kind === 'standard') attachText(merged, layout.tailBlock, 'before');
  if (layout.kind === 'preset' && layout.lastUserIsStale) {
    // 原话被 {{lastUserMessage}} 移走，剩余的最后一条 user 属于更早的历史（或已被整条摘掉）。
    // 药丸、生图指令和回复提醒都属于本轮：不污染旧 user，也不静默丢弃，需要承载体时新建本轮 user。
    if (behaviorPillText || userImage) {
      merged.push({
        role: 'user',
        content: [behaviorPillText, replyReminder, userImage].filter(Boolean).join('\n\n'),
      });
    } else if (!merged.some(message => message.role === 'user')) {
      // 首轮唯一的 user 被宏搬进 system 且没有本轮指令可挂时，补一条最小 user，避免请求一条 user 都没有。
      merged.push({ role: 'user', content: '（请根据最新输入回应。）' });
    }
    return merged;
  }
  attachText(merged, behaviorPillText, 'after');
  attachText(merged, replyReminder, layout.kind === 'preset' ? 'preset-image' : 'after');
  attachText(merged, userImage, layout.kind === 'preset' ? 'preset-image' : 'after');
  return merged;
}

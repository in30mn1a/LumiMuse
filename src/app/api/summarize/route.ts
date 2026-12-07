import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { getDb } from '@/lib/db';
import { Message, Character } from '@/types';
import { applyBackgroundSystemPrompt } from '@/lib/background-system-prompt';
import {
  normalizeCharacterTaskModels,
  resolveCharacterTaskSystemPrompt,
  withGlobalTaskModelPrompts,
} from '@/lib/character-task-models';
import { buildBackgroundChatExtraBody, loadSettings, resolveBackgroundConfig } from '@/lib/settings';
import { upstreamStreamError, REASONING_SAFE_MAX_TOKENS, sanitizeUpstreamError } from '@/lib/api-client';
import { createMessageTokenCount, metadataWithTokenCountProvenance } from '@/lib/message-token-provenance';
import { safeFetch } from '@/lib/ssrf-guard';
import { parseSseStream } from '@/lib/sse-parser';
import { serializeTypedMessages } from '@/lib/messages';
import { formatZodFieldErrors, summarizeBodySchema } from '@/lib/schemas';
import { publicErrorMessage } from '@/lib/public-error';
import { readMemoryProfile, renderMemoryProfile } from '@/lib/memory-profile';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  nextChainSeq,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import {
  BackgroundLlmTimeoutError,
  runWithBackgroundLlmDeadline,
} from '@/lib/background-llm-deadline';

export async function POST(request: NextRequest) {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = summarizeBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 }
    );
  }

  const { conversation_id } = parsed.data;
  if (!conversation_id) {
    return NextResponse.json({ error: 'Missing conversation_id' }, { status: 400 });
  }

  const db = getDb();

  // 读取设置
  const settings = loadSettings();

  // 获取对话和角色信息
  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversation_id) as { character_id: string; title: string } | undefined;
  if (!conversation) {
    return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  }

  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(conversation.character_id) as Character | undefined;
  if (!character) {
    return NextResponse.json({ error: 'Character not found' }, { status: 404 });
  }

  // 获取所有消息（链式子对话要沿 parent 链展开，历史消息物理存在父对话里）
  const chain = resolveConversationChain(db, conversation_id);
  const scope = buildChainMessageScope(chain);
  const allMessages = serializeTypedMessages(
    db.prepare(
      `SELECT * FROM messages WHERE ${scope.sql} ORDER BY ${ascendingMessageOrderSqlForChain(chain)}`
    ).all(...scope.params) as Message[]
  );

  // 新总结沿用累计覆盖集合，保留生成期间新增或后来插入的未覆盖消息。
  const lastSummaryIdx = allMessages.findLastIndex(m => m.metadata.isSummary === true);
  const previousSummary = lastSummaryIdx >= 0 ? allMessages[lastSummaryIdx] : undefined;
  const coveredIds = new Set<string>(previousSummary?.metadata.summaryCoverageVersion === 1
    && Array.isArray(previousSummary.metadata.summarizedIds)
    ? previousSummary.metadata.summarizedIds.filter((id): id is string => typeof id === 'string')
    : allMessages.slice(0, Math.max(0, lastSummaryIdx)).map(message => message.id));
  if (previousSummary) coveredIds.add(previousSummary.id);
  const messagesToSummarize = allMessages.filter(message =>
    !coveredIds.has(message.id) && (message.role === 'user' || message.role === 'assistant'));

  if (messagesToSummarize.length < 2) {
    return NextResponse.json({ error: '消息太少，暂时不需要总结' }, { status: 400 });
  }

  // 读取当前角色的记忆画像
  const profile = readMemoryProfile(conversation.character_id, db);
  const renderedProfile = profile ? renderMemoryProfile(profile) : '';

  // 拼接角色的完整人设背景与当前记忆画像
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

  // 构建总结提示词
  const convText = messagesToSummarize
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .map(m => `${m.role === 'user' ? '你' : character.name}: ${m.content}`)
    .join('\n\n');

  const summaryPrompt = `你是一个对话总结助手。请结合以下提供的人设背景和记忆画像，根据对话内容，以角色 ${character.name} 的第一人称口吻，生成一份仅供 ${character.name} 自己阅读的内心备忘日记，格式如下：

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

  try {
    // 使用流式调用收集完整内容（兼容性更好）
    // 客户端断开连接时同步取消上游请求，避免 reader 泄漏
    const taskTarget = {
      character: withGlobalTaskModelPrompts(db, normalizeCharacterTaskModels(character)),
      kind: 'background' as const,
    };
    const bgConfig = resolveBackgroundConfig(settings, taskTarget);
    if (!bgConfig.api_base || !bgConfig.model) {
      return NextResponse.json({ error: '请先配置 LLM API' }, { status: 400 });
    }
    const backgroundExtraBody = buildBackgroundChatExtraBody(bgConfig.model, taskTarget);
    const summaryMessages = applyBackgroundSystemPrompt(
      [{ role: 'user', content: summaryPrompt }],
      resolveCharacterTaskSystemPrompt(taskTarget, bgConfig.model),
    );
    const summaryContent = await runWithBackgroundLlmDeadline(
      settings.memory_background_timeout_ms,
      async signal => {
        const response = await safeFetch(`${bgConfig.api_base}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bgConfig.api_key}`,
          },
          body: JSON.stringify({
            model: bgConfig.model,
            messages: summaryMessages,
            max_tokens: Math.max(settings.max_tokens || 0, REASONING_SAFE_MAX_TOKENS),
            temperature: settings.temperature,
            stream: true,
            ...(backgroundExtraBody ?? {}),
          }),
          signal,
        });

        if (!response.ok) {
          const text = await response.text();
          throw new Error(`LLM API error ${response.status}: ${sanitizeUpstreamError(text, bgConfig.api_key)}`);
        }

        if (!response.body) {
          throw new Error('LLM 未返回响应体');
        }

        // 读取流式响应，累积完整内容
        const reader = response.body.getReader();
        let content = '';
        try {
          await parseSseStream(reader, ({ text, raw }) => {
            const error = upstreamStreamError(raw, bgConfig.api_key);
            if (error) throw error;
            if (text) content += text;
          }, { signal });
        } finally {
          // 无论正常结束还是异常都释放 reader
          try { await reader.cancel(); } catch { /* ignore */ }
        }
        return content;
      },
      request.signal,
    );

    if (!summaryContent.trim()) {
      throw new Error('总结内容为空，模型未返回有效内容');
    }

    // 将总结作为特殊消息存入数据库（role = 'summary'）
    // MAX(seq)+INSERT 必须与 chat-engine 一样包在事务里，避免总结进行中用户继续聊天时拿到重复 seq。
    // LLM 调用已在事务外完成；事务内只做同步 DB 写入。
    const summaryId = crypto.randomUUID().slice(0, 12);
    const now = new Date().toISOString();
    const tokenResult = createMessageTokenCount(summaryContent, 'system');
    const tokenCount = tokenResult.tokenCount;
    const summarizedIds = [...new Set([...coveredIds, ...messagesToSummarize.map(m => m.id)])];
    const meta = metadataWithTokenCountProvenance(
      { summarizedIds, isSummary: true, summaryCoverageVersion: 1 },
      tokenResult.provenance,
    );

    let nextSeq = 0;
    const saved = db.transaction(() => {
      const latestChain = resolveConversationChain(db, conversation_id);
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
        || JSON.stringify(latestSummary?.metadata.summarizedIds) !== JSON.stringify(previousSummary.metadata.summarizedIds))) return false;
      nextSeq = nextChainSeq(db, conversation_id);
      db.prepare(`
        INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
        VALUES (?, ?, 'system', ?, ?, ?, ?, ?)
      `).run(summaryId, conversation_id, summaryContent, tokenCount, now, nextSeq, JSON.stringify(meta));
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversation_id);
      return true;
    })();
    if (!saved) {
      return NextResponse.json({ error: '总结期间对话内容已更新，请重新总结', code: 'SUMMARY_CONFLICT' }, { status: 409 });
    }

    const summaryMessage: Message = {
      id: summaryId,
      conversation_id,
      role: 'system',
      content: summaryContent,
      token_count: tokenCount,
      created_at: now,
      metadata: meta,
    };

    return NextResponse.json({ ok: true, message: summaryMessage, summarizedCount: messagesToSummarize.length });
  } catch (err) {
    if (err instanceof BackgroundLlmTimeoutError) {
      return NextResponse.json(
        { error: '总结请求超过服务器处理时限', code: 'UPSTREAM_TIMEOUT' },
        { status: 504 },
      );
    }
    if (request.signal.aborted) {
      return NextResponse.json({ error: '请求已取消' }, { status: 499 });
    }
    // 上游 LLM 错误（throw 前已 sanitizeUpstreamError 脱敏）透传；
    // DB / 意外异常收口为固定文案，避免 SQL 与本地路径泄漏。
    return NextResponse.json({ error: publicErrorMessage(err, '总结失败') }, { status: 500 });
  }
}

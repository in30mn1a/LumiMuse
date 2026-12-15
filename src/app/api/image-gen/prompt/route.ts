import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { Message } from '@/types';
import { prepareBackgroundTask } from '@/lib/background-llm';
import { loadSettings } from '@/lib/settings';
import { formatZodFieldErrors, imagePromptBodySchema } from '@/lib/schemas';
import { BackgroundLlmTimeoutError } from '@/lib/background-llm-deadline';
import { structuredLog } from '@/lib/structured-log';
import { publicErrorMessage } from '@/lib/public-error';
import { resolveMessageScope } from '@/lib/conversation-chain';
import { prepareStandaloneImagePrompt, type ImagePromptCharacter } from '@/lib/standalone-image-prompt';

/**
 * AI 生成图片 prompt — 根据对话上下文和角色信息生成适合文生图的英文标签
 * POST body: { conversation_id: string; message_id?: string; user_hint?: string }
 * - message_id: 触发生图的消息 ID，取该消息及之前共 10 条作为上下文
 * - user_hint: 额外补充说明（最高优先级）
 * 返回: { prompt: string; negative_prompt: string }
 */
export async function POST(request: NextRequest) {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = imagePromptBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 }
    );
  }

  const { conversation_id, message_id, user_hint } = parsed.data;

  try {
    if (!conversation_id) {
      return NextResponse.json({ error: '缺少 conversation_id' }, { status: 400 });
    }

    const db = getDb();
    const settings = loadSettings();

    // 获取对话信息
    const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversation_id) as { character_id: string } | undefined;
    if (!conversation) {
      return NextResponse.json({ error: '对话不存在' }, { status: 404 });
    }

    // 获取角色信息（含 image_tags）
    const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(conversation.character_id) as ImagePromptCharacter | undefined;
    const task = prepareBackgroundTask({ db, settings, characterRow: character, task: 'image_prompt' });
    if (!task) {
      return NextResponse.json({ error: '请先配置 LLM API' }, { status: 400 });
    }

    // 获取消息上下文：基于触发生图的消息，取该消息及之前共 10 条
    // 链式子对话的历史消息在父对话里，范围要沿 parent 链展开
    const scope = resolveMessageScope(db, conversation_id);
    let messages: Pick<Message, 'role' | 'content'>[];
    if (message_id) {
      // 先找到目标消息的 seq
      const targetMsg = db.prepare(
        `SELECT seq FROM messages WHERE id = ? AND ${scope.sql}`
      ).get(message_id, ...scope.params) as { seq: number } | undefined;
      if (targetMsg) {
        messages = db.prepare(
          `SELECT role, content FROM messages WHERE ${scope.sql} AND role IN ('user','assistant') AND seq <= ? ORDER BY seq DESC LIMIT 10`
        ).all(...scope.params, targetMsg.seq) as Pick<Message, 'role' | 'content'>[];
      } else {
        messages = [];
      }
    } else {
      // 兜底：取最新 10 条
      messages = db.prepare(
        `SELECT role, content FROM messages WHERE ${scope.sql} AND role IN ('user','assistant') ORDER BY seq DESC LIMIT 10`
      ).all(...scope.params) as Pick<Message, 'role' | 'content'>[];
    }
    messages.reverse();

    const prompt = prepareStandaloneImagePrompt({
      imageGen: settings.image_gen,
      character,
      messages,
      userHint: user_hint,
    });
    const result = await task.complete(prompt.messages, request.signal);
    return NextResponse.json({ prompt: prompt.parse(result), negative_prompt: '' });
  } catch (err) {
    if (err instanceof BackgroundLlmTimeoutError) {
      return NextResponse.json(
        { error: '生成 prompt 超过服务器处理时限', code: 'UPSTREAM_TIMEOUT' },
        { status: 504 },
      );
    }
    if (request.signal?.aborted) {
      return NextResponse.json({ error: '请求已取消' }, { status: 499 });
    }
    structuredLog('error', 'image.prompt.failed', {
      requestId: request.headers?.get('x-request-id') ?? undefined,
      operation: 'generate_prompt',
      status: 'failed',
    }, err);
    return NextResponse.json(
      // 上游 LLM 错误（chatCompletion 抛出前已脱敏）透传；DB / 意外异常收口
      { error: publicErrorMessage(err, '生成 prompt 失败') },
      { status: 500 }
    );
  }
}

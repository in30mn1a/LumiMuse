import { NextRequest, NextResponse } from 'next/server';
import { DEFAULT_IMAGE_GEN_SETTINGS, type ImageGenSettings } from '@/types';
import { generateImage, ImageGenerationInputError, type ImageGenerationIO } from '@/lib/image-generation';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, imageGenBodySchema } from '@/lib/schemas';
import { structuredLog } from '@/lib/structured-log';
import { publicErrorMessage } from '@/lib/public-error';

export async function handleImageGeneration(
  request: NextRequest,
  loadImageSettings: () => ImageGenSettings,
  io?: ImageGenerationIO,
) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;
  const { override } = body.data;
  if (override !== undefined && (!override || typeof override !== 'object' || Array.isArray(override))) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const settings = loadImageSettings();
  if (!settings.enabled) {
    return NextResponse.json({ error: '生图功能未启用，请先在设置中开启' }, { status: 400 });
  }

  const parsed = imageGenBodySchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const { prompt, negative_prompt, character_id } = parsed.data;
  if (!prompt) {
    return NextResponse.json({ error: '缺少 prompt' }, { status: 400 });
  }

  const cfg = { ...DEFAULT_IMAGE_GEN_SETTINGS, ...settings, ...parsed.data.override };
  try {
    const url = await generateImage(cfg, {
      prompt, negativePrompt: negative_prompt, characterId: character_id, signal: request.signal,
    }, io);
    return NextResponse.json({ url });
  } catch (err) {
    if (err instanceof ImageGenerationInputError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    structuredLog('error', 'image.generation.failed', {
      requestId: request.headers?.get('x-request-id') ?? undefined,
      engine: cfg.engine,
      operation: 'generate',
      status: 'failed',
    }, err);
    return NextResponse.json({ error: publicErrorMessage(err, '生图失败') }, { status: 500 });
  }
}

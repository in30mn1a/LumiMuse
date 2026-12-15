import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ImageGenSettings } from '@/types';
import { GENERATED_CHARACTER_ID_PATTERN, getPublicRoot } from '@/lib/character-file-utils';
import { detectImageFormat } from '@/lib/image-format';
import { scheduleLongTimeout } from '@/lib/long-timeout';
import { createImageClient, MAX_IMAGE_SIZE, type ImageGenerationIO } from './client';
import { engines } from './engines';

export type { ImageGenerationIO } from './client';

const MAX_COMFYUI_WORKFLOW_SIZE = 64 * 1024;

export class ImageGenerationInputError extends Error {}

interface ImageRequest {
  prompt: string;
  negativePrompt?: string;
  characterId?: string;
  signal?: AbortSignal;
}

async function persistImage(buffer: Buffer, characterId = '', publicRoot = getPublicRoot()) {
  if (!buffer.length) throw new Error('图片数据为空');
  if (buffer.length > MAX_IMAGE_SIZE) {
    throw new Error(`图片过大: ${buffer.length} 字节超过上限 ${MAX_IMAGE_SIZE}`);
  }
  const format = detectImageFormat(buffer, 'generated');
  if (!format) throw new Error('未识别的图片格式（仅支持 PNG / JPEG / WEBP）');

  const dir = path.join(publicRoot, 'generated', characterId);
  await mkdir(dir, { recursive: true });
  const filename = `${randomUUID()}.${format === 'jpeg' ? 'jpg' : format}`;
  // 图片在请求中生成，构建时无需追踪动态输出路径。
  await writeFile(path.join(/* turbopackIgnore: true */ dir, filename), buffer);
  return characterId
    ? `/api/files/generated/${characterId}/${filename}`
    : `/api/files/generated/${filename}`;
}

export async function generateImage(
  cfg: ImageGenSettings,
  { prompt, negativePrompt = '', characterId, signal: clientSignal }: ImageRequest,
  io: ImageGenerationIO = {},
): Promise<string> {
  if (characterId !== undefined && !GENERATED_CHARACTER_ID_PATTERN.test(characterId)) {
    throw new ImageGenerationInputError('Invalid generated character directory');
  }
  if (!Object.hasOwn(engines, cfg.engine)) {
    throw new ImageGenerationInputError(`不支持的引擎: ${cfg.engine}`);
  }
  if (cfg.engine === 'comfyui' && cfg.comfyui_workflow) {
    const bytes = Buffer.byteLength(cfg.comfyui_workflow, 'utf8');
    if (bytes > MAX_COMFYUI_WORKFLOW_SIZE) {
      throw new ImageGenerationInputError(`ComfyUI 工作流过大: ${bytes} 字节超过上限 ${MAX_COMFYUI_WORKFLOW_SIZE}`);
    }
  }

  const engine = engines[cfg.engine];
  const timeout = Number(cfg.generate_timeout_ms);
  const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : 120_000;
  const controller = new AbortController();
  const signal = clientSignal ? AbortSignal.any([controller.signal, clientSignal]) : controller.signal;
  const clear = scheduleLongTimeout(() => controller.abort(), timeoutMs);
  try {
    const client = createImageClient(engine.label, signal, io);
    const buffer = await engine.generate({ cfg, prompt, negativePrompt, client });
    signal.throwIfAborted();
    return persistImage(buffer, characterId, io.publicRoot);
  } catch (err) {
    if (signal.aborted || (err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message)))) {
      throw new Error(`${engine.label} 出图超时或已取消（上游响应过慢、达到设置时限或客户端已断开）`);
    }
    throw err;
  } finally {
    clear();
  }
}

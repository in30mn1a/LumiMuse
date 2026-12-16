import { Readable } from 'node:stream';
import JSZip from 'jszip';
import type { ImageGenSettings } from '@/types';
import { buildNaiGenerateRequest, NAI_OFFICIAL_GENERATE_URL, resolveNaiCustomGenerateUrl } from '@/lib/nai-image';
import { MAX_IMAGE_SIZE, parseJson, type ImageClient } from './client';

interface Generation {
  cfg: ImageGenSettings;
  prompt: string;
  negativePrompt: string;
  client: ImageClient;
}

function decodeBase64(base64: string): Buffer {
  if (typeof base64 !== 'string') throw new Error('图片数据格式错误');
  const approxDecodedSize = Math.floor((base64.length * 3) / 4);
  if (approxDecodedSize > MAX_IMAGE_SIZE) {
    throw new Error(`图片过大: 约 ${approxDecodedSize} 字节超过上限 ${MAX_IMAGE_SIZE}`);
  }
  return Buffer.from(base64, 'base64');
}

async function generateSD({ cfg, prompt, negativePrompt, client }: Generation) {
  const fullPrompt = cfg.quality_tags ? `${cfg.quality_tags}, ${prompt}` : prompt;
  const fullNeg = negativePrompt || cfg.sd_negative_prompt;

  const body = {
    prompt: fullPrompt,
    negative_prompt: fullNeg,
    steps: cfg.sd_steps,
    cfg_scale: cfg.sd_cfg_scale,
    width: cfg.sd_width,
    height: cfg.sd_height,
    sampler_name: cfg.sd_sampler,
    batch_size: 1,
    n_iter: 1,
  };

  const url = `${cfg.sd_url.replace(/\/$/, '')}/sdapi/v1/txt2img`;
  const response = await client.post(url, body);
  const data = await client.json<{ images?: string[] }>(response);
  const base64 = data?.images?.[0];
  if (!base64) throw new Error('SD WebUI 未返回图片');
  return decodeBase64(base64);
}

async function generateNAI({ cfg, prompt, negativePrompt, client }: Generation) {
  const isCustom = cfg.engine === 'nai_custom';
  const url = isCustom ? resolveNaiCustomGenerateUrl(cfg.nai_custom_url) : NAI_OFFICIAL_GENERATE_URL;
  const apiKey = isCustom ? cfg.nai_custom_api_key : cfg.nai_api_key;
  const response = await client.post(url, buildNaiGenerateRequest(prompt, negativePrompt, cfg), apiKey);
  const buffer = await client.readImageResponse(response);

  if (response.headers.get('content-type')?.includes('application/json')) {
    const data = parseJson<{ output?: string[] }>(buffer, client.label);
    if (data?.output?.[0]) return decodeBase64(data.output[0]);
  }

  // 非 ZIP 直接按图片处理。ZIP 取第一个非目录条目，不信任上游文件名或解压大小。
  if (buffer.length < 4 || buffer.readUInt32BE(0) !== 0x504b0304) return buffer;
  const zip = await JSZip.loadAsync(buffer).catch(() => {
    throw new Error(`${client.label} zip 格式错误`);
  });
  const entry = Object.values(zip.files).find(file => !file.dir);
  if (!entry) throw new Error(`${client.label} zip 中未找到图片文件`);

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of new Readable().wrap(entry.nodeStream())) {
    client.signal.throwIfAborted();
    total += chunk.length;
    if (total > MAX_IMAGE_SIZE) throw new Error(`图片过大: ${total} 字节超过上限 ${MAX_IMAGE_SIZE}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function replaceWorkflowPromptPlaceholders(value: unknown, replacements: Record<string, string>): unknown {
  if (typeof value === 'string') {
    return Object.entries(replacements).reduce(
      (text, [placeholder, replacement]) => text.split(placeholder).join(replacement),
      value,
    );
  }
  if (Array.isArray(value)) {
    return value.map(item => replaceWorkflowPromptPlaceholders(item, replacements));
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, replaceWorkflowPromptPlaceholders(nested, replacements)]),
    );
  }
  return value;
}

function buildDefaultComfyWorkflow(prompt: string, negPrompt: string, cfg: ImageGenSettings): Record<string, unknown> {
  return {
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed: Math.floor(Math.random() * 2 ** 32),
        steps: cfg.sd_steps,
        cfg: cfg.sd_cfg_scale,
        sampler_name: 'euler',
        scheduler: 'normal',
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: cfg.sd_model || 'model.safetensors' } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: cfg.sd_width, height: cfg.sd_height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: negPrompt, clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'LumiMuse', images: ['8', 0] } },
  };
}

interface ComfyImage {
  filename: string;
  subfolder?: string;
  type?: string;
}

interface ComfyResult {
  status?: { status_str?: string; completed?: boolean };
  outputs?: Record<string, { images?: ComfyImage[] }>;
}

const SAFE_COMFY_PROMPT_ID = /^[A-Za-z0-9._-]{1,200}$/;

function isValidComfyPromptId(value: unknown): value is string {
  return typeof value === 'string'
    && SAFE_COMFY_PROMPT_ID.test(value)
    && value !== '.'
    && value !== '..';
}

async function generateComfyUI({ cfg, prompt, negativePrompt, client }: Generation) {
  const fullPrompt = cfg.quality_tags ? `${cfg.quality_tags}, ${prompt}` : prompt;

  // 使用默认的简单工作流或用户自定义工作流
  let workflow: Record<string, unknown>;
  if (cfg.comfyui_workflow) {
    try {
      workflow = JSON.parse(cfg.comfyui_workflow);
      workflow = replaceWorkflowPromptPlaceholders(workflow, {
        '{{positive_prompt}}': fullPrompt,
        '{{negative_prompt}}': negativePrompt || cfg.sd_negative_prompt,
      }) as Record<string, unknown>;
    } catch {
      throw new Error('ComfyUI 工作流 JSON 格式错误');
    }
  } else {
    // 默认简单文生图工作流
    workflow = buildDefaultComfyWorkflow(fullPrompt, negativePrompt || cfg.sd_negative_prompt, cfg);
  }

  const baseUrl = cfg.comfyui_url.replace(/\/$/, '');
  const queue = await client.post(`${baseUrl}/prompt`, { prompt: workflow });
  const promptId = (await client.json<{ prompt_id?: unknown } | null>(queue))?.prompt_id;
  if (!isValidComfyPromptId(promptId)) throw new Error('ComfyUI 未返回有效的任务 ID');
  while (true) {
    const response = await client.poll(`${baseUrl}/history/${encodeURIComponent(promptId)}`, 2000);
    if (!response) continue;
    const history = await client.json<Record<string, ComfyResult> | null>(response);
    const result = history && typeof history === 'object' && !Array.isArray(history) && Object.hasOwn(history, promptId)
      ? history[promptId]
      : undefined;
    if (!result || typeof result !== 'object') continue;
    const { status_str, completed } = result.status ?? {};
    if (status_str === 'error') throw new Error('ComfyUI 生成失败');
    for (const node of Object.values(result.outputs || {})) {
      if (!Array.isArray(node?.images)) continue;
      const img = node.images.find(image => typeof image?.filename === 'string' && image.filename.trim());
      if (!img) continue;
      const url = `${baseUrl}/view?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder || '')}&type=${encodeURIComponent(img.type || 'output')}`;
      return client.download(url);
    }
    if (completed === true || (completed === undefined && status_str === 'success')) {
      throw new Error('ComfyUI 任务已完成，但没有输出图片');
    }
  }
}

interface CustomResult {
  data?: { b64_json?: string; url?: string }[];
  images?: string[];
  image?: string;
}

async function generateCustom({ cfg, prompt, client }: Generation) {
  const fullPrompt = cfg.quality_tags ? `${cfg.quality_tags}, ${prompt}` : prompt;
  const url = cfg.custom_url.replace(/\/$/, '');

  const body: Record<string, unknown> = {
    model: cfg.custom_model,
    prompt: fullPrompt,
    n: 1,
    size: cfg.custom_size || '1024x1024',
    response_format: 'b64_json',
  };
  const response = await client.post(url, body, cfg.custom_api_key);
  const data = await client.json<CustomResult>(response);
  const first = data?.data?.[0];
  if (first?.b64_json) return decodeBase64(first.b64_json);
  if (first?.url) return client.download(first.url);
  const base64 = data?.images?.[0] || data?.image;
  if (base64) return decodeBase64(base64);
  throw new Error('自定义 API 返回格式无法解析');
}

export const engines = {
  sd: { label: 'SD WebUI', generate: generateSD },
  nai: { label: 'NovelAI', generate: generateNAI },
  nai_custom: { label: 'NovelAI 格式自定义 API', generate: generateNAI },
  comfyui: { label: 'ComfyUI', generate: generateComfyUI },
  custom: { label: '自定义 API', generate: generateCustom },
} satisfies Record<ImageGenSettings['engine'], {
  label: string;
  generate: (input: Generation) => Promise<Buffer>;
}>;

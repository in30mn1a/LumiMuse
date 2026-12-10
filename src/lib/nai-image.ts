import { ImageGenEngine, ImageGenSettings } from '@/types';

export type ImagePromptStyle = 'danbooru' | 'nai-v5';

export type NaiCharacterCaption = {
  char_caption: string;
  centers: Array<{ x: number; y: number }>;
};

export type NaiPromptFields = {
  structured: boolean;
  prompt: string;
  characters: string[];
  uc: string;
};

const NAI_FIELD_HEADER =
  /^(Prompt|POSITIVE|NEGATIVE|UC|Character\s*\d+)\s*[:：]\s*/i;

function isNaiFieldHeader(line: string): RegExpMatchArray | null {
  return line.match(NAI_FIELD_HEADER);
}

function characterIndexFromHeader(header: string): number | null {
  const match = header.match(/character\s*(\d+)/i);
  if (!match) return null;
  const index = Number.parseInt(match[1], 10);
  if (!Number.isFinite(index) || index < 1) return null;
  return index - 1;
}

/**
 * V5 模型 ID 形如 nai-diffusion-5-full / nai-diffusion-5-full-medium / nai-diffusion-5-curated。
 * 不能用 includes('5')：nai-diffusion-4-5-full 也会误中。
 */
export function isNaiV5Model(model: string | undefined): boolean {
  return typeof model === 'string' && model.includes('nai-diffusion-5');
}

export const NAI_V5_MEDIUM_MODEL_ID = 'nai-diffusion-5-full-medium';
export const NAI_V5_MEDIUM_STEPS = 14;
export const NAI_V5_MEDIUM_SAMPLER = 'k_euler_ancestral';
export const NAI_V5_MEDIUM_NOISE_SCHEDULE = 'karras';
export const NAI_V5_MEDIUM_CFG_RESCALE = 0;

/** NovelAI 官方的宽高对齐要求和 Opus 单图免 Anlas 的像素、步数上限。 */
export const NAI_DIMENSION_STEP = 64;
export const NAI_OPUS_FREE_MAX_PIXELS = 1024 * 1024;
export const NAI_OPUS_FREE_MAX_STEPS = 28;

export interface NaiAspectPreset {
  ratio: string;
  width: number;
  height: number;
}

/**
 * 满足 Opus 像素上限（≤ 1024×1024、64 像素对齐）的常用比例预设。
 * 数值与 novelai-image-desktop 的 1 MP 档 64px 网格最优解保持一致：
 * 第一行为官方经典三档（2:3 / 3:2 / 1:1），后两行分别为常用竖图与对应横图。
 */
export const NAI_FREE_ASPECT_PRESETS: readonly NaiAspectPreset[] = [
  { ratio: '2:3', width: 832, height: 1216 },
  { ratio: '3:2', width: 1216, height: 832 },
  { ratio: '1:1', width: 1024, height: 1024 },
  { ratio: '3:4', width: 896, height: 1152 },
  { ratio: '9:16', width: 768, height: 1344 },
  { ratio: '9:21', width: 640, height: 1472 },
  { ratio: '4:3', width: 1152, height: 896 },
  { ratio: '16:9', width: 1344, height: 768 },
  { ratio: '21:9', width: 1472, height: 640 },
] as const;

export function findNaiAspectPreset(width: number, height: number): NaiAspectPreset | null {
  return NAI_FREE_ASPECT_PRESETS.find(p => p.width === width && p.height === height) ?? null;
}

export type NaiSizeStatusKind = 'invalid_dimensions' | 'invalid_steps' | 'over_pixels' | 'over_steps' | 'within_limits';

export interface NaiSizeStatus {
  kind: NaiSizeStatusKind;
  pixels: number;
  megapixels: string;
  validDimensions: boolean;
  withinFreePixels: boolean;
  withinFreeSteps: boolean;
}

/** 按 NovelAI 官方规则检查宽高对齐和 Opus 的像素、步数门槛。 */
export function assessNaiSizeStatus(width: number, height: number, effectiveSteps: number): NaiSizeStatus {
  const validDimensions =
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= NAI_DIMENSION_STEP &&
    height >= NAI_DIMENSION_STEP &&
    width % NAI_DIMENSION_STEP === 0 &&
    height % NAI_DIMENSION_STEP === 0;
  const pixels = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? Math.round(width * height)
    : 0;
  const megapixels = (pixels / 1_000_000).toFixed(2);
  const validSteps = Number.isInteger(effectiveSteps) && effectiveSteps > 0;
  const withinFreePixels = validDimensions && pixels <= NAI_OPUS_FREE_MAX_PIXELS;
  const withinFreeSteps = validSteps && effectiveSteps <= NAI_OPUS_FREE_MAX_STEPS;

  let kind: NaiSizeStatusKind;
  if (!validDimensions) {
    kind = 'invalid_dimensions';
  } else if (!validSteps) {
    kind = 'invalid_steps';
  } else if (!withinFreePixels) {
    kind = 'over_pixels';
  } else if (!withinFreeSteps) {
    kind = 'over_steps';
  } else {
    kind = 'within_limits';
  }

  return {
    kind,
    pixels,
    megapixels,
    validDimensions,
    withinFreePixels,
    withinFreeSteps,
  };
}

/**
 * NovelAI Diffusion V5 Full Medium 模式的固定 Heavy Undesired Content 预设。
 * Medium 蒸馏模型固定使用官方 Heavy 负面预设，不支持自定义负面词或切换预设；
 * 不默认附加 nsfw，避免影响角色聊天里的 NSFW 生图场景。
 */
export const NAI_V5_MEDIUM_HEAVY_UC =
  'lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page';

/**
 * V5 Full Medium 模式 ID 形如 nai-diffusion-5-full-medium（及 -inpainting）。
 * 蒸馏版本固定 14 步、Euler Ancestral、Karras、CFG Rescale 0 与官方 Heavy 负面预设。
 */
export function isNaiV5MediumModel(model: string | undefined): boolean {
  return isNaiV5Model(model) && typeof model === 'string' && model.includes('-medium');
}

export function isNaiV4FamilyModel(model: string | undefined): boolean {
  return typeof model === 'string' && model.includes('nai-diffusion-4');
}

/** V4 / V4.5 / V5 都走 v4_prompt / v4_negative_prompt 结构。 */
export function usesNaiV4PromptApi(model: string | undefined): boolean {
  return isNaiV4FamilyModel(model) || isNaiV5Model(model);
}

/** 官方 NovelAI 与 NovelAI 格式的自定义 API 共用同一套参数、提示词与请求格式。 */
export function isNaiEngine(engine: ImageGenEngine | undefined): boolean {
  return engine === 'nai' || engine === 'nai_custom';
}

const NAI_GENERATE_PATH = '/ai/generate-image';
export const NAI_OFFICIAL_GENERATE_URL = `https://image.novelai.net${NAI_GENERATE_PATH}`;

/**
 * NovelAI 格式自定义 API 的出图地址：只填到域名时补上官方路径，
 * 已带路径则按填写的来（中转服务的路径不一定与官方一致）。
 */
export function resolveNaiCustomGenerateUrl(rawUrl: string): string {
  if (!rawUrl.trim()) {
    throw new Error('请先在设置中填写 NovelAI 格式自定义 API 的地址');
  }
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error('NovelAI 格式自定义 API 的地址无效，需要以 http:// 或 https:// 开头');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || NAI_GENERATE_PATH;
  return url.toString();
}

export function resolveImagePromptStyle(imageGen?: Partial<ImageGenSettings> | null): ImagePromptStyle {
  if (!imageGen?.enabled || !isNaiEngine(imageGen.engine)) return 'danbooru';
  return isNaiV5Model(imageGen.nai_model) ? 'nai-v5' : 'danbooru';
}

function normalizePromptBlock(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

/**
 * 解析 LLM / 内联块产出的 NAI 字段。
 * 识别 Prompt / Character N / UC，以及旧格式 POSITIVE / NEGATIVE。
 * 没有任何字段头时，整段当作主提示词（非 structured）。
 */
export function parseNaiPromptFields(raw: string): NaiPromptFields {
  const text = normalizePromptBlock(raw);
  if (!text) {
    return { structured: false, prompt: '', characters: [], uc: '' };
  }

  const lines = text.split('\n');
  const hasFieldHeader = lines.some(line => isNaiFieldHeader(line.trim()));
  if (!hasFieldHeader) {
    return { structured: false, prompt: text, characters: [], uc: '' };
  }

  let prompt = '';
  let uc = '';
  const characterMap = new Map<number, string>();
  let current: { kind: 'prompt' | 'uc' | 'character'; index?: number } | null = null;
  const buffer: string[] = [];

  const flush = () => {
    if (!current) return;
    const value = buffer.join('\n').trim();
    buffer.length = 0;
    if (current.kind === 'prompt') {
      prompt = value;
    } else if (current.kind === 'uc') {
      uc = value;
    } else if (current.kind === 'character' && current.index !== undefined) {
      characterMap.set(current.index, value);
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const headerMatch = isNaiFieldHeader(line.trim());
    if (headerMatch) {
      flush();
      const header = headerMatch[1];
      const rest = line.trim().slice(headerMatch[0].length);
      const characterIndex = characterIndexFromHeader(header);
      if (characterIndex !== null) {
        current = { kind: 'character', index: characterIndex };
      } else if (/^negative$/i.test(header) || /^uc$/i.test(header)) {
        current = { kind: 'uc' };
      } else {
        current = { kind: 'prompt' };
      }
      if (rest) buffer.push(rest);
      continue;
    }
    if (current) buffer.push(line);
  }
  flush();

  const maxIndex = characterMap.size === 0 ? -1 : Math.max(...characterMap.keys());
  const characters: string[] = [];
  for (let index = 0; index <= maxIndex; index += 1) {
    characters.push(characterMap.get(index)?.trim() ?? '');
  }

  const sawPromptHeader = /^Prompt\s*[:：]/im.test(text);
  const hasCharacterCaptions = characters.some(caption => caption.length > 0);
  return {
    structured: sawPromptHeader || hasCharacterCaptions,
    prompt,
    characters,
    uc,
  };
}

export function formatNaiPromptFields(fields: NaiPromptFields): string {
  if (!fields.structured) {
    return fields.prompt.trim();
  }

  const blocks = [`Prompt:\n${fields.prompt.trim()}`];
  fields.characters.forEach((caption, index) => {
    if (!caption.trim()) return;
    blocks.push(`Character ${index + 1}:\n${caption.trim()}`);
  });
  if (fields.uc.trim()) {
    blocks.push(`UC:\n${fields.uc.trim()}`);
  }
  return blocks.join('\n\n');
}

/**
 * 生成结果里的 UC / NEGATIVE 不进入正面提示词。
 * 用户手工保留在提示词里的 UC 不经过这里，画图设置里的负面词也不在这里处理。
 */
const UNDESIRED_FIELD_HEADER = /^(UC|NEGATIVE)\s*[:：]/i;
const KEPT_FIELD_HEADER = /^(Prompt|POSITIVE|Character\s*\d+)\s*[:：]/i;

export function stripGeneratedUndesiredContent(raw: string): string {
  const text = raw.replace(/\r\n/g, '\n').trim();
  if (!text) return '';

  const fields = parseNaiPromptFields(text);
  if (fields.structured) {
    if (!fields.uc.trim()) return text;
    return formatNaiPromptFields({ ...fields, uc: '' }).trim();
  }
  if (!UNDESIRED_FIELD_HEADER.test(text) && !text.split('\n').some(line => UNDESIRED_FIELD_HEADER.test(line.trim()))) {
    return text;
  }

  const kept: string[] = [];
  let skipping = false;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (UNDESIRED_FIELD_HEADER.test(trimmed)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (KEPT_FIELD_HEADER.test(trimmed)) {
        skipping = false;
        kept.push(line);
      }
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function composeCaptionPrefix(cfg: ImageGenSettings, caption: string): string {
  const parts: string[] = [];
  if (cfg.nai_artist_tags?.trim()) parts.push(cfg.nai_artist_tags.trim());
  if (cfg.quality_tags?.trim()) parts.push(cfg.quality_tags.trim());
  if (caption.trim()) parts.push(caption.trim());
  return parts.join(', ');
}

/**
 * 丢掉空的角色槽位，并把 Prompt / UC 正文里的 `Character N` 指代改写成压实后的新编号。
 *
 * `char_captions` 在 use_order 下是**按序号绑定**的：若直接过滤掉空洞（例如模型只写了
 * Character 2），后面的角色会静默前移，正文里写的「Character 2 正在…」就会绑到错误的人。
 * 压实与改写必须成对做。这一步只在出站组装时执行，敏感 tag 回插仍按模型原本的编号进行。
 */
function compactNaiCharacterSlots(fields: NaiPromptFields): NaiPromptFields {
  const trimmed = fields.characters.map(caption => caption.trim());
  if (trimmed.every(Boolean)) return fields;

  const renumbered = new Map<number, number>();
  const characters: string[] = [];
  trimmed.forEach((caption, index) => {
    if (!caption) return;
    characters.push(caption);
    renumbered.set(index + 1, characters.length);
  });

  // 单次替换，避免 2→1 之后又被当成 1 再映射一次
  const rewrite = (text: string): string =>
    text.replace(/\bCharacter\s*(\d+)/gi, (match, digits: string) => {
      const next = renumbered.get(Number.parseInt(digits, 10));
      return next === undefined ? match : `Character ${next}`;
    });

  return {
    ...fields,
    characters,
    prompt: rewrite(fields.prompt),
    uc: rewrite(fields.uc),
  };
}

function toCharCaptions(captions: string[]): NaiCharacterCaption[] {
  return captions
    .map(caption => caption.trim())
    .filter(Boolean)
    .map(char_caption => ({
      char_caption,
      centers: [{ x: 0.5, y: 0.5 }],
    }));
}

/**
 * 合并负面提示词：用户在设置里配的 `nai_negative_prompt` 是长期偏好，不应被模型临时
 * 产出的 UC / NEGATIVE 整段顶掉，两者按「预设在前、模型在后」拼接并按字面去重。
 */
function mergeNegativePrompts(...sources: Array<string | undefined>): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const source of sources) {
    for (const part of (source ?? '').split(',')) {
      const tag = part.trim();
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(tag);
    }
  }
  return merged.join(', ');
}

export type NaiGenerateSeeds = {
  seed: number;
  extra_noise_seed: number;
};

export function randomNaiSeeds(): NaiGenerateSeeds {
  return {
    seed: Math.floor(Math.random() * 2 ** 32),
    extra_noise_seed: Math.floor(Math.random() * 2 ** 32),
  };
}

/**
 * 组装 NovelAI /ai/generate-image 请求体。
 * V5 与 V4/V4.5 共用 v4_prompt；若提示词带 Character 栏，写入 char_captions。
 */
export function buildNaiGenerateRequest(
  prompt: string,
  negativePrompt: string,
  cfg: ImageGenSettings,
  seeds: NaiGenerateSeeds = randomNaiSeeds(),
): {
  input: string;
  model: string;
  action: 'generate';
  parameters: Record<string, unknown>;
} {
  const fields = compactNaiCharacterSlots(parseNaiPromptFields(prompt));
  const baseCaption = composeCaptionPrefix(cfg, fields.prompt || (fields.structured ? '' : prompt));
  const model = cfg.nai_model;
  const isV5Medium = isNaiV5MediumModel(model);
  const fullNeg = isV5Medium
    ? NAI_V5_MEDIUM_HEAVY_UC
    : mergeNegativePrompts(cfg.nai_negative_prompt, negativePrompt, fields.uc);
  const charCaptions = toCharCaptions(fields.characters);

  const parameters: Record<string, unknown> = {
    width: cfg.nai_width,
    height: cfg.nai_height,
    scale: cfg.nai_scale,
    cfg_rescale: isV5Medium ? NAI_V5_MEDIUM_CFG_RESCALE : cfg.nai_cfg_rescale,
    sampler: isV5Medium ? NAI_V5_MEDIUM_SAMPLER : cfg.nai_sampler,
    noise_schedule: isV5Medium ? NAI_V5_MEDIUM_NOISE_SCHEDULE : cfg.nai_noise_schedule,
    steps: isV5Medium ? NAI_V5_MEDIUM_STEPS : cfg.nai_steps,
    n_samples: 1,
    ucPreset: 0,
    negative_prompt: fullNeg,
    seed: seeds.seed,
    extra_noise_seed: seeds.extra_noise_seed,
  };

  if (usesNaiV4PromptApi(model)) {
    const isV5 = isNaiV5Model(model);
    parameters.params_version = isV5 ? 4 : 3;
    parameters.legacy = false;
    parameters.prefer_brownian = true;
    parameters.quality_toggle = true;
    parameters.autoSmea = !isV5;
    parameters.dynamic_thresholding = false;
    parameters.v4_prompt = {
      caption: {
        base_caption: baseCaption,
        char_captions: charCaptions,
      },
      use_coords: false,
      use_order: true,
    };
    parameters.v4_negative_prompt = {
      caption: {
        base_caption: fullNeg,
        char_captions: charCaptions.map(caption => ({
          char_caption: '',
          centers: caption.centers,
        })),
      },
      use_coords: false,
      use_order: false,
    };
    if (isV5 || model.includes('4-5')) {
      parameters.skip_cfg_above_sigma = null;
    }
    if (isV5) {
      parameters.tag_hint_transparent_background = false;
    }
  }

  return {
    input: baseCaption,
    model,
    action: 'generate',
    parameters,
  };
}

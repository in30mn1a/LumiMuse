import type { Database } from 'better-sqlite3';
import { readFile } from 'fs/promises';
import { normalizeAlternateGreetings } from '@/lib/alternate-greetings';
import { resolveLocalAssetUrl } from '@/lib/character-file-utils';
import {
  createFallbackCardPng,
  embedPngCharacterCard,
  parsePngChunks,
  type PngChunk,
} from '@/lib/character-portability/png-card';
import { asString, readReplySuggestionsEnabled } from '@/lib/character-portability/format';
import { detectImageFormat } from '@/lib/image-format';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';

type Row = Record<string, unknown>;

function splitTags(raw: string): string[] {
  return raw
    .split(',')
    .map(tag => tag.trim())
    .filter(Boolean);
}

/**
 * 将 LumiMuse 角色行序列化为 SillyTavern V2 或 V3 标准角色卡对象。
 * 只导出角色本身的设定与 `image_tags`；`user_image_tags` 属于主人自己的外貌标签，
 * 属于隐私信息，绝不写入分享出去的角色卡（因此也无法从导出卡无损还原它）。
 */
export function buildSillyTavernCard(
  row: Row,
  specVersion: 'v2' | 'v3' = 'v3',
): Record<string, unknown> {
  const name = asString(row.name);
  const basicInfo = asString(row.basic_info);
  const personality = asString(row.personality);
  const scenario = asString(row.scenario);
  const greeting = asString(row.greeting);
  const alternateGreetings = normalizeAlternateGreetings(row.alternate_greetings);
  const exampleDialogue = asString(row.example_dialogue);
  const systemPrompt = asString(row.system_prompt);
  const otherInfo = asString(row.other_info);
  const imageTags = asString(row.image_tags);
  const imagePromptOtherRequirements = asString(row.image_prompt_other_requirements);
  const memoryChatInjectionMode = normalizeCharacterMemoryChatInjectionMode(row.memory_chat_injection_mode);
  const replySuggestionsEnabled = readReplySuggestionsEnabled(row.reply_suggestions_enabled);

  return {
    spec: specVersion === 'v3' ? 'chara_card_v3' : 'chara_card_v2',
    spec_version: specVersion === 'v3' ? '3.0' : '2.0',
    // V1/V2 顶层兼容字段，便于旧版读取器识别
    name,
    description: basicInfo,
    personality,
    scenario,
    first_mes: greeting,
    mes_example: exampleDialogue,
    data: {
      name,
      description: basicInfo,
      personality,
      scenario,
      first_mes: greeting,
      mes_example: exampleDialogue,
      creator_notes: otherInfo,
      system_prompt: systemPrompt,
      post_history_instructions: '',
      alternate_greetings: alternateGreetings,
      tags: splitTags(imageTags),
      creator: '',
      character_version: '',
      extensions: {
        lumimuse: {
          basic_info: basicInfo,
          other_info: otherInfo,
          image_tags: imageTags,
          image_prompt_other_requirements: imagePromptOtherRequirements,
          memory_chat_injection_mode: memoryChatInjectionMode,
          reply_suggestions_enabled: replySuggestionsEnabled,
        },
      },
    },
  };
}

function loadCharacterRow(db: Database, id: string): Row | null {
  const row = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as Row | undefined;
  return row ?? null;
}

export function exportSillyTavernCardJson(db: Database, id: string) {
  const row = loadCharacterRow(db, id);
  if (!row) return null;
  return {
    card: buildSillyTavernCard(row, 'v3'),
    filename: `lumimuse-character-${id}.json`,
  };
}

type AvatarSourceResult =
  | { kind: 'png'; buffer: Buffer }
  | { kind: 'none' }
  | { kind: 'non_png' };

async function readAvatarPngSource(row: Row, publicRoot?: string): Promise<AvatarSourceResult> {
  const avatarUrl = asString(row.avatar_url).trim();
  if (!avatarUrl) return { kind: 'none' };

  const resolved = resolveLocalAssetUrl(avatarUrl, publicRoot);
  if (!resolved) {
    // 外链或无法映射到本地文件的地址：服务端不代为抓取（防 SSRF），按非本地 PNG 交由前端处理
    return { kind: 'non_png' };
  }
  try {
    const bytes = await readFile(/* turbopackIgnore: true */ resolved.filePath);
    if (detectImageFormat(bytes, 'upload') === 'png') {
      return { kind: 'png', buffer: bytes };
    }
    return { kind: 'non_png' };
  } catch {
    // 头像文件在磁盘上已缺失：按无头像处理，使用默认卡面
    return { kind: 'none' };
  }
}

export type ExportPngResult =
  | { status: 'ok'; buffer: Buffer; filename: string; usedFallback: boolean }
  | { status: 'non_png_avatar' };

/**
 * 导出 PNG 角色卡：
 * - 头像是本地 PNG：直接以原头像 PNG 为载体（剥离原图所有文本块后写入角色卡）；
 * - 调用方传入了浏览器转换好的 `carrierPng`（必须是合法 PNG）：用它作载体；
 * - 角色没有头像或本地头像文件缺失：使用内置默认封面（明示 `usedFallback: true`）；
 * - 角色有非 PNG 头像且未提供转换后的 PNG：返回 `non_png_avatar`，绝不悄悄换成灰色占位图。
 */
export async function exportSillyTavernCardPng(
  db: Database,
  id: string,
  options?: { publicRoot?: string; carrierPng?: Buffer | null; carrierChunks?: readonly PngChunk[] },
): Promise<ExportPngResult | null> {
  const row = loadCharacterRow(db, id);
  if (!row) return null;

  const avatarSource = await readAvatarPngSource(row, options?.publicRoot);
  let carrierPng: Buffer | null = null;
  let carrierChunks: readonly PngChunk[] | undefined;
  let usedFallback = false;

  if (options?.carrierPng) {
    // 调用方提供的载体必须是结构合法的 PNG（含 IHDR / IEND）；若已预校验则直接复用分块结果。
    carrierChunks = options.carrierChunks ?? parsePngChunks(options.carrierPng);
    carrierPng = options.carrierPng;
  } else if (avatarSource.kind === 'png') {
    carrierPng = avatarSource.buffer;
  } else if (avatarSource.kind === 'non_png') {
    return { status: 'non_png_avatar' };
  } else {
    carrierPng = createFallbackCardPng();
    usedFallback = true;
  }

  const chara = buildSillyTavernCard(row, 'v2');
  const ccv3 = buildSillyTavernCard(row, 'v3');
  const buffer = embedPngCharacterCard(carrierPng, { chara, ccv3 }, carrierChunks);

  return {
    status: 'ok',
    buffer,
    filename: `lumimuse-character-${id}.png`,
    usedFallback,
  };
}

import type { Database } from 'better-sqlite3';
import { readFile } from 'fs/promises';
import { normalizeAlternateGreetings } from '@/lib/alternate-greetings';
import { resolveLocalAssetUrl } from '@/lib/character-file-utils';
import { createFallbackCardPng, embedPngCharacterCard } from '@/lib/character-portability/png-card';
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
 * 同时在 `data.extensions.lumimuse` 中保留 LumiMuse 原生字段，实现无损往返。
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
  const userImageTags = asString(row.user_image_tags);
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
          user_image_tags: userImageTags,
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

export async function exportSillyTavernCardPng(
  db: Database,
  id: string,
  publicRoot?: string,
): Promise<{ buffer: Buffer; filename: string; usedFallback: boolean } | null> {
  const row = loadCharacterRow(db, id);
  if (!row) return null;

  let basePng: Buffer | null = null;
  const avatarUrl = asString(row.avatar_url);
  if (avatarUrl) {
    const resolved = resolveLocalAssetUrl(avatarUrl, publicRoot);
    if (resolved) {
      try {
        const bytes = await readFile(/* turbopackIgnore: true */ resolved.filePath);
        if (detectImageFormat(bytes, 'upload') === 'png') {
          basePng = bytes;
        }
      } catch {
        // 头像文件缺失或不可读时回退到默认 PNG 载体
      }
    }
  }

  const usedFallback = basePng === null;
  const carrierPng = basePng ?? createFallbackCardPng();
  const chara = buildSillyTavernCard(row, 'v2');
  const ccv3 = buildSillyTavernCard(row, 'v3');
  const buffer = embedPngCharacterCard(carrierPng, { chara, ccv3 });

  return {
    buffer,
    filename: `lumimuse-character-${id}.png`,
    usedFallback,
  };
}

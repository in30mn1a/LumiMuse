import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { Character } from '@/types';
import { collectCharacterLocalAssetUrls, deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { serializeAlternateGreetings } from '@/lib/alternate-greetings';
import { presentCharacter, serializeReasoningMap } from '@/lib/character-task-models';
import { characterUpdateSchema } from '@/lib/schemas';
import { MEDIUM_JSON_MAX_BYTES, parseJsonBody } from '@/lib/request-json';
import {
  attachCharacterPresetBindings,
  findMissingBindingPresetId,
  PRESET_ID_NONE,
  replaceCharacterModelPresetBindings,
} from '@/lib/prompt-presets';
import {
  attachCharacterLorebookIds,
  findMissingLorebookId,
  replaceCharacterLorebookBindings,
} from '@/lib/lorebooks';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as { id: string } | undefined;
  if (!character) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(presentCharacter(attachCharacterLorebookIds(attachCharacterPresetBindings(character)) as Record<string, unknown>));
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  // image_prompt_other_requirements 在 schema 中未设长度上限，放宽到 4 MiB。
  const parsed = await parseJsonBody(request, characterUpdateSchema, { maxBytes: MEDIUM_JSON_MAX_BYTES });
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const db = getDb();

  const existing = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as Character | undefined;
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  if (body.model_preset_bindings !== undefined) {
    const missingPresetId = findMissingBindingPresetId(body.model_preset_bindings);
    if (missingPresetId) {
      return NextResponse.json(
        { error: 'Invalid request body', fieldErrors: { model_preset_bindings: `preset not found: ${missingPresetId}` } },
        { status: 400 },
      );
    }
  }

  if (body.lorebook_ids !== undefined) {
    const missingLorebookId = findMissingLorebookId(body.lorebook_ids);
    if (missingLorebookId) {
      return NextResponse.json(
        { error: 'Invalid request body', fieldErrors: { lorebook_ids: `lorebook not found: ${missingLorebookId}` } },
        { status: 400 },
      );
    }
  }

  // 同毫秒内保存也必须区别于创建时间，条件清理不能把已保存角色当空白草稿。
  const now = new Date(Math.max(Date.now(), Date.parse(existing.updated_at) + 1)).toISOString();
  const saveCharacter = db.transaction(() => {
    db.prepare(`
      UPDATE characters SET
        name = ?, avatar_url = ?, basic_info = ?, personality = ?, scenario = ?,
        greeting = ?, alternate_greetings = ?, example_dialogue = ?, system_prompt = ?, other_info = ?, image_tags = ?, user_image_tags = ?,
        image_prompt_other_requirements = ?,
        active_preset_id = ?, memory_chat_injection_mode = ?, reply_suggestions_enabled = ?,
        background_model = ?, image_prompt_model = ?, background_provider_id = ?,
        background_reasoning_by_model = ?, image_prompt_reasoning_by_model = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      body.name ?? existing.name,
      body.avatar_url ?? existing.avatar_url,
      body.basic_info ?? existing.basic_info ?? '',
      body.personality ?? existing.personality,
      body.scenario ?? existing.scenario,
      body.greeting ?? existing.greeting,
      body.alternate_greetings !== undefined
        ? serializeAlternateGreetings(body.alternate_greetings)
        : serializeAlternateGreetings(existing.alternate_greetings),
      body.example_dialogue ?? existing.example_dialogue,
      body.system_prompt ?? existing.system_prompt,
      body.other_info ?? existing.other_info ?? '',
      body.image_tags ?? existing.image_tags ?? '',
      body.user_image_tags ?? existing.user_image_tags ?? '',
      body.image_prompt_other_requirements ?? existing.image_prompt_other_requirements ?? '',
      // 预设绑定：未传 active_preset_id 时保留旧值；显式 null/''/'__none__' 表示不使用预设
      body.active_preset_id !== undefined
        ? (body.active_preset_id === null || body.active_preset_id === '' ? null : body.active_preset_id)
        : ((existing as Character & { active_preset_id?: string | null }).active_preset_id ?? null),
      body.memory_chat_injection_mode ?? existing.memory_chat_injection_mode ?? 'full',
      (body.reply_suggestions_enabled ?? existing.reply_suggestions_enabled) ? 1 : 0,
      body.background_model !== undefined ? body.background_model : (existing.background_model ?? ''),
      body.image_prompt_model !== undefined ? body.image_prompt_model : (existing.image_prompt_model ?? ''),
      body.background_provider_id !== undefined ? body.background_provider_id : (existing.background_provider_id ?? ''),
      body.background_reasoning_by_model !== undefined
        ? serializeReasoningMap(body.background_reasoning_by_model)
        : serializeReasoningMap(existing.background_reasoning_by_model),
      body.image_prompt_reasoning_by_model !== undefined
        ? serializeReasoningMap(body.image_prompt_reasoning_by_model)
        : serializeReasoningMap(existing.image_prompt_reasoning_by_model),
      now,
      id,
    );

    if (body.model_preset_bindings !== undefined) {
      replaceCharacterModelPresetBindings(id, body.model_preset_bindings);
    }
    if (body.lorebook_ids !== undefined) {
      replaceCharacterLorebookBindings(id, body.lorebook_ids);
    }
  });
  saveCharacter();

  const updated = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as { id: string };
  return NextResponse.json(presentCharacter(attachCharacterLorebookIds(attachCharacterPresetBindings(updated)) as Record<string, unknown>));
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const cleanupCreatedAt = request.headers?.get('X-Character-Cleanup');
  const fileUrls = collectCharacterLocalAssetUrls(db, id);

  const deleteCharacter = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!existing) return 0;

    if (cleanupCreatedAt !== null && cleanupCreatedAt !== undefined) {
      const emptyFields = [
        'avatar_url', 'basic_info', 'personality', 'scenario', 'greeting', 'example_dialogue',
        'system_prompt', 'other_info', 'image_tags', 'user_image_tags', 'image_prompt_other_requirements',
        'background_model', 'image_prompt_model', 'background_provider_id',
      ];
      const mapFields = [
        'background_reasoning_by_model', 'image_prompt_reasoning_by_model',
      ];
      if (!cleanupCreatedAt || existing.created_at !== cleanupCreatedAt
        || existing.updated_at !== existing.created_at
        || emptyFields.some(field => existing[field] !== '' && existing[field] !== null)
        || mapFields.some(field => existing[field] !== '{}')
        || (existing.alternate_greetings !== '[]' && existing.alternate_greetings !== null && existing.alternate_greetings !== undefined)
        || existing.active_preset_id !== PRESET_ID_NONE
        || existing.reply_suggestions_enabled !== 0
        || existing.memory_chat_injection_mode !== 'full') return -1;

      // 在同一事务内检查全部角色关联表；未来新增关联数据也默认保留而非误删。
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      for (const { name } of tables) {
        const quotedName = `"${name.replaceAll('"', '""')}"`;
        const columns = db.prepare(`PRAGMA table_info(${quotedName})`).all() as Array<{ name: string }>;
        if (columns.some(column => column.name === 'character_id')
          && db.prepare(`SELECT 1 FROM ${quotedName} WHERE character_id = ? LIMIT 1`).get(id)) return -1;
      }
    }

    // 级联删除：记忆任务、消息、对话、记忆、画像、向量索引
    // 注：这些表大多有 ON DELETE CASCADE 外键，理论上删 characters 行会自动级联。
    // 但显式删除更安全：避免未来某处临时关掉 foreign_keys 时留下孤儿数据，
    // 也让删除顺序清晰可控（先删依赖项，最后删 characters）。
    db.prepare('DELETE FROM memory_tasks WHERE character_id = ? OR conversation_id IN (SELECT id FROM conversations WHERE character_id = ?)').run(id, id);
    db.prepare('DELETE FROM memory_embedding_tasks WHERE character_id = ?').run(id);
    db.prepare('DELETE FROM memory_embeddings WHERE character_id = ?').run(id);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'character_lorebook_bindings'").get()) {
      db.prepare('DELETE FROM character_lorebook_bindings WHERE character_id = ?').run(id);
    }
    db.prepare('DELETE FROM memory_extraction_candidates WHERE character_id = ?').run(id);
    db.prepare('DELETE FROM character_memory_profile_update_tasks WHERE character_id = ?').run(id);
    db.prepare('DELETE FROM character_memory_profile_versions WHERE character_id = ?').run(id);
    db.prepare('DELETE FROM character_memory_profiles WHERE character_id = ?').run(id);
    db.prepare('DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE character_id = ?)').run(id);
    db.prepare('DELETE FROM conversations WHERE character_id = ?').run(id);
    db.prepare('DELETE FROM memories WHERE character_id = ?').run(id);
    db.prepare('DELETE FROM character_model_preset_bindings WHERE character_id = ?').run(id);
    const result = db.prepare('DELETE FROM characters WHERE id = ?').run(id);
    return result.changes;
  });

  const changes = deleteCharacter();
  if (changes === -1) return NextResponse.json({ ok: true, deleted: false });
  if (changes === 0 && cleanupCreatedAt !== null && cleanupCreatedAt !== undefined) {
    return NextResponse.json({ ok: true, deleted: false });
  }
  if (changes === 0) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const deletedUrls = await deleteUnreferencedLocalAssets(db, fileUrls);
  return NextResponse.json({ ok: true, ...(cleanupCreatedAt !== null && cleanupCreatedAt !== undefined ? { deleted: true } : {}), deletedUrls });
}

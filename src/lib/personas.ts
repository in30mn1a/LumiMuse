import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { Character, Conversation, Persona } from '@/types';
import { getFallbackUserName, type ResolvedPersona } from '@/lib/persona-resolution';

interface PersonaRow {
  id: string;
  name: string;
  description: string;
  avatar_url: string | null;
  is_default: number;
  created_at: string;
  updated_at: string;
}

function presentPersona(row: PersonaRow): Persona {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    avatar_url: row.avatar_url ?? null,
    is_default: Boolean(row.is_default),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function normalizePersonaId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function listPersonas(db: Database.Database): Persona[] {
  const rows = db.prepare(`
    SELECT id, name, description, avatar_url, is_default, created_at, updated_at
    FROM personas
    ORDER BY is_default DESC, updated_at DESC, created_at DESC, id ASC
  `).all() as PersonaRow[];
  return rows.map(presentPersona);
}

export function getPersona(db: Database.Database, id: string): Persona | null {
  const row = db.prepare(`
    SELECT id, name, description, avatar_url, is_default, created_at, updated_at
    FROM personas
    WHERE id = ?
  `).get(id) as PersonaRow | undefined;
  return row ? presentPersona(row) : null;
}

export function getDefaultPersona(db: Database.Database): Persona | null {
  const row = db.prepare(`
    SELECT id, name, description, avatar_url, is_default, created_at, updated_at
    FROM personas
    WHERE is_default = 1
    LIMIT 1
  `).get() as PersonaRow | undefined;
  return row ? presentPersona(row) : null;
}

export function personaExists(db: Database.Database, id: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM personas WHERE id = ? LIMIT 1').get(id));
}

export function createPersona(
  db: Database.Database,
  input: {
    name: string;
    description?: string;
    avatar_url?: string | null;
    is_default?: boolean;
  },
): Persona {
  const id = crypto.randomUUID().slice(0, 12);
  const now = new Date().toISOString();
  const name = input.name.trim();
  const description = input.description ?? '';
  const avatarUrl = typeof input.avatar_url === 'string' && input.avatar_url.trim()
    ? input.avatar_url.trim()
    : null;
  const isDefault = input.is_default === true;

  const insert = db.transaction(() => {
    if (isDefault) {
      db.prepare('UPDATE personas SET is_default = 0 WHERE is_default = 1').run();
    }
    db.prepare(`
      INSERT INTO personas (id, name, description, avatar_url, is_default, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, name, description, avatarUrl, isDefault ? 1 : 0, now, now);
  });
  insert();

  return getPersona(db, id)!;
}

export function updatePersona(
  db: Database.Database,
  id: string,
  input: {
    name?: string;
    description?: string;
    avatar_url?: string | null;
    is_default?: boolean;
  },
): { persona: Persona; previousAvatarUrl: string | null } | null {
  const existing = getPersona(db, id);
  if (!existing) return null;

  const nextName = input.name !== undefined ? input.name.trim() : existing.name;
  const nextDescription = input.description !== undefined ? input.description : existing.description;
  const nextAvatarUrl = input.avatar_url !== undefined
    ? (typeof input.avatar_url === 'string' && input.avatar_url.trim() ? input.avatar_url.trim() : null)
    : existing.avatar_url;
  const nextIsDefault = input.is_default !== undefined ? input.is_default : existing.is_default;
  const now = new Date(Math.max(Date.now(), Date.parse(existing.updated_at) + 1)).toISOString();

  const update = db.transaction(() => {
    if (nextIsDefault && !existing.is_default) {
      db.prepare('UPDATE personas SET is_default = 0 WHERE is_default = 1 AND id != ?').run(id);
    }
    db.prepare(`
      UPDATE personas
      SET name = ?, description = ?, avatar_url = ?, is_default = ?, updated_at = ?
      WHERE id = ?
    `).run(nextName, nextDescription, nextAvatarUrl, nextIsDefault ? 1 : 0, now, id);
  });
  update();

  const updated = getPersona(db, id)!;
  const previousAvatarUrl = existing.avatar_url && existing.avatar_url !== updated.avatar_url
    ? existing.avatar_url
    : null;
  return { persona: updated, previousAvatarUrl };
}

export function setDefaultPersona(db: Database.Database, id: string): Persona | null {
  const existing = getPersona(db, id);
  if (!existing) return null;
  const now = new Date(Math.max(Date.now(), Date.parse(existing.updated_at) + 1)).toISOString();

  const run = db.transaction(() => {
    db.prepare('UPDATE personas SET is_default = 0 WHERE is_default = 1 AND id != ?').run(id);
    db.prepare('UPDATE personas SET is_default = 1, updated_at = ? WHERE id = ?').run(now, id);
  });
  run();

  return getPersona(db, id);
}

export function deletePersona(
  db: Database.Database,
  id: string,
): { deleted: boolean; avatarUrl: string | null } {
  const run = db.transaction(() => {
    const existing = db.prepare('SELECT avatar_url FROM personas WHERE id = ?').get(id) as { avatar_url: string | null } | undefined;
    if (!existing) return { deleted: false, avatarUrl: null };
    // 显式清空绑定以与 ON DELETE SET NULL 保持双保险（即使外键被临时关闭也能安全解除绑定）。
    db.prepare('UPDATE characters SET persona_id = NULL WHERE persona_id = ?').run(id);
    db.prepare('UPDATE conversations SET persona_id = NULL WHERE persona_id = ?').run(id);
    const result = db.prepare('DELETE FROM personas WHERE id = ?').run(id);
    return { deleted: result.changes > 0, avatarUrl: existing.avatar_url ?? null };
  });
  return run();
}

/**
 * Resolve active persona for a chat turn by precedence:
 * 1. conversation.persona_id
 * 2. character.persona_id
 * 3. default persona (is_default = 1)
 * 4. localized fallback ('用户' for zh, 'User' for en)
 */
export function resolveActivePersona(
  db: Database.Database,
  options: {
    conversation?: Pick<Conversation, 'persona_id'> | null;
    character?: Pick<Character, 'persona_id'> | null;
    language?: string | null;
  },
): ResolvedPersona {
  const convPersonaId = normalizePersonaId(options.conversation?.persona_id);
  if (convPersonaId) {
    const found = getPersona(db, convPersonaId);
    if (found) {
      return {
        name: found.name,
        description: found.description,
        avatar_url: found.avatar_url,
        persona: found,
        source: 'conversation',
      };
    }
  }

  const charPersonaId = normalizePersonaId(options.character?.persona_id);
  if (charPersonaId) {
    const found = getPersona(db, charPersonaId);
    if (found) {
      return {
        name: found.name,
        description: found.description,
        avatar_url: found.avatar_url,
        persona: found,
        source: 'character',
      };
    }
  }

  const defaultPersona = getDefaultPersona(db);
  if (defaultPersona) {
    return {
      name: defaultPersona.name,
      description: defaultPersona.description,
      avatar_url: defaultPersona.avatar_url,
      persona: defaultPersona,
      source: 'default',
    };
  }

  return {
    name: getFallbackUserName(options.language),
    description: '',
    avatar_url: null,
    persona: null,
    source: 'fallback',
  };
}

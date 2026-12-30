import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { Character, ChatRoom, ChatRoomMember, ChatRoomTurnMode, Message } from '@/types';

export const DEFAULT_MAX_AUTO_TURNS = 3;
export const MAX_ALLOWED_AUTO_TURNS = 5;

export class ChatRoomValidationError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ChatRoomValidationError';
    this.status = status;
  }
}

interface ChatRoomRow {
  id: string;
  name: string;
  scenario: string;
  turn_mode: ChatRoomTurnMode;
  max_auto_turns: number;
  created_at: string;
  updated_at: string;
}

interface ChatRoomMemberRow {
  room_id: string;
  character_id: string;
  sort_order: number;
  muted: number;
  created_at: string;
  name: string;
  avatar_url: string | null;
}

function hydrateMember(row: ChatRoomMemberRow): ChatRoomMember {
  return {
    room_id: row.room_id,
    character_id: row.character_id,
    sort_order: row.sort_order,
    muted: Boolean(row.muted),
    created_at: row.created_at,
    name: row.name,
    avatar_url: row.avatar_url ?? null,
  };
}

function loadMembersByRoomIds(db: Database.Database, roomIds: string[]): Map<string, ChatRoomMember[]> {
  const map = new Map<string, ChatRoomMember[]>();
  if (roomIds.length === 0) return map;
  const placeholders = roomIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT m.room_id, m.character_id, m.sort_order, m.muted, m.created_at,
           c.name, c.avatar_url
    FROM chat_room_members m
    JOIN characters c ON c.id = m.character_id
    WHERE m.room_id IN (${placeholders})
    ORDER BY m.sort_order ASC, m.created_at ASC, m.character_id ASC
  `).all(...roomIds) as ChatRoomMemberRow[];

  for (const row of rows) {
    const list = map.get(row.room_id) ?? [];
    list.push(hydrateMember(row));
    map.set(row.room_id, list);
  }
  return map;
}

export function listChatRooms(db: Database.Database): ChatRoom[] {
  const rooms = db.prepare(`
    SELECT * FROM chat_rooms
    ORDER BY updated_at DESC, created_at DESC, id DESC
  `).all() as ChatRoomRow[];
  const membersByRoom = loadMembersByRoomIds(db, rooms.map(r => r.id));
  return rooms.map(room => ({
    ...room,
    members: membersByRoom.get(room.id) ?? [],
  }));
}

export function getChatRoomById(db: Database.Database, roomId: string): ChatRoom | null {
  const room = db.prepare('SELECT * FROM chat_rooms WHERE id = ?').get(roomId) as ChatRoomRow | undefined;
  if (!room) return null;
  const membersByRoom = loadMembersByRoomIds(db, [room.id]);
  return {
    ...room,
    members: membersByRoom.get(room.id) ?? [],
  };
}

export function loadRoomMemberCharacters(db: Database.Database, roomId: string): Array<Character & { muted: boolean; member_sort_order: number }> {
  const rows = db.prepare(`
    SELECT c.*, m.muted AS _member_muted, m.sort_order AS _member_sort_order
    FROM chat_room_members m
    JOIN characters c ON c.id = m.character_id
    WHERE m.room_id = ?
    ORDER BY m.sort_order ASC, m.created_at ASC, m.character_id ASC
  `).all(roomId) as Array<Character & { _member_muted: number; _member_sort_order: number }>;

  return rows.map(({ _member_muted, _member_sort_order, ...char }) => ({
    ...char,
    muted: Boolean(_member_muted),
    member_sort_order: _member_sort_order,
  }));
}

function assertValidCharacters(db: Database.Database, characterIds: string[]): string[] {
  const uniqueIds = Array.from(new Set(characterIds));
  if (uniqueIds.length < 2) {
    throw new ChatRoomValidationError('A group room requires at least 2 distinct characters', 400);
  }
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const existing = db.prepare(`SELECT id FROM characters WHERE id IN (${placeholders})`)
    .all(...uniqueIds) as Array<{ id: string }>;
  const existingSet = new Set(existing.map(r => r.id));
  const missing = uniqueIds.filter(id => !existingSet.has(id));
  if (missing.length > 0) {
    throw new ChatRoomValidationError(`Character not found: ${missing.join(', ')}`, 404);
  }
  return uniqueIds;
}

export function createChatRoom(
  db: Database.Database,
  input: {
    name: string;
    scenario?: string;
    turn_mode?: ChatRoomTurnMode;
    max_auto_turns?: number;
    member_ids: string[];
  },
): ChatRoom {
  const uniqueMemberIds = assertValidCharacters(db, input.member_ids);
  const id = crypto.randomUUID().slice(0, 12);
  const now = new Date().toISOString();
  const turnMode: ChatRoomTurnMode = input.turn_mode ?? 'mention';
  const maxAutoTurns = Math.max(1, Math.min(MAX_ALLOWED_AUTO_TURNS, input.max_auto_turns ?? DEFAULT_MAX_AUTO_TURNS));

  db.transaction(() => {
    db.prepare(`
      INSERT INTO chat_rooms (id, name, scenario, turn_mode, max_auto_turns, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.name.trim(), input.scenario ?? '', turnMode, maxAutoTurns, now, now);

    const insertMember = db.prepare(`
      INSERT INTO chat_room_members (room_id, character_id, sort_order, muted, created_at)
      VALUES (?, ?, ?, 0, ?)
    `);
    uniqueMemberIds.forEach((characterId, index) => {
      insertMember.run(id, characterId, index, now);
    });
  })();

  return getChatRoomById(db, id)!;
}

export function updateChatRoom(
  db: Database.Database,
  roomId: string,
  input: {
    name?: string;
    scenario?: string;
    turn_mode?: ChatRoomTurnMode;
    max_auto_turns?: number;
    members?: Array<{ character_id: string; muted?: boolean; sort_order?: number }>;
  },
): ChatRoom | null {
  const existing = getChatRoomById(db, roomId);
  if (!existing) return null;

  let normalizedMembers: Array<{ character_id: string; muted: boolean; sort_order: number }> | undefined;
  if (input.members !== undefined) {
    const seen = new Set<string>();
    const deduped: Array<{ character_id: string; muted: boolean; sort_order: number }> = [];
    for (const member of input.members) {
      if (seen.has(member.character_id)) continue;
      seen.add(member.character_id);
      deduped.push({
        character_id: member.character_id,
        muted: Boolean(member.muted),
        sort_order: member.sort_order ?? deduped.length,
      });
    }
    assertValidCharacters(db, deduped.map(m => m.character_id));
    normalizedMembers = deduped;
  }

  const now = new Date().toISOString();
  db.transaction(() => {
    const updates: string[] = [];
    const values: unknown[] = [];

    if (input.name !== undefined) {
      updates.push('name = ?');
      values.push(input.name.trim());
    }
    if (input.scenario !== undefined) {
      updates.push('scenario = ?');
      values.push(input.scenario);
    }
    if (input.turn_mode !== undefined) {
      updates.push('turn_mode = ?');
      values.push(input.turn_mode);
    }
    if (input.max_auto_turns !== undefined) {
      updates.push('max_auto_turns = ?');
      values.push(Math.max(1, Math.min(MAX_ALLOWED_AUTO_TURNS, input.max_auto_turns)));
    }
    updates.push('updated_at = ?');
    values.push(now);
    values.push(roomId);

    db.prepare(`UPDATE chat_rooms SET ${updates.join(', ')} WHERE id = ?`).run(...values);

    if (normalizedMembers) {
      db.prepare('DELETE FROM chat_room_members WHERE room_id = ?').run(roomId);
      const insertMember = db.prepare(`
        INSERT INTO chat_room_members (room_id, character_id, sort_order, muted, created_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      normalizedMembers.forEach((member, index) => {
        insertMember.run(roomId, member.character_id, member.sort_order ?? index, member.muted ? 1 : 0, now);
      });
      // Keep room conversations' compatibility character_id anchor pointing to a valid member
      const anchorCharacterId = normalizedMembers[0].character_id;
      const memberIds = normalizedMembers.map(m => m.character_id);
      const placeholders = memberIds.map(() => '?').join(', ');
      db.prepare(`
        UPDATE conversations
        SET character_id = ?
        WHERE room_id = ? AND character_id NOT IN (${placeholders})
      `).run(anchorCharacterId, roomId, ...memberIds);
    }
  })();

  return getChatRoomById(db, roomId);
}

export function addChatRoomMember(
  db: Database.Database,
  roomId: string,
  input: { character_id: string; muted?: boolean; sort_order?: number },
): ChatRoom | null {
  const room = getChatRoomById(db, roomId);
  if (!room) return null;

  const charExists = db.prepare('SELECT 1 FROM characters WHERE id = ?').get(input.character_id);
  if (!charExists) {
    throw new ChatRoomValidationError('Character not found', 404);
  }
  if (room.members.some(m => m.character_id === input.character_id)) {
    throw new ChatRoomValidationError('Character is already a member of this room', 409);
  }

  const now = new Date().toISOString();
  const nextOrder = input.sort_order ?? (room.members.length > 0
    ? Math.max(...room.members.map(m => m.sort_order)) + 1
    : 0);

  db.transaction(() => {
    db.prepare(`
      INSERT INTO chat_room_members (room_id, character_id, sort_order, muted, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(roomId, input.character_id, nextOrder, input.muted ? 1 : 0, now);
    db.prepare('UPDATE chat_rooms SET updated_at = ? WHERE id = ?').run(now, roomId);
  })();

  return getChatRoomById(db, roomId);
}

export function updateChatRoomMember(
  db: Database.Database,
  roomId: string,
  characterId: string,
  input: { muted?: boolean; sort_order?: number },
): ChatRoom | null {
  const existing = db.prepare('SELECT 1 FROM chat_room_members WHERE room_id = ? AND character_id = ?')
    .get(roomId, characterId);
  if (!existing) return null;

  const updates: string[] = [];
  const values: unknown[] = [];
  if (input.muted !== undefined) {
    updates.push('muted = ?');
    values.push(input.muted ? 1 : 0);
  }
  if (input.sort_order !== undefined) {
    updates.push('sort_order = ?');
    values.push(input.sort_order);
  }
  if (updates.length === 0) return getChatRoomById(db, roomId);

  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`UPDATE chat_room_members SET ${updates.join(', ')} WHERE room_id = ? AND character_id = ?`)
      .run(...values, roomId, characterId);
    db.prepare('UPDATE chat_rooms SET updated_at = ? WHERE id = ?').run(now, roomId);
  })();

  return getChatRoomById(db, roomId);
}

export function removeChatRoomMember(
  db: Database.Database,
  roomId: string,
  characterId: string,
): ChatRoom | null {
  const room = getChatRoomById(db, roomId);
  if (!room) return null;
  if (!room.members.some(m => m.character_id === characterId)) {
    throw new ChatRoomValidationError('Member not found in room', 404);
  }
  const remaining = room.members.filter(m => m.character_id !== characterId);
  if (remaining.length < 2) {
    throw new ChatRoomValidationError('A group room must have at least 2 members', 400);
  }

  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare('DELETE FROM chat_room_members WHERE room_id = ? AND character_id = ?')
      .run(roomId, characterId);
    // Keep room conversations' compatibility character_id anchor pointing to a remaining member
    db.prepare('UPDATE conversations SET character_id = ? WHERE room_id = ? AND character_id = ?')
      .run(remaining[0].character_id, roomId, characterId);
    db.prepare('UPDATE chat_rooms SET updated_at = ? WHERE id = ?').run(now, roomId);
  })();

  return getChatRoomById(db, roomId);
}

export function reorderChatRoomMembers(
  db: Database.Database,
  roomId: string,
  orderedCharacterIds: string[],
): ChatRoom | null {
  const room = getChatRoomById(db, roomId);
  if (!room) return null;

  const existingIds = new Set(room.members.map(m => m.character_id));
  const uniqueRequested = Array.from(new Set(orderedCharacterIds));
  if (uniqueRequested.length !== existingIds.size || uniqueRequested.some(id => !existingIds.has(id))) {
    throw new ChatRoomValidationError('character_ids must match the exact set of room members', 400);
  }

  const now = new Date().toISOString();
  db.transaction(() => {
    const stmt = db.prepare('UPDATE chat_room_members SET sort_order = ? WHERE room_id = ? AND character_id = ?');
    uniqueRequested.forEach((charId, index) => {
      stmt.run(index, roomId, charId);
    });
    db.prepare('UPDATE chat_rooms SET updated_at = ? WHERE id = ?').run(now, roomId);
  })();

  return getChatRoomById(db, roomId);
}

export function deleteChatRoom(db: Database.Database, roomId: string): { deleted: boolean; conversationIds: string[] } {
  const exists = db.prepare('SELECT 1 FROM chat_rooms WHERE id = ?').get(roomId);
  if (!exists) return { deleted: false, conversationIds: [] };

  const convRows = db.prepare('SELECT id FROM conversations WHERE room_id = ?').all(roomId) as Array<{ id: string }>;
  const conversationIds = convRows.map(r => r.id);

  db.transaction(() => {
    for (const convId of conversationIds) {
      db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(convId);
      db.prepare('DELETE FROM memory_tasks WHERE conversation_id = ?').run(convId);
    }
    db.prepare('DELETE FROM conversations WHERE room_id = ?').run(roomId);
    db.prepare('DELETE FROM chat_room_members WHERE room_id = ?').run(roomId);
    db.prepare('DELETE FROM chat_rooms WHERE id = ?').run(roomId);
  })();

  return { deleted: true, conversationIds };
}

// ---------------------------------------------------------------------------
// Turn Orchestration
// ---------------------------------------------------------------------------

export interface TurnOrchestrationMember {
  id: string;
  name: string;
  muted: boolean;
  personality?: string;
  basic_info?: string;
}

/**
 * Extracts `@CharacterName` mentions from user input in order of appearance.
 * Matches longest names first to avoid prefix collisions (e.g. `@Alice` vs `@Alice Wonderland`).
 */
export function extractMentionedCharacterIds(
  content: string,
  members: readonly TurnOrchestrationMember[],
): string[] {
  if (!content || members.length === 0) return [];
  const activeMembers = members.filter(m => !m.muted && m.name.trim().length > 0);
  if (activeMembers.length === 0) return [];

  // Sort by name length descending so longer names match first at any `@` position
  const sorted = [...activeMembers].sort((a, b) => b.name.trim().length - a.name.trim().length);
  const lowerContent = content.toLowerCase();
  const hits: Array<{ index: number; id: string }> = [];

  for (let pos = 0; pos < lowerContent.length; pos += 1) {
    if (lowerContent[pos] !== '@' && lowerContent[pos] !== '＠') continue;
    const afterAt = lowerContent.slice(pos + 1);
    for (const member of sorted) {
      const target = member.name.trim().toLowerCase();
      if (!afterAt.startsWith(target)) continue;
      // Ensure mention boundary: end of string, whitespace, punctuation, or CJK character
      const nextChar = afterAt[target.length];
      if (nextChar && /[a-z0-9_]/i.test(nextChar)) continue;
      hits.push({ index: pos, id: member.id });
      pos += target.length; // advance past matched name
      break;
    }
  }

  const seen = new Set<string>();
  const orderedIds: string[] = [];
  for (const hit of hits) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    orderedIds.push(hit.id);
  }
  return orderedIds;
}

function tokenizeContext(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,.;:!?()[\]{}"'，。；：！？（）【】《》、“”‘’/\\|+-]+/)
    .filter(token => token.length >= 2);
}

/**
 * Scores active members for `auto` mode based on recent context:
 * - Direct name mention in the latest message (+10) or recent turns (+3)
 * - Keyword overlap with member's personality / basic_info (+1 per token, capped at +4)
 * - Recency penalty: the immediately preceding speaker gets -6 so characters naturally take turns
 * - Already spoken in the current multi-turn burst: excluded by caller or penalized
 */
export function pickNextAutoSpeaker(params: {
  members: readonly TurnOrchestrationMember[];
  messages: ReadonlyArray<Pick<Message, 'role' | 'content' | 'speaker_character_id'>>;
  userContent?: string;
  alreadySpokenIds?: ReadonlySet<string>;
}): string | null {
  const active = params.members.filter(m => !m.muted);
  if (active.length === 0) return null;

  const candidates = params.alreadySpokenIds && params.alreadySpokenIds.size < active.length
    ? active.filter(m => !params.alreadySpokenIds!.has(m.id))
    : active;

  const recentMessages = params.messages.slice(-6);
  const latestText = (params.userContent?.trim() || recentMessages.at(-1)?.content || '').toLowerCase();
  const recentCombined = recentMessages.map(m => m.content).join(' ').toLowerCase();
  const latestTokens = new Set(tokenizeContext(latestText));
  const lastAssistantSpeakerId = [...recentMessages]
    .reverse()
    .find(m => m.role === 'assistant' && m.speaker_character_id)?.speaker_character_id ?? null;

  let bestId = candidates[0].id;
  let bestScore = -Infinity;

  for (let index = 0; index < candidates.length; index += 1) {
    const member = candidates[index];
    const nameLower = member.name.trim().toLowerCase();
    let score = 0;

    if (nameLower && latestText.includes(nameLower)) {
      score += 10;
    } else if (nameLower && recentCombined.includes(nameLower)) {
      score += 3;
    }

    const profileTokens = tokenizeContext(`${member.personality ?? ''} ${member.basic_info ?? ''}`);
    let overlap = 0;
    for (const token of profileTokens) {
      if (latestTokens.has(token)) {
        overlap += 1;
        if (overlap >= 4) break;
      }
    }
    score += overlap;

    if (lastAssistantSpeakerId && member.id === lastAssistantSpeakerId) {
      score -= 6;
    }

    // Small deterministic tie-breaker favoring member list order
    score -= index * 0.01;

    if (score > bestScore) {
      bestScore = score;
      bestId = member.id;
    }
  }

  return bestId;
}

/**
 * Resolves the ordered list of speaker character IDs for a group room turn.
 * Always returns only valid, non-muted room members and respects the turn cap.
 */
export function selectRoomSpeakers(params: {
  turnMode: ChatRoomTurnMode;
  maxAutoTurns?: number;
  maxTurnsOverride?: number;
  members: readonly TurnOrchestrationMember[];
  messages: ReadonlyArray<Pick<Message, 'role' | 'content' | 'speaker_character_id'>>;
  userContent?: string;
  explicitSpeakerId?: string;
}): string[] {
  const active = params.members.filter(m => !m.muted);
  if (active.length === 0) return [];

  const roomCap = Math.max(1, Math.min(MAX_ALLOWED_AUTO_TURNS, params.maxAutoTurns ?? DEFAULT_MAX_AUTO_TURNS));
  const effectiveCap = params.maxTurnsOverride !== undefined
    ? Math.max(1, Math.min(roomCap, params.maxTurnsOverride))
    : roomCap;

  // 1. Explicit manual pick (e.g. clicked participant chip or continue-as-character)
  if (params.explicitSpeakerId) {
    const picked = active.find(m => m.id === params.explicitSpeakerId);
    if (picked) return [picked.id];
    // If explicit speaker is muted or not found, fall through cleanly
  }

  // 2. @mention in user content works across all modes
  const mentioned = extractMentionedCharacterIds(params.userContent ?? '', active);
  if (mentioned.length > 0) {
    return mentioned.slice(0, effectiveCap);
  }

  // 3. Mode-specific selection
  if (params.turnMode === 'mention') {
    // No explicit mention/pick: pick the next speaker after the last assistant (or first active)
    const lastSpeakerId = [...params.messages]
      .reverse()
      .find(m => m.role === 'assistant' && m.speaker_character_id)?.speaker_character_id ?? null;
    if (!lastSpeakerId) return [active[0].id];
    const lastIndex = active.findIndex(m => m.id === lastSpeakerId);
    const nextIndex = lastIndex >= 0 ? (lastIndex + 1) % active.length : 0;
    return [active[nextIndex].id];
  }

  if (params.turnMode === 'round_robin') {
    const lastSpeakerId = [...params.messages]
      .reverse()
      .find(m => m.role === 'assistant' && m.speaker_character_id)?.speaker_character_id ?? null;
    const lastIndex = lastSpeakerId ? active.findIndex(m => m.id === lastSpeakerId) : -1;
    const startIndex = lastIndex >= 0 ? (lastIndex + 1) % active.length : 0;
    const count = Math.min(active.length, effectiveCap);
    const speakers: string[] = [];
    for (let i = 0; i < count; i += 1) {
      speakers.push(active[(startIndex + i) % active.length].id);
    }
    return speakers;
  }

  // turnMode === 'auto': pick initial speaker (subsequent turns can be dynamically re-scored in runChat)
  const count = Math.min(active.length, effectiveCap);
  const speakers: string[] = [];
  const spoken = new Set<string>();
  for (let i = 0; i < count; i += 1) {
    const nextId = pickNextAutoSpeaker({
      members: active,
      messages: params.messages,
      userContent: i === 0 ? params.userContent : undefined,
      alreadySpokenIds: spoken,
    });
    if (!nextId) break;
    speakers.push(nextId);
    spoken.add(nextId);
  }
  return speakers;
}

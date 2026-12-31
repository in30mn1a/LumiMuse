import { MEMORY_STATUSES, type MemoryCategory, type MemoryKind, type MemoryStatus } from '@/types';
import type { MemoryArchiveSourceMemory } from '@/lib/memory-archive';

export interface MemorySourceRow {
  id: string;
  category: MemoryCategory;
  content: string;
  confidence: number;
  tags: string;
  source_msg_ids: string;
  memory_kind: MemoryKind;
  importance: number;
  emotional_weight: number;
  status: MemoryStatus;
  pinned: number;
  metadata: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isMemoryStatus(value: unknown): value is MemoryStatus {
  return typeof value === 'string' && (MEMORY_STATUSES as readonly string[]).includes(value);
}

export function parseJsonStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function parseJsonObject(value: unknown): Record<string, unknown> {
  if (isPlainObject(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function toSourceMemory(row: MemorySourceRow): MemoryArchiveSourceMemory {
  return {
    id: row.id,
    category: row.category,
    content: row.content,
    confidence: row.confidence,
    tags: parseJsonStringArray(row.tags),
    source_msg_ids: parseJsonStringArray(row.source_msg_ids),
    memory_kind: row.memory_kind,
    importance: row.importance,
    emotional_weight: row.emotional_weight,
    status: row.status,
    pinned: row.pinned === 1,
    metadata: parseJsonObject(row.metadata),
  };
}

import type { Character } from '@/types';

export const BACKUP_FILE_ACCEPT = '.zip,.json,.png,application/zip,application/json,image/png';

export interface ImportBackupOptions {
  includeCharacter: boolean;
  includeMemories: boolean;
  includeConversations: boolean;
  includeProfiles: boolean;
  includeEmbeddings: boolean;
  includeSettings?: boolean;
}

export interface ImportBackupResponse {
  ok?: boolean;
  error?: string;
  imported?: number;
  groupsImported?: number;
  settingsImported?: boolean;
  mediaImported?: number;
  memoriesImported?: number;
  conversationsImported?: number;
  profilesImported?: number;
  profileVersionsImported?: number;
  embeddingsImported?: number;
  characterDraft?: Partial<Character>;
  droppedCardFields?: string[];
  warnings?: Array<{ type?: string; originalName?: string; newName?: string; message?: string; droppedFields?: string[] }>;
}

export function isZipBackupFile(file: Pick<File, 'name' | 'type'>): boolean {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  return name.endsWith('.zip') || type === 'application/zip' || type === 'application/x-zip-compressed';
}

export function isPngCardFile(file: Pick<File, 'name' | 'type'>): boolean {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  return name.endsWith('.png') || type === 'image/png';
}

export function buildImportSearchParams(
  options: ImportBackupOptions,
  targetCharacterId?: string,
): URLSearchParams {
  const params = new URLSearchParams({
    ...(targetCharacterId ? { target_character_id: targetCharacterId } : {}),
    include_character: options.includeCharacter ? '1' : '0',
    include_memories: options.includeMemories ? '1' : '0',
    include_conversations: options.includeConversations ? '1' : '0',
    include_profiles: options.includeProfiles ? '1' : '0',
    // embedding 默认关闭，仅在勾选时传 1，不传 0（与导出端语义对称：默认关）
    ...(options.includeEmbeddings ? { include_embeddings: '1' } : {}),
    ...(options.includeSettings ? { include_settings: '1' } : {}),
  });
  return params;
}

export async function uploadBackupImport(
  file: File,
  params: URLSearchParams,
): Promise<{ response: Response; data: ImportBackupResponse }> {
  const contentType = isZipBackupFile(file)
    ? 'application/zip'
    : isPngCardFile(file)
      ? 'image/png'
      : 'application/json';
  const response = await fetch('/api/import?' + params.toString(), {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: file,
  });
  let data: ImportBackupResponse = {};
  try {
    data = await response.json() as ImportBackupResponse;
  } catch {
    data = {};
  }
  return { response, data };
}

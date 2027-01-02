import type { Character } from '@/types';
import type { UpdateCharacter } from '@/hooks/characters/useCharacterDraft';

/** 角色编辑页各标签页内容的公共参数 */
export interface CharacterEditorTabProps {
  character: Character;
  update: UpdateCharacter;
}

export const FIELD_LABEL = 'mb-2 block text-sm font-medium text-text-secondary';

import type { Persona } from '@/types';

export type PersonaResolutionSource = 'conversation' | 'character' | 'default' | 'fallback';

export interface ResolvedPersona {
  name: string;
  description: string;
  avatar_url: string | null;
  persona: Persona | null;
  source: PersonaResolutionSource;
}

export function getFallbackUserName(language?: string | null): string {
  return language === 'en' ? 'User' : '用户';
}

/**
 * Pure persona resolution by precedence:
 * 1. conversation binding
 * 2. character binding
 * 3. workspace default persona
 * 4. localized fallback ('用户' for zh, 'User' for en)
 */
export function resolveActivePersonaFromList(
  personas: readonly Persona[],
  options: {
    conversationPersonaId?: string | null;
    characterPersonaId?: string | null;
    language?: string | null;
  },
): ResolvedPersona {
  const byId = new Map(personas.map(persona => [persona.id, persona]));

  const convId = options.conversationPersonaId?.trim() || null;
  if (convId) {
    const found = byId.get(convId);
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

  const charId = options.characterPersonaId?.trim() || null;
  if (charId) {
    const found = byId.get(charId);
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

  const defaultPersona = personas.find(persona => persona.is_default) ?? null;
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

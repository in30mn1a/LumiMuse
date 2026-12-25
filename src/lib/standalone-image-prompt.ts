import type { Character, ImageGenSettings, Message } from '@/types';
import type { ChatMessage } from '@/lib/api-client';
import {
  prepareImageTagsForLlm,
  restoreSensitiveImageTagsToPrompt,
  stripKnownSensitiveImageTags,
} from '@/lib/image-prompt-sensitive-tags';
import { stripInlinePrompt } from '@/lib/inline-image-prompt';
import {
  formatNaiPromptFields,
  parseNaiPromptFields,
  resolveImagePromptStyle,
  stripGeneratedUndesiredContent,
  type ImagePromptStyle,
} from '@/lib/nai-image';
import {
  appearanceTagsContextLabel,
  naiTagRuleSuffix,
  promptGenerationSystemForStyle,
  promptGenerationUserFooterForStyle,
} from '@/lib/image-prompt-instructions';

export type ImagePromptCharacter = Pick<Character,
  | 'name' | 'basic_info' | 'personality' | 'scenario' | 'other_info'
  | 'image_tags' | 'user_image_tags' | 'image_prompt_other_requirements'
>;

function parsePositivePrompt(result: string, style: ImagePromptStyle): string {
  if (style === 'nai-v5') {
    const fields = parseNaiPromptFields(result);
    if (fields.structured) return formatNaiPromptFields(fields);
  }

  // 兼容旧格式。多个 POSITIVE 行取最后一行，未给出时保留无标头的正文。
  let prompt = '';
  for (const line of result.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('POSITIVE:')) prompt = trimmed.slice(9).trim();
  }
  return prompt || result.replace(/POSITIVE:|NEGATIVE:.*$/gm, '').trim();
}

/** 气泡生图的请求和结果共用同一次选择的风格与原始外貌标签。 */
export function prepareStandaloneImagePrompt({ imageGen, character, messages, userHint }: {
  imageGen: ImageGenSettings;
  character: ImagePromptCharacter | undefined;
  messages: Pick<Message, 'role' | 'content'>[];
  userHint?: string;
}) {
  const style = resolveImagePromptStyle(imageGen);
  const characterTags = character?.image_tags;
  const userTags = character?.user_image_tags;
  const originalImageTags = [characterTags, userTags].filter(Boolean).join(', ').trim();
  let context = '';
  if (character) {
    context += `【角色信息】\n`;
    context += `角色名：${character.name}\n`;
    if (character.basic_info) context += `基本信息：${character.basic_info}\n`;
    if (character.personality) context += `性格：${character.personality}\n`;
    if (character.scenario) context += `世界观/场景设定：${character.scenario}\n`;
    if (character.other_info) context += `其他补充信息：${character.other_info}\n`;
    const { tagsForLlm } = prepareImageTagsForLlm(characterTags);
    if (tagsForLlm) context += `\n${appearanceTagsContextLabel(style, 'character')}\n${tagsForLlm}\n`;
    const { tagsForLlm: userTagsForLlm } = prepareImageTagsForLlm(userTags);
    if (userTagsForLlm) context += `\n${appearanceTagsContextLabel(style, 'user')}\n${userTagsForLlm}\n`;
  }

  context += '\n【最近对话（用于推断当前场景、动作、情绪）】\n';
  for (const msg of messages) {
    const role = msg.role === 'user' ? '用户' : character?.name || 'AI';
    context += `${role}：${stripInlinePrompt(msg.content)}\n`;
  }

  if (character?.image_prompt_other_requirements?.trim()) {
    context += `\n【生图其他要求】\n${character.image_prompt_other_requirements}\n`;
  }

  if (userHint) {
    context += `\n【用户额外指定（最高优先级）】\n${userHint}\n`;
  }

  context += `\n${promptGenerationUserFooterForStyle(style)}`;

  return {
    messages: [
      { role: 'system', content: promptGenerationSystemForStyle(style) + naiTagRuleSuffix(imageGen?.engine) },
      { role: 'user', content: stripKnownSensitiveImageTags(context, originalImageTags) },
    ] satisfies ChatMessage[],
    parse(result: string): string {
      const prompt = parsePositivePrompt(result, style);
      const restored = restoreSensitiveImageTagsToPrompt(prompt, characterTags, userTags);
      return stripGeneratedUndesiredContent(restored);
    },
  };
}

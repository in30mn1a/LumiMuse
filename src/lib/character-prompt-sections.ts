import { createStMacroState, DEFAULT_USER_NAME, renderStMacros, resolveUserName, type StMacroContext } from '@/lib/st-macros';

const SPEAKER_MACRO_RE = /\{\{(user|char)\}\}/gi;
const EXAMPLE_START_LINE_RE = /^\s*<START>\s*$/i;

export const OTHER_INFO_SECTION_TITLE = '## 其他补充信息';

export function substituteSpeakerMacros(raw: string, charName: string, userName = '用户'): string {
  const speakerChar = charName.trim() || '角色';
  const speakerUser = userName.trim() || '用户';
  return raw.replace(
    SPEAKER_MACRO_RE,
    (_, name: string) => (name.toLowerCase() === 'char' ? speakerChar : speakerUser),
  );
}

export interface RenderExampleDialogueOptions {
  userName?: string;
  macroContext?: StMacroContext;
  seedBase?: string;
}

/** 把 <START> 分隔行转为分组空行并压缩多余空行。 */
function normalizeExampleLines(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => (EXAMPLE_START_LINE_RE.test(line) ? '' : line.trimEnd()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 把角色示例对话渲染成一段带标注的文本，而不是拆成 user/assistant 轮次。
 *
 * 若传入 macroContext.mesExamples（buildCharacterMacroContext 已用统一字段种子展开好的纯示例），
 * 直接复用该结果做换行清理，不再二次解析其中的宏：这样 marker 正文（去包装后）与 {{mesExamples}}
 * 逐字节一致，{{pick}} 的选择也完全相同。未传 macroContext 时才在这里展开一次宏。
 */
export function renderExampleDialogue(
  raw: string,
  charName: string,
  optionsOrUserName?: string | RenderExampleDialogueOptions,
): string {
  const options: RenderExampleDialogueOptions = typeof optionsOrUserName === 'string'
    ? { userName: optionsOrUserName }
    : optionsOrUserName ?? {};
  const speakerChar = charName.trim() || '角色';
  const userName = resolveUserName(options.userName ?? options.macroContext?.user);

  let body: string;
  if (options.macroContext?.mesExamples !== undefined) {
    body = normalizeExampleLines(options.macroContext.mesExamples);
  } else {
    const normalized = normalizeExampleLines(raw);
    if (!normalized) return '';
    body = renderStMacros(normalized, createStMacroState(), {
      ...options.macroContext,
      user: userName,
      char: speakerChar,
      pickSeed: `${options.seedBase ?? ''}:mesExamples`,
    }).content.trim();
  }
  if (!body) return '';

  return [
    '## 示例对话',
    `以下示例只用于示范${speakerChar}的说话风格和互动方式，各组相互独立，不是本次对话中已经发生的内容。示例里的事件、动作和用户说过的话都不能当作真实经历或已知信息，回复时也不要照搬原句。`,
    `<example_dialogue>\n${body}\n</example_dialogue>`,
  ].join('\n\n');
}



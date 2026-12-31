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

/**
 * 渲染角色的「其他补充信息」段落（含 `{{char}}` / `{{user}}` 宏替换）。
 * 空白内容返回空串，确保未填写时不产生多余消息。
 */
export function renderCharacterOtherInfo(
  raw: string | null | undefined,
  charName: string,
  userName = '用户',
): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  const body = substituteSpeakerMacros(trimmed, charName, userName);
  return `${OTHER_INFO_SECTION_TITLE}\n${body}`;
}

/**
 * 把角色示例对话渲染成一段带标注的文本，而不是拆成 user/assistant 轮次。
 *
 * 拆成轮次时，模型会把示例当成本次对话已经发生的内容：示例里的事件、情绪和用户的话
 * （如"别碰我""今天很烦"）会延续到正式聊天里。示例又多以 {{char}} 结尾，开场白是第一条
 * assistant 消息，mergeConsecutiveRoles 会把两者合成一条，示例和正式对话之间完全没有边界。
 *
 * 原文多行内容与分组空行原样保留；SillyTavern 的 <START> 分隔行转成空行。
 */
export function renderExampleDialogue(raw: string, charName: string, userName = '用户'): string {
  const speakerChar = charName.trim() || '角色';
  const body = substituteSpeakerMacros(
    raw
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(line => (EXAMPLE_START_LINE_RE.test(line) ? '' : line.trimEnd()))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    speakerChar,
    userName,
  );
  if (!body) return '';

  return [
    '## 示例对话',
    `以下示例只用于示范${speakerChar}的说话风格和互动方式，各组相互独立，不是本次对话中已经发生的内容。示例里的事件、动作和用户说过的话都不能当作真实经历或已知信息，回复时也不要照搬原句。`,
    `<example_dialogue>\n${body}\n</example_dialogue>`,
  ].join('\n\n');
}

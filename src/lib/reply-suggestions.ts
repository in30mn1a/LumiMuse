/** 只随本轮完成事件下发，不属于消息或消息版本的元数据。 */
export interface ReplySuggestions {
  messageId: string;
  version: number;
  items: string[];
}

export function replySuggestionInstruction(withImage: boolean): string {
  const position = withImage ? '完整角色正文之后、[IMG] 块之前' : '完整角色正文之后';
  return `（系统附加要求，不算跳出角色）请在${position}另起一行，用 [REPLIES] 和 [/REPLIES] 包裹恰好三条用户可以直接发送的下一句回复。结合本轮情境，模仿用户的语言和口吻，给出三个不同方向的自然短句，每行一句，不加编号、引号或解释。建议仅供用户选择，不属于剧情，正文里不要代替用户发言。`;
}

const OPEN = /\[REPLIES[ \t]*\]/i;

/** 诊断也识别截断的开头，避免把不完整的建议块误报为完全漏写。 */
export function hasReplySuggestionMarker(text: string): boolean {
  return OPEN.test(text) || partialMarker(text).length >= '[REPL'.length || /\[\/REPLIES[ \t]*\]/i.test(text);
}

function partialMarker(text: string) {
  const bracket = text.lastIndexOf('[');
  if (bracket < 0) return '';
  const tail = text.slice(bracket);
  const marker = '[REPLIES';
  const partial = tail.length <= marker.length && marker.startsWith(tail.toUpperCase());
  return partial || /^\[REPLIES[ \t]+$/i.test(tail) ? tail : '';
}

/** 建议和其后的生图块都不进流式气泡。暂存跨分片的标记前缀，普通方括号原样放行。 */
export function hideReplySuggestionTail(emit: (text: string) => void) {
  let pending = '';
  let hidden = false;
  return (chunk: string) => {
    if (hidden) return;
    const text = pending + chunk;
    const start = text.search(OPEN);
    if (start >= 0) {
      hidden = true;
      if (start) emit(text.slice(0, start));
      return;
    }
    pending = partialMarker(text);
    if (text.length > pending.length) emit(text.slice(0, text.length - pending.length));
  };
}

/** 模型漏写闭合标记时也剥离建议，保留独立的生图块。只展示完整且互不重复的三条。 */
export function extractReplySuggestions(text: string) {
  let items: string[] | undefined;
  // 优先配对闭合标记，防止建议中提到 [IMG] 时把剩余建议误当成正文。
  const block = /(\[REPLIES[ \t]*\])([\s\S]*?)(\[\/REPLIES[ \t]*\]|$)/gi;
  let body = text.replace(block, (whole, open: string, raw: string, close: string, index: number) => {
    let prefix = '';
    if (OPEN.test(raw) || !close) {
      // 正文里单独提到标记时，从下一行真正的建议块开始。重复开标记则整块作废。
      const lineStart = text.lastIndexOf('\n', index - 1) + 1;
      const inline = text.slice(lineStart, index).trim() && !/^[ \t]*\r?\n/.test(raw);
      const next = inline ? /^[ \t]*\[REPLIES[ \t]*\]/im.exec(raw) : null;
      if (next) {
        prefix = open + raw.slice(0, next.index);
        raw = raw.slice(next.index + next[0].length);
      } else if (inline && !close && /^[ \t]/.test(raw) && !OPEN.test(raw)) {
        return whole;
      }
    }
    if (!close) {
      const image = raw.search(/^[ \t]*\[IMG\]/im);
      return image < 0 ? prefix : prefix + raw.slice(image);
    }
    if (OPEN.test(raw)) return prefix;
    const lines = raw.split(/\r?\n/)
      .map(line => line.trim().replace(/^(?:[-*•]\s+|[1-3](?:[、)]|\.(?!\d))\s*)/, ''))
      .filter(Boolean);
    if (lines.length === 3 && new Set(lines).size === 3) items = lines;
    return prefix;
  });
  const partial = partialMarker(body);
  if (partial.length >= '[REPL'.length) body = body.slice(0, -partial.length);
  return { body: body === text ? body : body.trimEnd(), items };
}

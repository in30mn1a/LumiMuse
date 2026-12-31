/** 只随本轮完成事件下发，不属于消息或消息版本的元数据。 */
export interface ReplySuggestions {
  messageId: string;
  version: number;
  items: string[];
}

export type ReplySuggestionParseStatus = 'parsed' | 'missing_marker' | 'filtered' | 'invalid_format';
export type ReplySuggestionStatus = 'idle' | 'loading' | 'ready' | 'error';

export function replySuggestionInstruction(withImage: boolean): string {
  const position = withImage ? '完整角色正文之后、[IMG] 块之前' : '完整角色正文之后';
  return `（系统附加要求，不算跳出角色）请在${position}另起一行，用 [REPLIES] 和 [/REPLIES] 包裹恰好三条用户可以直接发送的下一轮回复。
先回看对话中用户本人最近的发言，尤其是相似情境下的原话。沿用用户的语言、称呼、人称、语气、标点和篇幅，留意用户如何穿插对白、括号动作和内心旁白。历史不足时参考本轮用户原话。不要照抄旧句，也不要模仿角色的文风。
从用户当下的视角和知情范围出发，接着用户正在做的事写。用户惯用括号叙述时，可以整条只写（动作或想法），不必开口或提问。不要回应用户不知道的事，也不要替角色决定反应。
三条写法都要像同一个用户，内容各有不同。每条独占一行，不加编号、外层引号、时间戳或解释。建议仅供用户选择，不属于剧情，正文里不要代替用户发言。`;
}

const OPEN = /\[REPLIES[ \t]*\]/i;
const CLOSE_GLOBAL = /\[\/REPLIES[ \t]*\]/gi;
const LIST_PREFIX = /^(?:[-*•·]\s+|[（(]\d+[)）][.、:：]?\s*|\d+(?:[、)）:：](?!\d)|\.(?!\d))\s*)/;
const OUTER_QUOTE_PAIRS: readonly [string, string][] = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
];

function stripOuterQuotes(line: string): string {
  let current = line.trim();
  for (const [open, close] of OUTER_QUOTE_PAIRS) {
    if (current.length >= 2 && current.startsWith(open) && current.endsWith(close)) {
      const inner = current.slice(open.length, current.length - close.length).trim();
      if (inner && !inner.includes(close)) {
        current = inner;
        break;
      }
    }
  }
  return current;
}

/** 清理列表前缀与外层引号，按原顺序去重并保留 1 至 3 条非空建议。 */
export function parseReplySuggestionLines(raw: string): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = stripOuterQuotes(line.trim().replace(LIST_PREFIX, ''));
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    items.push(cleaned);
    if (items.length === 3) break;
  }
  return items;
}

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

/** 模型漏写闭合标记时也解析并剥离建议，保留独立的生图块。按序去重，保留 1 至 3 条有效建议。 */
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
    let suffix = '';
    if (!close) {
      const image = raw.search(/^[ \t]*\[IMG\]/im);
      if (image >= 0) {
        suffix = raw.slice(image);
        raw = raw.slice(0, image);
      }
    }
    if (OPEN.test(raw)) return prefix + suffix;
    const lines = parseReplySuggestionLines(raw);
    if (lines.length >= 1) items = lines;
    return prefix + suffix;
  });
  body = body.replace(CLOSE_GLOBAL, '');
  const partial = partialMarker(body);
  if (partial.length >= '[REPL'.length) body = body.slice(0, -partial.length);
  return { body: body === text ? body : body.trimEnd(), items };
}

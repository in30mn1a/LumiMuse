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

/** 快捷回复「刷新」专用指令：不续写角色正文，直接产出建议；主聊天指令文本保持逐字节不变。 */
export function refreshReplySuggestionInstruction(): string {
  return `（系统附加要求，不算跳出角色）现在不要续写角色正文，也不要写任何解释或开场白，只输出 [REPLIES] 和 [/REPLIES] 包裹的三条用户下一轮可以直接发送的回复。
先回看对话中用户本人最近的发言，尤其是相似情境下的原话。沿用用户的语言、称呼、人称、语气、标点和篇幅，留意用户如何穿插对白、括号动作和内心旁白。历史不足时参考本轮用户原话。不要照抄旧句，也不要模仿角色的文风。
从用户当下的视角和知情范围出发，接着用户正在做的事写。用户惯用括号叙述时，可以整条只写（动作或想法），不必开口或提问。不要回应用户不知道的事，也不要替角色决定反应。
三条写法都要像同一个用户，内容各有不同，不加外层引号、时间戳或解释。建议仅供用户选择，不属于剧情。
每条以编号开头，从头到尾写在同一行：括号动作和对白属于同一条时要连着写，不要换行或空行拆开，也不要沿用角色回复里动作、对白各占一段的排版。格式如下：
[REPLIES]
1. 第一条
2. 第二条
3. 第三条
[/REPLIES]`;
}

const OPEN = /\[REPLIES[ \t]*\]/i;
const CLOSE_GLOBAL = /\[\/REPLIES[ \t]*\]/gi;
const NUMBERED_PREFIX = /^(?:[（(]\d+[)）][.、:：]?\s*|\d+(?:[、)）:：](?!\d)|\.(?!\d))\s*)/;
const BULLET_PREFIX = /^[-*•·](?:\s+|$)/;
// 只剥 ASCII 直引号；中文「」『』“”‘’是用户语气的一部分，整句外层引号原样保留。
const ASCII_OUTER_QUOTES = ['"', "'"] as const;

// 模型在列表前后多写的客套/说明行，例如「以下是三条建议：」「用户回复建议：」「Here are 3 suggestions:」。
// 只匹配明确的元话语（建议/回复/选项等标题词），避免误删用户真实会说的短句。
const META_WORD = '(?:建议|回复|选项|台词|方案|suggestion|reply|response|option)';
const META_PREAMBLE_RE = new RegExp([
  `^[\\s*#]*(?:以下是|如下是|这是|为你准备|给你|为您准备|下面(?:是|给出)|这里(?:是|给出)).*${META_WORD}.*[:：\\s*#]*$`,
  `^[\\s*#]*(?:好的|当然|没问题|可以)[，,：:\\s]*(?:以下是|这是|给你)?[^\\n]*${META_WORD}[^\\n]*[:：*]*$`,
  `^[\\s*#]*(?:用户(?:下一轮)?(?:的)?|角色(?:下一轮)?(?:的)?)?(?:${META_WORD})+(?:示例|参考|备选)?(?:如下)?\\s*[:：]\\s*[*#]*$`,
  '^[\\s*#]*(?:here\\s+are\\b|these\\s+are\\b|sure\\b|certainly\\b)[^\\n]*\\b(?:suggestions?|repl(?:y|ies)|options?|responses?)\\b[^\\n]*$',
  '^[\\s*#]*(?:reply\\s+suggestions?|suggestions?|options?)\\s*[:：]\\s*[*#]*$',
].join('|'), 'i');

// 列表之后的结束语。只匹配谈论建议本身的话，「希望你别走」这类真实对白不能算。
const CLOSING_REMARK_RE = new RegExp([
  '^[\\s*#]*希望.*(?:喜欢|满意|帮到|帮助|有用|合适|符合)',
  `^[\\s*#]*(?:以上|这(?:几|三|些)条).*(?:${META_WORD}|选择|参考|直接)`,
  '^[\\s*#]*hope\\s+(?:this|these|it)\\b.*\\b(?:helps?|likes?|works?)\\b',
].join('|'), 'i');

function stripAsciiOuterQuotes(line: string): string {
  let current = line;
  for (const quote of ASCII_OUTER_QUOTES) {
    if (current.length >= 2 && current.startsWith(quote) && current.endsWith(quote)) {
      const inner = current.slice(1, -1).trim();
      if (inner && !inner.includes(quote)) {
        current = inner;
        break;
      }
    }
  }
  return current;
}

interface SuggestionLine {
  text: string;
  kind: 'numbered' | 'bullet' | 'plain';
  /** 与上一行之间隔着空行 */
  gap: boolean;
}

function readSuggestionLines(raw: string): SuggestionLine[] {
  const lines: SuggestionLine[] = [];
  let gap = false;
  // 编号独占一行时，边界记到它后面的第一行内容上
  let pendingKind: SuggestionLine['kind'] = 'plain';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      gap = lines.length > 0;
      continue;
    }
    if (trimmed.startsWith('```')) continue;
    const isNumbered = NUMBERED_PREFIX.test(trimmed);
    const isBullet = !isNumbered && BULLET_PREFIX.test(trimmed);
    const withoutList = trimmed.replace(NUMBERED_PREFIX, '').replace(BULLET_PREFIX, '');
    const text = stripAsciiOuterQuotes(withoutList).trim();
    const kind: SuggestionLine['kind'] = isNumbered ? 'numbered' : isBullet ? 'bullet' : pendingKind;
    if (!text) {
      pendingKind = kind;
      continue;
    }
    lines.push({ text, kind, gap });
    pendingKind = 'plain';
    gap = false;
  }
  return lines;
}

/** 整行只有括号动作，可以连着几个。「（动作）对白」本身已经完整，不算。 */
function isActionLine({ text }: SuggestionLine): boolean {
  let depth = 0;
  for (const char of text) {
    if (char === '（' || char === '(') depth += 1;
    else if (depth === 0 && char.trim()) return false;
    else if (char === '）' || char === ')') depth -= 1;
  }
  return depth === 0;
}

function isSpeechLine({ text }: SuggestionLine): boolean {
  return !/^[（(]/.test(text);
}

/**
 * 去掉客套行；带编号的列表里，第一条编号之前的无格式行是开场白（bullet 保留，混用列表符号也是正常建议）。
 * 列表开始之后的行是建议本身，措辞像客套话也保留；列表后的结束语由 groupByMarker 处理。
 */
function dropPreamble(source: SuggestionLine[]): SuggestionLine[] {
  const firstMarker = source.findIndex(line => line.kind !== 'plain');
  const nonMeta = source.filter((line, index) => (
    (firstMarker >= 0 && index >= firstMarker) || !META_PREAMBLE_RE.test(line.text)
  ));
  const lines = nonMeta.length > 0 ? nonMeta : source;
  const firstNumbered = lines.findIndex(line => line.kind === 'numbered');
  const hasPreamble = firstNumbered >= 1
    && lines.filter(line => line.kind === 'numbered').length >= 2
    && lines.slice(0, firstNumbered).some(line => line.kind === 'plain');
  return hasPreamble ? lines.slice(firstNumbered) : lines;
}

/** 编号或列表符号就是每条的边界，后面没有符号的行是同一条的续行。 */
function groupByMarker(lines: SuggestionLine[]): SuggestionLine[][] {
  const groups: SuggestionLine[][] = [];
  for (const line of lines) {
    const last = groups.at(-1);
    if (line.kind !== 'plain' || !last || last[0].kind === 'plain') groups.push([line]);
    else last.push(line);
  }
  // 最后一条后面可能跟着结束语。动作和带引号的对白一定是续行；动作后面的话通常是它的对白，
  // 隔着空行又像结束语时，要前面各条也有这么多行才算；其余的话不超过前面各条的行数。
  const tail = groups[groups.length - 1];
  const usualLength = Math.max(1, ...groups.slice(0, -1).map(group => group.length));
  const isRemark = ({ text, gap }: SuggestionLine) => gap && (META_PREAMBLE_RE.test(text) || CLOSING_REMARK_RE.test(text));
  const continuesTail = (line: SuggestionLine, index: number) => {
    if (isActionLine(line) || /^[“「『‘]/.test(line.text)) return true;
    return isActionLine(tail[index - 1])
      ? index < usualLength || !isRemark(line)
      : index < usualLength && !isRemark(line);
  };
  let keep = 1;
  while (keep < tail.length && continuesTail(tail[keep], keep)) keep += 1;
  const rest = tail.splice(keep);
  if (tail[0].kind === 'bullet') groups.push(...rest.filter(line => !isRemark(line)).map(line => [line]));
  return groups;
}

/**
 * 没有编号时靠段落和行的形态归组。模型常照搬角色正文的排版，把一条建议的动作和对白拆成两行，
 * 直接按行切会把一条显示成两条，后面的建议也被挤掉。
 * 恰好三行时视为遵守了「每条一行」，不合并：整条只写动作也是合法建议。
 */
function groupByLayout(lines: SuggestionLine[]): SuggestionLine[][] {
  const paragraphs: SuggestionLine[][] = [];
  for (const line of lines) {
    const last = paragraphs.at(-1);
    if (!last || line.gap) paragraphs.push([line]);
    else last.push(line);
  }
  const multiLine = paragraphs.filter(paragraph => paragraph.length > 1);
  if (
    (paragraphs.length === 2 || paragraphs.length === 3)
    && (multiLine.length >= 2 || multiLine[0]?.length === 2)
    && multiLine.every(paragraph => paragraph.some(isActionLine) && paragraph.some(isSpeechLine))
  ) return paragraphs;

  if (lines.length === 3) return lines.map(line => [line]);

  // 默认动作在前；只有整块以对白开头、以动作结尾时，才是「对白 + 动作」的写法。
  const speechFirst = lines.length > 0 && isSpeechLine(lines[0]) && isActionLine(lines[lines.length - 1]);
  const [isHead, isFollow] = speechFirst ? [isSpeechLine, isActionLine] : [isActionLine, isSpeechLine];
  const groups: SuggestionLine[][] = [];
  for (const line of lines) {
    const last = groups.at(-1);
    if (last?.length === 1 && isHead(last[0]) && isFollow(line)) last.push(line);
    else groups.push([line]);
  }
  return groups;
}

/** 同一条的多行并成一行；前一行没有以中文标点或闭括号收尾时补一个空格。 */
function joinSuggestionLines(lines: SuggestionLine[]): string {
  return lines.reduce((joined, { text }) => (
    !joined ? text : `${joined}${/[）」』”’。！？…～，、；：—]$/.test(joined) ? '' : ' '}${text}`
  ), '');
}

/**
 * 模型把建议写成 JSON 字符串数组（或只包了一层对象）时，数组元素就是每条的边界。
 * 前后可以有用冒号或换行隔开的说明，这时至少要有两条，避免把建议里提到的方括号当成数组。
 */
function parseJsonSuggestions(raw: string): string[] | null {
  const text = raw.replace(/^[ \t]*```.*$/gm, '').trim();
  const start = text.search(/[[{]/);
  const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}')) + 1;
  if (start < 0 || end <= start) return null;
  if (!/(?:^|[:：\n])\s*$/.test(text.slice(0, start)) || !/^\s*(?:$|\n)/.test(text.slice(end))) return null;
  try {
    const value = JSON.parse(text.slice(start, end)) as unknown;
    const list: unknown = Array.isArray(value) ? value : Object.values(value as object).find(Array.isArray);
    if (!Array.isArray(list) || !list.every(item => typeof item === 'string')) return null;
    return list.length >= 2 || end - start === text.length ? list : null;
  } catch {
    return null;
  }
}

/** 清理列表前缀、跳过明显开场白，把拆成多行的同一条并回一行，按原顺序去重并保留 1 至 3 条非空建议。 */
export function parseReplySuggestionLines(raw: string): string[] {
  const json = parseJsonSuggestions(raw);
  let groups: SuggestionLine[][];
  if (json) {
    groups = json.map(readSuggestionLines);
  } else {
    const lines = dropPreamble(readSuggestionLines(raw));
    const hasMarkers = lines[0]?.kind === 'numbered' || lines.filter(line => line.kind !== 'plain').length >= 2;
    groups = hasMarkers ? groupByMarker(lines) : groupByLayout(lines);
  }
  return [...new Set(groups.map(joinSuggestionLines).filter(Boolean))].slice(0, 3);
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

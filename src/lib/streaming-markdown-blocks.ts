export interface StreamingMarkdownBlocks {
  /** 已封口、不会再随后续流式分片改变的顶层块 */
  completed: string[];
  /** 仍在追加中的最后一个顶层块（可能为空串） */
  active: string;
}

interface LineSpan {
  /** 行内容起始偏移（不含前一行换行符） */
  start: number;
  /** 行内容结束偏移（不含本行换行符） */
  contentEnd: number;
  /** 本行结束偏移（含本行换行符） */
  end: number;
  /** 是否以换行符结束（未到 EOF） */
  hasNewline: boolean;
}

interface FenceState {
  char: '`' | '~';
  length: number;
  /** 是否为顶层围栏（非列表/引用内嵌） */
  topLevel: boolean;
}

type ListMarker =
  | { kind: 'ul'; bullet: '-' | '+' | '*' }
  | { kind: 'ol'; delimiter: '.' | ')' };

const BLANK_LINE = /^[ \t]*$/;
const TOP_LEVEL_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const NESTED_FENCE_OPEN = /^(?:[ \t]*>[ \t]*)*[ \t]*(`{3,}|~{3,})(.*)$/;
const UNORDERED_LIST_ITEM = /^ {0,3}([-+*])(?:[ \t]+|$)/;
const ORDERED_LIST_ITEM = /^ {0,3}\d{1,9}([.)])(?:[ \t]+|$)/;
const THEMATIC_BREAK = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const INDENTED_CONTINUATION = /^(?: {2,}|\t)/;

function scanLines(source: string): LineSpan[] {
  const lines: LineSpan[] = [];
  const len = source.length;
  let i = 0;
  while (i < len) {
    const start = i;
    while (i < len && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) {
      i += 1;
    }
    const contentEnd = i;
    let hasNewline = false;
    if (i < len) {
      hasNewline = true;
      if (source.charCodeAt(i) === 13 && i + 1 < len && source.charCodeAt(i + 1) === 10) {
        i += 2;
      } else {
        i += 1;
      }
    }
    lines.push({ start, contentEnd, end: i, hasNewline });
  }
  return lines;
}

function parseListMarker(line: string): ListMarker | null {
  // 分隔线（如 `---`、`* * *`）优先级高于无序列表项
  if (THEMATIC_BREAK.test(line)) return null;
  const ul = UNORDERED_LIST_ITEM.exec(line);
  if (ul) return { kind: 'ul', bullet: ul[1] as '-' | '+' | '*' };
  const ol = ORDERED_LIST_ITEM.exec(line);
  if (ol) return { kind: 'ol', delimiter: ol[1] as '.' | ')' };
  return null;
}

function isSameListType(a: ListMarker, b: ListMarker): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'ul' && b.kind === 'ul'
    ? a.bullet === b.bullet
    : a.kind === 'ol' && b.kind === 'ol' && a.delimiter === b.delimiter;
}

function matchFenceOpen(line: string, topLevelOnly: boolean): FenceState | null {
  const match = (topLevelOnly ? TOP_LEVEL_FENCE_OPEN : NESTED_FENCE_OPEN).exec(line);
  if (!match) return null;
  const marker = match[1];
  const info = match[2];
  const char = marker[0] as '`' | '~';
  // CommonMark: 反引号围栏的 info string 不能包含反引号（否则是行内代码）
  if (char === '`' && info.includes('`')) return null;
  const isTopLevel = TOP_LEVEL_FENCE_OPEN.test(line);
  return { char, length: marker.length, topLevel: isTopLevel };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const trimmed = fence.topLevel
    ? line.replace(/^ {0,3}/, '')
    : line.replace(/^(?:[ \t]*>[ \t]*)*[ \t]*/, '');
  let count = 0;
  while (count < trimmed.length && trimmed[count] === fence.char) {
    count += 1;
  }
  if (count < fence.length) return false;
  return BLANK_LINE.test(trimmed.slice(count));
}

/**
 * 将流式 Markdown 文本按顶层块拆分为「已完成块列表 + 活跃尾块」。
 *
 * 已完成块会交给 React.memo 块组件缓存，后续分片仅重解析活跃尾块，把逐帧解析从 O(N) 降为 O(1)。
 * 保持多行语法结构完整：围栏代码块、GFM 表格、列表（含松散列表与缩进续段）、引用块与多行台词都不会被提前切开。
 */
export function splitStreamingMarkdownBlocks(content: string): StreamingMarkdownBlocks {
  const source = content.replace(/^\uFEFF/, '');
  if (!source) return { completed: [], active: '' };

  const lines = scanLines(source);
  const completed: string[] = [];

  let blockStart = -1;
  let blockContentEnd = -1;
  let fence: FenceState | null = null;
  let activeList: ListMarker | null = null;

  const flushBlock = (endOffset: number) => {
    if (blockStart === -1 || endOffset <= blockStart) {
      blockStart = -1;
      blockContentEnd = -1;
      activeList = null;
      return;
    }
    const slice = source.slice(blockStart, endOffset);
    if (!BLANK_LINE.test(slice.replace(/[\r\n]/g, ''))) {
      completed.push(slice);
    }
    blockStart = -1;
    blockContentEnd = -1;
    activeList = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const span = lines[i];
    const line = source.slice(span.start, span.contentEnd);

    if (fence) {
      if (blockStart === -1) blockStart = span.start;
      blockContentEnd = span.contentEnd;
      // 只有换行已落地才确认闭合围栏，防止流式输入到一半的 ``` 后面还会追加字符
      if (span.hasNewline && isFenceClose(line, fence)) {
        const wasTopLevel = fence.topLevel;
        fence = null;
        if (wasTopLevel && activeList === null) {
          flushBlock(span.contentEnd);
        }
      }
      continue;
    }

    if (BLANK_LINE.test(line)) {
      if (blockStart === -1) continue;

      if (activeList !== null) {
        // 列表遇到空行时向前看下一个非空行，判断是松散列表延续还是列表结束
        let nextIdx = i + 1;
        while (nextIdx < lines.length && BLANK_LINE.test(source.slice(lines[nextIdx].start, lines[nextIdx].contentEnd))) {
          nextIdx += 1;
        }
        if (nextIdx >= lines.length) {
          // 空行之后尚无新内容：先留在活跃尾块，避免下一帧续写列表项被拆成两个列表
          break;
        }
        const nextLine = source.slice(lines[nextIdx].start, lines[nextIdx].contentEnd);
        const nextMarker = parseListMarker(nextLine);
        const continuesList =
          (nextMarker !== null && isSameListType(activeList, nextMarker))
          || INDENTED_CONTINUATION.test(nextLine);
        if (continuesList) {
          continue;
        }
      }

      flushBlock(blockContentEnd);
      continue;
    }

    if (blockStart === -1) {
      blockStart = span.start;
      activeList = parseListMarker(line);
    }
    blockContentEnd = span.contentEnd;

    const opened = matchFenceOpen(line, activeList === null && !line.trimStart().startsWith('>'));
    if (opened) {
      fence = opened;
    }
  }

  const active = blockStart === -1 ? '' : source.slice(blockStart);
  return { completed, active };
}

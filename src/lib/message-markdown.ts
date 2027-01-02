import { splitByHighlightRanges, type TextHighlightRange } from '@/lib/text-highlight';

/**
 * 聊天正文的 Markdown 规则。
 *
 * 角色台词不是文档：标准 Markdown 里会吞掉文字或改变段落结构的语法一律关掉，让它们原样显示；
 * 关不掉的（表格、围栏、链接等）在 restoreChatText 里把会丢的文字补回来。
 */
const DISABLED_CONSTRUCTS = [
  'codeIndented', // 行首缩进的台词不是代码块
  'setextUnderline', // 「台词 + 下一行 ---」是分隔线，不能把台词变成标题
  'htmlFlow', // 标签原样显示
  'htmlText',
  'characterReference', // &amp; 原样显示
  'hardBreakEscape', // 行尾的反斜杠是颜文字的手臂，换行本来就保留
  'definition', // 「[旁白]: 她走了过来」会被当成链接定义，整行消失
  'gfmFootnoteDefinition', // 脚注定义会被挪到文末
];

const CJK_PUNCTUATION = '“”‘’「」『』（）《》〈〉【】〔〕，。、！？；：…—～';

/**
 * CommonMark 按「标点两侧有没有空格」判断星号能否开闭，中文没有空格，
 * 于是 `**“你好”**然后` 不加粗，后面的星号还会错配、把普通文字加粗。
 * attentionMarkers 里的字符紧挨星号时总是允许开闭，把常用标点补进去即可。
 * ASCII 括号不放进来：`2*(3+4)*5` 的星号会消失。
 */
const EMPHASIS_PUNCTUATION = Array.from(
  `${CJK_PUNCTUATION}·♪♡♥"'.,!?:`,
  char => char.charCodeAt(0),
);

type State = (code: number | null) => State | undefined;

interface Effects {
  enter(type: 'data'): unknown;
  consume(code: number | null): unknown;
  exit(type: 'data'): unknown;
}

/** 标准转义会吃掉 `\(^o^)/`、`¯\_(ツ)_/¯` 和 LaTeX 的反斜杠；这些写法连同后一个字符原样显示。 */
const literalBackslash = {
  name: 'literalBackslash',
  tokenize(effects: Effects, ok: State, nok: State): State {
    const escaped: State = code => {
      if (code === null || !'!"$%&\'(),/:;<=?@[\\]^_{}'.includes(String.fromCharCode(code))) return nok(code);
      effects.consume(code);
      effects.exit('data');
      return ok;
    };
    return code => {
      effects.enter('data');
      effects.consume(code);
      return escaped;
    };
  },
};

const isDigit = (code: number | null) => code !== null && code >= 48 && code <= 57;

/** 夹在两个数字中间的星号是乘号：`5*3=15，所以4*2=8` */
const multiplicationSign = {
  name: 'multiplicationSign',
  tokenize(this: { previous: number | null }, effects: Effects, ok: State, nok: State): State {
    const afterDigit = isDigit(this.previous);
    const next: State = code => {
      effects.exit('data');
      return afterDigit && isDigit(code) ? ok(code) : nok(code);
    };
    return code => {
      effects.enter('data');
      effects.consume(code);
      return next;
    };
  },
};

interface Position {
  start: { line: number; column: number; offset?: number };
  end: { line: number; column: number; offset?: number };
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  identifier?: string;
  lang?: string | null;
  meta?: string | null;
  ordered?: boolean | null;
  align?: unknown[] | null;
  children?: MdastNode[];
  position?: Position;
  data?: { hProperties?: Record<string, unknown> };
}

const WEB_URL = /^(https?:\/\/|mailto:)/i;
const CODE_LANGUAGE = /^[\w+#.-]*$/;
const URL_END = new RegExp(`[${CJK_PUNCTUATION}]`);

export function isSafeWebUrl(url: string | undefined): boolean {
  return WEB_URL.test(url ?? '');
}

/** 按源码还原文字，去掉引用和列表的续行前缀。高亮按源码坐标对齐，所以要带上位置（行列号只需合法）。 */
function textAt(source: string, from: number, to: number): MdastNode {
  return {
    type: 'text',
    value: source.slice(from, to).replace(/(\r\n?|\n)[ \t>]*/g, '$1'),
    position: { start: { line: 1, column: 1, offset: from }, end: { line: 1, column: 1, offset: to } },
  };
}

/**
 * 正文来自模型和联网内容，自动加载外部图片会把访问信息泄露给对方服务器：
 * http/https/mailto 转为普通链接，其余（如 javascript:、相对路径）退回纯文本。
 */
function rewriteImageNode(node: MdastNode, source: string, inLink: boolean): MdastNode[] {
  const start = node.position?.start.offset ?? 0;
  const end = node.position?.end.offset ?? 0;
  if (!isSafeWebUrl(node.url)) {
    return [node.position ? textAt(source, start, end) : { type: 'text', value: node.alt ?? '' }];
  }
  // 说明取源码原文：alt 是去掉标记后的纯文字，里面再套图片语法会丢字
  const labelEnd = start + source.slice(start, end).lastIndexOf('](');
  const label = labelEnd > start + 2
    ? textAt(source, start + 2, labelEnd)
    : { type: 'text', value: node.alt || node.url };
  return inLink ? [label] : [{ type: 'link', url: node.url, children: [label] }];
}

function collectDefinitions(node: MdastNode, definitions = new Map<string, string>()): Map<string, string> {
  if (node.type === 'definition' && node.identifier && typeof node.url === 'string') {
    const key = node.identifier.toLowerCase();
    if (!definitions.has(key)) definitions.set(key, node.url);
  }
  for (const child of node.children ?? []) {
    collectDefinitions(child, definitions);
  }
  return definitions;
}

function rewriteImageReferenceNode(
  node: MdastNode,
  source: string,
  definitions: ReadonlyMap<string, string>,
  inLink: boolean,
): MdastNode[] {
  const start = node.position?.start.offset ?? 0;
  const end = node.position?.end.offset ?? 0;
  const url = node.identifier ? definitions.get(node.identifier.toLowerCase()) : undefined;
  if (!isSafeWebUrl(url)) {
    return [node.position ? textAt(source, start, end) : { type: 'text', value: node.alt ?? '' }];
  }
  const label: MdastNode = { type: 'text', value: node.alt || url };
  return inLink ? [label] : [{ type: 'link', url, children: [label] }];
}

function rewriteSafeImages(
  parent: MdastNode,
  source: string,
  definitions: ReadonlyMap<string, string>,
  inLink = false,
): void {
  parent.children = parent.children?.flatMap((node): MdastNode[] => {
    const childInLink = inLink
      || (node.type === 'link' && isSafeWebUrl(node.url))
      || (node.type === 'linkReference' && isSafeWebUrl(node.identifier ? definitions.get(node.identifier.toLowerCase()) : undefined));

    rewriteSafeImages(node, source, definitions, childInLink);

    if (node.type === 'image') {
      return rewriteImageNode(node, source, inLink);
    }
    if (node.type === 'imageReference') {
      return rewriteImageReferenceNode(node, source, definitions, inLink);
    }
    return [node];
  });
}

/** 将所有 Markdown 图片（含引用式图片）改写为安全链接或纯文本，避免自动发起外部请求。 */
export function remarkSafeImages() {
  return (tree: MdastNode, file: { value: unknown }) => {
    const source = String(file.value);
    const definitions = collectDefinitions(tree);
    rewriteSafeImages(tree, source, definitions);
  };
}

/** 把会被 Markdown 语法吞掉、改写的文字补回来。 */
function restoreChatText(parent: MdastNode, source: string, inLink = false): void {
  parent.children = parent.children?.flatMap((node): MdastNode[] => {
    const start = node.position?.start.offset ?? 0;
    const end = node.position?.end.offset ?? 0;
    const isWebUrl = isSafeWebUrl(node.url);
    const firstOffset = node.children?.[0]?.position?.start.offset;
    const lastOffset = node.children?.at(-1)?.position?.end.offset;

    restoreChatText(node, source, inLink || (node.type === 'link' && isWebUrl));

    if (node.type === 'code') {
      // 围栏后面不像语言名的文字（「状态栏 好感80」）会整行消失，放回代码块第一行
      const info = [node.lang, node.meta].filter(Boolean).join(' ');
      if (!CODE_LANGUAGE.test(info)) {
        return [{ ...node, lang: null, meta: null, value: node.value ? `${info}\n${node.value}` : info }];
      }
    } else if (node.type === 'inlineCode') {
      // 隔行配对的反引号是颜文字 (´・ω・`)，不是代码
      if (/[\r\n]/.test(source.slice(start, end))) return [textAt(source, start, end)];
    } else if (node.type === 'table') {
      // 比表头多出来的单元格会被丢掉，并进最后一格
      for (const row of node.children ?? []) {
        const extra = row.children?.splice(node.align?.length ?? Infinity) ?? [];
        row.children?.at(-1)?.children?.push(...extra.flatMap((cell): MdastNode[] => [{ type: 'text', value: '|' }, ...(cell.children ?? [])]));
      }
    } else if (node.type === 'list' && node.ordered) {
      // 编号按原文显示，不重新排：「3. 2. 1.」是倒数
      let digits = 0;
      for (const item of node.children ?? []) {
        const from = item.position?.start.offset ?? 0;
        const number = /^\d+/.exec(source.slice(from, from + 10))?.[0];
        if (!number) continue;
        item.data = { hProperties: { value: Number(number) } };
        digits = Math.max(digits, number.length);
      }
      // 默认缩进只够一位编号，「2024. 那一年」会画到气泡外面
      if (digits > 1) node.data = { hProperties: { style: `padding-left:${digits + 2}ch` } };
    } else if (node.type === 'image') {
      return rewriteImageNode(node, source, inLink);
    } else if (node.type === 'link') {
      if (!isWebUrl) {
        // 「[旁白](她走了过来)」不是链接，括号里的话不能丢
        if (firstOffset === undefined || lastOffset === undefined) return [textAt(source, start, end)];
        return [textAt(source, start, firstOffset), ...(node.children ?? []), textAt(source, lastOffset, end)];
      }
      if (inLink) return node.children ?? [];
      if (!node.children?.length) node.children = [{ type: 'text', value: node.url }];
      const raw = source.slice(start, end);
      let cut = /^[[<]/.test(raw) ? -1 : raw.search(URL_END);
      if (cut > 0) {
        // 裸网址后面紧跟的中文标点和句子不属于网址；截断后和 GFM 一样去掉结尾的标点和不成对的右括号
        const trimmable = (url: string) => /[*_~"'.,:;!?]$/.test(url) || (url.endsWith(')') && url.split(')').length > url.split('(').length);
        while (trimmable(raw.slice(0, cut))) cut -= 1;
        const url = node.url?.slice(0, cut - raw.length);
        return [{ ...node, url, children: [textAt(source, start, start + cut)] }, textAt(source, start + cut, end)];
      }
    }
    return [node];
  });
}

/** 放在 remark-gfm 之后 */
export function remarkChat(this: { data(): object }) {
  const data = this.data() as {
    micromarkExtensions?: unknown[];
    fromMarkdownExtensions?: Array<object | object[]>;
  };
  (data.micromarkExtensions ??= []).push({
    disable: { null: DISABLED_CONSTRUCTS },
    attentionMarkers: { null: EMPHASIS_PUNCTUATION },
    text: { 42: multiplicationSign, 92: literalBackslash },
  });
  // remark-gfm 的二次网址识别会重建文字节点、丢掉源码位置，换行和高亮都靠这个位置
  data.fromMarkdownExtensions = data.fromMarkdownExtensions?.flat().map(extension => ({ ...extension, transforms: [] }));

  return (tree: MdastNode, file: { value: unknown }) => restoreChatText(tree, String(file.value));
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: Position;
}

/**
 * 渲染后的文字是对应源码片段去掉标记、转义、续行前缀后的子序列，从后往前对齐就能
 * 把搜索命中的源码坐标换算成文字坐标。从后往前是为了不被代码块开头的语言名带偏。
 */
function mapRangesToText(
  value: string,
  position: Position | undefined,
  source: string,
  ranges: readonly TextHighlightRange[],
): TextHighlightRange[] {
  const start = position?.start.offset;
  const end = position?.end.offset;
  if (ranges.length === 0 || start === undefined || end === undefined) return [];

  const offsets = new Array<number>(value.length);
  let cursor = end;
  for (let i = value.length - 1; i >= 0; i -= 1) {
    do cursor -= 1; while (cursor >= start && source[cursor] !== value[i]);
    offsets[i] = cursor;
  }

  return ranges.flatMap(range => {
    const first = offsets.findIndex(offset => offset >= Math.max(range.start, start) && offset < range.end);
    if (first === -1) return [];
    let next = first + 1;
    while (next < offsets.length && offsets[next] < range.end) next += 1;
    return [{ start: first, end: next, text: value.slice(first, next) }];
  });
}

function textWithLineBreaks(value: string): HastNode[] {
  return value.split(/\r\n|\r|\n/).flatMap((line, index) => {
    const text: HastNode = { type: 'text', value: line };
    return index === 0 ? [text] : [{ type: 'element', tagName: 'br', properties: {}, children: [] }, text];
  });
}

function transformChildren(parent: HastNode, source: string, ranges: readonly TextHighlightRange[]): void {
  parent.children = parent.children?.flatMap((child): HastNode[] => {
    if (child.type !== 'text' || child.value === undefined) {
      transformChildren(child, source, ranges);
      return [child];
    }
    const isCode = parent.tagName === 'code';
    // 没有源码位置的是块之间的排版换行、空链接补上的网址等，不是正文原文
    if (!child.position && !isCode) return [child];

    // 代码块末尾的换行是渲染时补的，源码里未必有，不参与对齐
    const hits = mapRangesToText(
      child.position ? child.value : child.value.replace(/\n$/, ''),
      child.position ?? parent.position,
      source,
      ranges,
    );
    return splitByHighlightRanges(child.value, hits).flatMap(({ text, isMatch }): HastNode[] => {
      const nodes = isCode ? [{ type: 'text', value: text }] : textWithLineBreaks(text);
      return isMatch
        ? [{ type: 'element', tagName: 'mark', properties: { className: ['search-hit'] }, children: nodes }]
        : nodes;
    });
  });
}

/** 正文里的单个换行保留为换行；搜索命中的原文区间套上高亮。 */
export function rehypeChatText(ranges?: readonly TextHighlightRange[] | null) {
  return (tree: HastNode, file: { value: unknown }) => {
    const source = String(file.value);
    // 消息编辑后旧坐标可能已经指向别的文字
    const current = (ranges ?? []).filter(range => source.slice(range.start, range.end) === range.text);
    transformChildren(tree, source, current);
  };
}

const CACHE_KEY = 'lumimuse_render_markdown';

/**
 * 设置存在服务端，聊天页要等接口返回才知道。先按这台设备上次的值渲染，
 * 免得每次打开都先显示原文再跳成 Markdown，行高跟着变、滚动位置被推走。
 */
export function readRenderMarkdownCache(): boolean {
  try {
    return localStorage.getItem(CACHE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeRenderMarkdownCache(enabled: boolean): void {
  try {
    localStorage.setItem(CACHE_KEY, enabled ? '1' : '0');
  } catch {
    // 存不进去只是下次打开会先显示一下原文
  }
}

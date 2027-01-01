/**
 * 落库前剥离 AI 回复中的「预设包装 XML 容器」。
 *
 * 背景：SillyTavern 预设（RONG / 可待 等）都会让模型输出带一层包装容器：
 *   RONG（story_plot 协议）→ <story_plot><story_scene>…</story_scene><story_body>…正文…</story_body>…</story_plot>
 *   可待（content/scene/thinking 协议）→ <scene>…地点…</scene> + <content>…正文…</content> + <thinking>…思考…</thinking> + <output-template>…</output-template>
 *
 * 预设自带 strip_tags：声明「本预设的输出应剥掉哪些 tag 的包装」，导入时由 auto-detect 生成默认，UI 可手工增删。
 *
 * 两种协议对应两种调用入口（本模块导出单一入口 stripByPresetRules，按 rules 内容分流）：
 *   - 含 block 规则 'story_plot'：走旧 RONG 协议专用逻辑 stripStoryPlotXml（"以 <story_plot 开头"触发，保 body 弃 scene）
 *   - 否则：走参数化 stripContainerTags——剥 block 容器、丢 drop 内容，对正文里的普通 tag 字面量不误伤
 *
 * 参数化 tag 语法（与预设 strip_tags 存储一致）：
 *   - 'xxx'       剥开/闭合 tag，保留内部文本（用于 <content>…正文…</content> → 正文）
 *   - '#xxx'      整块连内容丢弃，EOF 未闭合也丢（用于 #thinking 思考草稿、#output-template 模板）
 */

// ---------- 参数化 tag 列表解析 ----------

const DROP_PREFIX = '#';

const RAW_NAME_RE = /^[A-Za-z][A-Za-z0-9_~-]*$/;

function matchDropTrailingComment(
  text: string,
  start: number,
): { kind: 'match'; end: number } | { kind: 'prefix' } | { kind: 'none' } {
  let index = start;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (index >= text.length) return { kind: 'none' };

  const open = '<!--';
  for (let offset = 0; offset < open.length; offset += 1) {
    if (index >= text.length) return { kind: 'prefix' };
    if (text[index] !== open[offset]) return { kind: 'none' };
    index += 1;
  }

  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (index >= text.length) return { kind: 'prefix' };

  const body = '</think>';
  for (let offset = 0; offset < body.length; offset += 1) {
    if (index >= text.length) return { kind: 'prefix' };
    if (text[index].toLowerCase() !== body[offset]) return { kind: 'none' };
    index += 1;
  }

  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (index >= text.length) return { kind: 'prefix' };

  const close = '-->';
  for (let offset = 0; offset < close.length; offset += 1) {
    if (index >= text.length) return { kind: 'prefix' };
    if (text[index] !== close[offset]) return { kind: 'none' };
    index += 1;
  }

  return { kind: 'match', end: index };
}

/** 解析单条 tag 规则，返回 [mode, name]；非法返回 null。 */
function parseTagEntry(raw: unknown): { mode: 'block' | 'drop'; name: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isDrop = trimmed.startsWith(DROP_PREFIX);
  const name = isDrop ? trimmed.slice(1).trim() : trimmed;
  if (!RAW_NAME_RE.test(name)) return null;
  return { mode: isDrop ? 'drop' : 'block', name };
}

// ---------- 参数化剥离（内容/thinking 类协议） ----------

type ParsedTagRule = { mode: 'block' | 'drop'; name: string };

type ParsedTagToken = {
  start: number;
  end: number;
  name: string;
  mode: 'block' | 'drop';
  kind: 'open' | 'close';
  selfClosing: boolean;
  pairIndex: number | null;
};

type BlockContext = {
  name: string;
  outputStart: number;
  atStart: boolean;
};

type DropContext = {
  name: string;
  preserveLeadingLayout: boolean;
};

function parseTagRules(tags: string[]): ParsedTagRule[] {
  const out: ParsedTagRule[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const parsed = parseTagEntry(raw);
    if (!parsed) continue;
    const name = parsed.name.toLowerCase();
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ ...parsed, name });
  }
  return out;
}

function findMarkupEnd(text: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return index;
  }
  return -1;
}

function parseCompleteTag(
  text: string,
  start: number,
  end: number,
  ruleModes: ReadonlyMap<string, 'block' | 'drop'>,
): Omit<ParsedTagToken, 'start' | 'end' | 'pairIndex'> | null {
  let inner = text.slice(start + 1, end);
  if (!inner || /^\s/.test(inner)) return null;

  if (inner.startsWith('/')) {
    const closeBody = inner.slice(1);
    const nameEnd = closeBody.search(/\s/);
    const name = nameEnd < 0 ? closeBody : closeBody.slice(0, nameEnd);
    const trailing = nameEnd < 0 ? '' : closeBody.slice(nameEnd);
    const normalizedName = name.toLowerCase();
    const mode = ruleModes.get(normalizedName);
    if (!mode || trailing.trim() !== '') return null;
    return { name: normalizedName, mode, kind: 'close', selfClosing: false };
  }

  let selfClosing = false;
  if (inner.endsWith('/')) {
    selfClosing = true;
    inner = inner.slice(0, -1).trimEnd();
  }
  const nameEnd = inner.search(/\s/);
  const name = nameEnd < 0 ? inner : inner.slice(0, nameEnd);
  const normalizedName = name.toLowerCase();
  const mode = ruleModes.get(normalizedName);
  if (!mode) return null;
  return { name: normalizedName, mode, kind: 'open', selfClosing };
}

function couldBeRuleTagPrefix(suffix: string, ruleNames: readonly string[]): boolean {
  const normalizedSuffix = suffix.toLowerCase();
  for (const name of ruleNames) {
    for (const target of [`<${name}`, `</${name}`]) {
      if (target.startsWith(normalizedSuffix)) return true;
      if (!normalizedSuffix.startsWith(target)) continue;
      const rest = normalizedSuffix.slice(target.length);
      if (target.startsWith('</')) {
        if (/^\s*$/.test(rest)) return true;
      } else if (rest === '' || rest.startsWith('/') || /^\s/.test(rest)) {
        return true;
      }
    }
  }
  return false;
}

function scanParameterizedTags(
  text: string,
  rules: readonly ParsedTagRule[],
): { tokens: ParsedTagToken[]; partialStart: number | null } {
  const ruleModes = new Map(rules.map(rule => [rule.name, rule.mode]));
  const ruleNames = rules.map(rule => rule.name);
  const tokens: ParsedTagToken[] = [];
  let partialStart: number | null = null;
  let cursor = 0;

  while (cursor < text.length) {
    const start = text.indexOf('<', cursor);
    if (start < 0) break;
    const end = findMarkupEnd(text, start);
    if (end < 0) {
      if (couldBeRuleTagPrefix(text.slice(start), ruleNames)) partialStart = start;
      break;
    }
    const parsed = parseCompleteTag(text, start, end, ruleModes);
    if (parsed) {
      tokens.push({ start, end: end + 1, pairIndex: null, ...parsed });
    }
    cursor = end + 1;
  }

  const openStacks = new Map<string, number[]>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.selfClosing) continue;
    if (token.kind === 'open') {
      const stack = openStacks.get(token.name) ?? [];
      stack.push(index);
      openStacks.set(token.name, stack);
      continue;
    }
    const stack = openStacks.get(token.name);
    const openIndex = stack?.pop();
    if (openIndex === undefined) continue;
    token.pairIndex = openIndex;
    tokens[openIndex].pairIndex = index;
  }

  return { tokens, partialStart };
}

function trimWhitespaceAfter(text: string, start: number): string {
  let end = text.length;
  while (end > start && /\s/.test(text[end - 1])) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

function isLayoutWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

function skipLayoutWhitespaceAfter(text: string, start: number): number {
  let cursor = start;
  while (cursor < text.length && isLayoutWhitespace(text[cursor])) cursor += 1;
  return cursor;
}

function transformParameterizedTags(
  rawText: string,
  tags: string[],
  streaming: boolean,
): { text: string; matched: boolean } {
  const rules = parseTagRules(tags);
  if (rules.length === 0) return { text: rawText, matched: false };

  const { tokens, partialStart } = scanParameterizedTags(rawText, rules);
  const firstNonWhitespace = rawText.search(/\S/);
  let lastNonWhitespace = rawText.length - 1;
  while (lastNonWhitespace >= 0 && /\s/.test(rawText[lastNonWhitespace])) {
    lastNonWhitespace -= 1;
  }

  let out = '';
  let cursor = 0;
  let matched = false;
  let protocolActive = false;
  let protocolAtHead = false;
  let stoppedAtDropComment = false;
  const blockStack: BlockContext[] = [];
  const dropStack: DropContext[] = [];
  if (partialStart !== null && partialStart === firstNonWhitespace) {
    matched = true;
    protocolActive = true;
    protocolAtHead = true;
  }

  const appendVisible = (text: string) => {
    if (!text || dropStack.length > 0) return;
    let visible = text;
    const activeBlock = blockStack[blockStack.length - 1];
    if (activeBlock?.atStart) {
      visible = visible.replace(/^\s+/, '');
    }
    if (!visible) return;
    out += visible;
    if (/\S/.test(visible)) {
      const currentBlock = blockStack[blockStack.length - 1];
      if (currentBlock) currentBlock.atStart = false;
    }
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (partialStart !== null && token.start >= partialStart) break;
    appendVisible(rawText.slice(cursor, token.start));

    if (dropStack.length > 0) {
      const activeDrop = dropStack[dropStack.length - 1];
      if (token.mode === 'drop' && token.name === activeDrop.name && token.kind === 'close') {
        const closedDrop = dropStack.pop();
        if (dropStack.length === 0) {
          let closeEnd = token.end;
          const trailingComment = matchDropTrailingComment(rawText, closeEnd);
          if (trailingComment.kind === 'match') {
            closeEnd = trailingComment.end;
            while (index + 1 < tokens.length && tokens[index + 1].start < closeEnd) {
              index += 1;
            }
          } else if (streaming && trailingComment.kind === 'prefix') {
            stoppedAtDropComment = true;
            cursor = closeEnd;
            break;
          }
          cursor = closedDrop?.preserveLeadingLayout
            ? skipLayoutWhitespaceAfter(rawText, closeEnd)
            : closeEnd;
          continue;
        }
      }
      // 丢弃区里再次出现的同名开标签**不压栈**：预设会教模型在思考里写 `<think>` 这类
      // tag 名（"在 `<think>` 里推演……"），压栈会让后面唯一那个闭标签闭不上一层，
      // drop 一路延伸到 EOF，把整段正文一起丢掉。思考块不会真的嵌套，按「提到 tag 名」处理。
      cursor = token.end;
      continue;
    }

    const tokenIsAtHead = token.start === firstNonWhitespace;
    if (token.mode === 'drop' && token.kind === 'open') {
      matched = true;
      protocolActive = true;
      protocolAtHead ||= tokenIsAtHead;
      const preserveLeadingLayout = isLayoutWhitespace(out[out.length - 1]);
      if (token.selfClosing) {
        cursor = preserveLeadingLayout
          ? skipLayoutWhitespaceAfter(rawText, token.end)
          : token.end;
      } else {
        dropStack.push({ name: token.name, preserveLeadingLayout });
        cursor = token.end;
      }
      continue;
    }

    if (token.mode === 'block' && token.kind === 'open') {
      const canStripUnclosed = protocolActive || tokenIsAtHead;
      if (token.pairIndex !== null || token.selfClosing || canStripUnclosed) {
        matched = true;
        protocolActive = true;
        protocolAtHead ||= tokenIsAtHead;
        if (!token.selfClosing) {
          blockStack.push({ name: token.name, outputStart: out.length, atStart: true });
        }
        cursor = token.end;
        continue;
      }
      if (streaming) {
        cursor = token.start;
        break;
      }
      appendVisible(rawText.slice(token.start, token.end));
      cursor = token.end;
      continue;
    }

    if (token.mode === 'block' && token.kind === 'close') {
      const isTrailingClose = token.end - 1 >= lastNonWhitespace;
      if (token.pairIndex !== null || protocolActive || isTrailingClose) {
        matched = true;
        protocolActive = true;
        const block = blockStack[blockStack.length - 1];
        if (block?.name === token.name) {
          blockStack.pop();
          out = trimWhitespaceAfter(out, block.outputStart);
          if (!block.atStart) {
            const parentBlock = blockStack[blockStack.length - 1];
            if (parentBlock) parentBlock.atStart = false;
          }
        }
        cursor = token.end;
        continue;
      }
    }

    appendVisible(rawText.slice(token.start, token.end));
    cursor = token.end;
  }

  const stoppedAtAmbiguousBlock = streaming && cursor < rawText.length
    && tokens.some(token => token.start === cursor && token.mode === 'block' && token.kind === 'open');
  if (!stoppedAtAmbiguousBlock && !stoppedAtDropComment) {
    const visibleEnd = partialStart ?? rawText.length;
    appendVisible(rawText.slice(cursor, visibleEnd));
    if (!streaming && partialStart !== null && !protocolActive && dropStack.length === 0) {
      appendVisible(rawText.slice(partialStart));
    }
  }

  if (!matched) {
    return { text: streaming ? out.trimEnd() : rawText, matched: false };
  }

  if (protocolAtHead) out = out.trimStart();
  out = out.trimEnd();
  return { text: out, matched: true };
}

/**
 * 按 tags 剥掉指定 XML 容器（内容型协议）。
 *
 * 扫描器只做确定性线性前进；drop 块在 EOF 未闭合时也整段丢弃，避免 abort
 * 把思考草稿写入数据库。普通文本没有命中协议 tag 时按字节原样返回。
 */
export function stripContainerTags(rawText: string, tags: string[]): string {
  return transformParameterizedTags(rawText, tags, false).text;
}

// ---------- RONG 旧剧本协议（strip_rules 含 block 规则 'story_plot' 时走这条） ----------

const STORY_PLOT_PREFIX = '<story_plot';
const STORY_BODY_CLOSE = '</story_body>';
const STORY_SCENE_PREFIX = '<story_scene';
const STORY_SCENE_CLOSE = '</story_scene>';
const STORY_AFTER_FORMAT_CLOSE = '</story_after_format>';
/** 旧协议扫描用的 tag 前缀表；导出供测试校验它与 LEGACY_STORY_PLOT_TAGS 未漏同步。 */
export const PROTOCOL_TAG_PREFIXES = [
  '<story_plot',
  '</story_plot>',
  '<story_scene',
  '</story_scene>',
  '<story_body',
  STORY_BODY_CLOSE,
  '<story_after_format',
  STORY_AFTER_FORMAT_CLOSE,
  '<story_done',
] as const;

function isStoryPlotPrefix(text: string): boolean {
  if (!text.startsWith(STORY_PLOT_PREFIX)) return false;
  const boundary = text[STORY_PLOT_PREFIX.length];
  return boundary === undefined || boundary === '>' || boundary === '/' || /\s/.test(boundary);
}

function stripSceneBlocks(text: string, dropUnclosed: boolean): string {
  const openRe = /<story_scene(?:\s[^>]*)?>/g;
  const out: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    openRe.lastIndex = cursor;
    const open = openRe.exec(text);
    if (!open) {
      out.push(text.slice(cursor));
      break;
    }
    out.push(text.slice(cursor, open.index));
    const closeIndex = text.indexOf(STORY_SCENE_CLOSE, openRe.lastIndex);
    if (closeIndex < 0) {
      if (!dropUnclosed) out.push(text.slice(open.index));
      break;
    }
    cursor = closeIndex + STORY_SCENE_CLOSE.length;
  }

  return out.join('');
}

function stripKnownContainers(text: string): string {
  const stripped = text
    .replace(/<\/?story_plot(?:\s[^>]*)?>/g, '')
    .replace(/<\/?story_body(?:\s[^>]*)?>/g, '')
    .replace(/<\/?story_after_format(?:\s[^>]*)?>/g, '')
    .replace(/<story_done\s*\/>/g, '')
    .replace(/<\/?story_(?:plot|body|after_format|scene|done)[^>]*$/g, '');
  return dropTrailingProtocolPrefix(stripped);
}

function dropTrailingProtocolPrefix(text: string): string {
  const lastOpen = text.lastIndexOf('<');
  if (lastOpen < 0) return text;
  const suffix = text.slice(lastOpen);
  return PROTOCOL_TAG_PREFIXES.some(prefix => prefix.startsWith(suffix))
    ? text.slice(0, lastOpen)
    : text;
}

/** RONG 旧剧本剥离（保持与历史输出字节级一致，供 strip_rules 含 'story_plot' 时调用）。 */
export function stripStoryPlotXml(rawText: string): string {
  const source = rawText.trimStart();
  if (source && STORY_PLOT_PREFIX.startsWith(source)) return '';
  if (!isStoryPlotPrefix(source)) return rawText;
  if (/^<story_plot\s*\/>/.test(source)) return '';

  const rootOpen = source.match(/^<story_plot(?:\s[^>]*)?>/);
  if (!rootOpen) return '';
  const afterRoot = source.slice(rootOpen[0].length);

  const bodyOpen = /<story_body(?:\s[^>]*)?>/.exec(afterRoot);
  if (bodyOpen) {
    const bodyStart = bodyOpen.index + bodyOpen[0].length;
    const afterBodyOpen = afterRoot.slice(bodyStart);
    const bodyCloseIndex = afterBodyOpen.indexOf(STORY_BODY_CLOSE);
    const bodyRaw = bodyCloseIndex >= 0
      ? afterBodyOpen.slice(0, bodyCloseIndex)
      : afterBodyOpen;
    const body = stripKnownContainers(stripSceneBlocks(bodyRaw, true)).trim();

    let trailing = '';
    const afterSearchStart = bodyCloseIndex >= 0
      ? bodyStart + bodyCloseIndex + STORY_BODY_CLOSE.length
      : afterRoot.length;
    const afterBody = afterRoot.slice(afterSearchStart);
    const afterOpen = /<story_after_format(?:\s[^>]*)?>/.exec(afterBody);
    if (afterOpen) {
      const trailingStart = afterOpen.index + afterOpen[0].length;
      const afterOpenText = afterBody.slice(trailingStart);
      const closeIndex = afterOpenText.indexOf(STORY_AFTER_FORMAT_CLOSE);
      const trailingRaw = closeIndex >= 0 ? afterOpenText.slice(0, closeIndex) : afterOpenText;
      trailing = stripKnownContainers(trailingRaw).trim();
    }

    return body && trailing ? `${body}\n\n${trailing}` : body || trailing;
  }

  return stripKnownContainers(stripSceneBlocks(source, true)).trim();
}

/** RONG 旧剧本流式剥离。 */
export function stripStoryPlotForStreamingChunk(partialText: string): string {
  const source = partialText.trimStart();

  if (!source.startsWith(STORY_PLOT_PREFIX)) {
    return STORY_PLOT_PREFIX.startsWith(source) ? '' : partialText;
  }
  if (!isStoryPlotPrefix(source)) return partialText;
  if (/^<story_plot\s*\/>/.test(source)) return '';

  const rootOpen = source.match(/^<story_plot(?:\s[^>]*)?>/);
  if (!rootOpen) return '';
  const afterRoot = source.slice(rootOpen[0].length);
  const bodyOpen = /<story_body(?:\s[^>]*)?>/.exec(afterRoot);
  if (!bodyOpen) return '';

  const bodyAndAfter = afterRoot.slice(bodyOpen.index + bodyOpen[0].length);
  const bodyCloseIndex = bodyAndAfter.indexOf(STORY_BODY_CLOSE);
  const bodyRaw = bodyCloseIndex >= 0
    ? bodyAndAfter.slice(0, bodyCloseIndex)
    : bodyAndAfter;
  const body = stripKnownContainers(stripSceneBlocksForStreaming(bodyRaw)).trim();

  if (bodyCloseIndex < 0) {
    return body;
  }

  const afterBody = bodyAndAfter.slice(bodyCloseIndex + STORY_BODY_CLOSE.length);
  const afterOpen = /<story_after_format(?:\s[^>]*)?>/.exec(afterBody);
  if (!afterOpen) return body;

  const trailingAndClose = afterBody.slice(afterOpen.index + afterOpen[0].length);
  const trailingCloseIndex = trailingAndClose.indexOf(STORY_AFTER_FORMAT_CLOSE);
  const trailingRaw = trailingCloseIndex >= 0
    ? trailingAndClose.slice(0, trailingCloseIndex)
    : trailingAndClose;
  const trailing = stripKnownContainers(trailingRaw).trim();

  return body && trailing ? `${body}\n\n${trailing}` : body || trailing;
}

function stripSceneBlocksForStreaming(text: string): string {
  const openRe = /<story_scene(?:\s[^>]*)?>/g;
  const out: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    openRe.lastIndex = cursor;
    const open = openRe.exec(text);
    if (open) {
      out.push(text.slice(cursor, open.index));
      const closeIndex = text.indexOf(STORY_SCENE_CLOSE, openRe.lastIndex);
      if (closeIndex < 0) return out.join('');
      cursor = closeIndex + STORY_SCENE_CLOSE.length;
      continue;
    }

    let tail = text.slice(cursor);
    for (let length = Math.min(STORY_SCENE_PREFIX.length, tail.length); length > 0; length -= 1) {
      const suffix = tail.slice(-length);
      if (STORY_SCENE_PREFIX.startsWith(suffix)) {
        tail = tail.slice(0, -length);
        break;
      }
    }
    out.push(tail);
    break;
  }

  return out.join('');
}

// ---------- 预设统一入口 ----------

/**
 * RONG 旧协议专用剥离实际处理的容器 tag。
 *
 * 该模式下剥离流程是硬编码的（见 stripStoryPlotXml），strip_tags 里的其余条目**不参与**，
 * 因此 UI 需要据此标示哪些自定义规则在当前预设下不生效。
 */
export const LEGACY_STORY_PLOT_TAGS: readonly string[] = [
  'story_plot',
  'story_scene',
  'story_body',
  'story_after_format',
  'story_done',
];

/**
 * rules 是否触发 RONG 旧协议专用剥离：含 block 规则 'story_plot' 即触发，
 * 此时 rules 中其余条目一律被忽略（'#story_plot' 是 drop 规则，不触发）。
 */
export function usesLegacyStoryPlotRules(rules: string[]): boolean {
  return rules.some((rule) => {
    const parsed = parseTagEntry(rule);
    return parsed?.mode === 'block' && parsed.name.toLowerCase() === 'story_plot';
  });
}

/**
 * 按预设 strip_tags 剥离回复。
 *   - 含 block 规则 'story_plot'：走 RONG 旧协议专用剥离（保 body 弃 scene，仅原文开头触发）
 *   - 否则：按 tags 参数化剥（block 保留内部、drop 整段丢）
 *
 */
export function stripByPresetRules(rawText: string, rules: string[]): string {
  if (usesLegacyStoryPlotRules(rules)) {
    return stripStoryPlotXml(rawText);
  }
  return stripContainerTags(rawText, rules);
}

/**
 * 把 drop 块收成同名自闭合 tag（`<think>…</think>` → `<think/>`），其余文本按字节保留。
 *
 * 供「要先看不含思考的文本、之后还要完整剥离」的调用方使用。留下自闭合 tag 而不是直接删除：
 * drop 块本身是「这是协议回复」的证据，后续 stripByPresetRules 靠它识别残缺 tag；
 * 自闭合 drop 与完整 drop 块在剥离时状态完全一致，直接删除则会让残缺 tag 被当字面量保留。
 * 与 stripByPresetRules 同样的 drop 判定：EOF 未闭合丢到末尾；旧协议不处理 drop 规则，原样返回。
 */
export function collapseDropBlocks(rawText: string, rules: string[]): string {
  if (usesLegacyStoryPlotRules(rules)) return rawText;
  const dropRules = parseTagRules(rules).filter(rule => rule.mode === 'drop');
  if (dropRules.length === 0) return rawText;

  const { tokens } = scanParameterizedTags(rawText, dropRules);
  let out = '';
  let cursor = 0;
  let activeDrop: string | null = null;
  for (const token of tokens) {
    if (token.start < cursor) continue;
    if (activeDrop !== null) {
      if (token.kind === 'close' && token.name === activeDrop) {
        activeDrop = null;
        cursor = token.end;
        const trailingComment = matchDropTrailingComment(rawText, cursor);
        if (trailingComment.kind === 'match') cursor = trailingComment.end;
      }
      continue;
    }
    if (token.kind !== 'open') continue;
    out += `${rawText.slice(cursor, token.start)}<${token.name}/>`;
    cursor = token.end;
    if (!token.selfClosing) activeDrop = token.name;
  }
  return activeDrop === null ? out + rawText.slice(cursor) : out;
}

/**
 * 流式 variant 返回严格单调的安全前缀，供调用方按上次长度切 delta。
 * 尚不确定是普通字面量还是协议 tag 的尾部会暂存到下一 chunk；drop 内容永不进入安全前缀。
 */
export function stripByPresetRulesForStreamingChunk(partialText: string, rules: string[]): string {
  if (usesLegacyStoryPlotRules(rules)) {
    return stripStoryPlotForStreamingChunk(partialText);
  }
  return transformParameterizedTags(partialText, rules, true).text;
}

// ---------- 增量流式剥离器（O(chunk_len)） ----------

export interface StreamingPresetTagStripper {
  push(chunk: string): string;
}

function isAllWhitespace(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (!/\s/.test(text[index])) return false;
  }
  return true;
}

function splitTrailingWhitespace(text: string): [string, string] {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1])) end -= 1;
  return [text.slice(0, end), text.slice(end)];
}

function stripLeadingWhitespace(text: string): string {
  let start = 0;
  while (start < text.length && /\s/.test(text[start])) start += 1;
  return start === 0 ? text : text.slice(start);
}

function stripLeadingLayoutWhitespace(text: string): string {
  let start = 0;
  while (start < text.length && isLayoutWhitespace(text[start])) start += 1;
  return start === 0 ? text : text.slice(start);
}

function couldBeLegacyOpenTagPrefix(suffix: string, prefix: string): boolean {
  if (prefix.startsWith(suffix)) return true;
  if (!suffix.startsWith(prefix)) return false;
  const boundary = suffix[prefix.length];
  return boundary !== undefined && /\s/.test(boundary);
}

function couldBeLegacyBodyPartialTag(suffix: string): boolean {
  if (PROTOCOL_TAG_PREFIXES.some(prefix => prefix.startsWith(suffix))) return true;
  if (/^<\/?story_(?:plot|body|after_format|scene)(?:\s|$)/.test(suffix)) return true;
  return /^<story_done\s*\/?$/.test(suffix);
}

function isKnownLegacyContainerTag(tag: string): boolean {
  return /^<\/?story_(?:plot|body|after_format)(?:\s[^>]*)?>$/.test(tag)
    || /^<story_done\s*\/>$/.test(tag);
}

function createLegacyStoryPlotStreamStripper(): StreamingPresetTagStripper {
  type Phase =
    | 'head'
    | 'before_body'
    | 'in_body'
    | 'in_scene'
    | 'after_body'
    | 'in_after_format'
    | 'passthrough'
    | 'done';

  let phase: Phase = 'head';
  let headBuffer = '';
  let tail = '';
  let bodyHasEmitted = false;
  let afterHasEmitted = false;
  let pendingWhitespace = '';

  const appendSectionText = (text: string, isAfterFormat: boolean): string => {
    if (!text) return '';
    const hasEmitted = isAfterFormat ? afterHasEmitted : bodyHasEmitted;
    let visible = hasEmitted ? text : stripLeadingWhitespace(text);
    if (!visible) return '';
    if (isAllWhitespace(visible)) {
      pendingWhitespace += visible;
      return '';
    }
    const [core, trailingWs] = splitTrailingWhitespace(visible);
    let out = '';
    if (isAfterFormat && !afterHasEmitted) {
      if (bodyHasEmitted) out += '\n\n';
      afterHasEmitted = true;
    } else if (!isAfterFormat && !bodyHasEmitted) {
      bodyHasEmitted = true;
    }
    out += pendingWhitespace + core;
    pendingWhitespace = trailingWs;
    return out;
  };

  const processBeforeTag = (
    input: string,
    openRe: RegExp,
    openPrefix: string,
    nextPhase: 'in_body' | 'in_after_format',
  ): string => {
    const buf = tail + input;
    const match = openRe.exec(buf);
    if (match) {
      tail = '';
      phase = nextPhase;
      return processChunk(buf.slice(match.index + match[0].length));
    }
    const lastOpen = buf.lastIndexOf('<');
    if (lastOpen >= 0) {
      const suffix = buf.slice(lastOpen);
      tail = !suffix.includes('>') && couldBeLegacyOpenTagPrefix(suffix, openPrefix) ? suffix : '';
    } else {
      tail = '';
    }
    return '';
  };

  const processSection = (input: string, isAfterFormat: boolean): string => {
    const buf = tail + input;
    tail = '';
    let out = '';
    let cursor = 0;

    while (cursor < buf.length) {
      const start = buf.indexOf('<', cursor);
      if (start < 0) {
        out += appendSectionText(buf.slice(cursor), isAfterFormat);
        break;
      }
      if (start > cursor) {
        out += appendSectionText(buf.slice(cursor, start), isAfterFormat);
      }
      const closeBracket = buf.indexOf('>', start + 1);
      if (closeBracket < 0) {
        const rest = buf.slice(start);
        if (couldBeLegacyBodyPartialTag(rest)) {
          tail = rest;
          break;
        }
        out += appendSectionText('<', isAfterFormat);
        cursor = start + 1;
        continue;
      }

      const tag = buf.slice(start, closeBracket + 1);
      if (!isAfterFormat && tag === STORY_BODY_CLOSE) {
        pendingWhitespace = '';
        phase = 'after_body';
        return out + processChunk(buf.slice(closeBracket + 1));
      }
      if (isAfterFormat && tag === STORY_AFTER_FORMAT_CLOSE) {
        pendingWhitespace = '';
        phase = 'done';
        return out;
      }
      if (!isAfterFormat && /^<story_scene(?:\s[^>]*)?>$/.test(tag)) {
        phase = 'in_scene';
        return out + processChunk(buf.slice(closeBracket + 1));
      }
      if (isKnownLegacyContainerTag(tag)) {
        cursor = closeBracket + 1;
        continue;
      }

      out += appendSectionText('<', isAfterFormat);
      cursor = start + 1;
    }

    return out;
  };

  const processChunk = (input: string): string => {
    if (!input) return '';
    switch (phase) {
      case 'passthrough':
        return input;
      case 'done':
        return '';
      case 'head': {
        headBuffer += input;
        const source = stripLeadingWhitespace(headBuffer);
        if (!source) return '';
        if (!source.startsWith(STORY_PLOT_PREFIX)) {
          if (STORY_PLOT_PREFIX.startsWith(source)) return '';
          phase = 'passthrough';
          const flushed = headBuffer;
          headBuffer = '';
          return flushed;
        }
        if (!isStoryPlotPrefix(source)) {
          phase = 'passthrough';
          const flushed = headBuffer;
          headBuffer = '';
          return flushed;
        }
        if (/^<story_plot\s*\/>/.test(source)) {
          phase = 'done';
          headBuffer = '';
          return '';
        }
        const rootOpen = /^<story_plot(?:\s[^>]*)?>/.exec(source);
        if (rootOpen) {
          phase = 'before_body';
          headBuffer = '';
          return processChunk(source.slice(rootOpen[0].length));
        }
        const afterPrefix = source.slice(STORY_PLOT_PREFIX.length);
        if (afterPrefix.startsWith('/') && afterPrefix.length > 1) {
          phase = 'done';
          headBuffer = '';
        }
        return '';
      }
      case 'before_body':
        return processBeforeTag(input, /<story_body(?:\s[^>]*)?>/, '<story_body', 'in_body');
      case 'in_body':
        return processSection(input, false);
      case 'in_scene': {
        const buf = tail + input;
        const closeIndex = buf.indexOf(STORY_SCENE_CLOSE);
        if (closeIndex >= 0) {
          tail = '';
          phase = 'in_body';
          return processChunk(buf.slice(closeIndex + STORY_SCENE_CLOSE.length));
        }
        const keepLen = STORY_SCENE_CLOSE.length - 1;
        tail = buf.length > keepLen ? buf.slice(-keepLen) : buf;
        return '';
      }
      case 'after_body':
        return processBeforeTag(
          input,
          /<story_after_format(?:\s[^>]*)?>/,
          '<story_after_format',
          'in_after_format',
        );
      case 'in_after_format':
        return processSection(input, true);
    }
  };

  return {
    push(chunk: string): string {
      return processChunk(chunk);
    },
  };
}

function createParameterizedStreamStripper(rules: readonly ParsedTagRule[]): StreamingPresetTagStripper {
  if (rules.length === 0) {
    return { push: (chunk: string) => chunk };
  }

  const ruleModes = new Map(rules.map(rule => [rule.name, rule.mode]));
  const ruleNames = rules.map(rule => rule.name);

  let protocolActive = false;
  let protocolAtHead = false;
  let seenNonWhitespace = false;
  let emittedAnyVisible = false;
  let pendingWhitespace = '';
  let skippingLayoutWhitespace = false;

  const blockStack: { name: string; atStart: boolean }[] = [];
  let activeDrop: DropContext | null = null;

  let pendingTag = '';
  let pendingTagQuote: '"' | "'" | null = null;

  let postDropComment: { buffer: string; preserveLeadingLayout: boolean } | null = null;
  let pendingUnmatchedClose: { rawTag: string; trailingWhitespace: string } | null = null;
  let ambiguousBlock: {
    name: string;
    depth: number;
    buffer: string;
    pendingTag: string;
    pendingTagQuote: '"' | "'" | null;
  } | null = null;

  const appendVisibleRaw = (text: string): string => {
    if (!text || activeDrop !== null) return '';
    let visible = text;
    if (skippingLayoutWhitespace) {
      visible = stripLeadingLayoutWhitespace(visible);
      if (!visible) return '';
      skippingLayoutWhitespace = false;
    }

    if (pendingUnmatchedClose !== null) {
      if (isAllWhitespace(visible)) {
        pendingUnmatchedClose.trailingWhitespace += visible;
        return '';
      }
      const flushedTag = pendingUnmatchedClose.rawTag;
      const afterTagWs = pendingUnmatchedClose.trailingWhitespace;
      pendingUnmatchedClose = null;
      const prefixOut = flushVisibleText(flushedTag);
      if (afterTagWs) pendingWhitespace += afterTagWs;
      return prefixOut + appendVisibleRaw(visible);
    }

    return flushVisibleText(visible);
  };

  const flushVisibleText = (text: string): string => {
    if (!text || activeDrop !== null) return '';
    let visible = text;
    const activeBlock = blockStack[blockStack.length - 1];
    if (activeBlock?.atStart) {
      visible = stripLeadingWhitespace(visible);
      if (!visible) return '';
    }
    if (protocolAtHead && !emittedAnyVisible) {
      visible = stripLeadingWhitespace(visible);
      if (!visible) return '';
    }
    if (isAllWhitespace(visible)) {
      pendingWhitespace += visible;
      return '';
    }
    const [core, trailingWs] = splitTrailingWhitespace(visible);
    const out = pendingWhitespace + core;
    pendingWhitespace = trailingWs;
    seenNonWhitespace = true;
    emittedAnyVisible = true;
    if (activeBlock) activeBlock.atStart = false;
    return out;
  };

  const flushPendingUnmatchedCloseForNonWhitespace = (): string => {
    if (pendingUnmatchedClose === null) return '';
    const { rawTag, trailingWhitespace } = pendingUnmatchedClose;
    pendingUnmatchedClose = null;
    const out = flushVisibleText(rawTag);
    if (trailingWhitespace) pendingWhitespace += trailingWhitespace;
    return out;
  };

  const handleCompleteTag = (
    rawTag: string,
    parsed: Omit<ParsedTagToken, 'start' | 'end' | 'pairIndex'> | null,
  ): { out: string; enteredAmbiguous?: boolean } => {
    if (activeDrop !== null) {
      if (parsed && parsed.mode === 'drop' && parsed.name === activeDrop.name && parsed.kind === 'close') {
        const closedDrop = activeDrop;
        activeDrop = null;
        postDropComment = { buffer: '', preserveLeadingLayout: closedDrop.preserveLeadingLayout };
      }
      return { out: '' };
    }

    let out = '';
    if (pendingUnmatchedClose !== null) {
      out += flushPendingUnmatchedCloseForNonWhitespace();
    }

    if (!parsed) {
      return { out: out + flushVisibleText(rawTag) };
    }

    const tokenIsAtHead = !seenNonWhitespace;
    if (parsed.mode === 'drop' && parsed.kind === 'open') {
      seenNonWhitespace = true;
      protocolActive = true;
      if (tokenIsAtHead) {
        protocolAtHead = true;
        pendingWhitespace = '';
      }
      const preserveLeadingLayout = pendingWhitespace.length > 0
        && isLayoutWhitespace(pendingWhitespace[pendingWhitespace.length - 1]);
      if (parsed.selfClosing) {
        if (preserveLeadingLayout) skippingLayoutWhitespace = true;
      } else {
        activeDrop = { name: parsed.name, preserveLeadingLayout };
      }
      return { out };
    }

    if (parsed.mode === 'block' && parsed.kind === 'open') {
      const canStripUnclosed = protocolActive || tokenIsAtHead;
      if (parsed.selfClosing || canStripUnclosed) {
        seenNonWhitespace = true;
        protocolActive = true;
        if (tokenIsAtHead) {
          protocolAtHead = true;
          pendingWhitespace = '';
        }
        if (!parsed.selfClosing) {
          blockStack.push({ name: parsed.name, atStart: true });
        }
        return { out };
      }
      ambiguousBlock = {
        name: parsed.name,
        depth: 1,
        buffer: rawTag,
        pendingTag: '',
        pendingTagQuote: null,
      };
      return { out, enteredAmbiguous: true };
    }

    if (parsed.mode === 'block' && parsed.kind === 'close') {
      if (protocolActive) {
        seenNonWhitespace = true;
        const block = blockStack[blockStack.length - 1];
        if (block?.name === parsed.name) {
          blockStack.pop();
          if (!block.atStart) {
            pendingWhitespace = '';
            const parentBlock = blockStack[blockStack.length - 1];
            if (parentBlock) parentBlock.atStart = false;
          }
        }
        return { out };
      }
      pendingUnmatchedClose = { rawTag, trailingWhitespace: '' };
      return { out };
    }

    return { out: out + flushVisibleText(rawTag) };
  };

  const processAmbiguous = (input: string): string => {
    const state = ambiguousBlock!;
    let cursor = 0;

    while (cursor < input.length) {
      if (state.pendingTag) {
        let foundEnd = -1;
        for (let index = cursor; index < input.length; index += 1) {
          const char = input[index];
          if (state.pendingTagQuote) {
            if (char === state.pendingTagQuote) state.pendingTagQuote = null;
            continue;
          }
          if (char === '"' || char === "'") {
            state.pendingTagQuote = char;
            continue;
          }
          if (char === '>') {
            foundEnd = index;
            break;
          }
        }
        if (foundEnd < 0) {
          const slice = input.slice(cursor);
          state.pendingTag += slice;
          state.buffer += slice;
          return '';
        }
        const slice = input.slice(cursor, foundEnd + 1);
        const fullTag = state.pendingTag + slice;
        state.buffer += slice;
        state.pendingTag = '';
        state.pendingTagQuote = null;
        cursor = foundEnd + 1;

        const parsed = parseCompleteTag(fullTag, 0, fullTag.length - 1, ruleModes);
        if (parsed && parsed.mode === 'block' && parsed.name === state.name && !parsed.selfClosing) {
          if (parsed.kind === 'open') {
            state.depth += 1;
          } else {
            state.depth -= 1;
            if (state.depth === 0) {
              const replay = state.buffer;
              ambiguousBlock = null;
              protocolActive = true;
              return processNormal(replay) + processNormal(input.slice(cursor));
            }
          }
        }
        continue;
      }

      const start = input.indexOf('<', cursor);
      if (start < 0) {
        state.buffer += input.slice(cursor);
        return '';
      }
      if (start > cursor) {
        state.buffer += input.slice(cursor, start);
      }
      state.pendingTag = '<';
      state.pendingTagQuote = null;
      state.buffer += '<';
      cursor = start + 1;
    }

    return '';
  };

  const processPostDropComment = (input: string): string => {
    const state = postDropComment!;
    if (state.preserveLeadingLayout && !state.buffer) {
      input = stripLeadingLayoutWhitespace(input);
      if (!input) return '';
    }
    state.buffer += input;
    if (isAllWhitespace(state.buffer)) return '';

    const match = matchDropTrailingComment(state.buffer, 0);
    if (match.kind === 'prefix') return '';

    postDropComment = null;
    if (match.kind === 'match') {
      const rest = state.buffer.slice(match.end);
      if (state.preserveLeadingLayout) skippingLayoutWhitespace = true;
      return processNormal(rest);
    }
    if (state.preserveLeadingLayout) skippingLayoutWhitespace = true;
    return processNormal(state.buffer);
  };

  const processNormal = (input: string): string => {
    if (!input) return '';
    if (ambiguousBlock !== null) return processAmbiguous(input);
    if (postDropComment !== null) return processPostDropComment(input);

    let out = '';
    let cursor = 0;

    while (cursor < input.length) {
      if (ambiguousBlock !== null) {
        return out + processAmbiguous(input.slice(cursor));
      }
      if (postDropComment !== null) {
        return out + processPostDropComment(input.slice(cursor));
      }

      if (pendingTag) {
        let foundEnd = -1;
        for (let index = cursor; index < input.length; index += 1) {
          const char = input[index];
          if (pendingTagQuote) {
            if (char === pendingTagQuote) pendingTagQuote = null;
            continue;
          }
          if (char === '"' || char === "'") {
            pendingTagQuote = char;
            continue;
          }
          if (char === '>') {
            foundEnd = index;
            break;
          }
        }
        if (foundEnd < 0) {
          pendingTag += input.slice(cursor);
          if (activeDrop !== null) {
            const closeTarget = `</${activeDrop.name}`;
            const normalized = pendingTag.toLowerCase();
            const couldBeClose = closeTarget.startsWith(normalized)
              || (normalized.startsWith(closeTarget) && /^\s*$/.test(normalized.slice(closeTarget.length)));
            if (!couldBeClose) {
              pendingTag = '';
              pendingTagQuote = null;
            }
          } else if (!couldBeRuleTagPrefix(pendingTag, ruleNames)) {
            const flushed = pendingTag;
            pendingTag = '';
            pendingTagQuote = null;
            out += appendVisibleRaw(flushed);
          }
          break;
        }

        const rawTag = pendingTag + input.slice(cursor, foundEnd + 1);
        pendingTag = '';
        pendingTagQuote = null;
        cursor = foundEnd + 1;

        const parsed = parseCompleteTag(rawTag, 0, rawTag.length - 1, ruleModes);
        const result = handleCompleteTag(rawTag, parsed);
        out += result.out;
        continue;
      }

      const start = input.indexOf('<', cursor);
      if (start < 0) {
        if (activeDrop === null) out += appendVisibleRaw(input.slice(cursor));
        break;
      }
      if (start > cursor && activeDrop === null) {
        out += appendVisibleRaw(input.slice(cursor, start));
      }
      if (activeDrop === null) {
        if (skippingLayoutWhitespace) skippingLayoutWhitespace = false;
        if (pendingUnmatchedClose !== null) {
          out += flushPendingUnmatchedCloseForNonWhitespace();
        }
      }
      pendingTag = '<';
      pendingTagQuote = null;
      cursor = start + 1;
    }

    return out;
  };

  return {
    push(chunk: string): string {
      return processNormal(chunk);
    },
  };
}

/**
 * 创建有状态的流式预设 tag 剥离器：规则只编译一次，每个 chunk 以 O(chunk_len) 增量吐出安全 delta，
 * 避免长回复流式期间每片都从 index 0 重扫整段缓冲。
 */
export function createStreamingPresetTagStripper(rules: string[]): StreamingPresetTagStripper {
  if (usesLegacyStoryPlotRules(rules)) {
    return createLegacyStoryPlotStreamStripper();
  }
  return createParameterizedStreamStripper(parseTagRules(rules));
}

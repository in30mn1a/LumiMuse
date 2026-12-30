/**
 * 世界书（Lorebooks / World Info）扫描与注入引擎。
 *
 * 特性与约束：
 *  - 确定性扫描，500 条典型世界书 < 20ms
 *  - 支持主关键词（OR）、可选次关键词逻辑（and_any / and_all / not_any / not_all）、
 *    正则表达式（含 ReDoS 静态防护）、大小写敏感、全词匹配、常驻（constant）
 *  - 支持按书扫描深度（scan_depth）、优先级排序（priority 降序）、
 *    插入位置（before_char / after_char / in_chat）、递归扫描（硬上限深度 + visited 集合防死循环）
 *  - 严格遵守单书 token_budget 与全局剩余上下文窗口（remainingContextTokens）上限
 *  - 未绑定世界书或无命中时零开销返回空结果，保证既有提示词逐字节不变
 */

import { estimateTokens } from '@/lib/token-counter';
import type {
  Lorebook,
  LorebookEntry,
  LorebookEntryRole,
  LorebookInjectionInfo,
  LorebookTriggeredEntry,
  Message,
} from '@/types';

export const HARD_MAX_RECURSION_DEPTH = 5;
export const MAX_REGEX_PATTERN_LENGTH = 500;
const MAX_REGEX_GROUP_NESTING = 10;
const ALLOWED_REGEX_FLAGS = new Set(['i', 'm', 's', 'u']);
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;

export interface ActiveLorebookBundle {
  book: Lorebook;
  entries: LorebookEntry[];
  sortOrder: number;
}

export interface LorebookInChatInjection {
  content: string;
  depth: number;
  role: LorebookEntryRole;
  order: number;
}

export interface LorebookEvaluationResult {
  beforeChar: string;
  afterChar: string;
  inChat: LorebookInChatInjection[];
  triggered: LorebookTriggeredEntry[];
  totalTokens: number;
}

export const EMPTY_LOREBOOK_EVALUATION: LorebookEvaluationResult = {
  beforeChar: '',
  afterChar: '',
  inChat: [],
  triggered: [],
  totalTokens: 0,
};

export interface RegexValidationResult {
  ok: boolean;
  regex?: RegExp;
  error?: string;
}

/**
 * 解析 SillyTavern `/pattern/flags` 或纯正则字符串，并进行语法与 ReDoS 静态防护校验。
 *
 * 拒绝以下可能导致灾难性回溯（catastrophic backtracking）的结构：
 *  - 嵌套量词：`(a+)+`, `(a*)*`, `(a{1,5})+`, `(.+)+`, `(?:a+)*`
 *  - 带量词的反向引用：`(\w+)\1+`
 *  - 含重叠或可空分支的带量词选择组：`(a|a)+`, `(.|a)+`, `(a|ab)+`, `(a|)+`
 *  - 超长（> 500 字符）或嵌套过深（> 10 层）的模式
 */
export function validateLorebookRegex(
  rawPattern: string,
  defaultCaseSensitive = false,
): RegexValidationResult {
  const trimmed = rawPattern.trim();
  if (!trimmed) {
    return { ok: false, error: 'Regex pattern cannot be empty' };
  }
  if (trimmed.length > MAX_REGEX_PATTERN_LENGTH) {
    return { ok: false, error: `Regex pattern exceeds maximum length of ${MAX_REGEX_PATTERN_LENGTH}` };
  }

  let source = trimmed;
  let flags = defaultCaseSensitive ? '' : 'i';

  // 支持 SillyTavern 风格的 `/pattern/flags` 写法
  if (trimmed.startsWith('/')) {
    let closingSlash = -1;
    for (let i = trimmed.length - 1; i > 0; i -= 1) {
      if (trimmed[i] === '/') {
        // 统计前面的反斜杠个数，偶数个说明斜杠未被转义
        let backslashes = 0;
        for (let j = i - 1; j >= 0 && trimmed[j] === '\\'; j -= 1) backslashes += 1;
        if (backslashes % 2 === 0) {
          closingSlash = i;
          break;
        }
      }
    }
    if (closingSlash > 0) {
      source = trimmed.slice(1, closingSlash);
      const rawFlags = trimmed.slice(closingSlash + 1);
      if (!source) {
        return { ok: false, error: 'Regex pattern cannot be empty' };
      }
      const seenFlags = new Set<string>();
      for (const flag of rawFlags) {
        if (flag === 'g' || flag === 'y') continue; // 忽略有状态标志，防止 lastIndex 污染
        if (!ALLOWED_REGEX_FLAGS.has(flag)) {
          return { ok: false, error: `Unsupported regex flag: ${flag}` };
        }
        seenFlags.add(flag);
      }
      flags = Array.from(seenFlags).join('');
    }
  }

  const safetyError = checkRegexReDoSSafety(source);
  if (safetyError) {
    return { ok: false, error: safetyError };
  }

  try {
    const regex = new RegExp(source, flags);
    return { ok: true, regex };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid regular expression',
    };
  }
}

interface GroupFrame {
  hasQuantifierInside: boolean;
  hasAlternation: boolean;
  hasWildcardOrBroadClass: boolean;
  hasEmptyBranch: boolean;
  branchStartedEmpty: boolean;
  branches: string[];
  currentBranch: string;
}

function isQuantifierStart(source: string, index: number): { isQuantifier: boolean; unbounded: boolean; end: number } {
  const ch = source[index];
  if (ch === '+' || ch === '*') {
    const next = source[index + 1] === '?' ? index + 2 : index + 1;
    return { isQuantifier: true, unbounded: true, end: next };
  }
  if (ch === '?') {
    const next = source[index + 1] === '?' ? index + 2 : index + 1;
    return { isQuantifier: true, unbounded: false, end: next };
  }
  if (ch === '{') {
    const match = source.slice(index).match(/^\{(\d+)(?:,(\d*))?\}\??/);
    if (match) {
      const min = Number(match[1]);
      const maxStr = match[2];
      const max = maxStr === undefined ? min : (maxStr === '' ? Infinity : Number(maxStr));
      return {
        isQuantifier: max > 1 || max === Infinity,
        unbounded: max > 1,
        end: index + match[0].length,
      };
    }
  }
  return { isQuantifier: false, unbounded: false, end: index };
}

function branchesMayOverlap(branches: string[]): boolean {
  if (branches.length < 2) return false;
  const cleaned = branches.map(b => b.trim());
  if (cleaned.some(b => b === '')) return true;
  const seen = new Set<string>();
  for (let i = 0; i < cleaned.length; i += 1) {
    const a = cleaned[i];
    if (seen.has(a)) return true;
    seen.add(a);
    // 任意分支含通配或重复前缀且存在另一分支，可能产生指数回溯
    for (let j = i + 1; j < cleaned.length; j += 1) {
      const b = cleaned[j];
      if (a.startsWith(b) || b.startsWith(a)) return true;
      if (a[0] === b[0] && !a.startsWith('\\') && !b.startsWith('\\')) return true;
    }
  }
  return false;
}

function checkRegexReDoSSafety(source: string): string | null {
  const stack: GroupFrame[] = [];
  let inCharClass = false;
  let lastWasBackref = false;

  const pushGroup = (): GroupFrame => ({
    hasQuantifierInside: false,
    hasAlternation: false,
    hasWildcardOrBroadClass: false,
    hasEmptyBranch: false,
    branchStartedEmpty: true,
    branches: [],
    currentBranch: '',
  });

  let i = 0;
  while (i < source.length) {
    const ch = source[i];

    if (ch === '\\') {
      const next = source[i + 1] ?? '';
      if (!inCharClass && /^[1-9]$/.test(next)) {
        lastWasBackref = true;
      } else {
        lastWasBackref = false;
      }
      if (stack.length > 0) {
        const top = stack[stack.length - 1];
        top.branchStartedEmpty = false;
        top.currentBranch += ch + next;
        if (!inCharClass && (next === 'w' || next === 's' || next === 'd' || next === 'W' || next === 'S' || next === 'D')) {
          top.hasWildcardOrBroadClass = true;
        }
      }
      i += 2;
      continue;
    }

    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      if (stack.length > 0) stack[stack.length - 1].currentBranch += ch;
      i += 1;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      lastWasBackref = false;
      if (stack.length > 0) {
        const top = stack[stack.length - 1];
        top.branchStartedEmpty = false;
        top.currentBranch += ch;
      }
      i += 1;
      continue;
    }

    if (ch === '(') {
      lastWasBackref = false;
      if (stack.length >= MAX_REGEX_GROUP_NESTING) {
        return `Regex group nesting exceeds maximum depth of ${MAX_REGEX_GROUP_NESTING}`;
      }
      stack.push(pushGroup());
      // 跳过非捕获/前后瞻前缀 (?: (?= (?! (?<= (?<! (?<name>
      if (source[i + 1] === '?') {
        if (source[i + 2] === ':' || source[i + 2] === '=' || source[i + 2] === '!') {
          i += 3;
          continue;
        }
        if (source[i + 2] === '<' && (source[i + 3] === '=' || source[i + 3] === '!')) {
          i += 4;
          continue;
        }
        if (source[i + 2] === '<') {
          const closeAngle = source.indexOf('>', i + 3);
          if (closeAngle > i + 2) {
            i = closeAngle + 1;
            continue;
          }
        }
      }
      i += 1;
      continue;
    }

    if (ch === '|') {
      lastWasBackref = false;
      if (stack.length > 0) {
        const top = stack[stack.length - 1];
        top.hasAlternation = true;
        if (top.branchStartedEmpty) top.hasEmptyBranch = true;
        top.branches.push(top.currentBranch);
        top.currentBranch = '';
        top.branchStartedEmpty = true;
      }
      i += 1;
      continue;
    }

    if (ch === ')') {
      lastWasBackref = false;
      const frame = stack.pop();
      if (!frame) {
        i += 1;
        continue;
      }
      if (frame.branchStartedEmpty) frame.hasEmptyBranch = true;
      frame.branches.push(frame.currentBranch);

      const q = isQuantifierStart(source, i + 1);
      if (q.isQuantifier && q.unbounded) {
        if (frame.hasQuantifierInside) {
          return 'Unsafe regex: nested quantifiers may cause catastrophic backtracking';
        }
        if (frame.hasAlternation && (frame.hasEmptyBranch || frame.hasWildcardOrBroadClass || branchesMayOverlap(frame.branches))) {
          return 'Unsafe regex: quantified overlapping alternation may cause catastrophic backtracking';
        }
      }

      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        parent.branchStartedEmpty = false;
        if (frame.hasQuantifierInside || (q.isQuantifier && q.unbounded)) {
          parent.hasQuantifierInside = true;
        }
        if (frame.hasWildcardOrBroadClass) {
          parent.hasWildcardOrBroadClass = true;
        }
        parent.currentBranch += `(${frame.branches.join('|')})`;
      }

      i = q.isQuantifier ? q.end : i + 1;
      continue;
    }

    if (ch === '+' || ch === '*' || ch === '?' || ch === '{') {
      const q = isQuantifierStart(source, i);
      if (q.isQuantifier) {
        if (lastWasBackref && q.unbounded) {
          return 'Unsafe regex: quantified backreference may cause catastrophic backtracking';
        }
        if (q.unbounded && stack.length > 0) {
          stack[stack.length - 1].hasQuantifierInside = true;
        }
        if (stack.length > 0) {
          stack[stack.length - 1].currentBranch += source.slice(i, q.end);
        }
        lastWasBackref = false;
        i = q.end;
        continue;
      }
    }

    lastWasBackref = false;
    if (stack.length > 0) {
      const top = stack[stack.length - 1];
      top.branchStartedEmpty = false;
      top.currentBranch += ch;
      if (ch === '.') top.hasWildcardOrBroadClass = true;
    }
    i += 1;
  }

  return null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchPlainKey(
  rawKey: string,
  buffer: string,
  lowerBuffer: string,
  caseSensitive: boolean,
  matchWholeWords: boolean,
): boolean {
  const key = rawKey.trim();
  if (!key) return false;

  if (!matchWholeWords) {
    return caseSensitive
      ? buffer.includes(key)
      : lowerBuffer.includes(key.toLowerCase());
  }

  const startsWord = ASCII_WORD_CHAR_RE.test(key[0]);
  const endsWord = ASCII_WORD_CHAR_RE.test(key[key.length - 1]);
  const escaped = escapeRegExp(key);
  const pattern = `${startsWord ? '(?<![A-Za-z0-9_])' : ''}${escaped}${endsWord ? '(?![A-Za-z0-9_])' : ''}`;
  const re = new RegExp(pattern, caseSensitive ? '' : 'i');
  return re.test(buffer);
}

function matchKey(
  rawKey: string,
  buffer: string,
  lowerBuffer: string,
  useRegex: boolean,
  caseSensitive: boolean,
  matchWholeWords: boolean,
  regexCache: Map<string, RegExp | null>,
): boolean {
  const key = rawKey.trim();
  if (!key) return false;

  if (useRegex) {
    const cacheKey = `${caseSensitive ? '1' : '0'}:${key}`;
    let regex = regexCache.get(cacheKey);
    if (regex === undefined) {
      const validated = validateLorebookRegex(key, caseSensitive);
      regex = validated.ok && validated.regex ? validated.regex : null;
      regexCache.set(cacheKey, regex);
    }
    if (!regex) return false;
    return regex.test(buffer);
  }

  return matchPlainKey(key, buffer, lowerBuffer, caseSensitive, matchWholeWords);
}

function matchEntryAgainstBuffer(
  entry: LorebookEntry,
  book: Lorebook,
  buffer: string,
  lowerBuffer: string,
  regexCache: Map<string, RegExp | null>,
): string | null {
  const caseSensitive = entry.case_sensitive ?? book.case_sensitive;
  const matchWholeWords = entry.match_whole_words ?? book.match_whole_words;

  let matchedPrimary: string | null = null;
  for (const key of entry.keys) {
    if (matchKey(key, buffer, lowerBuffer, entry.use_regex, caseSensitive, matchWholeWords, regexCache)) {
      matchedPrimary = key.trim();
      break;
    }
  }
  if (!matchedPrimary) return null;

  const secondaryKeys = entry.secondary_keys.map(k => k.trim()).filter(Boolean);
  if (!entry.selective || secondaryKeys.length === 0) {
    return matchedPrimary;
  }

  let matchedSecondaryCount = 0;
  for (const key of secondaryKeys) {
    if (matchKey(key, buffer, lowerBuffer, entry.use_regex, caseSensitive, matchWholeWords, regexCache)) {
      matchedSecondaryCount += 1;
      if (entry.selective_logic === 'and_any' || entry.selective_logic === 'not_any') {
        break;
      }
    }
  }

  switch (entry.selective_logic) {
    case 'and_any':
      return matchedSecondaryCount > 0 ? matchedPrimary : null;
    case 'and_all':
      return matchedSecondaryCount === secondaryKeys.length ? matchedPrimary : null;
    case 'not_any':
      return matchedSecondaryCount === 0 ? matchedPrimary : null;
    case 'not_all':
      return matchedSecondaryCount < secondaryKeys.length ? matchedPrimary : null;
    default:
      return matchedSecondaryCount > 0 ? matchedPrimary : null;
  }
}

function buildScanBuffer(messages: Message[], scanDepth: number): string {
  if (scanDepth <= 0 || messages.length === 0) return '';
  const parts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && parts.length < scanDepth; i -= 1) {
    const msg = messages[i];
    if (msg.metadata?.isSummary) continue;
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    if (typeof msg.content === 'string' && msg.content.trim()) {
      parts.push(msg.content);
    }
  }
  parts.reverse();
  return parts.join('\n');
}

interface MatchedCandidate {
  book: Lorebook;
  bookOrder: number;
  entry: LorebookEntry;
  matchedBy: 'constant' | 'keyword' | 'recursion';
  matchedKey?: string;
}

export interface EvaluateLorebooksOptions {
  /** 剩余可用上下文 token 上限（context_window - max_tokens - 静态提示词），确保不超窗。 */
  remainingContextTokens?: number;
}

/**
 * 评估角色绑定的所有已启用世界书，返回按位置分组的注入文本、in-chat 条目以及触发明细。
 */
export function evaluateLorebooks(
  bundles: ActiveLorebookBundle[],
  messages: Message[],
  options?: EvaluateLorebooksOptions,
): LorebookEvaluationResult {
  if (bundles.length === 0) return EMPTY_LOREBOOK_EVALUATION;

  const activeBundles = bundles.filter(b => b.book.enabled && b.entries.length > 0);
  if (activeBundles.length === 0) return EMPTY_LOREBOOK_EVALUATION;

  const regexCache = new Map<string, RegExp | null>();
  const scanBufferCache = new Map<number, { raw: string; lower: string }>();
  const getBuffer = (depth: number) => {
    const normalized = Math.max(0, Math.floor(depth));
    let cached = scanBufferCache.get(normalized);
    if (!cached) {
      const raw = buildScanBuffer(messages, normalized);
      cached = { raw, lower: raw.toLowerCase() };
      scanBufferCache.set(normalized, cached);
    }
    return cached;
  };

  const visitedEntryIds = new Set<string>();
  const matched: MatchedCandidate[] = [];
  let maxRecursionDepth = 0;

  // 第一轮：常驻条目 + 对话历史关键词扫描
  const newlyMatchedForRecursion: MatchedCandidate[] = [];
  for (const bundle of activeBundles) {
    const { book, entries, sortOrder: bookOrder } = bundle;
    if (book.recursive_scanning) {
      const clampedDepth = Math.max(0, Math.min(HARD_MAX_RECURSION_DEPTH, Math.floor(book.max_recursion_depth)));
      if (clampedDepth > maxRecursionDepth) maxRecursionDepth = clampedDepth;
    }
    const { raw, lower } = getBuffer(book.scan_depth);

    for (const entry of entries) {
      if (!entry.enabled || !entry.content.trim()) continue;
      if (visitedEntryIds.has(entry.id)) continue;

      if (entry.constant) {
        visitedEntryIds.add(entry.id);
        const candidate: MatchedCandidate = { book, bookOrder, entry, matchedBy: 'constant' };
        matched.push(candidate);
        if (!entry.prevent_recursion) newlyMatchedForRecursion.push(candidate);
        continue;
      }

      if (!raw || entry.keys.length === 0) continue;
      const matchedKey = matchEntryAgainstBuffer(entry, book, raw, lower, regexCache);
      if (matchedKey !== null) {
        visitedEntryIds.add(entry.id);
        const candidate: MatchedCandidate = { book, bookOrder, entry, matchedBy: 'keyword', matchedKey };
        matched.push(candidate);
        if (!entry.prevent_recursion) newlyMatchedForRecursion.push(candidate);
      }
    }
  }

  // 递归轮次：用上一轮新命中条目的正文扫描尚未命中的条目；硬上限深度 + visitedEntryIds 防止死循环
  let recursionFrontier = newlyMatchedForRecursion;
  for (let pass = 1; pass <= maxRecursionDepth && recursionFrontier.length > 0; pass += 1) {
    const recursionText = recursionFrontier.map(item => item.entry.content).join('\n');
    const recursionLower = recursionText.toLowerCase();
    const nextFrontier: MatchedCandidate[] = [];

    for (const bundle of activeBundles) {
      const { book, entries, sortOrder: bookOrder } = bundle;
      if (!book.recursive_scanning) continue;
      const bookMaxDepth = Math.max(0, Math.min(HARD_MAX_RECURSION_DEPTH, Math.floor(book.max_recursion_depth)));
      if (pass > bookMaxDepth) continue;

      for (const entry of entries) {
        if (!entry.enabled || !entry.content.trim()) continue;
        if (entry.constant || entry.exclude_recursion) continue;
        if (visitedEntryIds.has(entry.id)) continue;
        if (entry.keys.length === 0) continue;

        const matchedKey = matchEntryAgainstBuffer(entry, book, recursionText, recursionLower, regexCache);
        if (matchedKey !== null) {
          visitedEntryIds.add(entry.id);
          const candidate: MatchedCandidate = { book, bookOrder, entry, matchedBy: 'recursion', matchedKey };
          matched.push(candidate);
          if (!entry.prevent_recursion) nextFrontier.push(candidate);
        }
      }
    }

    recursionFrontier = nextFrontier;
  }

  if (matched.length === 0) return EMPTY_LOREBOOK_EVALUATION;

  // 确定性优先级排序：priority 降序 → constant 优先 → 书绑定顺序 → 条目 sort_order → id
  matched.sort((a, b) => {
    if (a.entry.priority !== b.entry.priority) return b.entry.priority - a.entry.priority;
    if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1;
    if (a.bookOrder !== b.bookOrder) return a.bookOrder - b.bookOrder;
    if (a.entry.sort_order !== b.entry.sort_order) return a.entry.sort_order - b.entry.sort_order;
    return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
  });

  const remainingContextTokens = options?.remainingContextTokens !== undefined
    ? Math.max(0, Math.floor(options.remainingContextTokens))
    : Number.POSITIVE_INFINITY;

  const bookUsedTokens = new Map<string, number>();
  let totalTokens = 0;

  const beforeCharParts: string[] = [];
  const afterCharParts: string[] = [];
  const inChat: LorebookInChatInjection[] = [];
  const triggered: LorebookTriggeredEntry[] = [];

  for (const item of matched) {
    const content = item.entry.content.trim();
    if (!content) continue;
    const tokens = estimateTokens(content);

    // 校验剩余上下文窗口上限
    if (totalTokens + tokens > remainingContextTokens) continue;

    // 校验单书 token_budget（> 0 时生效）
    const bookBudget = item.book.token_budget;
    const usedForBook = bookUsedTokens.get(item.book.id) ?? 0;
    if (bookBudget > 0 && usedForBook + tokens > bookBudget) continue;

    bookUsedTokens.set(item.book.id, usedForBook + tokens);
    totalTokens += tokens;

    if (item.entry.position === 'before_char') {
      beforeCharParts.push(content);
    } else if (item.entry.position === 'after_char') {
      afterCharParts.push(content);
    } else {
      inChat.push({
        content,
        depth: Math.max(0, Math.floor(item.entry.depth)),
        role: item.entry.role,
        order: item.entry.priority,
      });
    }

    triggered.push({
      entry_id: item.entry.id,
      lorebook_id: item.book.id,
      lorebook_name: item.book.name,
      name: item.entry.name || item.entry.keys[0] || item.entry.id.slice(0, 8),
      position: item.entry.position,
      ...(item.entry.position === 'in_chat' ? { depth: item.entry.depth } : {}),
      tokens,
      matched_by: item.matchedBy,
      ...(item.matchedKey ? { matched_key: item.matchedKey } : {}),
    });
  }

  if (triggered.length === 0) return EMPTY_LOREBOOK_EVALUATION;

  return {
    beforeChar: beforeCharParts.join('\n\n'),
    afterChar: afterCharParts.join('\n\n'),
    inChat,
    triggered,
    totalTokens,
  };
}

export function toLorebookInjectionInfo(result: LorebookEvaluationResult): LorebookInjectionInfo | undefined {
  if (result.triggered.length === 0) return undefined;
  return {
    count: result.triggered.length,
    tokens: result.totalTokens,
    entries: result.triggered,
  };
}

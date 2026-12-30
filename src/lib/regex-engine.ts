import type {
  RegexExecutionWarning,
  RegexScript,
  RegexScriptPlacement,
  RegexTestMatch,
  RegexTestResult,
  RegexValidationResult,
  SillyTavernRegexScript,
} from '@/types';

export const ALLOWED_REGEX_FLAGS = new Set(['g', 'i', 'm', 's', 'u']);
export const MAX_REGEX_PATTERN_LENGTH = 10_000;
export const MAX_REGEX_REPLACE_LENGTH = 50_000;
export const DEFAULT_REGEX_RULE_TIMEOUT_MS = 50;
export const DEFAULT_REGEX_TOTAL_TIMEOUT_MS = 150;
export const DEFAULT_MAX_REGEX_ITERATIONS = 10_000;

export interface RegexMacroContext {
  userName?: string;
  charName?: string;
}

export interface RegexExecutionOptions {
  placement: RegexScriptPlacement;
  depth?: number;
  macros?: RegexMacroContext;
  ruleTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxIterations?: number;
}

export interface RegexExecutionResult {
  text: string;
  changed: boolean;
  appliedScriptIds: string[];
  warnings: RegexExecutionWarning[];
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Parse a SillyTavern-style `/pattern/flags` literal or raw pattern string.
 * If the input starts with `/` and has an unescaped closing `/flags`, extracts both.
 */
export function parseFindRegexInput(raw: string, fallbackFlags = 'g'): { pattern: string; flags: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith('/') && trimmed.length >= 2) {
    let lastSlash = -1;
    let inCharClass = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '[' && !inCharClass) {
        inCharClass = true;
        continue;
      }
      if (ch === ']' && inCharClass) {
        inCharClass = false;
        continue;
      }
      if (ch === '/' && !inCharClass) {
        lastSlash = i;
      }
    }
    if (lastSlash > 0) {
      const candidateFlags = trimmed.slice(lastSlash + 1);
      if (/^[a-zA-Z]*$/.test(candidateFlags)) {
        return {
          pattern: trimmed.slice(1, lastSlash),
          flags: candidateFlags,
        };
      }
    }
  }
  return { pattern: raw, flags: fallbackFlags };
}

/** Format a pattern + flags pair as a SillyTavern `/pattern/flags` string. */
export function formatFindRegexForSillyTavern(pattern: string, flags: string): string {
  const escaped = pattern.replace(/(^|[^\\])((?:\\\\)*)\//g, '$1$2\\/');
  return `/${escaped}/${normalizeRegexFlags(flags)}`;
}

/** Deduplicate and sort regex flags into canonical order (`gimsu`). */
export function normalizeRegexFlags(rawFlags: string): string {
  const order = ['g', 'i', 'm', 's', 'u'];
  const present = new Set<string>();
  for (const ch of rawFlags) {
    if (ALLOWED_REGEX_FLAGS.has(ch)) present.add(ch);
  }
  return order.filter(flag => present.has(flag)).join('');
}

/**
 * Structural static ReDoS analyzer.
 * Detects catastrophic backtracking patterns without executing untrusted input:
 *   1. Nested quantifiers (star-height > 1): e.g. `(a+)+`, `(a*)*`, `(\w+\s*)+`, `([a-z]+){2,}`
 *   2. Overlapping or identical alternation branches inside a quantified group: e.g. `(a|a)+`, `(a|aa)+`, `(\w|[a-z])+`
 *   3. Backreferences inside quantified groups: e.g. `(\1)+`
 *   4. Excessive adjacent unbounded wildcards: e.g. `.*.*.*` or `.+.+.+`
 */
interface GroupFrame {
  hasQuantifier: boolean;
  hasBackref: boolean;
  branches: string[];
  currentBranchStart: number;
}

function readQuantifier(pattern: string, index: number): { end: number; unbounded: boolean; repeatsMultiple: boolean } | null {
  const ch = pattern[index];
  if (ch === '+' || ch === '*') {
    const end = pattern[index + 1] === '?' ? index + 2 : index + 1;
    return { end, unbounded: true, repeatsMultiple: true };
  }
  if (ch === '?') {
    const end = pattern[index + 1] === '?' ? index + 2 : index + 1;
    return { end, unbounded: false, repeatsMultiple: false };
  }
  if (ch === '{') {
    const match = /^\{(\d+)(,(\d*)?)?\}/.exec(pattern.slice(index));
    if (!match) return null;
    const min = Number(match[1]);
    const hasComma = match[2] !== undefined;
    const maxStr = match[3];
    const unbounded = hasComma && (!maxStr || maxStr.length === 0);
    const max = unbounded ? Infinity : (hasComma ? Number(maxStr) : min);
    let end = index + match[0].length;
    if (pattern[end] === '?') end += 1;
    return { end, unbounded, repeatsMultiple: max >= 2 };
  }
  return null;
}

function hasOverlappingBranches(branches: string[]): boolean {
  if (branches.length < 2) return false;
  const cleaned = branches.map(branch => branch.trim()).filter(Boolean);
  if (cleaned.length < 2) return false;
  // Duplicate branch: (a|a)+
  const seen = new Set<string>();
  for (const branch of cleaned) {
    if (seen.has(branch)) return true;
    seen.add(branch);
  }
  // Prefix overlap on simple literal/char-class branches: (a|aa)+, (ab|a)+
  const simpleLiteral = /^[A-Za-z0-9_]+$/;
  const literals = cleaned.filter(b => simpleLiteral.test(b));
  for (let i = 0; i < literals.length; i += 1) {
    for (let j = i + 1; j < literals.length; j += 1) {
      if (literals[i].startsWith(literals[j]) || literals[j].startsWith(literals[i])) {
        return true;
      }
    }
  }
  // Wildcard / broad class overlap inside alternation: (.|a)+, (\w|[a-z])+, (\s| )+
  const hasDot = cleaned.some(b => b === '.' || b === '[\\s\\S]');
  if (hasDot) return true;
  const hasWordClass = cleaned.some(b => b === '\\w');
  if (hasWordClass && cleaned.some(b => /^\[a-z|^\[A-Z|^\[0-9|^[A-Za-z0-9_]$/.test(b))) {
    return true;
  }
  return false;
}

export function detectRedosRisk(pattern: string): string | null {
  // Check excessive adjacent unbounded wildcards like .*.*.* or .+.+.+
  if (/(?:\.\*\??|\.\+\??|\[\\s\\S\]\*\??|\[\\s\\S\]\+\??){3,}/.test(pattern)) {
    return 'Pattern contains excessive adjacent unbounded wildcards that can cause catastrophic backtracking.';
  }

  const stack: GroupFrame[] = [];
  let inCharClass = false;
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next && /[1-9]/.test(next) && !inCharClass && stack.length > 0) {
        stack[stack.length - 1].hasBackref = true;
      }
      i += 2;
      continue;
    }

    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      i += 1;
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      i += 1;
      continue;
    }

    if (ch === '(') {
      let bodyStart = i + 1;
      if (pattern[bodyStart] === '?') {
        if (pattern[bodyStart + 1] === ':' || pattern[bodyStart + 1] === '=' || pattern[bodyStart + 1] === '!') {
          bodyStart += 2;
        } else if (pattern[bodyStart + 1] === '<') {
          const closeAngle = pattern.indexOf('>', bodyStart + 2);
          if (closeAngle !== -1) bodyStart = closeAngle + 1;
        }
      }
      stack.push({
        hasQuantifier: false,
        hasBackref: false,
        branches: [],
        currentBranchStart: bodyStart,
      });
      i = bodyStart;
      continue;
    }

    if (ch === '|' && stack.length > 0) {
      const top = stack[stack.length - 1];
      top.branches.push(pattern.slice(top.currentBranchStart, i));
      top.currentBranchStart = i + 1;
      i += 1;
      continue;
    }

    if (ch === ')' && stack.length > 0) {
      const frame = stack.pop()!;
      frame.branches.push(pattern.slice(frame.currentBranchStart, i));
      const quant = readQuantifier(pattern, i + 1);
      if (quant) {
        if (quant.repeatsMultiple) {
          if (frame.hasQuantifier) {
            return 'Pattern contains nested quantifiers (e.g. (a+)+) that can cause catastrophic backtracking (ReDoS).';
          }
          if (frame.hasBackref) {
            return 'Pattern contains a backreference inside a quantified group that can cause catastrophic backtracking.';
          }
          if (quant.unbounded && hasOverlappingBranches(frame.branches)) {
            return 'Pattern contains overlapping alternation branches inside a repeating group that can cause catastrophic backtracking.';
          }
        }
        if (stack.length > 0 && quant.repeatsMultiple) {
          stack[stack.length - 1].hasQuantifier = true;
        }
        i = quant.end;
        continue;
      }
      if (stack.length > 0 && frame.hasQuantifier) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      if (stack.length > 0 && frame.hasBackref) {
        stack[stack.length - 1].hasBackref = true;
      }
      i += 1;
      continue;
    }

    const quant = readQuantifier(pattern, i);
    if (quant) {
      if (stack.length > 0 && quant.repeatsMultiple) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      i = quant.end;
      continue;
    }

    i += 1;
  }

  return null;
}

/** Validate regex syntax, allowed flags, length limits, and ReDoS safety. */
export function validateRegexPattern(pattern: string, flags = 'g'): RegexValidationResult {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { valid: false, code: 'empty_pattern', error: 'Regex pattern cannot be empty.' };
  }
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      valid: false,
      code: 'pattern_too_long',
      error: `Regex pattern exceeds maximum length of ${MAX_REGEX_PATTERN_LENGTH} characters.`,
    };
  }
  const seenFlags = new Set<string>();
  for (const ch of flags) {
    if (!ALLOWED_REGEX_FLAGS.has(ch) || seenFlags.has(ch)) {
      return {
        valid: false,
        code: 'invalid_flags',
        error: `Unsupported or duplicate regex flag "${ch}". Allowed flags: g, i, m, s, u.`,
      };
    }
    seenFlags.add(ch);
  }
  const normalizedFlags = normalizeRegexFlags(flags);
  try {
    new RegExp(pattern, normalizedFlags);
  } catch (err) {
    return {
      valid: false,
      code: 'syntax_error',
      error: err instanceof Error ? err.message : 'Invalid regular expression syntax.',
    };
  }
  const redosError = detectRedosRisk(pattern);
  if (redosError) {
    return {
      valid: false,
      code: 'redos_risk',
      error: redosError,
    };
  }
  return { valid: true, normalizedFlags };
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function substituteMacrosInText(text: string, macros?: RegexMacroContext, escapeValues = false): string {
  if (!macros) return text;
  const userVal = macros.userName ?? 'User';
  const charVal = macros.charName ?? 'Character';
  return text.replace(/\{\{(user|char)\}\}/gi, (_, key: string) => {
    const raw = key.toLowerCase() === 'char' ? charVal : userVal;
    return escapeValues ? escapeRegexLiteral(raw) : raw;
  });
}

function expandReplacementTemplate(
  template: string,
  matchedText: string,
  captures: Array<string | undefined>,
  namedGroups: Record<string, string | undefined> | undefined,
  fullInput: string,
  matchOffset: number,
  macros?: RegexMacroContext,
): string {
  const withMacros = substituteMacrosInText(template, macros, false).replace(/\{\{match\}\}/gi, () => matchedText);
  let out = '';
  for (let i = 0; i < withMacros.length; i += 1) {
    if (withMacros[i] !== '$' || i + 1 >= withMacros.length) {
      out += withMacros[i];
      continue;
    }
    const next = withMacros[i + 1];
    if (next === '$') {
      out += '$';
      i += 1;
    } else if (next === '&') {
      out += matchedText;
      i += 1;
    } else if (next === '`') {
      out += fullInput.slice(0, matchOffset);
      i += 1;
    } else if (next === "'") {
      out += fullInput.slice(matchOffset + matchedText.length);
      i += 1;
    } else if (next === '<') {
      const close = withMacros.indexOf('>', i + 2);
      if (close !== -1 && namedGroups) {
        const groupName = withMacros.slice(i + 2, close);
        out += namedGroups[groupName] ?? '';
        i = close;
      } else {
        out += '$';
      }
    } else if (next >= '0' && next <= '9') {
      // Match up to 2 digits if that group exists, otherwise 1 digit.
      const twoDigit = i + 2 < withMacros.length && withMacros[i + 2] >= '0' && withMacros[i + 2] <= '9'
        ? Number(withMacros.slice(i + 1, i + 3))
        : -1;
      const oneDigit = Number(next);
      if (twoDigit >= 1 && twoDigit <= captures.length) {
        out += captures[twoDigit - 1] ?? '';
        i += 2;
      } else if (oneDigit >= 1 && oneDigit <= captures.length) {
        out += captures[oneDigit - 1] ?? '';
        i += 1;
      } else {
        out += '$';
      }
    } else {
      out += '$';
    }
  }
  return out;
}

function applyTrimStrings(matchedText: string, trimStrings: readonly string[], macros?: RegexMacroContext): string {
  if (!trimStrings.length) return matchedText;
  let result = matchedText;
  for (const rawTrim of trimStrings) {
    if (!rawTrim) continue;
    const trim = substituteMacrosInText(rawTrim, macros, false);
    if (!trim) continue;
    result = result.split(trim).join('');
  }
  return result;
}

function matchesDepthBounds(
  script: Pick<RegexScript, 'min_depth' | 'max_depth'>,
  depth: number,
): boolean {
  if (script.min_depth !== null && script.min_depth !== undefined && depth < script.min_depth) {
    return false;
  }
  if (script.max_depth !== null && script.max_depth !== undefined && depth > script.max_depth) {
    return false;
  }
  return true;
}

function executeSingleScript(
  input: string,
  script: Pick<
    RegexScript,
    'id' | 'name' | 'find_regex' | 'regex_flags' | 'replace_string' | 'trim_strings' | 'substitute_regex'
  >,
  options: {
    macros?: RegexMacroContext;
    ruleTimeoutMs: number;
    maxIterations: number;
    collectMatches?: boolean;
  },
): { output: string; matches: RegexTestMatch[]; warning?: RegexExecutionWarning } {
  const effectivePattern = script.substitute_regex === 1
    ? substituteMacrosInText(script.find_regex, options.macros, false)
    : script.substitute_regex === 2
      ? substituteMacrosInText(script.find_regex, options.macros, true)
      : script.find_regex;

  const validation = validateRegexPattern(effectivePattern, script.regex_flags);
  if (!validation.valid) {
    return {
      output: input,
      matches: [],
      warning: {
        scriptId: script.id,
        scriptName: script.name,
        reason: validation.code === 'redos_risk' ? 'redos_risk' : 'invalid_pattern',
        message: validation.error ?? 'Invalid regex script.',
      },
    };
  }

  const normalizedFlags = validation.normalizedFlags ?? '';
  const isGlobal = normalizedFlags.includes('g');
  const startTime = nowMs();
  const matches: RegexTestMatch[] = [];

  try {
    const regex = new RegExp(effectivePattern, normalizedFlags);
    let output = '';
    let lastIndex = 0;
    let iterations = 0;

    while (true) {
      if (iterations >= options.maxIterations || (nowMs() - startTime) > options.ruleTimeoutMs) {
        return {
          output: input,
          matches: [],
          warning: {
            scriptId: script.id,
            scriptName: script.name,
            reason: 'timeout',
            message: `Regex script "${script.name}" exceeded runtime limit (${options.ruleTimeoutMs}ms) and was skipped.`,
          },
        };
      }

      const match = regex.exec(input);
      if (!match) break;

      iterations += 1;
      const matchStart = match.index;
      const rawMatchedText = match[0];
      const matchEnd = matchStart + rawMatchedText.length;

      if (options.collectMatches) {
        matches.push({
          start: matchStart,
          end: matchEnd,
          text: rawMatchedText,
          groups: match.slice(1).map(g => g ?? ''),
        });
      }

      const trimmedMatch = applyTrimStrings(rawMatchedText, script.trim_strings ?? [], options.macros);
      const captures = match.slice(1).map(g => (g !== undefined ? applyTrimStrings(g, script.trim_strings ?? [], options.macros) : undefined));
      const namedGroups = match.groups
        ? Object.fromEntries(
            Object.entries(match.groups).map(([k, v]) => [
              k,
              v !== undefined ? applyTrimStrings(v, script.trim_strings ?? [], options.macros) : undefined,
            ]),
          )
        : undefined;

      output += input.slice(lastIndex, matchStart);
      output += expandReplacementTemplate(
        script.replace_string ?? '',
        trimmedMatch,
        captures,
        namedGroups,
        input,
        matchStart,
        options.macros,
      );
      lastIndex = matchEnd;

      if (!isGlobal) break;
      if (rawMatchedText.length === 0) {
        // Prevent infinite loop on zero-length matches
        if (regex.lastIndex >= input.length) break;
        regex.lastIndex += 1;
      }
    }

    if (iterations === 0) {
      return { output: input, matches };
    }
    output += input.slice(lastIndex);
    return { output, matches };
  } catch (err) {
    return {
      output: input,
      matches: [],
      warning: {
        scriptId: script.id,
        scriptName: script.name,
        reason: 'runtime_error',
        message: err instanceof Error ? err.message : 'Regex execution failed.',
      },
    };
  }
}

/**
 * Apply a list of regex scripts to text for a specific placement stage and message depth.
 * Never throws; any invalid/unsafe/slow script falls back to the text before that script.
 */
export function applyRegexScripts(
  text: string,
  scripts: readonly RegexScript[],
  options: RegexExecutionOptions,
): RegexExecutionResult {
  if (!text || scripts.length === 0) {
    return { text, changed: false, appliedScriptIds: [], warnings: [] };
  }

  const depth = options.depth ?? 0;
  const ruleTimeoutMs = options.ruleTimeoutMs ?? DEFAULT_REGEX_RULE_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_REGEX_TOTAL_TIMEOUT_MS;
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_REGEX_ITERATIONS;
  const totalStart = nowMs();

  let current = text;
  const appliedScriptIds: string[] = [];
  const warnings: RegexExecutionWarning[] = [];

  for (const script of scripts) {
    if (!script.enabled) continue;
    if (!script.placement.includes(options.placement)) continue;
    if (!matchesDepthBounds(script, depth)) continue;

    if ((nowMs() - totalStart) > totalTimeoutMs) {
      warnings.push({
        scriptId: script.id,
        scriptName: script.name,
        reason: 'timeout',
        message: `Total regex execution budget (${totalTimeoutMs}ms) exceeded; remaining scripts skipped.`,
      });
      break;
    }

    const result = executeSingleScript(current, script, {
      macros: options.macros,
      ruleTimeoutMs,
      maxIterations,
    });
    if (result.warning) {
      warnings.push(result.warning);
      continue;
    }
    if (result.output !== current) {
      current = result.output;
      appliedScriptIds.push(script.id);
    }
  }

  return {
    text: current,
    changed: current !== text,
    appliedScriptIds,
    warnings,
  };
}

/** Run a single draft regex script against sample text for the Live Tester UI. */
export function testRegexScript(
  draft: {
    name?: string;
    find_regex: string;
    regex_flags: string;
    replace_string: string;
    trim_strings?: string[];
    substitute_regex?: 0 | 1 | 2;
  },
  sampleText: string,
  macros?: RegexMacroContext,
): RegexTestResult {
  const start = nowMs();
  const validation = validateRegexPattern(draft.find_regex, draft.regex_flags);
  if (!validation.valid) {
    return {
      valid: false,
      error: validation.error,
      code: validation.code,
      output: sampleText,
      changed: false,
      matches: [],
      warnings: [],
      durationMs: Math.max(0, nowMs() - start),
    };
  }

  const exec = executeSingleScript(
    sampleText,
    {
      id: 'preview',
      name: draft.name || 'Preview',
      find_regex: draft.find_regex,
      regex_flags: validation.normalizedFlags ?? draft.regex_flags,
      replace_string: draft.replace_string,
      trim_strings: draft.trim_strings ?? [],
      substitute_regex: draft.substitute_regex ?? 0,
    },
    {
      macros,
      ruleTimeoutMs: DEFAULT_REGEX_RULE_TIMEOUT_MS,
      maxIterations: DEFAULT_MAX_REGEX_ITERATIONS,
      collectMatches: true,
    },
  );

  return {
    valid: true,
    output: exec.output,
    changed: exec.output !== sampleText,
    matches: exec.matches,
    warnings: exec.warning ? [exec.warning] : [],
    durationMs: Math.max(0, nowMs() - start),
  };
}

export interface ConvertedStRegexScript {
  name: string;
  find_regex: string;
  regex_flags: string;
  replace_string: string;
  trim_strings: string[];
  placement: RegexScriptPlacement[];
  enabled: boolean;
  min_depth: number | null;
  max_depth: number | null;
  substitute_regex: 0 | 1 | 2;
}

/**
 * Convert a SillyTavern Regex extension script object to LumiMuse's normalized fields.
 * Returns null if the object is malformed or missing required pattern fields.
 */
export function convertSillyTavernRegexScript(raw: unknown): ConvertedStRegexScript | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawFind = typeof obj.findRegex === 'string'
    ? obj.findRegex
    : (typeof obj.find_regex === 'string' ? obj.find_regex : '');
  if (!rawFind.trim()) return null;

  const parsedFind = typeof obj.regex_flags === 'string'
    ? { pattern: rawFind, flags: normalizeRegexFlags(obj.regex_flags) }
    : parseFindRegexInput(rawFind, 'g');

  const name = typeof obj.scriptName === 'string' && obj.scriptName.trim()
    ? obj.scriptName.trim()
    : (typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Imported Regex Script');

  const replaceString = typeof obj.replaceString === 'string'
    ? obj.replaceString
    : (typeof obj.replace_string === 'string' ? obj.replace_string : '');

  const rawTrim = Array.isArray(obj.trimStrings)
    ? obj.trimStrings
    : (Array.isArray(obj.trim_strings) ? obj.trim_strings : []);
  const trimStrings = rawTrim.filter((item): item is string => typeof item === 'string' && item.length > 0);

  // Determine placement stages:
  // If already in LumiMuse string placement format, preserve it.
  // Otherwise convert SillyTavern placement numbers + markdownOnly/promptOnly ephemerality flags.
  const placements = new Set<RegexScriptPlacement>();
  const rawPlacement = Array.isArray(obj.placement) ? obj.placement : [];
  const hasStringPlacements = rawPlacement.some(p => typeof p === 'string');

  if (hasStringPlacements) {
    for (const p of rawPlacement) {
      if (p === 'user_input' || p === 'ai_output' || p === 'prompt_only' || p === 'display_only') {
        placements.add(p);
      }
    }
  } else {
    const markdownOnly = obj.markdownOnly === true;
    const promptOnly = obj.promptOnly === true;
    if (markdownOnly) placements.add('display_only');
    if (promptOnly) placements.add('prompt_only');
    if (!markdownOnly && !promptOnly) {
      for (const p of rawPlacement) {
        if (p === 1) placements.add('user_input');
        if (p === 2) placements.add('ai_output');
      }
      if (placements.size === 0) {
        placements.add('ai_output');
      }
    }
  }

  const enabled = typeof obj.enabled === 'boolean'
    ? obj.enabled
    : obj.disabled !== true;

  const parseDepth = (value: unknown): number | null => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  let minDepth = parseDepth(obj.minDepth ?? obj.min_depth);
  let maxDepth = parseDepth(obj.maxDepth ?? obj.max_depth);
  if (minDepth !== null && maxDepth !== null && minDepth > maxDepth) {
    const tmp = minDepth;
    minDepth = maxDepth;
    maxDepth = tmp;
  }

  const rawSub = Number(obj.substituteRegex ?? obj.substitute_regex ?? 0);
  const substituteRegex: 0 | 1 | 2 = rawSub === 1 ? 1 : rawSub === 2 ? 2 : 0;

  return {
    name,
    find_regex: parsedFind.pattern,
    regex_flags: normalizeRegexFlags(parsedFind.flags),
    replace_string: replaceString,
    trim_strings: trimStrings,
    placement: [...placements],
    enabled,
    min_depth: minDepth,
    max_depth: maxDepth,
    substitute_regex: substituteRegex,
  };
}

/** Convert a LumiMuse RegexScript to a SillyTavern-compatible Regex extension object. */
export function toSillyTavernRegexScript(script: RegexScript): SillyTavernRegexScript {
  const markdownOnly = script.placement.includes('display_only');
  const promptOnly = script.placement.includes('prompt_only');
  const stPlacement: number[] = [];
  if (script.placement.includes('user_input')) stPlacement.push(1);
  if (script.placement.includes('ai_output')) stPlacement.push(2);
  if (stPlacement.length === 0) {
    // Ephemeral display/prompt rules in ST typically target AI output (2)
    stPlacement.push(2);
  }

  return {
    id: script.id,
    scriptName: script.name,
    findRegex: formatFindRegexForSillyTavern(script.find_regex, script.regex_flags),
    replaceString: script.replace_string,
    trimStrings: script.trim_strings,
    placement: stPlacement,
    disabled: !script.enabled,
    markdownOnly,
    promptOnly,
    runOnEdit: false,
    substituteRegex: script.substitute_regex,
    minDepth: script.min_depth,
    maxDepth: script.max_depth,
  };
}

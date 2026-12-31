/** SillyTavern 常用宏。按模板顺序求值，替换得到的数据不再当模板执行。 */
import { getLocalTimeParts, type TimeParts } from '@/lib/chat-time';

export const DEFAULT_USER_NAME = '用户';

/** 规范化用户显示名；留空或全空白时回退为「用户」。 */
export function resolveUserName(userName?: string | null): string {
  const trimmed = typeof userName === 'string' ? userName.trim() : '';
  return trimmed || DEFAULT_USER_NAME;
}

export interface StMacroState {
  variables: Map<string, string>;
  lastUserVariables: Set<string>;
}

export interface StMacroContext {
  user?: string;
  char?: string;
  persona?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  mesExamples?: string;
  mesExamplesRaw?: string;
  charInstruction?: string;
  lastUserMessage?: string;
  lastCharMessage?: string;
  lastMessage?: string;
  time?: string;
  date?: string;
  weekday?: string;
  /** IANA 时区（如 settings.client_timezone）；留空或非法时回退服务器本地时间。 */
  timeZone?: string;
  utcOffsetMinutes?: number;
  /** 指定基准时间（供测试或与消息时间锚定）；默认当前时刻。 */
  now?: Date | string;
  /** 用于 {{pick::...}} 的确定性种子（如 conversationId + 槽位标识）。 */
  pickSeed?: string;
  /** 供测试注入 {{random::...}} 的随机源，默认 Math.random。 */
  random?: () => number;
}

export interface StMacroResult {
  content: string;
  usesLastUserMessage: boolean;
}

export function createStMacroState(): StMacroState {
  return { variables: new Map(), lastUserVariables: new Set() };
}

interface MacroBlock {
  name: string;
  tail: string;
  endIndex: number;
}

const CONTENT_MACROS = new Set([
  'user', 'char', 'persona', 'description', 'personality', 'scenario', 'mesexamples',
  'mesexamplesraw', 'charinstruction', 'lastusermessage', 'lastcharmessage', 'lastmessage',
  'time', 'date', 'weekday',
  'trim', 'noop', 'newline',
]);

function readMacro(source: string, startIndex: number): MacroBlock | null {
  let depth = 1;
  for (let i = startIndex + 2; i < source.length;) {
    if (source.startsWith('{{', i)) {
      depth += 1;
      i += 2;
    } else if (source.startsWith('}}', i)) {
      depth -= 1;
      if (depth === 0) {
        const inner = source.slice(startIndex + 2, i);
        const head = inner.match(/^\s*(\/\/\/|\/\/|\/?[\w]+)([\s\S]*)$/);
        return { name: head?.[1].toLowerCase() ?? inner.trim(), tail: head?.[2] ?? '', endIndex: i + 2 };
      }
      i += 2;
    } else {
      i += 1;
    }
  }
  return null;
}

function variableArgs(block: MacroBlock): string[] | null {
  const tail = block.tail.trimStart();
  if (!tail.startsWith('::')) return null;
  const args = tail.slice(2);
  if (block.name === 'getvar') return args.trim() ? [args] : null;
  let depth = 0;
  for (let i = 0; i < args.length;) {
    if (args.startsWith('{{', i)) {
      depth += 1;
      i += 2;
    } else if (args.startsWith('}}', i)) {
      depth -= 1;
      i += 2;
    } else if (depth === 0 && args.startsWith('::', i)) {
      return args.slice(0, i).trim() ? [args.slice(0, i), args.slice(i + 2)] : null;
    } else {
      i += 1;
    }
  }
  return null;
}

/** 解析 {{random::a::b}} / {{pick::a::b}} 的候选项列表，跳过嵌套 {{...}} 内的 ::。 */
function choiceArgs(block: MacroBlock): string[] | null {
  const tail = block.tail.trimStart();
  if (!tail.startsWith('::')) return null;
  const args = tail.slice(2);
  if (args.length === 0) return null;
  const choices: string[] = [];
  let depth = 0;
  let segStart = 0;
  for (let i = 0; i < args.length;) {
    if (args.startsWith('{{', i)) {
      depth += 1;
      i += 2;
    } else if (args.startsWith('}}', i)) {
      depth -= 1;
      i += 2;
    } else if (depth === 0 && args.startsWith('::', i)) {
      choices.push(args.slice(segStart, i));
      i += 2;
      segStart = i;
    } else {
      i += 1;
    }
  }
  choices.push(args.slice(segStart));
  return choices.length > 0 ? choices : null;
}

/** FNV-1a 32-bit 哈希：用于 {{pick::...}} 在同会话、同槽位下保持稳定，避免前缀缓存抖动。 */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function supportsMacro(block: MacroBlock): boolean {
  if (block.name === '//' || block.name === 'comment') return true;
  if (['setvar', 'addvar', 'getvar'].includes(block.name)) return variableArgs(block) !== null;
  if (block.name === 'random' || block.name === 'pick') return choiceArgs(block) !== null;
  return CONTENT_MACROS.has(block.name) && block.tail.trim() === '';
}

function commentEnd(source: string, block: MacroBlock): number {
  if (block.name !== '//' || block.tail.trim()) return block.endIndex;
  let depth = 1;
  for (let cursor = block.endIndex; cursor < source.length;) {
    const start = source.indexOf('{{', cursor);
    if (start < 0) break;
    const next = readMacro(source, start);
    if (!next) break;
    if (next.name === '//' && !next.tail.trim()) depth += 1;
    if (next.name === '///' && !next.tail.trim()) {
      depth -= 1;
      if (depth === 0) return next.endIndex;
    }
    cursor = next.endIndex;
  }
  return block.endIndex;
}

/** 导入器使用纯扫描结果提示未知宏及不支持的写法；注释内容不参与检测。 */
export function findUnsupportedStMacros(content: string): string[] {
  const unsupported = new Set<string>();
  function scan(source: string): void {
    for (let cursor = 0; cursor < source.length;) {
      const start = source.indexOf('{{', cursor);
      if (start < 0) break;
      const block = readMacro(source, start);
      if (!block) {
        unsupported.add(source.slice(start + 2).match(/^\s*([^\s:{}]+)/)?.[1].toLowerCase() ?? '未闭合宏');
        cursor = start + 2;
        continue;
      }
      if (block.name === '//' || block.name === 'comment') {
        cursor = commentEnd(source, block);
        continue;
      }
      if (!supportsMacro(block)) unsupported.add(block.name || '无效宏');
      scan(block.tail);
      cursor = block.endIndex;
    }
  }
  scan(content);
  return [...unsupported];
}

function getVariable(state: StMacroState, name: string): string {
  const value = state.variables.get(name) ?? '';
  if (state.lastUserVariables.has(name)) return value;
  return value.trim() && !Number.isNaN(Number(value)) ? String(Number(value)) : value;
}

function addVariable(previous: string, value: string): string {
  try {
    const parsed: unknown = JSON.parse(previous);
    if (Array.isArray(parsed)) return JSON.stringify([...parsed, value]);
  } catch {
    // 非数组变量按数值相加或字符串拼接处理。
  }
  return !Number.isNaN(Number(previous)) && !Number.isNaN(Number(value))
    ? String(Number(previous) + Number(value))
    : previous + value;
}

type RenderMode = 'all' | 'collect' | 'expand';

interface RenderRuntime {
  values: Map<string, string | undefined>;
  timeZone?: string;
  utcOffsetMinutes?: number;
  now?: Date | string;
  pickSeed: string;
  pickCounter: { count: number };
  random: () => number;
  cachedTimeParts?: TimeParts;
}

function getRuntimeTimeParts(runtime: RenderRuntime): TimeParts {
  if (!runtime.cachedTimeParts) {
    runtime.cachedTimeParts = getLocalTimeParts(runtime.now, runtime.timeZone, runtime.utcOffsetMinutes);
  }
  return runtime.cachedTimeParts;
}

function renderTemplate(
  source: string,
  state: StMacroState,
  runtime: RenderRuntime,
  mode: RenderMode,
): StMacroResult {
  const output: string[] = [];
  const trimIndexes: number[] = [];
  const dataIndexes = new Set<number>();
  let usesLastUserMessage = false;
  let cursor = 0;
  while (cursor < source.length) {
    const start = source.indexOf('{{', cursor);
    if (start < 0) break;
    const block = readMacro(source, start);
    if (!block) {
      // 未闭合的 {{ 按原文保留并继续扫描，避免一处笔误让同条目后续的宏全部失效。
      output.push(source.slice(cursor, start + 2));
      cursor = start + 2;
      continue;
    }
    output.push(source.slice(cursor, start));
    const raw = source.slice(start, block.endIndex);
    cursor = block.endIndex;
    if (!supportsMacro(block)) {
      output.push(raw);
      continue;
    }
    if (block.name === '//' || block.name === 'comment') {
      cursor = commentEnd(source, block);
      continue;
    }
    const isSetter = block.name === 'setvar' || block.name === 'addvar';
    if (isSetter && mode !== 'expand') {
      const args = variableArgs(block)!;
      const name = renderTemplate(args[0], state, runtime, 'all').content.trim();
      if (!name) {
        output.push(raw);
        continue;
      }
      const value = renderTemplate(args[1], state, runtime, 'all');
      const append = block.name === 'addvar';
      state.variables.set(name, append ? addVariable(getVariable(state, name), value.content) : value.content);
      if (value.usesLastUserMessage || (append && state.lastUserVariables.has(name))) state.lastUserVariables.add(name);
      else state.lastUserVariables.delete(name);
      continue;
    }
    if (isSetter || mode === 'collect') {
      output.push(raw);
      continue;
    }
    if (block.name === 'getvar') {
      const name = renderTemplate(variableArgs(block)![0], state, runtime, mode).content.trim();
      dataIndexes.add(output.length);
      output.push(getVariable(state, name));
      usesLastUserMessage ||= state.lastUserVariables.has(name);
    } else if (block.name === 'random' || block.name === 'pick') {
      const choices = choiceArgs(block)!;
      let index: number;
      if (block.name === 'pick') {
        const slotIndex = runtime.pickCounter.count;
        runtime.pickCounter.count += 1;
        const hash = fnv1a32(`${runtime.pickSeed}\0${slotIndex}\0${choices.join('\0')}`);
        index = hash % choices.length;
      } else {
        const r = runtime.random();
        index = Math.min(choices.length - 1, Math.max(0, Math.floor(r * choices.length)));
      }
      const renderedChoice = renderTemplate(choices[index], state, runtime, mode);
      dataIndexes.add(output.length);
      output.push(renderedChoice.content);
      usesLastUserMessage ||= renderedChoice.usesLastUserMessage;
    } else if (block.name === 'trim') {
      trimIndexes.push(output.length);
      output.push('');
    } else if (block.name === 'newline') {
      output.push('\n');
    } else if (block.name === 'time' || block.name === 'date' || block.name === 'weekday') {
      const override = runtime.values.get(block.name);
      let resolved: string;
      if (override !== undefined) {
        resolved = override;
      } else {
        const parts = getRuntimeTimeParts(runtime);
        if (block.name === 'time') resolved = `${parts.hour}:${parts.minute}`;
        else if (block.name === 'date') resolved = `${parts.year}-${parts.month}-${parts.day}`;
        else resolved = parts.weekdayLong;
      }
      dataIndexes.add(output.length);
      output.push(resolved);
    } else if (block.name !== 'noop') {
      const value = runtime.values.get(block.name);
      dataIndexes.add(output.length);
      output.push(value ?? raw);
      usesLastUserMessage ||= block.name === 'lastusermessage' && value !== undefined;
    }
  }
  output.push(source.slice(cursor));
  // 先吃掉不输出文本的指令，再按 trim 清除相邻模板换行；不裁剪插入的数据正文。
  for (const trimIndex of trimIndexes) {
    for (const direction of [-1, 1]) {
      for (let i = trimIndex + direction; i >= 0 && i < output.length; i += direction) {
        if (dataIndexes.has(i) && output[i]) break;
        output[i] = output[i].replace(direction < 0 ? /(?:\r?\n)*$/ : /^(?:\r?\n)*/, '');
        if (output[i]) break;
      }
    }
  }
  return { content: output.join(''), usesLastUserMessage };
}

function buildRenderRuntime(context: StMacroContext): RenderRuntime {
  const values = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(context)) {
    if (typeof value === 'string') {
      values.set(key.toLowerCase(), value);
    }
  }
  return {
    values,
    timeZone: context.timeZone,
    utcOffsetMinutes: context.utcOffsetMinutes,
    now: context.now,
    pickSeed: context.pickSeed ?? '',
    pickCounter: { count: 0 },
    random: context.random ?? Math.random,
  };
}

export function renderStMacros(content: string, state: StMacroState, context: StMacroContext = {}): StMacroResult {
  return renderTemplate(content, state, buildRenderRuntime(context), 'all');
}

/** 兼容已有两阶段调用；完整渲染使用 renderStMacros，以保持同条目内的读写顺序。 */
export function collectSetAndAddVars(content: string, state: StMacroState): string {
  return renderTemplate(content, state, buildRenderRuntime({}), 'collect').content;
}

export function applyTrimMacro(content: string): string {
  return content.replace(/(?:\r?\n)*\{\{trim\}\}(?:\r?\n)*/gi, '');
}

export function expandGetVars(content: string, state: StMacroState, lastUserMessage: string): string {
  return renderTemplate(content, state, buildRenderRuntime({ lastUserMessage }), 'expand').content;
}

export function processStMacrosOnce(content: string, state: StMacroState, lastUserMessage: string): string {
  return renderStMacros(content, state, { lastUserMessage }).content;
}

export interface CharacterMacroFieldsInput {
  name: string;
  system_prompt?: string;
  basic_info?: string;
  personality?: string;
  scenario?: string;
  other_info?: string;
  example_dialogue?: string;
}

export interface CharacterMacroOptions {
  userName?: string | null;
  timeZone?: string;
  utcOffsetMinutes?: number;
  now?: Date | string;
  /** 会话或角色维度的稳定种子，用于 {{pick::...}} 跨轮一致。 */
  seedBase?: string;
  random?: () => number;
}

/**
 * 为角色字段构造单次非递归的统一宏上下文，供开场白、标准提示词和预设组装共用。
 * 先用基础上下文（user/char/时间等）单次展开各角色字段，再作为数据挂到宏上下文上，
 * 确保用户显示名或角色文本中的 {{...}} 不会被二次解析。
 */
export function buildCharacterMacroContext(
  character: CharacterMacroFieldsInput,
  options: CharacterMacroOptions = {},
): StMacroContext {
  const user = resolveUserName(options.userName);
  const char = character.name;
  const seedBase = options.seedBase ?? '';
  const base: StMacroContext = {
    user,
    char,
    timeZone: options.timeZone,
    utcOffsetMinutes: options.utcOffsetMinutes,
    now: options.now,
    random: options.random,
  };
  const expandField = (raw: string | undefined, slot: string): string => {
    if (!raw) return '';
    return renderStMacros(raw, createStMacroState(), { ...base, pickSeed: `${seedBase}:${slot}` }).content;
  };
  const charInstruction = expandField(character.system_prompt, 'charInstruction');
  const descriptionRaw = [character.system_prompt, character.basic_info].filter(text => text?.trim()).join('\n\n');
  const description = expandField(descriptionRaw, 'description');
  const personality = expandField(character.personality, 'personality');
  const scenario = expandField(character.scenario, 'scenario');
  const mesExamples = expandField(character.example_dialogue, 'mesExamples');
  return {
    ...base,
    charInstruction,
    description,
    personality,
    scenario,
    mesExamples,
    mesExamplesRaw: mesExamples,
  };
}

/** 使用统一宏管线渲染角色开场白，不修改原模板字符串。 */
export function renderCharacterGreeting(
  greeting: string,
  character: CharacterMacroFieldsInput,
  options: CharacterMacroOptions = {},
): string {
  if (!greeting) return '';
  const context = buildCharacterMacroContext(character, options);
  const seedBase = options.seedBase ?? '';
  return renderStMacros(greeting, createStMacroState(), {
    ...context,
    pickSeed: `${seedBase}:greeting`,
  }).content;
}

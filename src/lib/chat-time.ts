export interface ChatTimeContext {
  clientNowIso?: string;
  timeZone?: string;
  utcOffsetMinutes?: number;
}

/** 与实际格式化时间戳使用同一套时区规则。空串表示未设置，由调用方单独处理。 */
export function isValidClientTimezone(timeZone: string): boolean {
  if (!timeZone || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function resolveCurrentTimeContext(
  baseContext: ChatTimeContext | undefined,
  messageCreatedAt?: string,
): ChatTimeContext | undefined {
  if (!baseContext && !messageCreatedAt) return undefined;
  if (!messageCreatedAt) return baseContext;

  const date = new Date(messageCreatedAt);
  if (Number.isNaN(date.getTime())) return baseContext;

  return {
    ...baseContext,
    clientNowIso: date.toISOString(),
  };
}

export interface TimeParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  /** 缩写星期（Sun/Mon/…），用于每条消息的时间戳前缀 */
  weekdayShort: string;
  /** 全称星期（Sunday/Monday/…），用于系统提示中的当前时间说明 */
  weekdayLong: string;
}

/**
 * 解析指定时刻在目标时区（或 UTC 偏移 / 服务器本地时区）下的日历与时间分量。
 * 非法或空白时区安全回退到偏移或服务器本地时区，不抛错。
 */
export function getLocalTimeParts(
  now?: Date | string,
  timeZone?: string,
  utcOffsetMinutes?: number,
): TimeParts {
  const parsed = now instanceof Date ? now : now ? new Date(now) : new Date();
  const safeDate = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const trimmedZone = typeof timeZone === 'string' ? timeZone.trim() : '';
  if (trimmedZone && isValidClientTimezone(trimmedZone)) {
    try {
      const parts = formatPartsInTimeZone(safeDate, trimmedZone);
      const normalizedHour = String(Number(parts.hour) % 24).padStart(2, '0');
      return normalizedHour === parts.hour ? parts : { ...parts, hour: normalizedHour };
    } catch {
      // 回退到偏移或服务器本地时区
    }
  }
  if (typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes)) {
    return formatPartsWithOffset(safeDate, utcOffsetMinutes);
  }
  return formatLocalParts(safeDate);
}

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function weekdayNames(dayIndex: number): { weekdayShort: string; weekdayLong: string } {
  return { weekdayShort: WEEKDAY_SHORT[dayIndex], weekdayLong: WEEKDAY_LONG[dayIndex] };
}

function formatPartsInTimeZone(date: Date, timeZone: string): TimeParts {
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const values = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  ) as Record<string, string>;

  // 星期由已解析出的目标时区日历日期反推，而不是再建一个 en-US formatter：
  // y/m/d 已是该时区的本地日期，用 Date.UTC 重建后取 getUTCDay 即为该地星期。
  // 避免 en-US + hour12:false 在午夜输出 "24:00"（zh-CN 输出 "00:00"）的 ICU 差异。
  const dayIndex = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day))).getUTCDay();

  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    ...weekdayNames(dayIndex),
  };
}

function formatPartsWithOffset(date: Date, utcOffsetMinutes: number): TimeParts {
  const shifted = new Date(date.getTime() - utcOffsetMinutes * 60000);
  return {
    year: String(shifted.getUTCFullYear()),
    month: String(shifted.getUTCMonth() + 1).padStart(2, '0'),
    day: String(shifted.getUTCDate()).padStart(2, '0'),
    hour: String(shifted.getUTCHours()).padStart(2, '0'),
    minute: String(shifted.getUTCMinutes()).padStart(2, '0'),
    ...weekdayNames(shifted.getUTCDay()),
  };
}

function formatLocalParts(date: Date): TimeParts {
  return {
    year: String(date.getFullYear()),
    month: String(date.getMonth() + 1).padStart(2, '0'),
    day: String(date.getDate()).padStart(2, '0'),
    hour: String(date.getHours()).padStart(2, '0'),
    minute: String(date.getMinutes()).padStart(2, '0'),
    ...weekdayNames(date.getDay()),
  };
}

function getTimeParts(date: Date, context?: ChatTimeContext) {
  if (context?.timeZone) {
    return formatPartsInTimeZone(date, context.timeZone);
  }

  if (typeof context?.utcOffsetMinutes === 'number' && Number.isFinite(context.utcOffsetMinutes)) {
    return formatPartsWithOffset(date, context.utcOffsetMinutes);
  }

  return formatLocalParts(date);
}

export function formatChatTimestamp(iso: string, context?: ChatTimeContext): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts = getTimeParts(date, context);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.weekdayShort} ${parts.hour}:${parts.minute}`;
}

/**
 * 后台任务（记忆提取 / 画像更新）拼对话文本用的时间戳，格式 `2026/8/2 01:00`。
 *
 * 与聊天时间戳分开：EXTRACTION_PROMPT 明确告诉模型对话文本里的时间戳长这样，
 * 换格式等于改 prompt 契约，故保持月/日不补零的既有写法。
 *
 * timeZone 来自 settings.client_timezone（浏览器上报）。留空则回退服务器本地时区——
 * 后台任务没有客户端上下文，容器默认 UTC 会让凌晨的对话被记成前一天，
 * 而提取 prompt 要求日期前置写进 content，这个错误会随记忆持久化。
 */
export function formatExtractionTimestamp(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const render = (context?: ChatTimeContext) => {
    const parts = getTimeParts(date, context);
    return `${parts.year}/${Number(parts.month)}/${Number(parts.day)} ${parts.hour}:${parts.minute}`;
  };
  try {
    return render(timeZone ? { timeZone } : undefined);
  } catch {
    // 非法时区（DB 脏数据或手工编辑 settings）不得让后台提取任务抛错——那会让任务重试并丢记忆
    return render();
  }
}

/**
 * 某个 UTC 时刻在目标时区的偏移（毫秒，东为正）。
 * 做法是把该时刻在目标时区的墙上时间当作 UTC 再相减。
 */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const values = Object.fromEntries(
    new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
      .formatToParts(new Date(utcMs))
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, part.value]),
  ) as Record<string, string>;

  // 某些 locale/ICU 组合会把午夜渲染成 24 时；归一化避免整体多算一天
  const hour = Number(values.hour) % 24;
  const wallClock = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    hour,
    Number(values.minute),
    Number(values.second),
  );
  return wallClock - utcMs;
}

/** 该 year/month/day 是否是真实存在的日历日（拒绝 2 月 30 日这类输入）。与时区无关。 */
function isRealCalendarDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day;
}

/** 把目标时区的墙上时间转成真正的 UTC 时刻。 */
function zonedWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone: string,
): number {
  // 偏移必须用整秒时刻计算：zoneOffsetMs 的 formatToParts 精度只到秒，
  // 若把毫秒一起传进去，偏移会少算这部分，结果整体偏移相同的毫秒数。
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstOffset = zoneOffsetMs(guess, timeZone);
  const candidate = guess - firstOffset;
  // DST 跳变附近，用初次偏移修正后落到了另一侧，需要按修正后的时刻重算一次
  const secondOffset = zoneOffsetMs(candidate, timeZone);
  const resolved = secondOffset === firstOffset ? candidate : guess - secondOffset;
  return resolved + ms;
}

/** 从前一天的偏移开始，午夜重复时选第一次，午夜跳过时选跳时后的第一个时刻。 */
function zonedDayStart(utcMidnight: number, timeZone: string): number {
  const previousOffset = zoneOffsetMs(utcMidnight - 86400000, timeZone);
  const candidate = utcMidnight - previousOffset;
  const offset = zoneOffsetMs(candidate, timeZone);
  if (offset === previousOffset) return candidate;

  const corrected = utcMidnight - offset;
  // 如果修正后又回到了旧偏移，说明本地零点不存在。
  return zoneOffsetMs(corrected, timeZone) === offset ? corrected : Math.max(candidate, corrected);
}

/**
 * 把「某时区的某个日历日」转成 UTC 时间范围 [当日起点, 次日起点前 1ms]。
 *
 * 用于按日期搜索消息：消息的 created_at 存的是 UTC，而用户说的「3月30日」
 * 指的是他本地的那一天。服务器时区（容器默认 UTC）与用户时区不同时，
 * 直接用 new Date(y, m-1, d) 构造会让边界整体偏移，搜出来的结果头尾都不对。
 *
 * timeZone 留空或非法时回退服务器本地时区（即旧行为）。
 * 返回 null 表示该日期不存在。
 */
export function zonedDayRangeToUtc(
  year: number,
  month: number,
  day: number,
  timeZone?: string,
): [string, string] | null {
  if (!isRealCalendarDate(year, month, day)) return null;

  if (timeZone) {
    try {
      const start = zonedDayStart(Date.UTC(year, month - 1, day), timeZone);
      const end = zonedDayStart(Date.UTC(year, month - 1, day + 1), timeZone) - 1;
      return [new Date(start).toISOString(), new Date(end).toISOString()];
    } catch {
      // 非法时区回退服务器本地时区，不让搜索直接失败
    }
  }

  const start = new Date(year, month - 1, day, 0, 0, 0, 0);
  const end = new Date(new Date(year, month - 1, day + 1).getTime() - 1);
  return [start.toISOString(), end.toISOString()];
}

/**
 * 把「某时区某一分钟」转成 UTC 时间范围 [该分钟 00.000 秒, 该分钟 59.999 秒]。
 * 时区处理与 zonedDayRangeToUtc 相同；日期不存在或时分越界时返回 null。
 */
export function zonedMinuteRangeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone?: string,
): [string, string] | null {
  if (!isRealCalendarDate(year, month, day)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  if (timeZone) {
    try {
      const start = zonedWallClockToUtc(year, month, day, hour, minute, 0, 0, timeZone);
      const end = zonedWallClockToUtc(year, month, day, hour, minute, 59, 999, timeZone);
      return [new Date(start).toISOString(), new Date(end).toISOString()];
    } catch {
      // 非法时区回退服务器本地时区
    }
  }

  const start = new Date(year, month - 1, day, hour, minute, 0, 0);
  const end = new Date(year, month - 1, day, hour, minute, 59, 999);
  return [start.toISOString(), end.toISOString()];
}

/** 目标时区的当前年份，用于补全「3月30日」这种省略年份的输入。 */
export function currentYearInZone(timeZone?: string): number {
  const now = new Date();
  if (timeZone) {
    try {
      return Number(
        new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(now),
      );
    } catch {
      // 落到服务器本地年份
    }
  }
  return now.getFullYear();
}

export interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekdayShort: string;
  weekdayLong: string;
}

/**
 * 解析指定时刻在目标时区（留空或非法时回退服务器本地时区）的年月日与时分。
 * 供后台定时评估免打扰时段与本地日界线使用。
 */
export function getLocalDateTimeParts(date: Date, timeZone?: string): LocalDateTimeParts {
  const safeZone = timeZone && isValidClientTimezone(timeZone) ? timeZone : undefined;
  let parts: TimeParts;
  try {
    parts = getTimeParts(date, safeZone ? { timeZone: safeZone } : undefined);
  } catch {
    parts = formatLocalParts(date);
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekdayShort: parts.weekdayShort,
    weekdayLong: parts.weekdayLong,
  };
}

function parseHHMMToMinutes(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * 判断 date 在目标时区是否落入 [quietStart, quietEnd) 免打扰窗口。
 * 支持跨午夜窗口（如 23:00 -> 08:00）与同日窗口（如 13:00 -> 15:00）。
 * 起止任一为空、格式无效或起止相同则视为未启用免打扰（返回 false）。
 */
export function isWithinQuietHours(
  date: Date,
  quietStart: string | null | undefined,
  quietEnd: string | null | undefined,
  timeZone?: string,
): boolean {
  if (!quietStart || !quietEnd) return false;
  const startMin = parseHHMMToMinutes(quietStart);
  const endMin = parseHHMMToMinutes(quietEnd);
  if (startMin === null || endMin === null || startMin === endMin) return false;

  const local = getLocalDateTimeParts(date, timeZone);
  const currentMin = local.hour * 60 + local.minute;
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  // 跨午夜：例如 23:00 到 08:00
  return currentMin >= startMin || currentMin < endMin;
}

/** 获取指定时刻在目标时区对应「当日」的 UTC 起止 ISO 范围。 */
export function getLocalDayRangeToUtc(date: Date, timeZone?: string): [string, string] {
  const safeZone = timeZone && isValidClientTimezone(timeZone) ? timeZone : undefined;
  const local = getLocalDateTimeParts(date, safeZone);
  const range = zonedDayRangeToUtc(local.year, local.month, local.day, safeZone);
  if (range) return range;
  const fallbackStart = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
  const fallbackEnd = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
  return [fallbackStart.toISOString(), fallbackEnd.toISOString()];
}

/**
 * 稳定版当前时间说明：只声明时区与「以最后一条用户消息的时间戳为现在」的规则，
 * **不写入具体时刻**——具体时间由每条消息的 `[YYYY-MM-DD Day HH:MM]` 前缀承载。
 *
 * 逐字节稳定是前缀缓存的前提：写入具体时刻会让 system 每轮变化，而上游按顺序前缀匹配，
 * 整段 system 及其后的历史会一起作废（实测命中率 3%）。
 *
 * 依赖 `show_timestamps` 打开——关闭时消息没有时间戳前缀，模型将无从得知当前时间，
 * 调用方必须回退到 buildCurrentTimeInstruction。
 */
export function buildTimestampAnchoredTimeInstruction(context?: ChatTimeContext): string {
  const sourceLabel = context?.timeZone
    ? `用户时区是 ${context.timeZone}。`
    : typeof context?.utcOffsetMinutes === 'number' && Number.isFinite(context.utcOffsetMinutes)
      ? `用户 UTC 偏移是 ${context.utcOffsetMinutes} 分钟。`
      : '';

  return `${sourceLabel}对话中每条消息前缀的 [YYYY-MM-DD Day HH:MM] 是这条消息发生时的用户本地时间；其中最后一条用户消息的时间戳就是当前时间。如果用户询问现在几点、今天几号、星期几等现实时间问题，必须严格依据它回答，不要猜测，也不要引用其他日期。`;
}

export function buildCurrentTimeInstruction(context?: ChatTimeContext): string {
  const date = context?.clientNowIso ? new Date(context.clientNowIso) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const parts = getTimeParts(safeDate, context);
  const sourceLabel = context?.timeZone
    ? `（用户时区：${context.timeZone}）`
    : typeof context?.utcOffsetMinutes === 'number'
      ? `（用户 UTC 偏移：${context.utcOffsetMinutes} 分钟）`
      : '';

  return `当前用户本地时间是 ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}，${parts.weekdayLong}${sourceLabel}。如果用户询问现在几点、今天几号、星期几等现实时间问题，必须严格依据这个时间回答，不要猜测，也不要引用其他日期。`;
}

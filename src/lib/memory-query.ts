export interface RetrievalQueryMessage {
  role: string;
  content: string;
  metadata?: {
    isSummary?: boolean;
  };
}

export interface BuildRetrievalQueryOptions {
  /** Maximum number of recent prior turns to include alongside the current turn (default: 4). */
  maxRecentTurns?: number;
  /** Maximum character budget for the resulting query string (default: 1200). */
  maxChars?: number;
}

export interface WeightedQuerySegment {
  text: string;
  weight: number;
}

const DEFAULT_MAX_RECENT_TURNS = 4;
const DEFAULT_MAX_CHARS = 1200;
const CURRENT_USER_PREFIX = '[Current User] ';
const RECENT_TURN_WEIGHTS = [0.55, 0.40, 0.30, 0.20] as const;
const MIN_RECENT_TURN_WEIGHT = 0.15;
const MIN_TRUNCATED_TURN_CHARS = 24;

function normalizeTurnText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateToLimit(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function isEligibleContextMessage(message: RetrievalQueryMessage): boolean {
  if (!message || message.metadata?.isSummary) return false;
  if (message.role !== 'user' && message.role !== 'assistant') return false;
  return normalizeTurnText(message.content || '').length > 0;
}

/**
 * Deterministically builds a bounded multi-turn retrieval query from the current user turn
 * and up to `maxRecentTurns` (default 4) recent dialogue turns from `contextMessages`.
 *
 * - Runs purely locally with zero external API calls.
 * - Preserves clear newline turn boundaries so both embeddings and lexical retrieval can
 *   distinguish the current user turn from earlier context.
 * - When `userContent` is empty (regeneration / insert-after-user), uses the same multi-turn
 *   window over visible `contextMessages` (already bounded by history cutoff).
 * - When there are no earlier turns, returns the normalized current turn directly.
 */
export function buildRetrievalQuery(
  userContent: string,
  contextMessages: ReadonlyArray<RetrievalQueryMessage>,
  options?: BuildRetrievalQueryOptions,
): string {
  const maxRecentTurns = Math.max(
    0,
    Math.floor(options?.maxRecentTurns ?? DEFAULT_MAX_RECENT_TURNS),
  );
  const maxChars = Math.max(
    64,
    Math.floor(options?.maxChars ?? DEFAULT_MAX_CHARS),
  );

  const eligible = contextMessages
    .filter(isEligibleContextMessage)
    .map(message => ({
      role: message.role as 'user' | 'assistant',
      content: normalizeTurnText(message.content),
    }));

  const normalizedUserContent = normalizeTurnText(userContent || '');

  let currentTurn = normalizedUserContent;
  let priorPool = eligible;

  if (currentTurn) {
    // Normal chat inserts the current user message into DB before loading contextMessages,
    // so deduplicate the trailing identical user turn rather than counting it as prior context.
    const last = priorPool[priorPool.length - 1];
    if (last && last.role === 'user' && last.content === currentTurn) {
      priorPool = priorPool.slice(0, -1);
    }
  } else if (priorPool.length > 0) {
    // Regeneration / insert-after-user: promote the trailing user turn to currentTurn so the
    // query uses the exact same weighted multi-turn structure as a normal chat turn.
    const last = priorPool[priorPool.length - 1];
    if (last.role === 'user') {
      currentTurn = last.content;
      priorPool = priorPool.slice(0, -1);
    }
  }

  const recentPriorTurns = maxRecentTurns > 0
    ? priorPool.slice(-maxRecentTurns).reverse() // most recent first
    : [];

  // Single-turn conversation (no prior context): return clean current turn without boilerplate.
  if (currentTurn && recentPriorTurns.length === 0) {
    return truncateToLimit(currentTurn, maxChars);
  }

  const lines: string[] = [];
  let usedChars = 0;

  if (currentTurn) {
    // Reserve up to 60% of the budget for the current user turn when prior turns exist,
    // ensuring short replies leave ample room for recent context while long current turns
    // still dominate without starving recent context.
    const currentBudget = Math.max(
      MIN_TRUNCATED_TURN_CHARS,
      Math.floor(maxChars * 0.6) - CURRENT_USER_PREFIX.length,
    );
    const currentLine = `${CURRENT_USER_PREFIX}${truncateToLimit(currentTurn, currentBudget)}`;
    lines.push(currentLine);
    usedChars = currentLine.length;
  }

  for (const turn of recentPriorTurns) {
    const prefix = `${turn.role}: `;
    const separatorLength = lines.length > 0 ? 1 : 0; // '\n'
    const remaining = maxChars - usedChars - separatorLength - prefix.length;
    if (remaining < MIN_TRUNCATED_TURN_CHARS) break;

    const clipped = truncateToLimit(turn.content, remaining);
    if (!clipped) break;
    const line = `${prefix}${clipped}`;
    lines.push(line);
    usedChars += separatorLength + line.length;
  }

  return lines.join('\n');
}

/**
 * Parses a retrieval query into weighted text segments for local lexical scoring.
 *
 * - Structured multi-turn queries produced by `buildRetrievalQuery` assign weight `1.0` to
 *   the `[Current User]` turn and monotonically decaying weights (`0.55`, `0.40`, `0.30`, `0.20`)
 *   to earlier turns, stripping role prefixes so labels never pollute query tokens.
 * - Plain unstructured query strings degrade cleanly to a single segment with weight `1.0`.
 */
export function parseWeightedQuerySegments(queryText: string): WeightedQuerySegment[] {
  const trimmed = (queryText || '').trim();
  if (!trimmed) return [];

  const rawLines = trimmed.split('\n').map(line => line.trim()).filter(Boolean);
  const isStructured = rawLines.length > 1
    && (
      rawLines[0].startsWith(CURRENT_USER_PREFIX)
      || /^(?:user|assistant):\s+/i.test(rawLines[0])
    );

  if (!isStructured) {
    return [{ text: trimmed, weight: 1.0 }];
  }

  const segments: WeightedQuerySegment[] = [];
  let priorIndex = 0;

  for (const line of rawLines) {
    if (line.startsWith(CURRENT_USER_PREFIX)) {
      const text = line.slice(CURRENT_USER_PREFIX.length).trim();
      if (text) segments.push({ text, weight: 1.0 });
      continue;
    }

    const roleMatch = /^(?:user|assistant):\s+(.+)$/i.exec(line);
    if (roleMatch) {
      const text = roleMatch[1].trim();
      if (text) {
        const weight = priorIndex < RECENT_TURN_WEIGHTS.length
          ? RECENT_TURN_WEIGHTS[priorIndex]
          : MIN_RECENT_TURN_WEIGHT;
        segments.push({ text, weight });
        priorIndex += 1;
      }
      continue;
    }

    // Fallback for any unexpected non-prefixed line inside a structured query.
    const weight = priorIndex < RECENT_TURN_WEIGHTS.length
      ? RECENT_TURN_WEIGHTS[priorIndex]
      : MIN_RECENT_TURN_WEIGHT;
    segments.push({ text: line, weight });
    priorIndex += 1;
  }

  return segments.length > 0 ? segments : [{ text: trimmed, weight: 1.0 }];
}

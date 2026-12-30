/**
 * Safe collapsible display block parser.
 *
 * Allows display_only regex rules to produce collapsible panels (e.g. reasoning or status drawers)
 * WITHOUT enabling raw HTML (`htmlFlow` / `htmlText` remain strictly disabled in message-markdown.ts).
 *
 * Supported syntaxes:
 *   1. SillyTavern-style `<details>` / `<details open>` with optional `<summary>Title</summary>` and `</details>`
 *   2. Safe fenced syntax `:::details[Title]\n...\n:::` (or `:::details Title\n...\n:::`)
 *
 * Any attributes on `<details>` other than `open` are ignored, any HTML tags inside `<summary>` are
 * stripped to plain text, and the body is rendered through the normal safe Markdown pipeline.
 */

export type DisplayBlockSegment =
  | { type: 'markdown'; content: string }
  | { type: 'collapsible'; summary: string; content: string; defaultOpen: boolean };

const MAX_COLLAPSIBLE_BLOCKS = 32;

const DETAILS_OPEN_RE = /<details\b([^>]*)>/gi;
const DETAILS_CLOSE_RE = /<\/details\s*>/gi;
const SUMMARY_RE = /^\s*<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/i;
const FENCED_DETAILS_RE = /(?:^|\n):::details(?:\[([^\]]*)\]|[ \t]+([^\n]*))?[ \t]*\n([\s\S]*?)\n:::[ \t]*(?=\n|$)/g;

function sanitizeSummaryText(raw: string): string {
  // Strip any embedded HTML tags so summary is guaranteed plain text
  const stripped = raw.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  return stripped || 'Details';
}

function parseDetailsTags(text: string): DisplayBlockSegment[] {
  const segments: DisplayBlockSegment[] = [];
  let cursor = 0;
  let blockCount = 0;

  while (cursor < text.length && blockCount < MAX_COLLAPSIBLE_BLOCKS) {
    DETAILS_OPEN_RE.lastIndex = cursor;
    const openMatch = DETAILS_OPEN_RE.exec(text);
    if (!openMatch) break;

    const openStart = openMatch.index;
    const openEnd = openStart + openMatch[0].length;
    const attrs = openMatch[1] ?? '';
    const defaultOpen = /\bopen\b/i.test(attrs);

    // Find matching </details> accounting for nested <details>
    let depth = 1;
    let searchPos = openEnd;
    let closeStart = -1;
    let closeEnd = -1;

    while (depth > 0 && searchPos < text.length) {
      DETAILS_OPEN_RE.lastIndex = searchPos;
      DETAILS_CLOSE_RE.lastIndex = searchPos;
      const nextOpen = DETAILS_OPEN_RE.exec(text);
      const nextClose = DETAILS_CLOSE_RE.exec(text);
      if (!nextClose) break;
      if (nextOpen && nextOpen.index < nextClose.index) {
        depth += 1;
        searchPos = nextOpen.index + nextOpen[0].length;
      } else {
        depth -= 1;
        if (depth === 0) {
          closeStart = nextClose.index;
          closeEnd = closeStart + nextClose[0].length;
        } else {
          searchPos = nextClose.index + nextClose[0].length;
        }
      }
    }

    if (closeStart === -1) {
      // Unclosed <details> tag: leave as literal text
      break;
    }

    if (openStart > cursor) {
      const before = text.slice(cursor, openStart);
      if (before) segments.push({ type: 'markdown', content: before });
    }

    const inner = text.slice(openEnd, closeStart);
    const summaryMatch = SUMMARY_RE.exec(inner);
    const summary = summaryMatch ? sanitizeSummaryText(summaryMatch[1]) : 'Details';
    const body = (summaryMatch ? inner.slice(summaryMatch[0].length) : inner).trim();

    segments.push({
      type: 'collapsible',
      summary,
      content: body,
      defaultOpen,
    });

    blockCount += 1;
    cursor = closeEnd;
  }

  if (cursor < text.length) {
    segments.push({ type: 'markdown', content: text.slice(cursor) });
  }

  return segments.length > 0 ? segments : [{ type: 'markdown', content: text }];
}

function parseFencedDetails(text: string): DisplayBlockSegment[] {
  if (!text.includes(':::details')) {
    return [{ type: 'markdown', content: text }];
  }

  const segments: DisplayBlockSegment[] = [];
  let cursor = 0;
  let blockCount = 0;
  FENCED_DETAILS_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = FENCED_DETAILS_RE.exec(text)) !== null && blockCount < MAX_COLLAPSIBLE_BLOCKS) {
    const matchStart = match.index + (match[0].startsWith('\n') ? 1 : 0);
    const matchEnd = match.index + match[0].length;
    if (matchStart > cursor) {
      segments.push({ type: 'markdown', content: text.slice(cursor, matchStart) });
    }
    const rawTitle = match[1] ?? match[2] ?? '';
    segments.push({
      type: 'collapsible',
      summary: sanitizeSummaryText(rawTitle),
      content: (match[3] ?? '').trim(),
      defaultOpen: false,
    });
    blockCount += 1;
    cursor = matchEnd;
  }

  if (cursor < text.length) {
    segments.push({ type: 'markdown', content: text.slice(cursor) });
  }

  return segments.length > 0 ? segments : [{ type: 'markdown', content: text }];
}

/**
 * Parse text into safe markdown and collapsible block segments.
 * Fast-paths to a single markdown segment when neither `<details` nor `:::details` is present.
 */
export function parseDisplayBlocks(text: string): DisplayBlockSegment[] {
  if (!text) return [{ type: 'markdown', content: '' }];
  const hasDetailsTag = /<details\b/i.test(text);
  const hasFenced = text.includes(':::details');
  if (!hasDetailsTag && !hasFenced) {
    return [{ type: 'markdown', content: text }];
  }

  const firstPass = hasDetailsTag ? parseDetailsTags(text) : [{ type: 'markdown' as const, content: text }];
  if (!hasFenced) return firstPass;

  const result: DisplayBlockSegment[] = [];
  for (const segment of firstPass) {
    if (segment.type === 'markdown') {
      result.push(...parseFencedDetails(segment.content));
    } else {
      result.push(segment);
    }
  }
  return result;
}

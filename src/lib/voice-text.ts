import { stripInlinePrompt } from '@/lib/inline-image-prompt';

/**
 * Strip Markdown syntax, fenced code blocks, links, images, and HTML tags
 * so synthesized speech sounds natural rather than reading punctuation aloud.
 */
export function stripMarkdownForSpeech(input: string): string {
  if (!input) return '';

  let text = stripInlinePrompt(input);

  // Remove fenced code blocks (```...``` or ~~~...~~~)
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/~~~[\s\S]*?~~~/g, ' ');

  // Remove Markdown images ![alt](url)
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');

  // Convert Markdown links [label](url) to label
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');

  // Convert reference-style links [label][ref] to label and strip link definitions
  text = text.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, ' ');
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');

  // Remove raw URLs
  text = text.replace(/https?:\/\/\S+/gi, ' ');

  // Remove inline code backticks while keeping the inner text
  text = text.replace(/`+([^`]+)`+/g, '$1');

  // Remove HTML tags
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');

  // Remove Markdown table separator rows (| --- | --- |) and leading/trailing pipes
  text = text.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, ' ');
  text = text.replace(/\|/g, ' ');

  // Remove horizontal rules (---, ***, ___)
  text = text.replace(/^\s*(?:[-*_]\s*){3,}$/gm, ' ');

  // Strip heading markers (# ), blockquote markers (> ), and list bullets (-, *, +, 1.)
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/^\s*(?:>\s*)+/gm, '');
  text = text.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '');

  // Strip bold / italic / strikethrough markers while keeping inner text
  text = text.replace(/(\*\*|__)(.*?)\1/g, '$2');
  text = text.replace(/~~(.*?)~~/g, '$1');
  text = text.replace(/(?<!\w)(\*|_)(?!\s)(.*?)(?<!\s)\1(?!\w)/g, '$2');

  // Unescape common backslash-escaped markdown punctuation
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1');

  // Collapse excess whitespace and newlines into natural pauses
  text = text
    .replace(/\r\n?/g, '\n')
    .replace(/\n{2,}/g, '。 ')
    .replace(/\n/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  return text;
}

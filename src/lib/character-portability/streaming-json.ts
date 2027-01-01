import type { NextRequest } from 'next/server';

export type ParseJsonStreamResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too_large' | 'read_error' | 'invalid_json' };

const YIELD_INTERVAL_MS = 3;
const TEXT_CHUNK_SIZE = 64 * 1024;

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isPrimitiveDelimiter(code: number): boolean {
  return isWhitespaceCode(code) || code === 0x2c /* , */ || code === 0x5d /* ] */ || code === 0x7d /* } */;
}

function getContentLength(request: NextRequest): number | null {
  const raw = request.headers?.get('content-length');
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const contentLength = Number(raw);
  return Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : null;
}

function assignOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

class ChunkedCharStream {
  private readonly iterator: AsyncIterator<string>;
  private buf = '';
  private pos = 0;
  private eof = false;
  private strippedBom = false;
  private lastYieldAt = performance.now();

  constructor(source: AsyncIterable<string>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async maybeYield(): Promise<void> {
    if (performance.now() - this.lastYieldAt >= YIELD_INTERVAL_MS) {
      await yieldToEventLoop();
      this.lastYieldAt = performance.now();
    }
  }

  private async ensureLoaded(): Promise<boolean> {
    while (this.pos >= this.buf.length) {
      if (this.eof) return false;
      const next = await this.iterator.next();
      if (next.done) {
        this.eof = true;
        return false;
      }
      let chunk = next.value;
      if (!this.strippedBom && chunk.length > 0) {
        this.strippedBom = true;
        if (chunk.charCodeAt(0) === 0xfeff) {
          chunk = chunk.slice(1);
        }
      }
      if (chunk.length > 0) {
        this.buf = chunk;
        this.pos = 0;
        return true;
      }
    }
    return true;
  }

  async skipWhitespace(): Promise<void> {
    while (await this.ensureLoaded()) {
      const len = this.buf.length;
      while (this.pos < len && isWhitespaceCode(this.buf.charCodeAt(this.pos))) {
        this.pos++;
      }
      if (this.pos < len) return;
    }
  }

  async peekCode(): Promise<number> {
    if (!(await this.ensureLoaded())) return -1;
    return this.buf.charCodeAt(this.pos);
  }

  async consumeCode(expected: number): Promise<void> {
    const code = await this.peekCode();
    if (code !== expected) {
      throw new SyntaxError(`Expected '${String.fromCharCode(expected)}'`);
    }
    this.pos++;
  }

  /** 读取一个完整的 JSON 字符串字面量（含首尾双引号），跨 chunk 无拼接整文开销。 */
  async readRawString(): Promise<string> {
    const first = await this.peekCode();
    if (first !== 0x22 /* " */) {
      throw new SyntaxError('Expected JSON string');
    }

    const parts: string[] = [];
    let escaped = false;
    let started = false;

    while (await this.ensureLoaded()) {
      const start = this.pos;
      const len = this.buf.length;
      let i = start;
      if (!started) {
        i++; // skip opening quote
        started = true;
      }
      while (i < len) {
        const code = this.buf.charCodeAt(i);
        if (escaped) {
          escaped = false;
        } else if (code === 0x5c /* \ */) {
          escaped = true;
        } else if (code === 0x22 /* " */) {
          this.pos = i + 1;
          const tail = this.buf.slice(start, this.pos);
          return parts.length === 0 ? tail : parts.join('') + tail;
        }
        i++;
      }
      parts.push(this.buf.slice(start));
      this.pos = len;
    }

    throw new SyntaxError('Unterminated JSON string');
  }

  /** 读取一个完整的 JSON 值源码片段（对象/数组/字符串/数字/布尔/null）。 */
  async readRawValue(): Promise<string> {
    await this.skipWhitespace();
    const first = await this.peekCode();
    if (first === -1) {
      throw new SyntaxError('Unexpected end of JSON input');
    }
    if (first === 0x22 /* " */) {
      return this.readRawString();
    }

    if (first === 0x7b /* { */ || first === 0x5b /* [ */) {
      const parts: string[] = [];
      let depth = 0;
      let inString = false;
      let escaped = false;

      while (await this.ensureLoaded()) {
        const start = this.pos;
        const len = this.buf.length;
        let i = start;
        while (i < len) {
          const code = this.buf.charCodeAt(i);
          if (inString) {
            if (escaped) {
              escaped = false;
            } else if (code === 0x5c /* \ */) {
              escaped = true;
            } else if (code === 0x22 /* " */) {
              inString = false;
            }
          } else if (code === 0x22 /* " */) {
            inString = true;
          } else if (code === 0x7b /* { */ || code === 0x5b /* [ */) {
            depth++;
          } else if (code === 0x7d /* } */ || code === 0x5d /* ] */) {
            depth--;
            if (depth === 0) {
              this.pos = i + 1;
              const tail = this.buf.slice(start, this.pos);
              return parts.length === 0 ? tail : parts.join('') + tail;
            }
          }
          i++;
        }
        parts.push(this.buf.slice(start));
        this.pos = len;
        await this.maybeYield();
      }

      throw new SyntaxError('Unexpected end of JSON input');
    }

    // 原始值：number / true / false / null
    const parts: string[] = [];
    while (await this.ensureLoaded()) {
      const start = this.pos;
      const len = this.buf.length;
      let i = start;
      while (i < len && !isPrimitiveDelimiter(this.buf.charCodeAt(i))) {
        i++;
      }
      if (i < len) {
        this.pos = i;
        const tail = this.buf.slice(start, i);
        return parts.length === 0 ? tail : parts.join('') + tail;
      }
      parts.push(this.buf.slice(start));
      this.pos = len;
    }

    if (parts.length === 0) {
      throw new SyntaxError('Unexpected end of JSON input');
    }
    return parts.join('');
  }
}

async function parseObjectIncrementally(
  stream: ChunkedCharStream,
  streamTopLevelArrays: boolean,
  nestedStreamArrayKey?: string,
): Promise<Record<string, unknown>> {
  await stream.consumeCode(0x7b /* { */);
  const result: Record<string, unknown> = {};
  await stream.skipWhitespace();

  if ((await stream.peekCode()) === 0x7d /* } */) {
    await stream.consumeCode(0x7d);
    return result;
  }

  while (true) {
    await stream.skipWhitespace();
    const rawKey = await stream.readRawString();
    const key = JSON.parse(rawKey) as string;

    await stream.skipWhitespace();
    await stream.consumeCode(0x3a /* : */);
    await stream.skipWhitespace();

    const valueCode = await stream.peekCode();
    let value: unknown;
    if (valueCode === 0x5b /* [ */ && (streamTopLevelArrays || key === nestedStreamArrayKey)) {
      value = await parseArrayIncrementally(stream, streamTopLevelArrays && key === 'conversations');
    } else {
      const rawValue = await stream.readRawValue();
      value = JSON.parse(rawValue);
    }

    assignOwnProperty(result, key, value);
    await stream.maybeYield();

    await stream.skipWhitespace();
    const nextCode = await stream.peekCode();
    if (nextCode === 0x2c /* , */) {
      await stream.consumeCode(0x2c);
      continue;
    }
    if (nextCode === 0x7d /* } */) {
      await stream.consumeCode(0x7d);
      break;
    }
    throw new SyntaxError('Expected "," or "}" in JSON object');
  }

  return result;
}

async function parseArrayIncrementally(
  stream: ChunkedCharStream,
  streamConversationMessages: boolean,
): Promise<unknown[]> {
  await stream.consumeCode(0x5b /* [ */);
  const items: unknown[] = [];
  await stream.skipWhitespace();

  if ((await stream.peekCode()) === 0x5d /* ] */) {
    await stream.consumeCode(0x5d);
    return items;
  }

  while (true) {
    await stream.skipWhitespace();
    const itemCode = await stream.peekCode();
    if (streamConversationMessages && itemCode === 0x7b /* { */) {
      items.push(await parseObjectIncrementally(stream, false, 'messages'));
    } else {
      const rawItem = await stream.readRawValue();
      items.push(JSON.parse(rawItem));
    }

    await stream.maybeYield();

    await stream.skipWhitespace();
    const nextCode = await stream.peekCode();
    if (nextCode === 0x2c /* , */) {
      await stream.consumeCode(0x2c);
      continue;
    }
    if (nextCode === 0x5d /* ] */) {
      await stream.consumeCode(0x5d);
      break;
    }
    throw new SyntaxError('Expected "," or "]" in JSON array');
  }

  return items;
}

/**
 * 增量解析 JSON 文本分片流，避免对大备份执行单次同步 JSON.parse 阻塞事件循环。
 * 对顶层数组（如 memories、conversations、memory_embeddings）以及 conversations[*].messages
 * 逐条解析并按时间片让出事件循环；非对象合法 JSON（如 null / [] / 123）原样返回交由上层校验。
 */
export async function parseBackupJsonChunks(source: AsyncIterable<string>): Promise<unknown> {
  const stream = new ChunkedCharStream(source);
  await stream.skipWhitespace();
  const first = await stream.peekCode();
  if (first === -1) {
    throw new SyntaxError('Unexpected end of JSON input');
  }

  const value = first === 0x7b /* { */
    ? await parseObjectIncrementally(stream, true)
    : JSON.parse(await stream.readRawValue());

  await stream.skipWhitespace();
  if ((await stream.peekCode()) !== -1) {
    throw new SyntaxError('Unexpected non-whitespace character after JSON');
  }
  return value;
}

async function* iterateTextChunks(text: string): AsyncGenerator<string> {
  for (let offset = 0; offset < text.length; offset += TEXT_CHUNK_SIZE) {
    yield text.slice(offset, offset + TEXT_CHUNK_SIZE);
  }
}

/** 从字符串增量解析备份 JSON（主要用于测试或非流式回退路径）。 */
export async function parseBackupJsonText(text: string): Promise<unknown> {
  return parseBackupJsonChunks(iterateTextChunks(text));
}

class StreamLimitError extends Error {
  readonly reason: 'too_large' | 'read_error';
  constructor(reason: 'too_large' | 'read_error') {
    super(reason);
    this.reason = reason;
  }
}

/**
 * 流式读取并增量解析 HTTP JSON 请求体（带字节上限、Content-Length 截断检测、跨 chunk UTF-8 解码与去 BOM）。
 */
export async function parseJsonStreamWithLimit(
  request: NextRequest,
  maxBytes: number,
): Promise<ParseJsonStreamResult> {
  const contentLength = getContentLength(request);
  if (contentLength !== null && contentLength > maxBytes) {
    await request.body?.cancel().catch(() => {});
    return { ok: false, reason: 'too_large' };
  }

  if (request.body) {
    const reader = request.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let streamEnded = false;

    async function* decodeStream(): AsyncGenerator<string> {
      try {
        while (true) {
          let readResult: ReadableStreamReadResult<Uint8Array>;
          try {
            readResult = await reader.read();
          } catch {
            throw new StreamLimitError('read_error');
          }
          if (readResult.done) {
            streamEnded = true;
            break;
          }
          const value = readResult.value;
          if (!value || value.byteLength === 0) continue;

          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new StreamLimitError('too_large');
          }
          const decoded = decoder.decode(value, { stream: true });
          if (decoded.length > 0) yield decoded;
        }
        const tail = decoder.decode();
        if (tail.length > 0) yield tail;
      } finally {
        if (!streamEnded) {
          await reader.cancel().catch(() => {});
        }
        reader.releaseLock();
      }

      if (contentLength !== null && totalBytes < contentLength) {
        throw new StreamLimitError('too_large');
      }
    }

    try {
      const value = await parseBackupJsonChunks(decodeStream());
      if (contentLength !== null && totalBytes < contentLength) {
        return { ok: false, reason: 'too_large' };
      }
      return { ok: true, value };
    } catch (error) {
      if (error instanceof StreamLimitError) {
        return { ok: false, reason: error.reason };
      }
      // 流被代理提前截断时，解析器会先在 EOF 处抛 SyntaxError，此时流已结束且已读字节数严格小于 Content-Length，
      // 应按超限返回 413（与 readTextWithLimit 语义一致）。
      if (streamEnded && contentLength !== null && totalBytes < contentLength) {
        return { ok: false, reason: 'too_large' };
      }
      return { ok: false, reason: 'invalid_json' };
    }
  }

  if (typeof request.text === 'function') {
    let raw: string;
    try {
      raw = await request.text();
    } catch {
      return { ok: false, reason: 'read_error' };
    }
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    if (Buffer.byteLength(stripped, 'utf8') > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
    try {
      const value = await parseBackupJsonText(stripped);
      return { ok: true, value };
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
  }

  return { ok: false, reason: 'read_error' };
}

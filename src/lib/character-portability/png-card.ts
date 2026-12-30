import * as zlib from 'zlib';

/** PNG 8 字节标准文件签名 */
export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CARD_KEYWORDS = new Set(['ccv3', 'chara']);

export class PngCardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngCardError';
  }
}

export interface PngChunk {
  type: string;
  data: Buffer;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** 标准 IEEE 802.3 / PNG CRC-32 校验和。 */
export function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 检查字节缓冲是否以完整的 8 字节 PNG 魔术头开头。 */
export function isPngBuffer(buffer: Uint8Array): boolean {
  if (buffer.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buffer[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function isValidChunkType(typeBytes: Uint8Array): boolean {
  if (typeBytes.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const b = typeBytes[i];
    const isUpper = b >= 0x41 && b <= 0x5a;
    const isLower = b >= 0x61 && b <= 0x7a;
    if (!isUpper && !isLower) return false;
  }
  return true;
}

/**
 * 解析 PNG 二进制块列表，校验魔术头、块长度边界、块类型、CRC-32 与 IHDR/IEND 结构。
 */
export function parsePngChunks(buffer: Buffer): PngChunk[] {
  if (!isPngBuffer(buffer)) {
    throw new PngCardError('无效的 PNG 文件头');
  }

  const chunks: PngChunk[] = [];
  let offset = PNG_SIGNATURE.length;
  let sawIend = false;

  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) {
      throw new PngCardError('PNG 块结构不完整');
    }
    const length = buffer.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > buffer.length) {
      throw new PngCardError('PNG 块长度损坏或越界');
    }

    const typeBytes = buffer.subarray(offset + 4, offset + 8);
    if (!isValidChunkType(typeBytes)) {
      throw new PngCardError('PNG 块类型无效');
    }
    const type = typeBytes.toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const data = buffer.subarray(dataStart, dataEnd);
    const expectedCrc = buffer.readUInt32BE(dataEnd);
    const actualCrc = crc32(buffer.subarray(offset + 4, dataEnd));
    if (expectedCrc !== actualCrc) {
      throw new PngCardError(`PNG 块 ${type} 的 CRC-32 校验失败`);
    }

    chunks.push({ type, data });
    offset = dataEnd + 4;

    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (chunks.length === 0 || chunks[0].type !== 'IHDR') {
    throw new PngCardError('PNG 缺少合法的 IHDR 块');
  }
  if (!sawIend) {
    throw new PngCardError('PNG 缺少 IEND 结束块');
  }

  return chunks;
}

/** 构造单个带合法长度和 CRC-32 的 PNG 块。 */
export function encodePngChunk(type: string, data: Buffer): Buffer {
  if (type.length !== 4) {
    throw new PngCardError(`无效的 PNG 块类型: ${type}`);
  }
  const typeBuf = Buffer.from(type, 'ascii');
  if (!isValidChunkType(typeBuf)) {
    throw new PngCardError(`无效的 PNG 块类型: ${type}`);
  }
  const lengthBuf = Buffer.allocUnsafe(4);
  lengthBuf.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([lengthBuf, typeAndData, crcBuf]);
}

function parseTextChunk(chunk: PngChunk): { keyword: string; text: string } | null {
  if (chunk.type === 'tEXt') {
    const sep = chunk.data.indexOf(0x00);
    if (sep <= 0) return null;
    const keyword = chunk.data.subarray(0, sep).toString('latin1');
    const text = chunk.data.subarray(sep + 1).toString('latin1');
    return { keyword, text };
  }

  if (chunk.type === 'iTXt') {
    const sep1 = chunk.data.indexOf(0x00);
    if (sep1 <= 0 || sep1 + 3 > chunk.data.length) return null;
    const keyword = chunk.data.subarray(0, sep1).toString('latin1');
    const compressionFlag = chunk.data[sep1 + 1];
    const compressionMethod = chunk.data[sep1 + 2];
    const sep2 = chunk.data.indexOf(0x00, sep1 + 3);
    if (sep2 < 0) return null;
    const sep3 = chunk.data.indexOf(0x00, sep2 + 1);
    if (sep3 < 0) return null;

    const rawText = chunk.data.subarray(sep3 + 1);
    if (compressionFlag === 1) {
      if (compressionMethod !== 0) {
        throw new PngCardError('不支持的 iTXt 压缩算法');
      }
      try {
        const inflated = zlib.inflateSync(rawText);
        return { keyword, text: inflated.toString('utf8') };
      } catch {
        throw new PngCardError('解压 PNG iTXt 块失败');
      }
    }
    if (compressionFlag !== 0) {
      throw new PngCardError('无效的 iTXt 压缩标志');
    }
    return { keyword, text: rawText.toString('utf8') };
  }

  return null;
}

function readChunkKeyword(chunk: PngChunk): string | null {
  if (chunk.type !== 'tEXt' && chunk.type !== 'iTXt') return null;
  const sep = chunk.data.indexOf(0x00);
  if (sep <= 0) return null;
  return chunk.data.subarray(0, sep).toString('latin1').toLowerCase();
}

function decodeBase64CardJson(rawText: string, keyword: string): Record<string, unknown> {
  const cleaned = rawText.replace(/\s+/g, '');
  if (!cleaned) {
    throw new PngCardError(`PNG ${keyword} 块内容为空`);
  }
  // Base64 基本字符校验，避免 Buffer.from 静默丢弃非法字节后产生误导性错误
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    throw new PngCardError(`PNG ${keyword} 块不是合法的 Base64 编码`);
  }
  const decoded = Buffer.from(cleaned, 'base64').toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw new PngCardError(`PNG ${keyword} 块内不是合法的 JSON 数据`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PngCardError(`PNG ${keyword} 块内的角色卡数据必须是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * 从 SillyTavern PNG 角色卡中提取角色 JSON。
 * 同时支持 `tEXt` 与 `iTXt`（含 zlib 压缩），优先读取 `ccv3`，回退到 `chara`。
 */
export function extractPngCharacterCard(buffer: Buffer): Record<string, unknown> {
  const chunks = parsePngChunks(buffer);
  let ccv3Text: string | null = null;
  let charaText: string | null = null;

  for (const chunk of chunks) {
    if (chunk.type !== 'tEXt' && chunk.type !== 'iTXt') continue;
    const keywordLower = readChunkKeyword(chunk);
    if (!keywordLower || !CARD_KEYWORDS.has(keywordLower)) continue;
    const parsed = parseTextChunk(chunk);
    if (!parsed) continue;
    if (keywordLower === 'ccv3') {
      ccv3Text = parsed.text;
    } else if (keywordLower === 'chara') {
      charaText = parsed.text;
    }
  }

  if (ccv3Text !== null) {
    return decodeBase64CardJson(ccv3Text, 'ccv3');
  }
  if (charaText !== null) {
    return decodeBase64CardJson(charaText, 'chara');
  }

  throw new PngCardError('PNG 文件中未找到角色卡数据（chara 或 ccv3）');
}

function encodeTextChunk(keyword: string, text: string): Buffer {
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0x00]),
    Buffer.from(text, 'latin1'),
  ]);
  return encodePngChunk('tEXt', data);
}

/**
 * 将 SillyTavern V2 (`chara`) 与 V3 (`ccv3`) 角色卡 JSON 写入 PNG 的 `tEXt` 块。
 * 写入前会剥离原 PNG 中已有的 `chara` / `ccv3` 块，避免残留旧数据。
 */
export function embedPngCharacterCard(
  pngBuffer: Buffer,
  cards: { chara: Record<string, unknown>; ccv3: Record<string, unknown> },
): Buffer {
  const chunks = parsePngChunks(pngBuffer);
  const filtered = chunks.filter(chunk => {
    const keyword = readChunkKeyword(chunk);
    return !keyword || !CARD_KEYWORDS.has(keyword);
  });

  const iendIndex = filtered.findIndex(chunk => chunk.type === 'IEND');
  if (iendIndex < 0) {
    throw new PngCardError('PNG 缺少 IEND 结束块');
  }

  const charaBase64 = Buffer.from(JSON.stringify(cards.chara), 'utf8').toString('base64');
  const ccv3Base64 = Buffer.from(JSON.stringify(cards.ccv3), 'utf8').toString('base64');

  const outBuffers: Buffer[] = [PNG_SIGNATURE];
  for (let i = 0; i < iendIndex; i++) {
    outBuffers.push(encodePngChunk(filtered[i].type, filtered[i].data));
  }
  outBuffers.push(encodeTextChunk('chara', charaBase64));
  outBuffers.push(encodeTextChunk('ccv3', ccv3Base64));
  for (let i = iendIndex; i < filtered.length; i++) {
    outBuffers.push(encodePngChunk(filtered[i].type, filtered[i].data));
  }

  return Buffer.concat(outBuffers);
}

let cachedFallbackPng: Buffer | null = null;

/**
 * 生成内置的纯 TypeScript 极简回退 PNG（128×128 柔和暖灰底色带细边框），
 * 当角色没有头像或头像不是 PNG 时用作 SillyTavern PNG 角色卡载体。
 */
export function createFallbackCardPng(): Buffer {
  if (cachedFallbackPng) return cachedFallbackPng;

  const width = 128;
  const height = 128;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: Truecolour (RGB)
  ihdr[10] = 0; // compression method
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace method

  // 每行：1 字节过滤类型 (0) + width * 3 字节 RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    const isBorder = y < 4 || y >= height - 4;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      const border = isBorder || x < 4 || x >= width - 4;
      raw[px] = border ? 0xd9 : 0xf5;     // R
      raw[px + 1] = border ? 0xd1 : 0xf2; // G
      raw[px + 2] = border ? 0xc7 : 0xec; // B
    }
  }

  const idat = zlib.deflateSync(raw);
  cachedFallbackPng = Buffer.concat([
    PNG_SIGNATURE,
    encodePngChunk('IHDR', ihdr),
    encodePngChunk('IDAT', idat),
    encodePngChunk('IEND', Buffer.alloc(0)),
  ]);
  return cachedFallbackPng;
}

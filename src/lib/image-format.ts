/** 通过文件头识别图片格式，上传与生图各自保留原有的格式要求。 */
export function detectImageFormat(
  buffer: Uint8Array,
  purpose: 'upload' | 'generated',
): 'png' | 'jpeg' | 'gif' | 'webp' | null {
  if (buffer.length < 12) return null;

  // 上传校验完整的 8 字节 PNG 签名，生图沿用 4 字节前缀。
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    if (purpose === 'generated') return 'png';
    return buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
      ? 'png'
      : null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }

  // GIF: 47 49 46 38 ("GIF8")
  if (purpose === 'upload' && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return 'gif';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return 'webp';
  }

  return null;
}

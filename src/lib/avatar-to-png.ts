import { detectImageFormat } from '@/lib/image-format';

/** 头像最长边上限：JPEG 转 PNG 后体积可能膨胀几十 MB，压到 1536px 内可控制在 11MB proxy 缓冲与 10MB 再导入上限之内。 */
export const MAX_AVATAR_PNG_EDGE = 1536;

/**
 * 在浏览器端将非 PNG 头像（JPEG / WebP / GIF）转换为 PNG Blob。
 * 纯 Canvas API 实现，不引入任何第三方依赖。
 * 头像读取失败、解码失败或编码失败时明确抛出错误，绝不回退到默认占位图。
 */
export async function convertAvatarToPngBlob(avatarUrl: string): Promise<Blob> {
  const response = await fetch(avatarUrl);
  if (!response.ok) {
    throw new Error(`无法读取头像图片（HTTP ${response.status}）`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (detectImageFormat(bytes, 'upload') === 'png') {
    return new Blob([bytes], { type: 'image/png' });
  }

  const blob = new Blob([bytes], { type: response.headers.get('content-type') || 'application/octet-stream' });
  const imageBitmap = typeof globalThis.createImageBitmap === 'function'
    ? await globalThis.createImageBitmap(blob).catch(() => null)
    : null;

  try {
    const canvas = document.createElement('canvas');
    let drawWidth = 0;
    let drawHeight = 0;
    let drawable: CanvasImageSource | null = imageBitmap;

    if (imageBitmap) {
      drawWidth = imageBitmap.width;
      drawHeight = imageBitmap.height;
    } else if (typeof Image !== 'undefined' && typeof URL.createObjectURL === 'function') {
      // 某些浏览器不支持 createImageBitmap 解码特定格式时，回退 <img> 解码
      drawable = await loadHtmlImage(blob);
      drawWidth = (drawable as HTMLImageElement).naturalWidth;
      drawHeight = (drawable as HTMLImageElement).naturalHeight;
    }

    if (!drawable || drawWidth <= 0 || drawHeight <= 0) {
      throw new Error('无法解码角色头像图片');
    }

    // 长边超过 1536 像素时等比缩小（小图不放大）
    const longestEdge = Math.max(drawWidth, drawHeight);
    const scale = longestEdge > MAX_AVATAR_PNG_EDGE ? MAX_AVATAR_PNG_EDGE / longestEdge : 1;
    const targetWidth = Math.max(1, Math.round(drawWidth * scale));
    const targetHeight = Math.max(1, Math.round(drawHeight * scale));

    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('浏览器不支持 Canvas 图像转换');
    }
    ctx.drawImage(drawable, 0, 0, targetWidth, targetHeight);

    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(result => resolve(result), 'image/png');
    });
    if (!pngBlob) {
      throw new Error('头像转换为 PNG 失败');
    }
    return pngBlob;
  } finally {
    imageBitmap?.close();
  }
}

function loadHtmlImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('头像图片解码失败'));
    };
    img.src = url;
  });
}

/** 将 Blob 读取为不带 `data:...;base64,` 前缀的纯 base64 字符串。 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

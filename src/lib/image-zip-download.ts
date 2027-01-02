import { peekImageBlob } from '@/lib/image-blob-cache';

const DOWNLOAD_CONCURRENCY = 5;

export async function fetchImagesWithConcurrency(
  images: ReadonlyArray<{ url: string }>,
  concurrency = DOWNLOAD_CONCURRENCY,
): Promise<Array<{ blob: Blob; url: string }>> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results: Array<{ blob: Blob; url: string }> = [];

  for (let i = 0; i < images.length; i += limit) {
    const batch = images.slice(i, i + limit);
    const blobs = await Promise.all(
      batch.map(async img => {
        const cached = peekImageBlob(img.url);
        if (cached) return { blob: cached, url: img.url };
        const res = await fetch(img.url);
        if (!res.ok) throw new Error(`Failed to load ${img.url}`);
        return { blob: await res.blob(), url: img.url };
      }),
    );
    results.push(...blobs);
  }

  return results;
}

export async function downloadImagesAsZip(
  images: ReadonlyArray<{ url: string }>,
  filenamePrefix: string,
  concurrency = DOWNLOAD_CONCURRENCY,
): Promise<number> {
  // 动态加载 jszip，避免图库弹窗与图库页首开就拖入压缩库
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const blobs = await fetchImagesWithConcurrency(images, concurrency);
  for (const { blob, url } of blobs) {
    const ext = url.split('.').pop()?.split('?')[0] ?? 'png';
    const name = url.split('/').pop()?.split('?')[0] ?? `image.${ext}`;
    zip.file(name, blob);
  }
  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const timeStr = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;

  const a = document.createElement('a');
  const downloadUrl = URL.createObjectURL(zipBlob);
  try {
    a.href = downloadUrl;
    a.download = `${filenamePrefix}-${dateStr}-${timeStr}.zip`;
    document.body.appendChild(a);
    a.click();
  } finally {
    if (a.parentNode) {
      a.parentNode.removeChild(a);
    }
    URL.revokeObjectURL(downloadUrl);
  }

  return blobs.length;
}

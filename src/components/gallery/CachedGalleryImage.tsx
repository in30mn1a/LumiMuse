'use client';

import { useEffect, useState } from 'react';
import { peekImageBlobUrl, warmImageBlob } from '@/lib/image-blob-cache';

interface CachedGalleryImageProps {
  url: string;
  className?: string;
  loading?: 'eager' | 'lazy';
  alt?: string;
  placeholderClassName?: string;
  loadingLabel?: string;
}

export default function CachedGalleryImage(props: CachedGalleryImageProps) {
  return <CachedGalleryImageInner key={props.url} {...props} />;
}

function CachedGalleryImageInner({
  url,
  className,
  loading,
  alt = '',
  placeholderClassName,
  loadingLabel,
}: CachedGalleryImageProps) {
  const [src, setSrc] = useState(() => peekImageBlobUrl(url) || '');

  useEffect(() => {
    let cancelled = false;
    void warmImageBlob(url).then((objectUrl) => {
      if (cancelled) return;
      setSrc(objectUrl || url);
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (!src) {
    return (
      <div
        className={placeholderClassName ?? className}
        role={loadingLabel ? 'status' : undefined}
        aria-hidden={loadingLabel ? undefined : true}
      >
        {loadingLabel}
      </div>
    );
  }

  return (
    // 展示来自 /api/files/... 的生成图，路径动态、非静态资源，next/image 无法优化
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={alt}
      className={className}
      loading={loading}
      decoding="async"
      onError={() => {
        if (src !== url) setSrc(url);
      }}
    />
  );
}

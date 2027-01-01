'use client';

import { useEffect, useState } from 'react';
import { peekImageBlobUrl, warmImageBlob } from '@/lib/image-blob-cache';
import { DEFAULT_THUMBNAIL_WIDTH, toThumbnailUrl, type ThumbnailWidth } from '@/lib/thumbnail-url';

interface CachedGalleryImageProps {
  url: string;
  thumbnail?: boolean;
  thumbnailWidth?: ThumbnailWidth;
  className?: string;
  loading?: 'eager' | 'lazy';
  alt?: string;
  placeholderClassName?: string;
  loadingLabel?: string;
}

export default function CachedGalleryImage(props: CachedGalleryImageProps) {
  const displayUrl = props.thumbnail
    ? toThumbnailUrl(props.url, props.thumbnailWidth ?? DEFAULT_THUMBNAIL_WIDTH)
    : props.url;
  return <CachedGalleryImageInner key={displayUrl} {...props} displayUrl={displayUrl} />;
}

function CachedGalleryImageInner({
  url,
  displayUrl,
  className,
  loading,
  alt = '',
  placeholderClassName,
  loadingLabel,
}: CachedGalleryImageProps & { displayUrl: string }) {
  const [src, setSrc] = useState(() => peekImageBlobUrl(displayUrl) || '');

  useEffect(() => {
    let cancelled = false;
    void warmImageBlob(displayUrl).then((objectUrl) => {
      if (cancelled) return;
      setSrc(objectUrl || displayUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [displayUrl]);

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

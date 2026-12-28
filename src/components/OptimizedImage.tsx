import React, { useEffect, useState } from 'react';
import { Package } from 'lucide-react';

export interface OptimizedImageProps {
  src: string;
  fallbackSrc?: string;
  webpSrcSet?: string;
  sizes?: string;
  alt: string;
  width: number;
  height: number;
  className?: string;
  wrapperClassName?: string;
  loading?: 'eager' | 'lazy';
  fetchPriority?: 'high' | 'low' | 'auto';
  referrerPolicy?: React.HTMLAttributeReferrerPolicy;
  fallbackIcon?: React.ReactNode;
}

/**
 * Componente de imagem resiliente e otimizado para desktop e mobile:
 * - Usa <picture> com <source type="image/webp" srcSet sizes> para entregar versões leves no mobile
 * - Mantém dimensões explícitas (width/height) evitando layout shift (CLS)
 * - Recuperação automática em cascata (WebP -> JPEG fallback -> ícone) sem nunca exibir ícone quebrado
 * - Revela imediatamente imagens já em cache (img.complete) sem ficar travado em opacity-0
 */
export const OptimizedImage: React.FC<OptimizedImageProps> = ({
  src,
  fallbackSrc,
  webpSrcSet,
  sizes,
  alt,
  width,
  height,
  className = 'h-full w-full object-cover',
  wrapperClassName = 'relative block h-full w-full overflow-hidden bg-[#EDE6D4] dark:bg-[#22281A]',
  loading = 'lazy',
  fetchPriority = 'auto',
  referrerPolicy = 'no-referrer',
  fallbackIcon,
}) => {
  const [stage, setStage] = useState<'primary' | 'fallback' | 'failed'>('primary');

  useEffect(() => {
    setStage('primary');
  }, [src, fallbackSrc, webpSrcSet]);

  const handleError = () => {
    if (stage === 'primary' && fallbackSrc && fallbackSrc !== src) {
      setStage('fallback');
      return;
    }
    setStage('failed');
  };

  if (stage === 'failed') {
    return (
      <div
        role="img"
        aria-label={alt}
        className={`flex items-center justify-center text-[#687745] ${wrapperClassName}`}
      >
        {fallbackIcon || <Package className="h-8 w-8 opacity-75" />}
      </div>
    );
  }

  const activeSrc = stage === 'fallback' && fallbackSrc ? fallbackSrc : src;
  const useWebpSource = stage === 'primary' && Boolean(webpSrcSet);

  return (
    <picture className={wrapperClassName}>
      {useWebpSource && (
        <source type="image/webp" srcSet={webpSrcSet} sizes={sizes} />
      )}
      <img
        src={activeSrc}
        alt={alt}
        width={width}
        height={height}
        loading={loading}
        decoding="async"
        fetchPriority={fetchPriority}
        referrerPolicy={referrerPolicy}
        onError={handleError}
        className={className}
      />
    </picture>
  );
};

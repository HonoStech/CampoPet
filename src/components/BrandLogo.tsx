import React from 'react';
import { PawPrint } from 'lucide-react';
import { LOGO_IMAGE_ASSET } from '../lib/imageAssets.ts';
import { OptimizedImage } from './OptimizedImage.tsx';

interface BrandLogoProps {
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<BrandLogoProps['size']>, string> = {
  sm: 'h-11 w-11 rounded-lg',
  md: 'h-14 w-14 rounded-xl',
  lg: 'h-20 w-20 rounded-xl',
};

const SIZE_PX: Record<NonNullable<BrandLogoProps['size']>, number> = {
  sm: 44,
  md: 56,
  lg: 80,
};

export const BrandLogo: React.FC<BrandLogoProps> = ({
  size = 'md',
  className = '',
}) => {
  const px = SIZE_PX[size];
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden border border-[#DFD6BE] bg-white dark:border-[#323A27] ${SIZE_CLASSES[size]} ${className}`}
    >
      <OptimizedImage
        src={LOGO_IMAGE_ASSET.src}
        fallbackSrc={LOGO_IMAGE_ASSET.fallbackSrc}
        webpSrcSet={LOGO_IMAGE_ASSET.webpSrcSet}
        sizes={LOGO_IMAGE_ASSET.sizes}
        alt="CampoPet"
        width={px}
        height={px}
        loading="eager"
        fetchPriority="high"
        wrapperClassName="block h-full w-full bg-white"
        className="h-full w-full scale-[1.72] object-contain select-none"
        fallbackIcon={<PawPrint className="h-5 w-5 text-[#3D4C20]" />}
      />
    </span>
  );
};

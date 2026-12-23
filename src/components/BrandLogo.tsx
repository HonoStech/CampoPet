import React from 'react';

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
      <picture className="h-full w-full">
        <source srcSet="/assets/aistudio/campopet_logo.webp" type="image/webp" />
        <img
          src="/assets/aistudio/campopet_fe533801.jpg"
          alt="CampoPet"
          width={px}
          height={px}
          decoding="async"
          fetchPriority="high"
          referrerPolicy="no-referrer"
          className="h-full w-full scale-[1.72] object-contain select-none"
        />
      </picture>
    </span>
  );
};

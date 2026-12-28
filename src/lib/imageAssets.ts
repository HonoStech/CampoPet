/**
 * Catálogo centralizado de imagens estáticas do CampoPet (/public/images/).
 *
 * Usar URLs canônicas sem hash (`/images/...`) evita que produtos salvos no Firestore
 * em modo dev (`/src/assets/images/...`) ou em builds anteriores (`/assets/prod_*-OLDHASH.webp`)
 * quebrem com 404 / HTML após novos deploys, tanto no desktop quanto no mobile.
 */

export type ProductImageKey = 'racao' | 'vet' | 'acessorio' | 'pesca' | 'jardinagem';

export interface ResponsiveImageAsset {
  key: string;
  src: string;
  fallbackSrc: string;
  webpSrcSet?: string;
  sizes: string;
  width: number;
  height: number;
}

export const LOGO_IMAGE_ASSET: ResponsiveImageAsset = {
  key: 'logo',
  src: '/images/campopet_logo.webp',
  fallbackSrc: '/images/campopet_logo.jpg',
  webpSrcSet: '/images/campopet_logo_128.webp 128w, /images/campopet_logo.webp 256w',
  sizes: '(max-width: 640px) 64px, 96px',
  width: 256,
  height: 256,
};

export const HERO_IMAGE_ASSET: ResponsiveImageAsset = {
  key: 'hero',
  src: '/images/hero_campo_pet.webp',
  fallbackSrc: '/images/hero_campo_pet.jpg',
  webpSrcSet: '/images/hero_campo_pet_480.webp 480w, /images/hero_campo_pet.webp 800w',
  sizes: '(max-width: 1023px) 100vw, 58vw',
  width: 800,
  height: 447,
};

export const PRODUCT_IMAGE_ASSETS: Record<ProductImageKey, ResponsiveImageAsset> = {
  racao: {
    key: 'racao',
    src: '/images/prod_racao_caes.webp',
    fallbackSrc: '/images/prod_racao_caes.jpg',
    webpSrcSet: '/images/prod_racao_caes_320.webp 320w, /images/prod_racao_caes.webp 600w',
    sizes: '(max-width: 639px) 92vw, (max-width: 1023px) 46vw, 31vw',
    width: 600,
    height: 448,
  },
  vet: {
    key: 'vet',
    src: '/images/prod_suplemento_vet.webp',
    fallbackSrc: '/images/prod_suplemento_vet.jpg',
    webpSrcSet: '/images/prod_suplemento_vet_320.webp 320w, /images/prod_suplemento_vet.webp 600w',
    sizes: '(max-width: 639px) 92vw, (max-width: 1023px) 46vw, 31vw',
    width: 600,
    height: 448,
  },
  acessorio: {
    key: 'acessorio',
    src: '/images/prod_acessorios_pet.webp',
    fallbackSrc: '/images/prod_acessorios_pet.jpg',
    webpSrcSet: '/images/prod_acessorios_pet_320.webp 320w, /images/prod_acessorios_pet.webp 600w',
    sizes: '(max-width: 639px) 92vw, (max-width: 1023px) 46vw, 31vw',
    width: 600,
    height: 448,
  },
  pesca: {
    key: 'pesca',
    src: '/images/prod_pesca_equip.webp',
    fallbackSrc: '/images/prod_pesca_equip.jpg',
    webpSrcSet: '/images/prod_pesca_equip_320.webp 320w, /images/prod_pesca_equip.webp 600w',
    sizes: '(max-width: 639px) 92vw, (max-width: 1023px) 46vw, 31vw',
    width: 600,
    height: 448,
  },
  jardinagem: {
    key: 'jardinagem',
    src: '/images/prod_jardinagem_agro.webp',
    fallbackSrc: '/images/prod_jardinagem_agro.jpg',
    webpSrcSet: '/images/prod_jardinagem_agro_320.webp 320w, /images/prod_jardinagem_agro.webp 600w',
    sizes: '(max-width: 639px) 92vw, (max-width: 1023px) 46vw, 31vw',
    width: 600,
    height: 448,
  },
};

export const CANONICAL_PRODUCT_IMAGES: Record<ProductImageKey, string> = {
  racao: PRODUCT_IMAGE_ASSETS.racao.src,
  vet: PRODUCT_IMAGE_ASSETS.vet.src,
  acessorio: PRODUCT_IMAGE_ASSETS.acessorio.src,
  pesca: PRODUCT_IMAGE_ASSETS.pesca.src,
  jardinagem: PRODUCT_IMAGE_ASSETS.jardinagem.src,
};

export const PRODUCT_IMAGE_PRESETS: Array<{ label: string; key: ProductImageKey; url: string }> = [
  { label: 'Ração / Saco', key: 'racao', url: CANONICAL_PRODUCT_IMAGES.racao },
  { label: 'Medicamento / Suplemento', key: 'vet', url: CANONICAL_PRODUCT_IMAGES.vet },
  { label: 'Acessórios Pet', key: 'acessorio', url: CANONICAL_PRODUCT_IMAGES.acessorio },
  { label: 'Pesca', key: 'pesca', url: CANONICAL_PRODUCT_IMAGES.pesca },
  { label: 'Jardinagem / Agro', key: 'jardinagem', url: CANONICAL_PRODUCT_IMAGES.jardinagem },
];

export interface ProductImageHint {
  categoryId?: string;
  categoryName?: string;
  name?: string;
}

const LEGACY_TOKEN_MATCHERS: Array<{ pattern: RegExp; key: ProductImageKey }> = [
  { pattern: /prod_racao_caes/i, key: 'racao' },
  { pattern: /prod_suplemento_vet/i, key: 'vet' },
  { pattern: /prod_acessorios_pet/i, key: 'acessorio' },
  { pattern: /prod_pesca_equip/i, key: 'pesca' },
  { pattern: /prod_jardinagem_agro/i, key: 'jardinagem' },
];

export function inferProductImageKey(hints?: ProductImageHint): ProductImageKey {
  const haystack = `${hints?.categoryId || ''} ${hints?.categoryName || ''} ${hints?.name || ''}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (/(medicamento|vacina|suplemento|antipulga|sedativo|vermifugo|farmacia|vet)/.test(haystack)) {
    return 'vet';
  }
  if (/(pesca|molinete|vara|isca|anzol|carretilha)/.test(haystack)) {
    return 'pesca';
  }
  if (/(jardin|horta|semente|adubo|substrato|herbicida|muda|vaso|agro)/.test(haystack)) {
    return 'jardinagem';
  }
  if (/(acessorio|coleira|guia|brinquedo|cama|comedouro|caixa)/.test(haystack)) {
    return 'acessorio';
  }
  return 'racao';
}

export function matchKnownProductImageKey(rawUrl: string | undefined | null): ProductImageKey | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  for (const matcher of LEGACY_TOKEN_MATCHERS) {
    if (matcher.pattern.test(trimmed)) {
      return matcher.key;
    }
  }
  return null;
}

function isSafeExternalOrDataImageUrl(url: string): boolean {
  if (/^data:image\/(png|jpeg|jpg|webp|gif|avif|svg\+xml);base64,/i.test(url)) {
    return true;
  }
  if (/^https?:\/\/[^\s"'<>]+$/i.test(url)) {
    return true;
  }
  return false;
}

/**
 * Converte URLs legadas de dev (`/src/assets/images/...`) ou builds antigos com hash
 * (`/assets/prod_...-<hash>.webp|jpg`) em URLs permanentes `/images/...` antes de gravar ou enviar.
 */
export function canonicalizeProductImageUrl(
  rawUrl: string | undefined | null,
  hints?: ProductImageHint,
): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return hints ? CANONICAL_PRODUCT_IMAGES[inferProductImageKey(hints)] : '';
  }

  const matchedKey = matchKnownProductImageKey(trimmed);
  if (matchedKey) {
    return CANONICAL_PRODUCT_IMAGES[matchedKey];
  }

  if (isSafeExternalOrDataImageUrl(trimmed)) {
    return trimmed;
  }

  if (trimmed.startsWith('/images/')) {
    return trimmed;
  }

  // Qualquer caminho local quebrado (ex.: `/src/assets/...` ou `/assets/...-OLDHASH.webp`)
  // cai no preset mais adequado à categoria em vez de quebrar no navegador.
  return CANONICAL_PRODUCT_IMAGES[inferProductImageKey(hints)];
}

/**
 * Resolve uma imagem de produto para renderização responsiva (WebP mobile/desktop + fallback JPEG).
 */
export function resolveProductImage(
  rawUrl: string | undefined | null,
  hints?: ProductImageHint,
): ResponsiveImageAsset {
  const trimmed = String(rawUrl || '').trim();
  const matchedKey = matchKnownProductImageKey(trimmed);
  if (matchedKey) {
    return PRODUCT_IMAGE_ASSETS[matchedKey];
  }

  const fallbackAsset = PRODUCT_IMAGE_ASSETS[inferProductImageKey(hints)];

  if (isSafeExternalOrDataImageUrl(trimmed)) {
    return {
      key: 'custom',
      src: trimmed,
      fallbackSrc: fallbackAsset.fallbackSrc,
      sizes: fallbackAsset.sizes,
      width: 600,
      height: 448,
    };
  }

  if (trimmed.startsWith('/images/')) {
    return {
      key: 'local',
      src: trimmed,
      fallbackSrc: fallbackAsset.fallbackSrc,
      sizes: fallbackAsset.sizes,
      width: 600,
      height: 448,
    };
  }

  return fallbackAsset;
}

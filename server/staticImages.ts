/** Fotos de `/images` e endereços antigos de foto, gravados nos produtos por versões anteriores. */
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Response } from 'express';

const LEGACY_IMAGES: ReadonlyArray<{ pattern: RegExp; baseName: string }> = [
  { pattern: /prod_racao_caes/i, baseName: 'prod_racao_caes' },
  { pattern: /prod_suplemento_vet/i, baseName: 'prod_suplemento_vet' },
  { pattern: /prod_acessorios_pet/i, baseName: 'prod_acessorios_pet' },
  { pattern: /prod_pesca_equip/i, baseName: 'prod_pesca_equip' },
  { pattern: /prod_jardinagem_agro/i, baseName: 'prod_jardinagem_agro' },
  { pattern: /hero_campo_pet.*_480/i, baseName: 'hero_campo_pet_480' },
  { pattern: /hero_campo_pet/i, baseName: 'hero_campo_pet' },
  { pattern: /campopet_(?:logo|fe533801)/i, baseName: 'campopet_logo' },
];

/** Arquivo que não existe responde 404: a página do sistema no lugar dele chegava como foto quebrada. */
export const isStaticFilePath = (requestPath: string): boolean =>
  /^\/(?:images|assets|src\/assets)\//.test(requestPath) ||
  /\.(?:webp|jpe?g|png|gif|svg|ico|avif|css|js|mjs|map|woff2?)$/i.test(requestPath);

export const setImageCache = (res: Response) =>
  res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');

export function serveImages(app: Express, { distDir, isProduction }: { distDir: string; isProduction: boolean }): void {
  const builtImages = path.join(distDir, 'images');
  const imagesDir =
    isProduction && fs.existsSync(builtImages) ? builtImages : path.resolve(process.cwd(), 'public', 'images');

  app.use('/images', express.static(imagesDir, { setHeaders: setImageCache }));
  app.use('/images', (_req, res) => {
    res.status(404).end();
  });

  const builtAssetsDir = path.join(distDir, 'assets');
  const builtAssetNames = isProduction && fs.existsSync(builtAssetsDir)
    ? new Set(fs.readdirSync(builtAssetsDir))
    : null;
  const legacyTargetCache = new Map<string, string | null>();

  app.get(['/src/assets/images/:filename', '/assets/:filename'], (req, res, next) => {
    const filename = path.basename(String(req.params.filename || ''));
    // Arquivo da versão publicada: quem serve é o static, com cache longo.
    if (builtAssetNames && req.path.startsWith('/assets/') && builtAssetNames.has(filename)) {
      return next();
    }
    const legacy = LEGACY_IMAGES.find((entry) => entry.pattern.test(filename));
    if (!legacy) return next();
    const extension = /\.jpe?g$/i.test(filename) ? 'jpg' : 'webp';
    const cacheKey = `${legacy.baseName}.${extension}`;
    let target = legacyTargetCache.get(cacheKey);
    if (target === undefined) {
      target =
        [extension, 'webp']
          .map((ext) => path.join(imagesDir, `${legacy.baseName}.${ext}`))
          .find((file) => fs.existsSync(file)) ?? null;
      if (isProduction) legacyTargetCache.set(cacheKey, target);
    }
    if (!target) return next();
    setImageCache(res);
    res.sendFile(target);
  });
}

/** Página de cada link aberto a todos. As do link da loja e dos planos saem de `scripts/firstPages.ts`. */
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Response } from 'express';
import { parseStoreIdFromUrl } from '../src/lib/storeLink.ts';

const resolvedPages = new Map<string, string | null>();

export function sendPage(res: Response, distDir: string, name = 'index.html'): void {
  const isProd = process.env.NODE_ENV === 'production';
  const key = `${distDir}::${name}`;
  let file = isProd ? resolvedPages.get(key) : undefined;
  if (file === undefined) {
    file = [name, 'index.html'].map((page) => path.join(distDir, page)).find((page) => fs.existsSync(page)) ?? null;
    if (isProd) {
      resolvedPages.set(key, file);
    }
  }
  if (!file) {
    res.status(404).send('Build dist/ não encontrado.');
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(file);
}

export function servePublicPages(app: Express, distDir: string): void {
  app.get(['/', '/loja/:storeId'], (req, res, next) => {
    const search = req.originalUrl.split('?')[1] ?? '';
    const storeId = parseStoreIdFromUrl(search, req.path);
    if (storeId) {
      // O catálogo começa a baixar junto com a página, antes de o sistema iniciar.
      const catalog = `/api/public/stores/${encodeURIComponent(storeId)}/catalog`;
      res.setHeader('Link', `<${catalog}>; rel=preload; as=fetch; crossorigin`);
      sendPage(res, distDir, 'loja.html');
      return;
    }
    if (new URLSearchParams(search).has('contratar')) {
      sendPage(res, distDir, 'planos.html');
      return;
    }
    next();
  });
}

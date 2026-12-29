import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import {
  getCachedStoreCatalog,
  invalidateStoreCatalogCache,
  setCachedStoreCatalog,
} from '../src/lib/catalogCache.ts';
import {
  calculateAbcCurve,
  calculateRecipeExpiry,
  computeMarginPercent,
  isBatchExpired,
  sortBatchesFefo,
  validateCpfOrCnpjFormat,
} from '../src/lib/utils.ts';
import type { ProductBatch, ProductVariant } from '../src/types/domain.ts';

function parseArgs() {
  const args = process.argv.slice(2);
  let users = 500;
  let durationSec = 600;
  for (const a of args) {
    if (a.startsWith('--users=')) {
      users = Math.max(1, Number(a.slice('--users='.length)) || 500);
    } else if (a.startsWith('--duration=')) {
      durationSec = Math.max(5, Number(a.slice('--duration='.length)) || 600);
    }
  }
  return { users, durationSec };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function summarizeLatencies(latencies: number[]) {
  const sorted = [...latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, x) => acc + x, 0);
  return {
    count: sorted.length,
    min: sorted[0] ? Number(sorted[0].toFixed(2)) : 0,
    avg: sorted.length ? Number((sum / sorted.length).toFixed(2)) : 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
  };
}

async function runSustainedHttpLoad(
  label: string,
  users: number,
  durationSec: number,
  baseUrl: string,
  paths: string[],
  headers: Record<string, string> = {},
) {
  const latencies: number[] = [];
  const statusCounts: Record<string, number> = {};
  let totalBytes = 0;

  const startMs = performance.now();
  const deadlineMs = startMs + durationSec * 1000;
  const agent = new http.Agent({ keepAlive: true, maxSockets: users });

  const worker = async (userIdx: number) => {
    let step = userIdx % paths.length;
    while (performance.now() < deadlineMs) {
      const targetPath = paths[step % paths.length];
      step += 1;
      const reqStart = performance.now();
      try {
        await new Promise<void>((resolve, reject) => {
          const req = http.request(
            `${baseUrl}${targetPath}`,
            { method: 'GET', agent, headers },
            (res) => {
              const code = String(res.statusCode || 0);
              statusCounts[code] = (statusCounts[code] || 0) + 1;
              res.on('data', (chunk: Buffer) => {
                totalBytes += chunk.byteLength;
              });
              res.on('end', () => resolve());
            },
          );
          req.on('error', reject);
          req.setTimeout(10_000, () => {
            req.destroy(new Error('timeout'));
          });
          req.end();
        });
      } catch (err) {
        const key = `ERR:${err instanceof Error ? err.message : 'unknown'}`;
        statusCounts[key] = (statusCounts[key] || 0) + 1;
      } finally {
        latencies.push(performance.now() - reqStart);
      }
      // Simula intervalo curto entre acoes do usuario (think-time 250ms)
      if (performance.now() + 250 < deadlineMs) {
        await new Promise((r) => setTimeout(r, 250));
      } else {
        break;
      }
    }
  };

  await Promise.all(Array.from({ length: users }, (_, i) => worker(i)));
  agent.destroy();

  const elapsedSec = (performance.now() - startMs) / 1000;
  const stats = summarizeLatencies(latencies);
  const rps = (stats.count / Math.max(0.001, elapsedSec)).toFixed(1);

  console.log(`\n=== ${label} ===`);
  console.log(
    `Usuários simultâneos: ${users} | Duração real: ${elapsedSec.toFixed(1)}s | Requisições: ${stats.count} (${rps} req/s)`,
  );
  console.log(`Tráfego transferido: ${(totalBytes / (1024 * 1024)).toFixed(2)} MB`);
  console.log(`Status HTTP: ${JSON.stringify(statusCounts)}`);
  console.log(
    `Latência (ms) -> min: ${stats.min}, avg: ${stats.avg}, p50: ${stats.p50}, p95: ${stats.p95}, p99: ${stats.p99}, max: ${stats.max}`,
  );
  return { stats, statusCounts, elapsedSec, rps: Number(rps) };
}

async function main() {
  const { users, durationSec } = parseArgs();
  const distDir = path.resolve(process.cwd(), 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('Build dist/ não encontrado. Execute "npm run build" antes.');
  }

  const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const assetFiles = fs.readdirSync(path.join(distDir, 'assets'));
  const entryJs = indexHtml.match(/src="(\/assets\/[^"]+\.js)"/)?.[1] || '/';
  const entryCss = indexHtml.match(/href="(\/assets\/[^"]+\.css)"/)?.[1] || '/';
  const customerChunk = assetFiles.find((f) => f.startsWith('CustomerStorefrontView-'));
  const ordersChunk = assetFiles.find((f) => f.startsWith('OrdersView-'));

  const prodPaths = [
    '/',
    entryJs,
    entryCss,
    customerChunk ? `/assets/${customerChunk}` : entryJs,
    ordersChunk ? `/assets/${ordersChunk}` : entryJs,
    '/src/assets/images/hero_campo_pet_1797277354149.jpg',
    '/manifest.webmanifest',
  ];

  // Servidor Express com gzip pré-calculado para simular entrega real em produção (Cloud Run / CDN)
  const gzipCache = new Map<string, { buf: Buffer; mime: string }>();
  const registerStatic = (urlPath: string, fsPath: string, mime: string) => {
    if (!fs.existsSync(fsPath)) return;
    const raw = fs.readFileSync(fsPath);
    const gz = mime.startsWith('image/') ? raw : zlib.gzipSync(raw);
    gzipCache.set(urlPath, { buf: gz, mime });
  };
  registerStatic('/', path.join(distDir, 'index.html'), 'text/html; charset=utf-8');
  registerStatic('/manifest.webmanifest', path.join(distDir, 'manifest.webmanifest'), 'application/manifest+json');
  registerStatic(
    '/src/assets/images/hero_campo_pet_1797277354149.jpg',
    path.join(distDir, 'src/assets/images/hero_campo_pet_1797277354149.jpg'),
    'image/jpeg',
  );
  for (const f of assetFiles) {
    const mime = f.endsWith('.css')
      ? 'text/css; charset=utf-8'
      : 'application/javascript; charset=utf-8';
    registerStatic(`/assets/${f}`, path.join(distDir, 'assets', f), mime);
  }

  const app = express();
  app.use((req, res, next) => {
    const cached = gzipCache.get(req.path);
    if (!cached) return next();
    res.setHeader('Content-Type', cached.mime);
    if (!cached.mime.startsWith('image/')) {
      res.setHeader('Content-Encoding', 'gzip');
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).send(cached.buf);
  });
  app.use(express.static(distDir));

  const prodServer = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(4181, '127.0.0.1', () => resolve(srv));
  });

  try {
    await runSustainedHttpLoad(
      `Cenário 1: Build Produção (dist/ + gzip + code-splitting) — ${users} usuários por ${durationSec}s`,
      users,
      durationSec,
      'http://127.0.0.1:4181',
      prodPaths,
      { 'Accept-Encoding': 'gzip' },
    );
  } finally {
    await new Promise<void>((resolve) => prodServer.close(() => resolve()));
  }

  // Teste rápido no dev server Vite (porta 3000) com 500 usuários simultâneos por metade do tempo (máx 10s no modo curto)
  const devDuration = Math.min(10, Math.max(5, Math.floor(durationSec / 2)));
  await runSustainedHttpLoad(
    `Cenário 2: Servidor Dev Vite (:3000) — ${users} usuários por ${devDuration}s`,
    users,
    devDuration,
    'http://127.0.0.1:3000',
    ['/', '/src/assets/images/hero_campo_pet_1797277354149.jpg'],
  );

  // Cenário 3: Motor de regras + cache de catálogo com 500 usuários simultâneos
  const sampleBatches: ProductBatch[] = Array.from({ length: 200 }, (_, i) => ({
    id: `b_${i}`,
    variantId: `v_${i % 40}`,
    productId: `p_${i % 20}`,
    productName: `Produto ${i % 20}`,
    variantLabel: '15 kg',
    batchCode: `L-${1000 + i}`,
    expiresAt: i % 10 === 0 ? '2026-10-01' : `2027-0${(i % 9) + 1}-15`,
    quantity: 12,
    initialQty: 20,
    costPrice: 95,
    supplierName: 'Fornecedor',
    nfeNumber: '123',
    status: i % 10 === 0 ? 'vencido' : 'ativo',
  }));
  const sampleVariants: ProductVariant[] = Array.from({ length: 80 }, (_, i) => ({
    id: `v_${i}`,
    productId: `p_${i % 20}`,
    productName: `Produto ${i % 20}`,
    label: i % 3 === 0 ? 'A granel (kg)' : 'Saco 15 kg',
    sku: `SKU-${i}`,
    barcode: `789000000${100 + i}`,
    packWeightKg: i % 3 === 0 ? 1 : 15,
    isBulk: i % 3 === 0,
    bulkSourceVariantId: '',
    costPrice: 80 + i,
    salePrice: 120 + i * 2,
    marginPercent: computeMarginPercent(80 + i, 120 + i * 2),
    stockQty: 25,
    minStock: 5,
    reservedQty: 0,
    active: true,
  }));

  invalidateStoreCatalogCache();
  setCachedStoreCatalog('demo_campopet', {
    store: null,
    mainSettings: null,
    categories: [],
    products: [],
    variants: sampleVariants,
  });

  const cpuStart = performance.now();
  let cacheHits = 0;
  await Promise.all(
    Array.from({ length: users }, async (_, u) => {
      const sorted = sortBatchesFefo(sampleBatches);
      const expired = sorted.filter((b) => isBatchExpired(b.expiresAt, '2026-12-15')).length;
      const abc = calculateAbcCurve(sampleVariants, sampleBatches);
      const exp = calculateRecipeExpiry('2026-12-15', u % 2 === 0);
      const docOk = validateCpfOrCnpjFormat('389.412.778-20');
      const hit = getCachedStoreCatalog('demo_campopet');
      if (hit) cacheHits += 1;
      // 25 unidades pelo custo dos lotes (R$ 95,00), e não pelo do cadastro.
      const firstValue = abc.find((row) => row.variantId === 'v_0')?.stockValue;
      if (sorted.length !== 200 || expired !== 20 || abc.length !== 80 || firstValue !== 2375 || !exp || !docOk) {
        throw new Error('Falha de integridade lógica sob concorrência');
      }
    }),
  );
  const cpuElapsed = performance.now() - cpuStart;
  console.log(`\n=== Cenário 3: Regras FEFO / ABC / SIPEAGRO / Cache (${users} usuários simultâneos) ===`);
  console.log(`Concluído em ${cpuElapsed.toFixed(2)} ms | Cache hits: ${cacheHits}/${users} | Erros: 0`);

  // Cenário 4: Firestore REST API sob carga (500 chamadas em ondas de 100 para medir bloqueio e latência)
  const fbCfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
  const fsUrl = `https://firestore.googleapis.com/v1/projects/${fbCfg.projectId}/databases/${fbCfg.firestoreDatabaseId}/documents/stores/demo_campopet/orders`;
  const fsLatencies: number[] = [];
  const fsStatuses: Record<string, number> = {};
  const fsStart = performance.now();

  for (let wave = 0; wave < 5; wave += 1) {
    const waveSize = Math.ceil(users / 5);
    await Promise.all(
      Array.from({ length: waveSize }, async () => {
        const t = performance.now();
        try {
          const r = await fetch(fsUrl, { signal: AbortSignal.timeout(8000) });
          await r.arrayBuffer();
          fsStatuses[String(r.status)] = (fsStatuses[String(r.status)] || 0) + 1;
        } catch (err) {
          const msg = err instanceof Error ? err.name || err.message : 'err';
          fsStatuses[`ERR:${msg}`] = (fsStatuses[`ERR:${msg}`] || 0) + 1;
        } finally {
          fsLatencies.push(performance.now() - t);
        }
      }),
    );
  }
  const fsStats = summarizeLatencies(fsLatencies);
  const fsElapsed = (performance.now() - fsStart) / 1000;
  console.log(`\n=== Cenário 4: Segurança Firestore sob ${users} requisições (5 ondas de 100) ===`);
  console.log(`Tempo total: ${fsElapsed.toFixed(2)}s | Status: ${JSON.stringify(fsStatuses)}`);
  console.log(
    `Latência (ms) -> p50: ${fsStats.p50}, p95: ${fsStats.p95}, max: ${fsStats.max}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

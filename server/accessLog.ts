/** Registro de acesso que o Marco Civil da Internet manda guardar por 6 meses (Lei 12.965/2014, art. 15): conta, endereço e hora. */
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { adminDb, signedInRequest, type SignedInRequest } from './firebaseAdmin.ts';
import { logStructured } from './logger.ts';

/** Um registro por conta, endereço e hora diz tudo o que a lei pede sem gravar cada clique. */
const HOUR_MS = 3_600_000;
const KEEP_MS = 185 * 24 * HOUR_MS;
const MAX_REMEMBERED = 20_000;

let currentHour = 0;
const recorded = new Set<string>();
/** Gravações que a resposta não esperou: o desligamento do servidor espera por elas. */
const pending = new Set<Promise<void>>();

async function record(uid: string, ip: string, port: string, correlationId: string): Promise<void> {
  const now = Date.now();
  const hour = Math.floor(now / HOUR_MS);
  if (hour !== currentHour || recorded.size > MAX_REMEMBERED) {
    recorded.clear();
    currentHour = hour;
  }
  const id = `${hour}_${crypto.createHash('sha256').update(`${uid}|${ip}`).digest('hex').slice(0, 24)}`;
  if (recorded.has(id)) return;
  recorded.add(id);
  try {
    await adminDb.doc(`accessLogs/${id}`).set({ uid, ip, port, at: new Date(now).toISOString(), expireAtMs: now + KEEP_MS });
  } catch (err) {
    recorded.delete(id);
    logStructured('warn', 'access_log.failed', correlationId, { message: err instanceof Error ? err.message : 'erro' });
  }
}

/** Porta de origem: com muitos aparelhos no mesmo endereço, só ela diz qual foi. A hospedagem precisa repassar o cabeçalho. */
export function clientPort(req: Request): string {
  return String(req.header('x-forwarded-client-port') || req.header('x-forwarded-for-port') || '').replace(/\D/g, '').slice(0, 5);
}

/** Entra antes das rotas: quem confere o login anota a conta, e o registro sai quando a resposta termina. */
export function recordAccess(req: Request & { correlationId?: string }, res: Response, next: NextFunction): void {
  const request: SignedInRequest = {};
  res.on('finish', () => {
    if (!request.uid) return;
    const writing = record(request.uid, req.ip || '', clientPort(req), req.correlationId || '').finally(() => pending.delete(writing));
    pending.add(writing);
  });
  signedInRequest.run(request, next);
}

/** Espera as gravações que ainda estão a caminho, sem passar do prazo. */
export async function flushAccessLogs(timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(pending), new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
}

/** Apaga os registros que passaram do prazo, poucos por vez. */
export async function dropOldAccessLogs(): Promise<void> {
  const old = await adminDb.collection('accessLogs').where('expireAtMs', '<=', Date.now()).limit(200).get();
  if (old.empty) return;
  const batch = adminDb.batch();
  for (const doc of old.docs) batch.delete(doc.ref);
  await batch.commit();
}

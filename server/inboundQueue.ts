/** Posição da loja na fila de notas da SEFAZ. Cada CNPJ e cada ambiente têm a própria fila e a própria espera. */
import { FieldValue } from 'firebase-admin/firestore';
import { getCalendarDateSaoPaulo } from '../src/lib/fiscalAutomation.ts';
import { adminDb } from './firebaseAdmin.ts';
import type { FiscalContext, InboundQueue, StoredFiscalSettings } from './fiscalContext.ts';
import { captureScope } from './inboundNotices.ts';

/** Uma página demora segundos. Se o servidor cair no meio, a busca volta depois disso. */
const LEASE_MS = 5 * 60_000;

const START: InboundQueue = {
  lastInboundNsu: '0',
  inboundNextAllowedAtMs: 0,
  inboundStartDate: '',
  inboundBlockedNsu: '',
  inboundMissed: null,
};

const settingsRef = (ctx: FiscalContext) => adminDb.doc(`stores/${ctx.storeId}/settings/fiscal`);

const pickQueue = (saved: Partial<InboundQueue>): InboundQueue => ({
  lastInboundNsu: /^\d+$/.test(saved.lastInboundNsu || '') ? String(saved.lastInboundNsu) : START.lastInboundNsu,
  inboundNextAllowedAtMs: Number(saved.inboundNextAllowedAtMs || 0),
  inboundStartDate: saved.inboundStartDate || '',
  inboundBlockedNsu: saved.inboundBlockedNsu || '',
  inboundMissed: saved.inboundMissed ?? null,
});

/** Reserva a busca. Duas ao mesmo tempo, ou antes da hora, contam como excesso para a SEFAZ. */
export async function openInboundQueue(ctx: FiscalContext): Promise<{ queue: InboundQueue; canSearch: boolean; waitUntilMs: number }> {
  const scope = captureScope(ctx);
  return adminDb.runTransaction(async (tx) => {
    const saved = ((await tx.get(settingsRef(ctx))).data() || {}) as StoredFiscalSettings;
    const current = pickQueue(saved);
    const isSame = saved.inboundScope === scope;
    let queue = current;
    if (!isSame) {
      queue = saved.inboundScope
        ? pickQueue(saved.inboundParked?.[scope] ?? START)
        : // As primeiras versões não guardavam de quem era a posição: recomeça, mas respeita a espera.
          { ...START, inboundNextAllowedAtMs: current.inboundNextAllowedAtMs, inboundStartDate: current.inboundStartDate };
    }
    if (!queue.inboundStartDate && !ctx.isDemo) queue = { ...queue, inboundStartDate: getCalendarDateSaoPaulo() };
    const waitUntilMs = Math.max(queue.inboundNextAllowedAtMs, Number(saved.inboundSearchingUntilMs || 0));
    const canSearch = waitUntilMs <= Date.now();
    if (canSearch || !isSame) {
      tx.set(
        settingsRef(ctx),
        {
          ...queue,
          inboundScope: scope,
          ...(isSame || !saved.inboundScope ? {} : { inboundParked: { [saved.inboundScope]: current } }),
          ...(canSearch ? { inboundSearchingUntilMs: Date.now() + LEASE_MS, inboundSearchingScope: scope } : {}),
        },
        { merge: true },
      );
    }
    return { queue, canSearch, waitUntilMs: canSearch ? 0 : waitUntilMs };
  });
}

/** Guarda o avanço. A loja pode ter trocado de ambiente durante a busca: a posição vai para a fila de onde veio. */
export async function saveInboundQueue(ctx: FiscalContext, patch: Partial<InboundQueue>, isSearching: boolean): Promise<void> {
  const scope = captureScope(ctx);
  await adminDb.runTransaction(async (tx) => {
    const saved = ((await tx.get(settingsRef(ctx))).data() || {}) as StoredFiscalSettings;
    tx.set(
      settingsRef(ctx),
      {
        ...(saved.inboundScope === scope ? patch : { inboundParked: { [scope]: patch } }),
        // A reserva pode já ser de outra fila, que começou a buscar depois da troca.
        ...((saved.inboundSearchingScope ?? scope) === scope ? { inboundSearchingUntilMs: isSearching ? Date.now() + LEASE_MS : 0 } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });
}

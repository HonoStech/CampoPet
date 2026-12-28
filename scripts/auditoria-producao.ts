/**
 * Confere os dados de produção em busca do que as falhas antigas podem ter deixado para trás.
 * Só lê: nenhuma informação é alterada.
 *
 * Uso:
 *   GOOGLE_APPLICATION_CREDENTIALS=/caminho/service-account.json npm run audit:producao
 *
 * Gera `auditoria-producao.csv` na pasta atual (fora do Git), com lojas, números de nota e valores,
 * sem nome nem documento de clientes. Cada documento lido conta como uma leitura no Firestore.
 */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { applicationDefault } from 'firebase-admin/app';
import type { Firestore, Query, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { isUnansweredLegacyNote } from '../src/lib/fiscalAutomation.ts';
import type { FiscalDocument } from '../src/types/domain.ts';

export interface Achado {
  conferencia: string;
  loja: string;
  referencia: string;
  detalhe: string;
}

type Json = Record<string, unknown>;

/** NCM que o caixa atribuía a item sem classificação. */
const NCM_RACAO_ANTIGO = '23091000';
/** Tamanho em que a versão antiga cortava a lista de itens do pedido. */
const ORDER_ITEMS_OLD_LIMIT = 1950;

const text = (v: unknown) => (v === undefined || v === null ? '' : String(v));

async function* pages(query: Query, size = 200): AsyncGenerator<QueryDocumentSnapshot> {
  let page = query.orderBy('__name__').limit(size);
  for (;;) {
    const snap = await page.get();
    yield* snap.docs;
    if (snap.size < size) return;
    page = query.orderBy('__name__').startAfter(snap.docs[snap.docs.length - 1]).limit(size);
  }
}

function createdDate(value: unknown): Date | null {
  const raw = value && typeof (value as { toDate?: unknown }).toDate === 'function' ? (value as { toDate(): Date }).toDate() : new Date(text(value));
  return Number.isNaN(raw.getTime()) ? null : raw;
}

const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] || '';

async function auditarLoja(db: Firestore, loja: string): Promise<Achado[]> {
  const achados: Achado[] = [];
  const add = (conferencia: string, referencia: string, detalhe: string) => achados.push({ conferencia, loja, referencia, detalhe });
  const base = `stores/${loja}`;
  const regular = ((await db.doc(`${base}/settings/fiscal`).get()).data() as Json | undefined)?.taxRegime === 'regime_regular';

  const ncmByProduct = new Map<string, string>();
  for await (const doc of pages(db.collection(`${base}/products`))) {
    const p = doc.data() as Json;
    ncmByProduct.set(text(p.name).trim().toLowerCase(), text(p.ncm).replace(/\D/g, ''));
  }

  for (const status of ['processing', 'pending_contingency'] as const) {
    for await (const doc of pages(db.collection(`${base}/fiscalDocuments`).where('status', '==', status))) {
      const nota = doc.data();
      if (!isUnansweredLegacyNote(nota as FiscalDocument)) continue;
      add(
        'Nota do serviço antigo sem resposta',
        `modelo ${text(nota.model)}, venda ${text(nota.orderOrSaleId) || doc.id}`,
        `enviada em ${text(nota.issuedAt || nota.createdAt).slice(0, 10)}, R$ ${Number(nota.totalBrl || 0).toFixed(2)}; veja no painel antigo se ela foi emitida e informe a chave no Hub Fiscal`,
      );
    }
  }

  const checkXml = (id: string, nota: Json, situation: 'autorizada' | 'cancelada') => {
    if (text(nota.xmlContent) || nota.environment === 'simulator') return;
    const ref = `modelo ${text(nota.model)} série ${text(nota.serie)} nº ${text(nota.number) || id}`;
    add(`Nota ${situation} sem o XML guardado`, ref, `emitida em ${text(nota.issuedAt || nota.createdAt).slice(0, 10)} por ${text(nota.provider) || 'origem não informada'}; baixe o XML no painel do emissor antigo`);
  };
  // A guarda do XML vale também para as canceladas.
  for await (const doc of pages(db.collection(`${base}/fiscalDocuments`).where('status', '==', 'canceled'))) {
    checkXml(doc.id, doc.data() as Json, 'cancelada');
  }

  const notesBySale = new Map<string, string[]>();
  for await (const doc of pages(db.collection(`${base}/fiscalDocuments`).where('status', '==', 'authorized'))) {
    const nota = doc.data() as Json;
    const ref = `modelo ${text(nota.model)} série ${text(nota.serie)} nº ${text(nota.number)}`;
    if (nota.isReturn !== true && text(nota.orderOrSaleId)) {
      const sale = text(nota.orderOrSaleId);
      notesBySale.set(sale, [...(notesBySale.get(sale) || []), `${ref} (R$ ${Number(nota.totalBrl || 0).toFixed(2)})`]);
    }
    const xml = text(nota.xmlContent);
    checkXml(doc.id, nota, 'autorizada');
    if (regular && (xml.includes('<CSOSN>') || ['1', '2', '4'].includes(tag(xml, 'CRT')))) {
      add('Nota do regime regular emitida como Simples', ref, `CRT ${tag(xml, 'CRT') || 'ausente'}; ${xml.includes('<CSOSN>') ? 'com' : 'sem'} CSOSN`);
    }
    const suspicious = [...xml.matchAll(/<det\b[\s\S]*?<\/det>/g)]
      .map(([det]) => ({ name: tag(det, 'xProd'), ncm: tag(det, 'NCM') }))
      .filter((i) => i.ncm === NCM_RACAO_ANTIGO && ncmByProduct.get(i.name.trim().toLowerCase()) !== NCM_RACAO_ANTIGO);
    if (suspicious.length > 0) {
      add('Item com NCM de ração sem confirmação no cadastro', ref, suspicious.map((i) => i.name).join('; '));
    }
  }
  for (const [sale, notes] of notesBySale) {
    if (notes.length > 1) add('Mais de uma nota autorizada para a mesma venda', sale, notes.join(' | '));
  }

  for await (const doc of pages(db.collection(`${base}/orders`))) {
    const order = doc.data() as Json;
    const payload = text(order.itemsPayload);
    let broken = false;
    try {
      broken = payload !== '' && !Array.isArray(JSON.parse(payload));
    } catch {
      broken = true;
    }
    if (broken) {
      add(
        'Pedido com a lista de itens cortada',
        text(order.orderNumber) || doc.id,
        `situação ${text(order.status)}; ${payload.length >= ORDER_ITEMS_OLD_LIMIT ? 'cortada no limite antigo' : 'conteúdo ilegível'}; confira o estoque se for cancelar`,
      );
    }
  }

  for await (const doc of pages(db.collection(`${base}/batches`))) {
    const lot = doc.data() as Json;
    const created = createdDate(lot.createdAt);
    if (!lot.nfeKey || !created) continue;
    const days = Math.round((Date.parse(text(lot.expiresAt)) - created.getTime()) / 86_400_000);
    if (days >= 364 && days <= 366) {
      add('Lote importado com validade provavelmente inventada (1 ano)', `${text(lot.productName)} — lote ${text(lot.batchCode)}`, `validade ${text(lot.expiresAt)}, entrada ${created.toISOString().slice(0, 10)}`);
    }
  }
  return achados;
}

async function auditarAssinaturas(db: Firestore): Promise<Achado[]> {
  const achados: Achado[] = [];
  for await (const org of pages(db.collection('organizations'))) {
    if ((org.data() as Json).isDemo === true) continue;
    const sub = (await db.doc(`organizations/${org.id}/subscriptions/current`).get()).data() as Json | undefined;
    if (!sub || (sub.status !== 'active' && sub.status !== 'past_due')) continue;
    const paid = await db.collection(`organizations/${org.id}/invoices`).where('status', '==', 'paid').limit(1).get();
    if (!paid.empty) continue;
    achados.push({
      conferencia: 'Plano ativo sem fatura paga',
      loja: org.id,
      referencia: `plano ${text(sub.planId)}`,
      detalhe: `período até ${text(sub.currentPeriodEnd) || 'não informado'}; ${sub.expirationEnforced === true ? 'vence normalmente' : 'não vence sozinho (cadastro antigo ou cortesia)'}`,
    });
  }
  return achados;
}

/**
 * O sistema nunca grava a empresa no cadastro da pessoa. Quando está lá e não é a da loja em que ela trabalha,
 * alguém pode ter escrito à mão para entrar na loja de outra empresa, o que as regras antigas permitiam.
 */
async function auditarCadastros(db: Firestore): Promise<Achado[]> {
  const orgOfStore = new Map<string, string>();
  for await (const store of pages(db.collection('stores'))) orgOfStore.set(store.id, text((store.data() as Json).organizationId));
  const achados: Achado[] = [];
  for await (const user of pages(db.collection('users'))) {
    const { organizationId, storeId } = user.data() as Json;
    if (!organizationId || orgOfStore.get(text(storeId)) === text(organizationId)) continue;
    achados.push({
      conferencia: 'Cadastro com o código de outra empresa',
      loja: text(storeId) || 'sem loja',
      referencia: `conta ${user.id}`,
      detalhe: `aponta para a empresa ${text(organizationId)}; veja com a pessoa e procure acessos estranhos nas lojas dessa empresa`,
    });
  }
  return achados;
}

export async function auditarProducao(db: Firestore): Promise<Achado[]> {
  const achados = [...(await auditarAssinaturas(db)), ...(await auditarCadastros(db))];
  for await (const store of pages(db.collection('stores'))) {
    if ((store.data() as Json).isDemo === true) continue;
    achados.push(...(await auditarLoja(db, store.id)));
  }
  return achados;
}

/** Texto que começa com =, +, - ou @ seria executado como fórmula pela planilha. */
const cell = (value: string) => `"${value.replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;

export function toCsv(achados: Achado[]): string {
  const rows = achados.map((a) => [a.conferencia, a.loja, a.referencia, a.detalhe].map(cell).join(';'));
  return `\uFEFF${['Conferência;Loja;Referência;Detalhe', ...rows].join('\r\n')}\r\n`;
}

async function main() {
  // Sem esta checagem, a falta de credencial derruba o processo com um erro interno do Firestore.
  await applicationDefault().getAccessToken();
  const { adminDb, adminAuth } = await import('../server/firebaseAdmin.ts');
  const achados = await auditarProducao(adminDb);
  writeFileSync('auditoria-producao.csv', toCsv(achados));
  const totals = new Map<string, number>();
  for (const a of achados) totals.set(a.conferencia, (totals.get(a.conferencia) || 0) + 1);
  console.log(achados.length === 0 ? 'Nenhum caso encontrado.' : 'Casos encontrados (detalhes em auditoria-producao.csv):');
  for (const [name, count] of totals) console.log(`  ${count} × ${name}`);

  let admins = 0;
  let pageToken: string | undefined;
  do {
    const page = await adminAuth.listUsers(1000, pageToken);
    admins += page.users.filter((u) => u.customClaims?.super_admin === true).length;
    pageToken = page.pageToken;
  } while (pageToken);
  console.log(
    admins > 0
      ? `${admins} conta(s) com permissão de super administrador gravada: o e-mail fixo no código já pode ser removido.`
      : 'Nenhuma conta com permissão de super administrador gravada: rode scripts/set-super-admin.ts antes de remover o e-mail fixo do código.',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Falha na conferência:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

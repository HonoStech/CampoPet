/** Mercado Pago de mentira: guarda links, pagamentos, devoluções e recorrências e responde como a API da plataforma. */
import crypto from 'node:crypto';
import type { ProviderCall } from './providerStub.ts';

interface FakePayment {
  id: string;
  status: string;
  status_detail?: string;
  external_reference: string;
  transaction_amount: number;
  transaction_amount_refunded: number;
  payment_type_id: string;
  /** Sem ela, o pagamento é de agora. */
  date_created?: string;
  order?: { id: string };
}

interface FakePreference {
  id: string;
  reference: string;
  amountBrl: number;
  body: Record<string, unknown>;
  isClosed: boolean;
}

interface FakePreapproval {
  id: string;
  status: string;
  external_reference: string;
  auto_recurring: { transaction_amount: number };
  /** O que o sistema mandou ao criar. */
  body?: Record<string, unknown>;
}

export class FakeMercadoPago {
  readonly preferences: FakePreference[] = [];
  readonly payments = new Map<string, FakePayment>();
  readonly preapprovals = new Map<string, FakePreapproval>();
  readonly refunds: Array<{ paymentId: string; amountBrl: number; key: string; isCounted?: boolean }> = [];
  /** Sem saldo na conta, o Mercado Pago recusa a devolução. A recusa fica presa à chave do pedido. */
  hasBalance = true;
  /** A devolução é feita, mas a resposta chega cortada e o valor devolvido demora a aparecer no pagamento. */
  isRefundAnswerCut = false;
  /** Pix em contingência: a devolução entra em análise e, sem o cabeçalho que pede essa situação, a resposta parece recusa. */
  isInContingency = false;
  isDown = false;
  /** Só estes pedidos ficam sem resposta, no formato "PUT /preapproval/123". */
  broken: RegExp | null = null;
  /** Roda antes de responder: serve para mudar algo no meio de um pedido. */
  onCall: ((method: string, pathname: string) => Promise<void> | void) | null = null;
  private readonly refusedKeys = new Set<string>();
  private nextId = 5000;

  readonly handle = async (call: ProviderCall): Promise<{ status?: number; body?: unknown } | undefined> => {
    const { pathname, searchParams } = new URL(call.url);
    await this.onCall?.(call.method, pathname);
    if (this.isDown || this.broken?.test(`${call.method} ${pathname}`)) return { status: 503, body: { error: 'unavailable' } };
    const body = call.body || {};
    const [, resource = '', second = '', third = '', action = ''] = pathname.split('/');
    if (resource === 'checkout') return third ? this.closePreference(third) : this.createPreference(body);
    if (resource === 'merchant_orders') return this.readOrder(second);
    if (resource === 'preapproval') return this.preapproval(call.method, second, body);
    if (resource !== 'v1' || second !== 'payments') return undefined;
    if (call.method === 'POST' && !third) return this.createPix(body);
    if (third === 'search') {
      const reference = searchParams.get('external_reference');
      return { body: { results: [...this.payments.values()].filter((p) => p.external_reference === reference).reverse() } };
    }
    const payment = this.payments.get(third);
    if (!payment) return { status: 404, body: { error: 'not_found' } };
    if (action === 'refunds') return this.refund(payment, body, call.headers);
    if (call.method === 'PUT') {
      if (payment.status === 'approved') return { status: 400, body: { error: 'bad_request' } };
      payment.status = String(body.status);
    }
    return { body: payment };
  };

  /** Pix com o código na tela, sem passar pelo link. */
  private createPix(body: Record<string, unknown>) {
    const made = this.pay(String(body.external_reference), { status: 'pending', transaction_amount: Number(body.transaction_amount) });
    return { status: 201, body: { ...made, point_of_interaction: { transaction_data: { qr_code: '000201PIXTESTE' } } } };
  }

  private createPreference(body: Record<string, unknown>) {
    const items = body.items as Array<{ unit_price: number; quantity: number }>;
    const preference = {
      id: `pref_${(this.nextId += 1)}`,
      reference: String(body.external_reference),
      amountBrl: Math.round(items.reduce((sum, i) => sum + i.unit_price * i.quantity, 0) * 100) / 100,
      body,
      isClosed: false,
    };
    this.preferences.push(preference);
    return { status: 201, body: { id: preference.id, init_point: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${preference.id}` } };
  }

  private closePreference(id: string) {
    const preference = this.preferences.find((p) => p.id === id);
    if (!preference) return { status: 404 };
    preference.isClosed = true;
    return { body: { id } };
  }

  private readOrder(id: string) {
    const payments = [...this.payments.values()].filter((p) => p.order?.id === id);
    return { body: { id, external_reference: payments[0]?.external_reference, payments } };
  }

  private preapproval(method: string, id: string, body: Record<string, unknown>) {
    if (method === 'POST') {
      const created = {
        id: `pre_${(this.nextId += 1)}`,
        status: 'pending',
        external_reference: String(body.external_reference),
        auto_recurring: body.auto_recurring as { transaction_amount: number },
        body,
      };
      this.preapprovals.set(created.id, created);
      return { status: 201, body: { ...created, init_point: `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id=${created.id}` } };
    }
    const saved = this.preapprovals.get(id);
    if (!saved) return { status: 404, body: {} };
    if (method !== 'PUT') return { body: saved };
    // Recorrência cancelada não aceita mais nenhuma mudança.
    if (saved.status === 'cancelled' || saved.status === 'canceled') return { status: 400, body: { error: 'bad_request' } };
    Object.assign(saved, body, body.auto_recurring ? { auto_recurring: { ...saved.auto_recurring, ...(body.auto_recurring as object) } } : {});
    return { body: saved };
  }

  private refund(payment: FakePayment, body: Record<string, unknown>, headers: Record<string, string>) {
    const key = headers['x-idempotency-key'];
    const left = payment.transaction_amount - payment.transaction_amount_refunded;
    const amount = Number(body.amount ?? left);
    if (!this.hasBalance || this.refusedKeys.has(key) || amount <= 0 || amount > left + 0.001) {
      this.refusedKeys.add(key);
      return { status: 400, body: { error: 'insufficient_amount' } };
    }
    let made = this.refunds.find((r) => r.key === key);
    if (!made) this.refunds.push((made = { paymentId: payment.id, amountBrl: amount, key }));
    if (this.isRefundAnswerCut) return { status: 201, body: {} };
    if (this.isInContingency) {
      return headers['x-render-in-process-refunds'] === 'true'
        ? { status: 201, body: { id: this.refunds.length, status: 'in_process' } }
        : { status: 400, body: { error: 'bad_request' } };
    }
    if (!made.isCounted) {
      made.isCounted = true;
      payment.transaction_amount_refunded = Math.round((payment.transaction_amount_refunded + amount) * 100) / 100;
      if (payment.transaction_amount_refunded + 0.001 >= payment.transaction_amount) payment.status = 'refunded';
    }
    return { status: 201, body: { id: this.refunds.length, status: 'approved' } };
  }

  /** A cobrança automática mais nova da referência. */
  preapprovalOf(reference: string): FakePreapproval {
    const found = [...this.preapprovals.values()].filter((p) => p.external_reference === reference).at(-1);
    if (!found) throw new Error(`Sem cobrança automática para ${reference}`);
    return found;
  }

  /** O comprador pagou o link da referência, ou o Mercado Pago cobrou a recorrência dela. */
  pay(reference: string, extra: Partial<FakePayment> = {}): FakePayment {
    const preference = this.preferences.find((p) => p.reference === reference);
    const payment: FakePayment = {
      id: String((this.nextId += 1)),
      status: 'approved',
      external_reference: reference,
      transaction_amount:
        preference?.amountBrl ??
        [...this.preapprovals.values()].filter((p) => p.external_reference === reference).at(-1)?.auto_recurring.transaction_amount ??
        0,
      transaction_amount_refunded: 0,
      payment_type_id: 'bank_transfer',
      ...extra,
    };
    this.payments.set(payment.id, payment);
    return payment;
  }
}

/** Cabeçalhos de um aviso assinado com a chave do painel do Mercado Pago. */
export function signedNotice(secret: string, dataId: string): Record<string, string> {
  const manifest = `id:${dataId.toLowerCase()};request-id:req-teste;ts:1700000000;`;
  return { 'x-request-id': 'req-teste', 'x-signature': `ts=1700000000,v1=${crypto.createHmac('sha256', secret).update(manifest).digest('hex')}` };
}

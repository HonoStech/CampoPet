/**
 * Intercepta `fetch` para simular APIs externas. Chamadas ao servidor local do teste passam direto;
 * qualquer outra precisa ser respondida por `handler`, e nada sai da máquina.
 */
export interface ProviderCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  /** Conteúdo binário, como o de uma notificação cifrada. */
  bytes?: Uint8Array;
}

type ProviderAnswer = { status?: number; body?: unknown } | undefined;
export type ProviderHandler = (call: ProviderCall) => ProviderAnswer | Promise<ProviderAnswer>;

export interface ProviderStub {
  calls: ProviderCall[];
  handler: ProviderHandler;
  reset(): void;
  restore(): void;
}

export function installProviderStub(): ProviderStub {
  const realFetch = globalThis.fetch;
  const stub: ProviderStub = {
    calls: [],
    handler: () => undefined,
    reset() {
      stub.calls = [];
      stub.handler = () => undefined;
    },
    restore() {
      globalThis.fetch = realFetch;
    },
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (/^http:\/\/127\.0\.0\.1:/.test(url)) return realFetch(input, init);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers || {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = String(v);
    }
    const call: ProviderCall = {
      method: String(init?.method || 'GET').toUpperCase(),
      url,
      headers,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
      ...(init?.body instanceof Uint8Array ? { bytes: init.body } : {}),
    };
    stub.calls.push(call);
    const out = await stub.handler(call);
    if (!out) throw new Error(`Chamada externa não simulada no teste: ${call.method} ${url}`);
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return stub;
}

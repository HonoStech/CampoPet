/** Tarefas que rodam sozinhas enquanto o servidor está no ar. */
import { dropOldAccessLogs } from './accessLog.ts';
import { runDueFiscalJobs } from './fiscalQueue.ts';
import { runDueInboundCaptures } from './inboundCapture.ts';
import { logStructured, newCorrelationId } from './logger.ts';
import { runOrderExpiryClock } from './orderExpiry.ts';
import { checkOpenCharges } from './saasBilling.ts';

const CLOCK_MS = 60_000;
const CLOCK_BATCH = 10;

/** Pagamentos do plano sem aviso, devoluções que falharam e registros de acesso fora do prazo. */
export async function runBillingClock(correlationId: string): Promise<{ isFull: boolean }> {
  const result = await checkOpenCharges(correlationId);
  await dropOldAccessLogs();
  return result;
}

/** Repete a tarefa enquanto o servidor estiver no ar, sem começar outra antes de a anterior acabar. */
function repeat(everyMs: number, run: (correlationId: string, deadline: number) => Promise<void>): NodeJS.Timeout {
  let isRunning = false;
  const timer = setInterval(async () => {
    if (isRunning) return;
    isRunning = true;
    const correlationId = newCorrelationId();
    try {
      await run(correlationId, Date.now() + CLOCK_MS);
    } catch (err) {
      logStructured('warn', 'fiscal.clock.failed', correlationId, { message: err instanceof Error ? err.message : 'erro' });
    } finally {
      isRunning = false;
    }
  }, everyMs);
  return timer.unref();
}

/**
 * As notas pendentes são reenviadas, as de compra são buscadas, os pagamentos do plano são conferidos e os pedidos do site
 * sem pagamento são cancelados, com ou sem tela aberta. São tarefas separadas: a demora de uma não atrasa a outra. Uma leva por minuto não daria conta de muitas lojas,
 * por isso a repetição.
 */
export function startServerClock(everyMs = CLOCK_MS): NodeJS.Timeout[] {
  return [
    repeat(everyMs, async (correlationId, deadline) => {
      let processed: number;
      do ({ processed } = await runDueFiscalJobs(correlationId, { limit: CLOCK_BATCH }));
      while (processed === CLOCK_BATCH && Date.now() < deadline);
    }),
    repeat(everyMs, async (correlationId, deadline) => {
      let isFull: boolean;
      do ({ isFull } = await runDueInboundCaptures(correlationId));
      while (isFull && Date.now() < deadline);
    }),
    repeat(everyMs, async (correlationId, deadline) => {
      let isFull: boolean;
      do ({ isFull } = await runBillingClock(correlationId));
      while (isFull && Date.now() < deadline);
    }),
    repeat(everyMs, runOrderExpiryClock),
  ];
}

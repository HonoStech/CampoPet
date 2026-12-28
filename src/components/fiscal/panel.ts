import type { SanitizedFiscalConfigDTO, StockEntryResult } from '../../types/domain.ts';

/** O que todo painel do Hub Fiscal recebe: a ação roda com o aviso de sucesso ou erro na faixa do topo. */
export interface FiscalPanelProps {
  storeId: string;
  busy: boolean;
  /** Último erro, para repetir dentro de janelas que cobrem a faixa do topo. */
  errorMsg: string | null;
  /** Executa a ação e mostra o texto devolvido; `problem` aparece como erro. */
  run: (action: () => Promise<string | { problem: string } | void>) => Promise<void>;
}

export interface FiscalConfigPanelProps extends FiscalPanelProps {
  config: SanitizedFiscalConfigDTO;
  onConfig: (config: SanitizedFiscalConfigDTO) => void;
}

export const CARD = 'rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5';
export const TITLE = 'text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]';
export const TEXT = 'text-xs text-[#5B673D] dark:text-[#A7B293]';
export const LABEL = 'block text-xs font-medium text-[#4E5C2E] dark:text-[#B4BEA3]';
export const FIELD =
  'mt-1 w-full rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-3 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]';
export const PRIMARY =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-50 cursor-pointer';
export const SECONDARY =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#DFD6BE] dark:border-[#323A27] px-3 py-2 text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6] hover:bg-[#EFE9D8] dark:hover:bg-[#252B1E] disabled:opacity-50 cursor-pointer';
export const DANGER =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-300 dark:border-rose-800 px-3 py-2 text-xs font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50 cursor-pointer';
export const WARNING =
  'rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200';

export const countLabel = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export const formatDateTimeBR = (iso: string) =>
  iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' }) : '';

/** O que aconteceu com as compras quando alguém mandou buscar e lançar no estoque. */
export function describeEntry(res: StockEntryResult): string {
  const parts = [
    res.integratedNotesCount > 0
      ? `${countLabel(res.integratedNotesCount, 'nota lançada', 'notas lançadas')} no estoque, com ${countLabel(res.totalItemsIntegrated, 'item', 'itens')}.`
      : 'Nenhuma nota nova para lançar.',
    res.productsToCheckCount > 0 && `${countLabel(res.productsToCheckCount, 'produto novo', 'produtos novos')} sem preço: confira em Catálogo.`,
    res.waitingManualCount > 0 && `${countLabel(res.waitingManualCount, 'nota espera', 'notas esperam')} você conferir na lista.`,
    res.waitingXmlCount > 0 && `${countLabel(res.waitingXmlCount, 'compra', 'compras')} ainda sem o XML completo: dê ciência e aguarde a próxima busca.`,
    res.beingAnsweredCount > 0 && `${countLabel(res.beingAnsweredCount, 'nota', 'notas')} com a resposta a caminho da SEFAZ: tente de novo em alguns minutos.`,
  ];
  return parts.filter(Boolean).join(' ');
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

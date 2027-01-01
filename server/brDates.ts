/** Datas de cobrança no calendário de Brasília, escritas como "AAAA-MM-DD". */

import { addDaysIsoDate as addDaysIso, todayIsoDate as isoToday } from '../src/lib/utils.ts';

export { addDaysIso, isoToday };
export { nextBusinessDay } from '../src/lib/businessDays.ts';

/** Soma meses mantendo o dia; 31/01 + 1 mês vira o último dia de fevereiro. */
export function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

/** Dias de uma data até a outra; negativo quando a segunda já passou. */
export function daysBetweenIso(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Meses inteiros que faltam depois do mês em curso. */
export function unusedWholeMonths(today: string, end: string): number {
  let months = 0;
  while (addMonthsIso(today, months + 1) < end) months += 1;
  return months;
}

/** Datas de cobrança no calendário de Brasília, escritas como "AAAA-MM-DD". */

export function isoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days)).toISOString().slice(0, 10);
}

/** Soma meses mantendo o dia; 31/01 + 1 mês vira o último dia de fevereiro. */
export function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

const FIXED_HOLIDAYS = ['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-25'];

/** Sexta-feira Santa: o único feriado nacional que muda de data. */
function goodFriday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const e = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - d - (c % 4)) % 7;
  const f = d + e - 7 * Math.floor((a + 11 * d + 22 * e) / 451) + 114;
  return addDaysIso(`${year}-${String(Math.floor(f / 31)).padStart(2, '0')}-${String((f % 31) + 1).padStart(2, '0')}`, -2);
}

/** A própria data ou o primeiro dia seguinte que não é fim de semana nem feriado nacional. */
export function nextBusinessDay(iso: string): string {
  let day = iso;
  for (;;) {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    const isHoliday = FIXED_HOLIDAYS.includes(day.slice(5)) || day === goodFriday(Number(day.slice(0, 4)));
    if (weekday !== 0 && weekday !== 6 && !isHoliday) return day;
    day = addDaysIso(day, 1);
  }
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

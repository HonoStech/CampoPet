/** Dias úteis: de segunda a sexta, sem feriado nacional. O servidor e as telas usam a mesma conta. */
import { addDaysIsoDate } from './utils.ts';

const FIXED_HOLIDAYS = ['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-25'];

/** Sexta-feira Santa: o único feriado nacional que muda de data. */
function goodFriday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const e = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - d - (c % 4)) % 7;
  const f = d + e - 7 * Math.floor((a + 11 * d + 22 * e) / 451) + 114;
  return addDaysIsoDate(`${year}-${String(Math.floor(f / 31)).padStart(2, '0')}-${String((f % 31) + 1).padStart(2, '0')}`, -2);
}

/** A própria data ou o primeiro dia seguinte que não é fim de semana nem feriado nacional. */
export function nextBusinessDay(iso: string): string {
  let day = iso;
  for (;;) {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    const isHoliday = FIXED_HOLIDAYS.includes(day.slice(5)) || day === goodFriday(Number(day.slice(0, 4)));
    if (weekday !== 0 && weekday !== 6 && !isHoliday) return day;
    day = addDaysIsoDate(day, 1);
  }
}

/** O último de `count` dias úteis, contados a partir do dia seguinte. */
export function addBusinessDays(iso: string, count: number): string {
  let day = iso;
  for (let i = 0; i < count; i += 1) day = nextBusinessDay(addDaysIsoDate(day, 1));
  return day;
}

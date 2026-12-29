import { getTodayLocalISO } from './dates';
import type { FdDeposit, FdTerms } from './fdTypes';

function calendarDate(iso: string): Date {
  const date = new Date(iso);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) {
    throw new RangeError('Invalid calendar date');
  }
  return date;
}

export function anniversary(start: string, months: number): string {
  const date = calendarDate(start);
  if (!Number.isSafeInteger(months) || months < 0) {
    throw new RangeError('Invalid month offset');
  }

  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + months + 1, 0);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) {
    throw new RangeError('Anniversary outside the supported calendar');
  }
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return date.toISOString().slice(0, 10);
}

function intervalMonths(terms: FdTerms): number {
  switch (terms.schedule) {
    case 'monthly': return 1;
    case 'quarterly': return 3;
    case 'half-yearly': return 6;
    case 'annual': return 12;
    case 'maturity': return terms.termMonths;
    case 'custom':
      if (terms.customMonths && Number.isSafeInteger(terms.customMonths) && terms.customMonths > 0) {
        return terms.customMonths;
      }
  }
  throw new RangeError('Invalid payout interval');
}

function validate(deposit: FdDeposit): string {
  const { principalPaise, terms, start } = deposit;
  if (!Number.isSafeInteger(principalPaise) || principalPaise <= 0) {
    throw new RangeError('Invalid principal in paise');
  }
  if (!Number.isSafeInteger(terms.rateBps) || terms.rateBps <= 0) {
    throw new RangeError('Invalid annual rate in basis points');
  }
  if (!Number.isSafeInteger(terms.termMonths) || terms.termMonths <= 0) {
    throw new RangeError('Invalid term in months');
  }
  return anniversary(start, terms.termMonths);
}

// Keep fractional months as a ratio so even half-paise ties round exactly.
function interest(deposit: FdDeposit, monthUnits: number, unitsPerMonth = 1): number {
  const numerator = BigInt(deposit.principalPaise) * BigInt(deposit.terms.rateBps) * BigInt(monthUnits);
  const denominator = 120_000n * BigInt(unitsPerMonth);
  const paise = Number((numerator + denominator / 2n) / denominator);
  if (!Number.isSafeInteger(paise)) throw new RangeError('Interest exceeds safe paise range');
  return paise;
}

export function schedule(deposit: FdDeposit): { due: string; estimatedPaise: number }[] {
  validate(deposit);
  const interval = intervalMonths(deposit.terms);
  const payments = [];
  let elapsed = 0;
  while (elapsed < deposit.terms.termMonths) {
    const months = Math.min(interval, deposit.terms.termMonths - elapsed);
    elapsed += months;
    payments.push({
      due: anniversary(deposit.start, elapsed),
      estimatedPaise: interest(deposit, months),
    });
  }
  return payments;
}

export function estimate(deposit: FdDeposit, today = getTodayLocalISO()): { months: number; interestPaise: number } {
  const maturity = validate(deposit);
  const current = calendarDate(today);
  const { start, terms } = deposit;
  if (today <= start) return { months: 0, interestPaise: 0 };
  if (today >= maturity) {
    return { months: terms.termMonths, interestPaise: interest(deposit, terms.termMonths) };
  }

  const initial = calendarDate(start);
  let whole = (current.getUTCFullYear() - initial.getUTCFullYear()) * 12
    + current.getUTCMonth() - initial.getUTCMonth();
  if (anniversary(start, whole) > today) whole--;

  const previous = Date.parse(anniversary(start, whole));
  const next = Date.parse(anniversary(start, whole + 1));
  const days = (next - previous) / 86_400_000;
  const elapsedDays = (current.getTime() - previous) / 86_400_000;
  return {
    months: whole + elapsedDays / days,
    interestPaise: interest(deposit, whole * days + elapsedDays, days),
  };
}

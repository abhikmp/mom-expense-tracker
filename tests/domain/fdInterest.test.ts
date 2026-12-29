import { describe, expect, it } from 'vitest';
import { anniversary, estimate, schedule } from '../../src/domain/fdInterest';
import {
  annual50k, atMaturity, customFourMonths, fiveMonthQuarterly, halfYearly,
  invalidCustomInterval, monthly50k, october40k, sixPayments,
} from './fdFixtures';

describe('FD calendar and interest', () => {
  it('clamps to February and recovers the original day in March', () => {
    expect(anniversary('2024-01-31', 1)).toBe('2024-02-29')
    expect(anniversary('2024-01-31', 2)).toBe('2024-03-31')
    expect(anniversary('2024-02-29', 12)).toBe('2025-02-28')
  });

  it('rounds monthly credits independently', () => {
    expect(schedule(monthly50k).map(p => p.estimatedPaise)).toEqual(Array(12).fill(29167))
  });

  it('uses each deposit’s own maturity', () => {
    expect(schedule(annual50k)[0]).toEqual({due: '2027-04-01', estimatedPaise: 350000})
    expect(schedule(october40k)[0].due).toBe('2027-10-01')
  });

  it('estimates whole and partial months up to maturity', () => {
    expect(estimate(october40k, '2027-04-01')).toEqual({months: 6, interestPaise: 140000})
    expect(estimate(annual50k, '2027-03-31').interestPaise).toBe(349059)
    expect(estimate(annual50k, '2028-01-01').months).toBe(12)
  });

  it('ends a partial quarter at maturity', () => {
    expect(schedule(fiveMonthQuarterly).map(p => p.due)).toEqual(['2026-07-01','2026-09-01'])
  });

  it('uses half-yearly, maturity and custom intervals', () => {
    expect(schedule(halfYearly).map(p => p.due)).toEqual(['2026-10-01','2027-04-01'])
    expect(schedule(atMaturity)).toHaveLength(1)
    expect(schedule(customFourMonths)).toHaveLength(3)
  });

  it('rejects a zero custom interval', () => {
    expect(() => schedule(invalidCustomInterval)).toThrow()
  });

  it('rounds the estimate once and pays only the remaining months in the last interval', () => {
    expect(estimate(monthly50k, '2027-04-01').interestPaise).toBe(350000);
    expect(schedule(fiveMonthQuarterly)[1].estimatedPaise).toBe(58333);
    expect(schedule(sixPayments).slice(0, 6).map(p => p.estimatedPaise)).toEqual(Array(6).fill(30000));
  });

  it('uses the actual days between clamped anniversaries', () => {
    const deposit = { ...monthly50k, start: '2024-01-31' };
    expect(schedule(deposit).slice(0, 2).map(p => p.due)).toEqual(['2024-02-29', '2024-03-31']);
    expect(estimate(deposit, '2024-03-15').months).toBeCloseTo(1 + 15 / 31, 12);
    expect(estimate(deposit, '2024-01-30')).toEqual({ months: 0, interestPaise: 0 });
  });

  it.each(['2025-02-29', '2026-04-31', '2026-4-01'])('rejects invalid dates including %s', date => {
    expect(() => anniversary(date, 1)).toThrow();
    expect(() => estimate(annual50k, date)).toThrow();
  });

  it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid terms and rates including %s', value => {
    expect(() => schedule({ ...annual50k, terms: { ...annual50k.terms, termMonths: value } })).toThrow();
    expect(() => estimate({ ...annual50k, terms: { ...annual50k.terms, rateBps: value } }, '2026-05-01')).toThrow();
    expect(() => schedule({ ...customFourMonths, terms: { ...customFourMonths.terms, customMonths: value } })).toThrow();
  });

  it('rejects invalid principal and unsafe interest', () => {
    for (const principalPaise of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => schedule({ ...annual50k, principalPaise })).toThrow();
    }
    const deposit = { ...annual50k, principalPaise: Number.MAX_SAFE_INTEGER, terms: { ...annual50k.terms, rateBps: 10001 } };
    expect(() => schedule(deposit)).toThrow();
    expect(() => estimate(deposit, '2027-04-01')).toThrow();
  });
});

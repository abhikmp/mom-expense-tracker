import type { FdDeposit, FdTerms } from '../../src/domain/fdTypes';

function deposit(id: string, terms: Partial<FdTerms> = {}): FdDeposit {
  return {
    id,
    accountId: 'fd',
    start: '2026-04-01',
    principalPaise: 5_000_000,
    fundingId: `funding-${id}`,
    terms: {
      rateBps: 700,
      termMonths: 12,
      schedule: 'annual',
      recipientId: null,
      ...terms,
    },
  };
}

export const annual50k = deposit('annual50k');
export const october40k = {
  ...deposit('october40k'),
  start: '2026-10-01',
  principalPaise: 4_000_000,
};
export const monthly50k = deposit('monthly50k', { schedule: 'monthly' });
export const fiveMonthQuarterly = deposit('fiveMonthQuarterly', { schedule: 'quarterly', termMonths: 5 });
export const halfYearly = deposit('halfYearly', { schedule: 'half-yearly' });
export const atMaturity = deposit('atMaturity', { schedule: 'maturity' });
export const customFourMonths = deposit('customFourMonths', { schedule: 'custom', customMonths: 4 });
export const invalidCustomInterval = deposit('invalidCustomInterval', { schedule: 'custom', customMonths: 0 });
export const sixPayments = deposit('sixPayments', { schedule: 'monthly', rateBps: 720, recipientId: 'savings' });

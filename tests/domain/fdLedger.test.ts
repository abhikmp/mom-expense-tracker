import { expect, it } from 'vitest';
import {
  computeAccountBalancePaise,
  computeNetTransactionsPaise,
  computeTotalActiveBalancePaise,
} from '../../src/domain/calculations';
import { accountHistory, fund } from '../../src/domain/fdLedger';
import type { FdState } from '../../src/domain/fdTypes';
import type { BankAccount, Transaction } from '../../src/domain/types';
import { annual50k, october40k } from './fdFixtures';

const today = '2026-12-28';
const savings: BankAccount = {
  id: 'savings', name: 'Savings', startingBalancePaise: 10000000, archived: false, createdAt: today,
};
const fd: BankAccount = {
  ...savings, id: 'fd', name: 'Annual FD', startingBalancePaise: 0, fd: annual50k.terms,
};
const base: FdState = { accounts: [savings, fd], deposits: [], transactions: [], payments: [] };
const transfer = { deposit: annual50k, sourceId: savings.id };
const ordinaryExpense: Transaction[] = [{
  id: 'expense', type: 'expense', direction: 'outgoing', amountPaise: 25000,
  accountId: savings.id, categoryId: null, mode: 'Cash', note: '',
  date: today, createdAt: today, updatedAt: today,
}];

it('shares one movement between both histories and conserves the total', () => {
  const moved = fund(base, transfer, today);
  expect(computeAccountBalancePaise(savings, moved.transactions)).toBe(5000000)
  expect(computeAccountBalancePaise(fd, moved.transactions)).toBe(5000000)
  expect(computeTotalActiveBalancePaise(moved.accounts, moved.transactions)).toBe(10000000)
  expect(accountHistory(moved.transactions, savings.id)).toHaveLength(1)
  expect(accountHistory(moved.transactions, fd.id)).toHaveLength(1)
  expect(moved.transactions).toHaveLength(1)
  expect(moved.transactions[0].id).toBe(annual50k.fundingId);
  expect(moved.payments).toEqual([]);
});

it('adds outside funds to a new FD only', () => {
  const outside = fund({ ...base, accounts: [savings] }, { deposit: annual50k, newAccount: fd }, today);
  expect(computeTotalActiveBalancePaise(outside.accounts, outside.transactions)).toBe(15000000)
  expect(accountHistory(outside.transactions, savings.id)).toEqual([]);
});

it('rejects overdrafts and future dates', () => {
  const overdraw = { ...transfer, deposit: { ...annual50k, principalPaise: 10000001 } };
  const futureDeposit = { deposit: { ...annual50k, start: '2027-01-01' } };
  expect(() => fund(base, overdraw, today)).toThrow()
  expect(() => fund(base, futureDeposit, today)).toThrow()
});

it('preserves the ordinary expense sign', () => {
  expect(computeNetTransactionsPaise(savings.id, ordinaryExpense)).toBe(-25000)
});

it('uses the current balance for a backdated transfer', () => {
  const later: Transaction = {
    ...ordinaryExpense[0], type: 'deposit', direction: 'incoming', amountPaise: 5000000,
  };
  const moved = fund({ ...base, accounts: [{ ...savings, startingBalancePaise: 0 }, fd],
    transactions: [later] }, transfer, today);
  expect(moved.transactions[1].date).toBe(annual50k.start);
  expect(computeNetTransactionsPaise(savings.id, moved.transactions)).toBe(0);
});

it('takes independent scheme snapshots for top-ups', () => {
  const first = fund(base, transfer, today);
  const next = fund(first, { deposit: { ...october40k, terms: { ...october40k.terms, rateBps: 800 } } }, today);
  expect(next.deposits[1].terms).toEqual(fd.fd);
  expect(next.deposits[1].terms).not.toBe(fd.fd);
  expect(next.deposits[0].start).toBe(annual50k.start);
  expect(next.deposits[1].start).toBe(october40k.start);
  expect(() => fund(first, transfer, today)).toThrow();
});

it('records retained opening interest separately and only once', () => {
  const opened = fund(base, { ...transfer, existingFd: true, includedInterest: true, retainedPaise: 180000 }, today);
  expect(opened.deposits[0].principalPaise).toBe(5000000);
  expect(opened.transactions.map(tx => tx.fd?.kind)).toEqual(['funding', 'interest']);
  expect(computeAccountBalancePaise(fd, opened.transactions)).toBe(5180000);
  expect(computeAccountBalancePaise(savings, opened.transactions)).toBe(5000000);
});

it('checks account availability, names, principal and calendar dates', () => {
  expect(() => fund({ ...base, accounts: [{ ...savings, archived: true }, fd] }, transfer, today)).toThrow();
  expect(() => fund({ ...base, accounts: [savings, { ...fd, deleted: true }] }, transfer, today)).toThrow();
  const newAccount = { ...fd, name: ' savings ' };
  expect(() => fund({ ...base, accounts: [savings] }, { deposit: annual50k, newAccount }, today)).toThrow();
  expect(() => fund(base, { deposit: { ...annual50k, start: '2026-02-30' } }, today)).toThrow();
  expect(() => fund(base, { deposit: { ...annual50k, principalPaise: 0 } }, today)).toThrow();
});

import { expect, it } from 'vitest';
import {
  computeAccountBalancePaise,
  computeNetTransactionsPaise,
  computeTotalActiveBalancePaise,
} from '../../src/domain/calculations';
import { accountHistory, fund, maturities, postDue } from '../../src/domain/fdLedger';
import type { FdState } from '../../src/domain/fdTypes';
import type { BankAccount, Transaction } from '../../src/domain/types';
import { annual50k, october40k, sixPayments } from './fdFixtures';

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

const monthly = { ...fd, fd: sixPayments.terms };
const monthlyBase = { ...base, accounts: [savings, monthly] };
const existing = { deposit: sixPayments, existingFd: true };

it('only allows replacing an unavailable payout destination with an active one or the FD', () => {
  const replacement = { ...existing, replacementRecipientId: null };
  expect(() => fund(monthlyBase, replacement, today)).toThrow('Only an unavailable interest destination');
  const deleted = { ...monthlyBase, accounts: [{ ...savings, deleted: true }, monthly] };
  expect(() => fund(deleted, { ...replacement, replacementRecipientId: savings.id }, today))
    .toThrow('An active Savings account is required');
  const funded = fund(deleted, replacement, today);
  expect(funded.accounts[1].fd?.recipientId).toBeNull();
  expect(funded.deposits[0].terms.recipientId).toBeNull();
  expect(monthly.fd.recipientId).toBe(savings.id);
});

function savingsDelta(state: FdState) {
  return computeAccountBalancePaise(savings, state.transactions) - savings.startingBalancePaise;
}

it('catches up six monthly credits and limits inclusion to setup', () => {
  const today = '2026-10-01';
  const caughtUp = fund(monthlyBase, existing, today);
  const included = fund(monthlyBase, { ...existing, includedInterest: true }, today);
  expect(caughtUp.payments).toHaveLength(6)
  expect(savingsDelta(caughtUp)).toBe(180000)
  expect(savingsDelta(included)).toBe(0)
  expect(included.payments.every(p => p.status === 'included')).toBe(true)
  expect(postDue(caughtUp, today)).toEqual(caughtUp)
  expect(savingsDelta(postDue(included, '2026-11-01'))).toBe(30000);
});

it('posts each annual deposit at its own maturity', () => {
  const first = fund(base, { deposit: annual50k }, today);
  const both = fund(first, { deposit: october40k }, today);
  const april = postDue(both, '2027-04-01');
  expect(april.payments.map(p => p.estimatedPaise)).toEqual([350000])
  expect(maturities(april, '2027-04-01').map(d => d.id)).toEqual([annual50k.id])
  const october = postDue(april, '2027-10-01');
  expect(october.payments.map(p => p.estimatedPaise)).toEqual([350000, 280000])
});

it('preserves pending payments and stops at early closure', () => {
  const today = '2026-05-01';
  const opened = fund(monthlyBase, existing, today);
  const pending: FdState = {
    ...opened,
    payments: [{ ...opened.payments[0], status: 'pending', transactionId: undefined }],
    transactions: opened.transactions.filter(tx => tx.fd?.kind === 'funding'),
  };
  expect(postDue(pending, today)).toEqual(pending)
  const closedEarly = { ...opened, deposits: [{ ...opened.deposits[0], closedOn: today }] };
  expect(postDue(closedEarly, '2027-05-01')).toEqual(closedEarly)
  expect(maturities(closedEarly, '2027-05-01')).toEqual([]);
});

it('counts retained opening interest once alongside included credits', () => {
  const account = { ...monthly, fd: { ...sixPayments.terms, recipientId: null } };
  const opened = fund({ ...base, accounts: [savings, account] }, {
    ...existing, retainedPaise: 180000, includedInterest: true,
  }, '2026-10-01');
  const retainedOpeningBalancePaise = computeAccountBalancePaise(account, opened.transactions);
  expect(retainedOpeningBalancePaise).toBe(5180000)
  expect(opened.payments).toHaveLength(6);
  expect(opened.payments.map(p => p.openingAllocation?.amountPaise)).toEqual(Array(6).fill(30000));
  expect(computeAccountBalancePaise(account, postDue(opened, '2026-11-01').transactions)).toBe(5210000);
});

it.each([
  { retainedPaise: 180000, includedCount: 6, credits: [] },
  { retainedPaise: 45000, includedCount: 1, credits: [15000, 30000, 30000, 30000, 30000] },
])('allocates $retainedPaise retained paise to the earliest FD payments', ({
  retainedPaise, includedCount, credits,
}) => {
  const account = { ...monthly, fd: { ...sixPayments.terms, recipientId: null } };
  const opened = fund({ ...base, accounts: [savings, account] }, {
    ...existing, retainedPaise, includedInterest: false,
  }, '2026-10-01');
  expect(computeAccountBalancePaise(account, opened.transactions)).toBe(5180000);
  expect(opened.payments.map(p => p.estimatedPaise)).toEqual(Array(6).fill(30000));
  expect(opened.payments.map(p => p.status)).toEqual([
    ...Array(includedCount).fill('included'), ...Array(credits.length).fill('scheduled'),
  ]);
  expect(opened.deposits[0].terms.recipientId).toBeNull();
  const openingId = sixPayments.fundingId + '-retained';
  const allocations = includedCount === 6 ? Array(6).fill(30000) : [30000, 15000, 0, 0, 0, 0];
  expect(opened.payments.map(p => p.openingAllocation)).toEqual(
    allocations.map(amountPaise => amountPaise ? { transactionId: openingId, amountPaise } : undefined),
  );
  expect(opened.transactions.filter(tx => tx.id === openingId).map(tx => tx.amountPaise)).toEqual([retainedPaise]);
  const posted = opened.transactions.filter(tx => tx.fd?.paymentId);
  expect(posted.map(tx => tx.amountPaise)).toEqual(credits);
  expect(opened.payments.map(p => p.transactionId)).toEqual([
    ...Array(includedCount).fill(undefined), ...posted.map(tx => tx.id),
  ]);
  expect(posted.map(tx => tx.date)).toEqual(opened.payments.slice(includedCount).map(p => p.due));
  expect(postDue(opened, '2026-10-01')).toEqual(opened);
  expect(computeAccountBalancePaise(account, postDue(opened, '2026-11-01').transactions)).toBe(5210000);
});

it('keeps retained opening interest separate from Savings payouts', () => {
  const opened = fund(monthlyBase, { ...existing, retainedPaise: 180000 }, '2026-10-01');
  expect(computeAccountBalancePaise(monthly, opened.transactions)).toBe(5180000);
  expect(savingsDelta(opened)).toBe(180000);
  expect(opened.deposits[0].terms.recipientId).toBe(savings.id);
  expect(opened.payments.every(p => !p.openingAllocation)).toBe(true);
});

it('caps historical payments and keeps a mature deposit outstanding', () => {
  const today = '2027-05-01';
  const existingMatured = fund(monthlyBase, existing, today);
  expect(existingMatured.payments).toHaveLength(12)
  expect(maturities(existingMatured, today)).toHaveLength(1)
  expect(postDue(existingMatured, '2028-05-01')).toEqual(existingMatured);
});

it('interleaves credits across deposits in calendar order', () => {
  const later = { ...october40k, start: '2026-04-15' };
  const first = fund(monthlyBase, { deposit: later }, later.start);
  const both = fund(first, { deposit: sixPayments }, later.start);
  const posted = postDue(both, '2026-06-15');
  const dates = ['2026-05-01', '2026-05-15', '2026-06-01', '2026-06-15'];
  expect(posted.payments.map(p => p.due)).toEqual(dates);
  expect(accountHistory(posted.transactions, savings.id).map(tx => tx.date)).toEqual(dates);
});

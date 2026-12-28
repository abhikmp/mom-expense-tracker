import { expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/domain/types';
import type { FdState } from '../../src/domain/fdTypes';
import { fund, postDue } from '../../src/domain/fdLedger';
import { review } from '../../src/domain/fdReview';
import { validateBackupPayload } from '../../src/domain/validation';
import { buildBackupPayload } from '../../src/export/backup';
import { buildBalancesCsv, buildPassbookCsv } from '../../src/export/csv';
import { openAppDb, loadAppState, restoreBackupAtomic } from '../../src/storage/db';
import { sixPayments } from '../domain/fdFixtures';

const today = '2026-10-01';
const savings = { id: 'savings', name: 'Savings', startingBalancePaise: 5_000_000,
  archived: false, createdAt: '2026-04-01T00:00:00Z' };
const fd = { ...savings, id: 'fd', name: 'Scheme', startingBalancePaise: 0, fd: sixPayments.terms };
const empty: FdState = { accounts: [savings], transactions: [], deposits: [], payments: [] };
const backup = (state: FdState) => buildBackupPayload({ ...state, categories: [], settings: DEFAULT_SETTINGS });
const initial = postDue(fund(empty, { deposit: sixPayments, newAccount: fd, sourceId: savings.id }, today), today);
const pendingId = initial.payments[1].id;
const confirmed = review(initial, { type: 'payment', paymentId: initial.payments[0].id,
  status: 'confirmed', included: false, actualPaise: 31000, actualDate: '2026-05-02' }, today).next;
const pending = review(confirmed, { type: 'payment', paymentId: pendingId, status: 'pending', included: false }, today).next;
const original = review(pending, { type: 'payment', paymentId: initial.payments[2].id,
  status: 'included', included: true }, today).next;
const withFd = backup(original);

it('round trips review history and keeps pending payments out of catch-up', async () => {
  const savingsOnly = backup(empty);
  expect(savingsOnly.schemaVersion).toBe(1);
  expect(withFd.schemaVersion).toBe(2);
  const db = await openAppDb('backup-round-trip');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 9, 1));
    const restored = await restoreBackupAtomic(db, JSON.parse(JSON.stringify(withFd)));
    expect(restored.payments).toEqual(original.payments);
    expect(postDue(restored, today).payments.find(p => p.id === pendingId)?.status).toBe('pending');
    expect((await loadAppState(db, today)).payments).toEqual(original.payments);
    expect((await restoreBackupAtomic(db, savingsOnly)).payments).toEqual([]);
  } finally {
    vi.useRealTimers();
    db.close();
  }
});

it('rejects orphan and duplicate credits and preserves storage after a broken transfer', async () => {
  const orphanPayment = { ...withFd, deposits: [] };
  expect(validateBackupPayload(orphanPayment).valid).toBe(false);
  const duplicateDueDate = { ...withFd, payments: [...original.payments, { ...original.payments[1], id: 'copy' }] };
  expect(validateBackupPayload(duplicateDueDate).valid).toBe(false);
  const brokenTransfer = structuredClone(withFd);
  brokenTransfer.transactions[0].fd!.effects.pop();
  expect(validateBackupPayload(brokenTransfer).valid).toBe(false);
  const db = await openAppDb('backup-rollback');
  try {
    await restoreBackupAtomic(db, backup(empty));
    const beforeInvalidRestore = await loadAppState(db);
    await expect(restoreBackupAtomic(db, brokenTransfer)).rejects.toThrow();
    const afterInvalidRestore = await loadAppState(db);
    expect(afterInvalidRestore).toEqual(beforeInvalidRestore);
  } finally { db.close(); }
});

it('exports one row per payment with actuals and net account balances', () => {
  const passbookCsv = buildPassbookCsv(original, fd.id);
  expect(passbookCsv).toContain('Already included');
  expect(passbookCsv).toContain('Pending');
  expect(passbookCsv).toContain('310.00');
  const balances = buildBalancesCsv(original.accounts, original.transactions, today);
  const exportedBalancePaise = Number(balances.split('\r\n')[1].split(',')[3]) * 100;
  const expectedBalancePaise = 121000;
  expect(exportedBalancePaise).toBe(expectedBalancePaise);
});

function valid(state: FdState) {
  return validateBackupPayload(JSON.parse(JSON.stringify(backup(state)))).valid;
}

it('checks amounts, dates, identities and reciprocal links in live and historical records', () => {
  const corruptions: ((s: FdState) => void)[] = [
    s => { s.deposits.push(s.deposits[0]); },
    s => { s.payments.splice(1, 1); },
    s => { s.payments[1].id = s.payments[0].id; },
    s => { s.deposits[0].start = '2026-04-31'; },
    s => { s.payments[0].history[0].date = '2026-02-29'; },
    s => { s.payments[0].history[0].estimatedPaise = 1.5; },
    s => { s.payments[0].actualPaise = Number.MAX_SAFE_INTEGER + 1; },
    s => { s.transactions[1].fd!.effects[0].deltaPaise++; },
    s => { s.transactions[1].fd!.paymentId = pendingId; },
    s => { s.payments[1].transactionId = s.payments[0].transactionId; },
    s => { s.payments[3].due = '2026-08-02'; },
    s => { s.accounts[0].archived = true; },
    s => { s.accounts[0].startingBalancePaise = Number.MAX_SAFE_INTEGER; },
  ];
  for (const change of corruptions) {
    const state = structuredClone(original);
    change(state);
    expect(valid(state), String(change)).toBe(false);
  }
});

it('checks retained shares, including partial payments, without charging them twice', () => {
  const terms = { ...sixPayments.terms, recipientId: null };
  const state = fund(empty, { deposit: sixPayments, newAccount: { ...fd, fd: terms },
    existingFd: true, retainedPaise: 45000 }, today);
  expect(valid(state)).toBe(true);
  const rows = buildPassbookCsv(state, fd.id).split('\r\n').slice(1);
  expect(rows.reduce((sum, row) => sum + Number(row.split(',')[8]), 0)).toBe(51800);
  const revised = review(state, { type: 'payment', paymentId: pendingId, status: 'pending', included: false }, today).next;
  expect(valid(revised)).toBe(true);
  state.payments[1].openingAllocation!.amountPaise++;
  expect(valid(state)).toBe(false);
});

it('keeps manual links and their reversals, including empty effects for opening receipts', () => {
  for (const source of ['manual', 'included'] as const) {
    const state = structuredClone(original);
    const manual = { ...state.transactions[1], id: 'manual', fd: undefined, mode: 'Cash',
      amountPaise: 30000, date: state.payments[2].due };
    state.transactions.push(manual);
    const linked = review(state, { type: 'link', paymentId: state.payments[2].id,
      transactionId: manual.id, source }, today).next;
    expect(valid(linked)).toBe(true);
    const reversed = review(linked, { type: 'reverse', depositId: sixPayments.id }, today).next;
    expect(valid(reversed)).toBe(true);
    reversed.transactions.find(t => t.fd?.kind === 'reversal')!.fd!.effects[0].deltaPaise++;
    expect(valid(reversed)).toBe(false);
  }
});

it('retains stable identities after rematching and accepts historical archived destinations', () => {
  const shifted = review(original, { type: 'correct', depositId: sixPayments.id,
    replacement: { start: '2026-04-02' }, matches: {
      [original.payments[0].id]: '2026-05-02', [pendingId]: '2026-06-02', [original.payments[2].id]: 'separate',
    } }, today).next;
  expect(shifted.payments.find(p => p.id === pendingId)?.due).toBe('2026-06-02');
  expect(valid(shifted)).toBe(true);
  const mature = structuredClone(postDue(original, '2027-04-01'));
  mature.accounts[0].archived = true;
  mature.accounts[0].deleted = true;
  expect(valid(mature)).toBe(true);
});

it('round trips corrected and reversed renewals and withdrawals with their snapshots', () => {
  const date = '2027-05-01';
  const renewal = { deposit: { ...sixPayments, id: 'next', fundingId: 'next-funding' } };
  for (const renew of [true, false]) {
    const settled = review(original, { type: 'settle', depositId: sixPayments.id, date: '2027-04-01',
      amountPaise: 5000000, destinationId: renew ? fd.id : savings.id, renewal: renew ? renewal : undefined }, date).next;
    const settlementId = settled.deposits[0].settlementId!;
    const revised = review(settled, { type: 'correct', settlementId,
      replacement: { date: '2027-04-02', amountPaise: 4999000 } }, date).next;
    expect(valid(revised)).toBe(true);
    const reversed = review(revised, { type: 'reverse', settlementId }, date).next;
    expect(valid(reversed)).toBe(true);
    revised.transactions.find(t => t.id === settlementId)!.fd!.effects[1].deltaPaise++;
    expect(valid(revised)).toBe(false);
  }
});

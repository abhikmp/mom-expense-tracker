import { expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/domain/types';
import type { FdState } from '../../src/domain/fdTypes';
import { accountHistory, fund, postDue } from '../../src/domain/fdLedger';
import { review } from '../../src/domain/fdReview';
import { validateBackupPayload } from '../../src/domain/validation';
import { buildBackupPayload } from '../../src/export/backup';
import { buildBalancesCsv, buildPassbookCsv, buildTransactionsCsv } from '../../src/export/csv';
import { openAppDb, loadAppState, loadSecurityRecord, restoreBackupAtomic, saveSecurityRecord } from '../../src/storage/db';
import { annual50k, sixPayments } from '../domain/fdFixtures';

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

it('protects passbook identifiers, account names and both kinds of notes', () => {
  const deposit = { ...sixPayments, id: '=1+1' };
  const account = { ...savings, name: '+Savings' };
  const state = postDue(fund({ ...empty, accounts: [account] },
    { deposit, newAccount: fd, sourceId: account.id }, today), today);
  state.payments[0].note = '@payment';
  state.transactions[0].note = '-funding';
  const csv = buildPassbookCsv(state, fd.id);
  expect(csv).toContain(`,Interest,"'=1+1",`);
  expect(csv).toContain(`,"'+Savings",300.00,Scheme,"'@payment"`);
  expect(csv).toContain(`,FD funding,"'=1+1",`);
  expect(csv).toContain(`,Scheme,50000.00,"'+Savings","'-funding"`);
});

it('exports one row per payment with actuals and net account balances', () => {
  const passbookCsv = buildPassbookCsv(original, fd.id);
  expect(passbookCsv).toContain('Already included');
  expect(passbookCsv).toContain('Pending');
  expect(passbookCsv).toContain('310.00');
  const rows = passbookCsv.split('\r\n').slice(1).map(row => row.split(','));
  expect(rows).toHaveLength(7);
  expect(rows.filter(r => r[1] === 'Interest').map(r => r.slice(3, 9))).toEqual([
    ['2026-10-01', 'Scheduled credit', '300.00', '', 'Savings', '300.00'],
    ['2026-09-01', 'Scheduled credit', '300.00', '', 'Savings', '300.00'],
    ['2026-08-01', 'Scheduled credit', '300.00', '', 'Savings', '300.00'],
    ['2026-07-01', 'Already included', '300.00', '300.00', 'Savings', '0.00'],
    ['2026-06-01', 'Pending', '300.00', '', 'Savings', '0.00'],
    ['2026-05-01', 'Confirmed', '300.00', '310.00', 'Savings', '310.00'],
  ]);
  expect(rows[6].slice(7, 10)).toEqual(['Scheme', '50000.00', 'Savings']);
  const balances = buildBalancesCsv(original.accounts, original.transactions, today);
  const exportedBalancePaise = Number(balances.split('\r\n')[1].split(',')[3]) * 100;
  const expectedBalancePaise = 121000;
  expect(exportedBalancePaise).toBe(expectedBalancePaise);
});

it('rolls back cleared stores and epoch when catch-up alone overflows the balance', async () => {
  const db = await openAppDb('backup-overflow');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 10, 1));
    const pin = { algorithm: 'PBKDF2-SHA256' as const, iterations: 100000, saltB64: 'YQ==', hashB64: 'Yg==' };
    const lock = { key: 'lock' as const, pinHash: pin, masterPasswordHash: pin, updatedAt: '2026-10-01T00:00:00Z' };
    await saveSecurityRecord(db, lock);
    const previous = await loadAppState(db);
    await restoreBackupAtomic(db, withFd, previous.dataEpoch);
    const before = await loadAppState(db);
    expect(before.dataEpoch).not.toBe(previous.dataEpoch);
    expect(await loadSecurityRecord(db)).toEqual(lock);
    const incoming = fund(empty, { deposit: sixPayments, newAccount: fd, sourceId: savings.id }, sixPayments.start);
    const payload = structuredClone(backup(incoming));
    payload.accounts[0].startingBalancePaise = Number.MAX_SAFE_INTEGER;
    expect(validateBackupPayload(payload).valid).toBe(true);
    await expect(restoreBackupAtomic(db, payload, before.dataEpoch)).rejects.toThrow('Unsafe balance after restore');
    const after = await loadAppState(db);
    expect(after.dataEpoch).toBe(before.dataEpoch);
    expect(after).toEqual(before);
    expect(await loadSecurityRecord(db)).toEqual(lock);
  } finally {
    vi.useRealTimers();
    db.close();
  }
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

it('restores the original retained allocation once after reversing withdrawal and funding', () => {
  const due = '2027-04-01';
  const deposited = fund(empty, { deposit: annual50k, newAccount: { ...fd, fd: annual50k.terms },
    existingFd: true, retainedPaise: 350000 }, due);
  const withdrawn = review(deposited, { type: 'settle', depositId: annual50k.id,
    destinationId: savings.id, amountPaise: 5350000 }, due).next;
  const reopened = review(withdrawn, { type: 'reverse', settlementId: withdrawn.deposits[0].settlementId! }, due).next;
  const reversed = review(reopened, { type: 'reverse', depositId: annual50k.id }, due).next;
  expect(valid(reversed)).toBe(true);
  reversed.payments[0].history.at(-1)!.openingAllocation!.amountPaise++;
  expect(valid(reversed)).toBe(false);
});

it('exports the original confirmed payment and its reversal exactly once', () => {
  const reversed = review(confirmed, { type: 'reverse', depositId: sixPayments.id }, today).next;
  const rows = buildPassbookCsv(reversed, fd.id).split('\r\n').slice(1).map(row => row.split(','));
  expect(rows.filter(row => row[1] === 'Interest')).toHaveLength(6);
  expect(rows.filter(row => row[1] === 'FD interest' || row[4] === 'Not paid')).toHaveLength(0);
  expect(rows.find(row => row[3] === '2026-05-01')?.slice(0, 9)).toEqual([
    '2026-05-02', 'Interest', sixPayments.id, '2026-05-01', 'Confirmed', '300.00', '310.00', 'Savings', '310.00',
  ]);
  expect(rows.filter(row => row[1] === 'FD reversal' && row[8] === '-310.00')).toHaveLength(1);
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
    if (source === 'included') {
      const history = accountHistory(linked.transactions, savings.id);
      expect(history.filter(tx => tx.id === manual.id)).toHaveLength(1);
      expect(buildTransactionsCsv(history, linked.accounts, [], savings.id)).toContain('Cash,300.00,0.00');
    }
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

const annual = fund(empty, { deposit: annual50k, newAccount: { ...fd, fd: annual50k.terms } }, today);
const maturity = '2027-04-01';
const renewed = review(annual, { type: 'settle', depositId: annual50k.id, date: maturity,
  amountPaise: 5350000, destinationId: fd.id,
  renewal: { deposit: { ...annual50k, id: 'next', fundingId: 'renew' } } }, maturity).next;

it('rejects a premature renewal even without any due payments', () => {
  const state = structuredClone(renewed);
  state.deposits[0].closedOn = state.deposits[1].start = '2026-05-01';
  state.payments = [];
  state.transactions = state.transactions.filter(t => t.fd?.kind !== 'interest');
  const tx = state.transactions.find(t => t.id === 'renew')!;
  tx.date = '2026-05-01';
  tx.amountPaise = state.deposits[1].principalPaise = 5000000;
  tx.fd!.effects[0].deltaPaise = -5000000;
  tx.fd!.effects[1].deltaPaise = 5000000;
  expect(valid(state)).toBe(false);
});

const early = review(annual, { type: 'closeEarly', settlements: [{ depositId: annual50k.id,
  date: today, amountPaise: 5000000, destinationId: savings.id }] }, today).next;

it('rejects a mislabeled early withdrawal', () => {
  const state = structuredClone(early);
  state.transactions.find(t => t.fd?.kind === 'withdrawal')!.fd!.early = false;
  expect(valid(state)).toBe(false);
});

it('rejects a balanced difference with a false principal or missing retained interest', () => {
  for (const source of [early, renewed]) {
    const state = structuredClone(source);
    const tx = state.transactions.find(t => t.id === state.deposits[0].settlementId)!;
    tx.fd!.effects[0].deltaPaise = source === early ? -100 : -5000000;
    tx.fd!.differencePaise = tx.amountPaise + tx.fd!.effects[0].deltaPaise;
    expect(valid(state)).toBe(false);
  }
});

it('keeps the original settlement after approved principal and retained credit corrections', () => {
  const changed = review(renewed, { type: 'correct', depositId: annual50k.id,
    replacement: { principalPaise: 4000000 } }, '2027-04-02').next;
  expect(valid(changed)).toBe(true);
  const revised = review(changed, { type: 'payment', paymentId: changed.payments[0].id,
    status: 'pending', included: false }, '2027-04-03').next;
  expect(valid(revised)).toBe(true);
  const tx = revised.transactions.find(t => t.id === 'renew')!;
  tx.fd!.effects[0].deltaPaise = -100;
  tx.fd!.differencePaise = tx.amountPaise - 100;
  expect(valid(revised)).toBe(false);
});

it('uses the original schedule when a later start correction replaces retained payments', () => {
  const corrected = review(renewed, { type: 'correct', depositId: annual50k.id,
    replacement: { start: '2026-03-01' } }, '2027-04-03').next;
  expect(corrected.payments[0].due).toBe('2027-03-01');
  expect(valid(corrected)).toBe(true);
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

const retained = { ...sixPayments, terms: { ...sixPayments.terms, recipientId: null } };
const posted = postDue(fund(empty, { deposit: retained, newAccount: { ...fd, fd: retained.terms } }, today), today);
const beforeClose = review(posted, { type: 'payment', paymentId: posted.payments[0].id,
  status: 'pending', included: false }, today).next;
const closed = review(beforeClose, { type: 'closeEarly', settlements: [{ depositId: retained.id,
  date: today, amountPaise: 5000000, destinationId: savings.id }] }, today).next;
const mixed = review(closed, { type: 'payment', paymentId: posted.payments[1].id,
  status: 'pending', included: false }, today).next;

it('uses the five credits held between two same-day pending reviews', () => {
  expect(valid(mixed)).toBe(true);
  expect(mixed.transactions.find(t => t.fd?.kind === 'withdrawal')!.fd!.effects[0].deltaPaise).toBe(-5150000);
});

it.each([5120000, 5180000])('rejects the wrong same-day debit %i even with a balanced difference', debit => {
  const state = structuredClone(mixed);
  const tx = state.transactions.find(t => t.fd?.kind === 'withdrawal')!;
  tx.fd!.effects[0].deltaPaise = -debit;
  tx.fd!.differencePaise = tx.amountPaise - debit;
  expect(valid(state)).toBe(false);
});

it('keeps twelve-month maturity after a later six-month correction', () => {
  const replacement = { terms: { ...annual50k.terms, termMonths: 6 } };
  const state = review(renewed, { type: 'correct', depositId: annual50k.id, replacement }, '2027-04-02').next;
  expect(valid(state)).toBe(true);
  const tx = state.transactions.find(t => t.id === 'renew')!;
  tx.date = state.deposits[0].closedOn = state.deposits[1].start = today;
  tx.amountPaise = state.deposits[1].principalPaise = 5175000;
  tx.fd!.effects[0].deltaPaise = -5175000;
  tx.fd!.effects[1].deltaPaise = 5175000;
  expect(valid(state)).toBe(false);
  const withdrawal = review(early, { type: 'correct', depositId: annual50k.id, replacement }, maturity).next;
  expect(valid(withdrawal)).toBe(true);
  withdrawal.transactions.find(t => t.fd?.kind === 'withdrawal')!.fd!.early = false;
  expect(valid(withdrawal)).toBe(false);
});

it('refreshes settlement inputs on correction and validates both versions after reversal', () => {
  const settlementId = mixed.deposits[0].settlementId!;
  const corrected = review(mixed, { type: 'correct', settlementId, replacement: { amountPaise: 5120000 } }, today).next;
  const reversed = review(corrected, { type: 'reverse', settlementId }, today).next;
  for (const state of [corrected, reversed]) {
    expect(valid(state)).toBe(true);
    const movement = state.transactions.find(t => t.id === settlementId)!.fd!;
    expect(movement.settlement?.heldPaise).toBe(5120000);
    const previous = movement.history![0].previous.fd!;
    expect(previous.settlement?.heldPaise).toBe(5150000);
    previous.settlement!.payments[1].retainedPaise = 0;
    expect(valid(state)).toBe(false);
  }
});

it.each(['missing', 'fabricated'])('rejects a substituted pending May identity with %s discard evidence', evidence => {
  const settlementId = mixed.deposits[0].settlementId!;
  const state = review(mixed, { type: 'correct', settlementId, replacement: { amountPaise: 5120000 } }, today).next;
  const previous = state.transactions.find(t => t.id === settlementId)!.fd!.history![0].previous;
  const snapshot = previous.fd!.settlement!;
  const may = snapshot.payments.find(p => p.due === '2026-05-01')!;
  expect(valid(state)).toBe(true);
  may.id += '-999';
  if (evidence === 'fabricated') {
    may.revision = 0;
    state.deposits[0].discardedPayments = [{ id: may.id, due: may.due,
      revisions: [{ date: today, estimatedPaise: 30000, recipientId: null }] }];
  }
  may.retainedPaise = 30000;
  snapshot.heldPaise = 5180000;
  previous.fd!.effects[0].deltaPaise = -5180000;
  previous.fd!.differencePaise = previous.amountPaise - 5180000;
  expect(valid(state)).toBe(false);
});

it('allows a reviewed May payment to displace July but requires the recorded rematch', () => {
  const state = review(mixed, { type: 'correct', depositId: retained.id,
    replacement: { principalPaise: 4900000 }, matches: { [mixed.payments[0].id]: '2026-07-01' } }, today).next;
  expect(state.deposits[0].discardedPayments?.[0].id).toBe(mixed.payments[2].id);
  expect(valid(state)).toBe(true);
  state.payments.find(p => p.id === mixed.payments[0].id)!.history.at(-1)!.date = '2026-10-02';
  expect(valid(state)).toBe(false);
});

it('preserves earlier settlement revisions through recalculation, removal and reposting', () => {
  const change = (state: FdState, rateBps: number, schedule: 'monthly' | 'quarterly') =>
    review(state, { type: 'correct', depositId: retained.id,
      replacement: { terms: { ...retained.terms, rateBps, schedule } } }, today).next;
  const settled = review(posted, { type: 'closeEarly', settlements: [{ depositId: retained.id,
    date: today, amountPaise: 5000000, destinationId: savings.id }] }, today).next;
  const recalculated = change(settled, 600, 'monthly');
  expect(valid(recalculated)).toBe(true);
  const removed = change(recalculated, 600, 'quarterly');
  expect(removed.payments).toHaveLength(2);
  expect(valid(removed)).toBe(true);
  const badRevision = structuredClone(removed);
  badRevision.deposits[0].discardedPayments![0].revisions[1].estimatedPaise = 30000;
  expect(valid(badRevision)).toBe(false);
  const restored = change(removed, 600, 'monthly');
  expect(restored.payments).toHaveLength(6);
  expect(restored.transactions.filter(t => t.fd?.kind === 'interest')).toHaveLength(6);
  expect(valid(restored)).toBe(true);
  removed.transactions.find(t => t.fd?.kind === 'withdrawal')!.fd!.settlement!.payments[0].id += '-999';
  expect(valid(removed)).toBe(false);
});

it('restores October discarded at September reclosure before a principal correction', async () => {
  const settlementId = mixed.deposits[0].settlementId!;
  const reversed = review(mixed, { type: 'reverse', settlementId }, today).next;
  const reclosed = review(reversed, { type: 'closeEarly', settlements: [{ depositId: retained.id,
    date: '2026-09-01', amountPaise: 5000000, destinationId: savings.id }] }, today).next;
  expect(reclosed.deposits[0].settlementId).not.toBe(settlementId);
  expect(valid(reclosed)).toBe(true);
  const unlinked = structuredClone(reclosed);
  delete unlinked.deposits[0].discardedPayments![0].reclosureId;
  expect(valid(unlinked)).toBe(false);
  const corrected = review(reclosed, { type: 'correct', depositId: retained.id,
    replacement: { principalPaise: 4900000 } }, '2026-10-02').next;
  const db = await openAppDb('reclosed-funding-round-trip');
  try {
    const restored = await restoreBackupAtomic(db, JSON.parse(JSON.stringify(backup(corrected))));
    expect(restored.deposits[0]).toMatchObject({ closedOn: '2026-09-01', principalPaise: 4900000,
      discardedPayments: [{ due: today, revisions: [{ estimatedPaise: 30000 }] }] });
    expect(restored.payments).toHaveLength(5);
    expect(restored.payments.find(p => p.due === '2026-09-01')?.estimatedPaise).toBe(29400);
  } finally {
    db.close();
  }
});

function repeatedClosure(correctPrincipal = true) {
  const close = (state: FdState, date: string) => review(state, { type: 'closeEarly',
    settlements: [{ depositId: retained.id, date, amountPaise: 5000000, destinationId: savings.id }] }, today).next;
  const reverse = (state: FdState) => review(state, { type: 'reverse',
    settlementId: state.deposits[0].settlementId! }, today).next;
  const september = close(posted, '2026-09-01');
  const october = close(reverse(september), today);
  const reopened = reverse(october);
  const corrected = correctPrincipal ? review(reopened, { type: 'correct', depositId: retained.id,
    replacement: { principalPaise: 4900000 } }, today).next : reopened;
  return { state: close(corrected, '2026-09-01'), firstId: september.deposits[0].settlementId! };
}

it('restores October recalculated between two same-day September closures', async () => {
  const { state } = repeatedClosure();
  const db = await openAppDb('repeated-same-day-closure');
  try {
    const restored = await restoreBackupAtomic(db, JSON.parse(JSON.stringify(backup(state))));
    expect(restored.deposits[0].discardedPayments).toMatchObject([{ due: today,
      reclosureId: state.deposits[0].settlementId,
      revisions: [{ estimatedPaise: 30000 }, { estimatedPaise: 29400 }] }]);
    expect(restored.payments).toHaveLength(5);
  } finally {
    db.close();
  }
});

it('requires the later September withdrawal when every same-day settlement has revision zero', () => {
  const { state, firstId } = repeatedClosure(false);
  const discarded = state.deposits[0].discardedPayments![0];
  expect(discarded.reclosureId).toBe(state.deposits[0].settlementId);
  expect(discarded.revisions).toMatchObject([{ estimatedPaise: 30000 }]);
  expect(valid(state)).toBe(true);

  discarded.reclosureId = firstId;
  expect(valid(state)).toBe(false);
});

it('rejects skipping the actual reclosure for a still later identical withdrawal', () => {
  const { state } = repeatedClosure(false);
  const reopened = review(state, { type: 'reverse', settlementId: state.deposits[0].settlementId! }, today).next;
  const later = review(reopened, { type: 'closeEarly', settlements: [{
    depositId: retained.id, date: '2026-09-01', amountPaise: 5000000, destinationId: savings.id,
  }] }, today).next;
  expect(valid(later)).toBe(true);
  later.deposits[0].discardedPayments![0].reclosureId = later.deposits[0].settlementId;
  expect(valid(later)).toBe(false);
});

it('rejects an earlier, missing or unknown reclosure even with matching dates', () => {
  const { state, firstId } = repeatedClosure();
  const discarded = state.deposits[0].discardedPayments![0];
  discarded.reclosureId = firstId;
  expect(valid(state)).toBe(false);
  delete discarded.reclosureId;
  expect(valid(state)).toBe(false);
  discarded.reclosureId = 'unknown';
  expect(valid(state)).toBe(false);
});

it('requires the discarded October credit for the previous closure date only', () => {
  const settlementId = mixed.deposits[0].settlementId!;
  const state = review(mixed, { type: 'correct', settlementId, replacement: { date: '2026-09-01' } }, today).next;
  expect(state.payments).toEqual(mixed.payments.slice(0, 5));
  expect(valid(state)).toBe(true);
  const reopened = review(state, { type: 'correct', settlementId, replacement: { date: today } }, today).next;
  expect(reopened.payments[5].id).toBe(mixed.payments[5].id + '-1');
  expect(valid(reopened)).toBe(true);
  const again = review(reopened, { type: 'correct', settlementId, replacement: { date: '2026-09-01' } }, today).next;
  expect(again.deposits[0].discardedPayments?.map(p => p.id)).toEqual([mixed.payments[5].id, reopened.payments[5].id]);
  expect(valid(again)).toBe(true);
  const wrongDay = structuredClone(state);
  wrongDay.deposits[0].discardedPayments![0].revisions[0].date = '2026-10-02';
  expect(valid(wrongDay)).toBe(false);
  delete state.deposits[0].discardedPayments;
  expect(valid(state)).toBe(false);
});

it.each([0, 1])('requires terms on open funding correction %i', index => {
  const first = review(annual, { type: 'correct', depositId: annual50k.id,
    replacement: { principalPaise: 4900000 } }, today).next;
  const state = review(first, { type: 'correct', depositId: annual50k.id,
    replacement: { principalPaise: 5000000 } }, today).next;
  expect(valid(state)).toBe(true);
  delete state.transactions.find(t => t.fd?.kind === 'funding')!.fd!.history![index].fundingTerms;
  expect(valid(state)).toBe(false);
});

it('restores corrected open funding, settles and restores the exported settlement', async () => {
  const corrected = review(annual, { type: 'correct', depositId: annual50k.id,
    replacement: { terms: { ...annual50k.terms, termMonths: 6 } } }, today).next;
  const db = await openAppDb('corrected-funding-round-trip');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 9, 1));
    const restored = await restoreBackupAtomic(db, JSON.parse(JSON.stringify(backup(corrected))));
    const paid = review(restored, { type: 'settle', depositId: annual50k.id,
      amountPaise: 5175000, destinationId: savings.id }, today).next;
    const exported = JSON.parse(JSON.stringify(backup(paid)));
    expect(validateBackupPayload(exported).valid).toBe(true);
    const again = await restoreBackupAtomic(db, exported);
    expect(again.deposits[0].closedOn).toBe(today);
    expect(again.transactions.find(t => t.fd?.kind === 'withdrawal')?.fd?.settlement?.heldPaise).toBe(5175000);
  } finally {
    vi.useRealTimers();
    db.close();
  }
});

it('rejects absent, malformed and inconsistent settlement inputs', () => {
  const state = structuredClone(renewed);
  const movement = state.transactions.find(t => t.id === 'renew')!.fd!;
  const snapshot = movement.settlement!;
  for (const patch of [{ start: today }, { principalPaise: 1 }, { heldPaise: 1 },
    { terms: { ...annual50k.terms, termMonths: 6 } }, { payments: [] }, { payments: null },
    { payments: [{ ...snapshot?.payments[0], revision: 99 }] }]) {
    Object.assign(movement, { settlement: { ...snapshot, ...patch } });
    expect(valid(state)).toBe(false);
  }
  delete movement.settlement;
  expect(valid(state)).toBe(false);
});

it('uses the intermediate contract when terms change both before and after settlement', () => {
  const short = review(annual, { type: 'correct', depositId: annual50k.id,
    replacement: { terms: { ...annual50k.terms, termMonths: 6 } } }, today).next;
  const paid = review(short, { type: 'settle', depositId: annual50k.id,
    amountPaise: 5175000, destinationId: savings.id }, today).next;
  const changed = review(paid, { type: 'correct', depositId: annual50k.id,
    replacement: { terms: { ...annual50k.terms, termMonths: 9 } } }, today).next;
  expect(valid(changed)).toBe(true);
  const tx = changed.transactions.find(t => t.fd?.kind === 'withdrawal')!;
  expect(tx.fd!.settlement!.fundingRevision).toBe(1);
  tx.fd!.settlement!.terms.termMonths = 9;
  tx.fd!.early = true;
  expect(valid(changed)).toBe(false);
});

it('checks historical scheduled amounts even when debit, difference and snapshot agree', () => {
  const state = structuredClone(mixed);
  const movement = state.transactions.find(t => t.fd?.kind === 'withdrawal')!.fd!;
  const payment = state.payments[1];
  payment.originalEstimatePaise = payment.history[0].estimatedPaise = 1;
  movement.settlement!.payments[1].retainedPaise = 1;
  movement.settlement!.heldPaise = 5120001;
  movement.effects[0].deltaPaise = -5120001;
  movement.differencePaise = -120001;
  expect(valid(state)).toBe(false);
});

it('checks the original term against the fixed scheme despite matching altered history', () => {
  const state = review(early, { type: 'correct', depositId: annual50k.id,
    replacement: { terms: { ...annual50k.terms, termMonths: 8 } } }, maturity).next;
  const funding = state.transactions.find(t => t.fd?.kind === 'funding')!.fd!;
  const movement = state.transactions.find(t => t.fd?.kind === 'withdrawal')!.fd!;
  movement.settlement!.terms.termMonths = funding.history![0].fundingTerms!.termMonths = 10;
  expect(valid(state)).toBe(false);
});

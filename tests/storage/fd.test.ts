import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { AppProvider, useApp } from '../../src/state/AppContext';
import { openDB } from 'idb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hashSecret } from '../../src/security/crypto';
import { review } from '../../src/domain/fdReview';
import type { FdCommand } from '../../src/domain/fdTypes';
import { annual50k, sixPayments } from '../domain/fdFixtures';
import {
  applyFdAtomic, clearAllDataAtomic, createTransactionAtomic, deleteTransactionAtomic,
  loadAppState, openAppDb, restoreBackupAtomic, restoreStateAtomic, restoreDeletedTransactionAtomic,
  saveAccount, saveSecurityRecord, softDeleteAccountAtomic, StaleDataError, updateTransactionAtomic,
} from '../../src/storage/db';

const savings = { id: 'savings', name: 'Savings', startingBalancePaise: 5_000_000,
  archived: false, createdAt: '2026-04-01T00:00:00Z' };
const fd = { ...savings, id: 'fd', name: 'FD', startingBalancePaise: 0, fd: annual50k.terms };
const start = annual50k.start;
const due = '2027-04-01';
const funding = { type: 'fund', input: { deposit: annual50k, newAccount: fd } } as const;
const catchUp = { type: 'catchUp' } as const;
const settle = { type: 'settle', depositId: annual50k.id, amountPaise: 5_350_000,
  destinationId: savings.id } as const;
let db: Awaited<ReturnType<typeof openAppDb>>;
let other: typeof db;
let counter = 0;
let epoch: string;

beforeEach(async () => {
  const name = 'fd-storage-' + ++counter;
  const old = await openDB(name, 2, {
    upgrade(old) {
      for (const name of ['accounts', 'categories', 'transactions']) {
        old.createObjectStore(name, { keyPath: 'id' });
      }
      for (const name of ['settings', 'security']) old.createObjectStore(name, { keyPath: 'key' });
    },
  });
  await old.put('accounts', savings);
  old.close();
  db = await openAppDb(name);
  other = await openAppDb(name);
  epoch = (await loadAppState(db)).dataEpoch;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
  other.close();
});

it('upgrades v2 Savings in place', async () => {
  const upgraded = db;
  const legacy = await loadAppState(db);
  expect(upgraded.version).toBe(3);
  expect(legacy.accounts[0].fd).toBeUndefined();
  expect(legacy.accounts).toEqual([savings]);
});

it('serializes catch-up and withdrawal across connections without counting retries', async () => {
  await applyFdAtomic(db, funding, start, epoch);
  await Promise.all([db, other].map(conn => applyFdAtomic(conn, catchUp, due, epoch)));
  const afterConcurrentCatchUp = await loadAppState(db);
  const paymentId = 'fd-payment-annual50k-2027-04-01';
  expect(afterConcurrentCatchUp.payments).toHaveLength(1);
  expect(afterConcurrentCatchUp.transactions.filter(t => t.fd?.paymentId === paymentId)).toHaveLength(1);
  expect(afterConcurrentCatchUp.settings.changesSinceLastBackup).toBe(2);
  const revision = review(afterConcurrentCatchUp, settle, due).revision;
  const settlementResults = await Promise.allSettled([db, other].map(conn =>
    applyFdAtomic(conn, settle, due, epoch, revision)));
  expect(settlementResults.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(settlementResults.find(r => r.status === 'rejected')?.reason).toBeInstanceOf(StaleDataError);
  const settled = await loadAppState(other);
  const withdrawals = settled.transactions.filter(t => t.fd?.kind === 'withdrawal');
  expect(withdrawals).toHaveLength(1);
  expect(withdrawals[0].amountPaise).toBe(5_350_000);
  expect(settled.deposits).toMatchObject([
    { id: annual50k.id, closedOn: due, settlementId: withdrawals[0].id },
  ]);
  expect(settled.settings.changesSinceLastBackup).toBe(3);
});

it('catches up missed payouts once when reversing an early closure', async () => {
  const monthly = { ...fd, fd: sixPayments.terms };
  await applyFdAtomic(db, { type: 'fund', input: { deposit: sixPayments, newAccount: monthly } }, start, epoch);
  const closed = await applyFdAtomic(db, { type: 'closeEarly', settlements: [{
    depositId: sixPayments.id, date: start, amountPaise: 5_000_000, destinationId: savings.id,
  }] }, start, epoch);
  const reverse = { type: 'reverse', settlementId: closed.deposits[0].settlementId! } as const;
  const day = '2026-06-01';
  const preview = review(closed, reverse, day);
  expect(preview.next.payments.map(p => p.due)).toEqual(['2026-05-01', '2026-06-01']);
  expect(preview.changes).toContainEqual({ accountId: savings.id, deltaPaise: -4_940_000 });
  const reopened = await applyFdAtomic(other, reverse, day, epoch, preview.revision);
  expect(reopened.payments).toEqual(preview.next.payments);
  expect((await loadAppState(db, day)).payments).toHaveLength(2);
});

it('enforces unique names for FD additions and renames in the write transaction', async () => {
  await saveAccount(db, fd);
  const otherFd = { ...fd, name: 'Other', id: 'other-fd' };
  await saveAccount(db, otherFd);
  await expect(saveAccount(other, { ...otherFd, name: ' fd ' })).rejects.toThrow(/unique/i);
  await expect(saveAccount(other, { ...savings, name: 'FD' })).rejects.toThrow(/unique/i);
  const added = { ...savings, id: 'second-savings' };
  await expect(saveAccount(other, { ...added, name: 'Fd' })).rejects.toThrow(/unique/i);
  await saveAccount(db, added);
  await expect(saveAccount(other, { ...fd, name: 'Savings' })).rejects.toThrow(/unique/i);
  await saveAccount(db, { ...fd, archived: true });
  await softDeleteAccountAtomic(db, fd.id, '2026-04-01T00:00:00Z', epoch);
  await saveAccount(other, { ...added, name: 'fd' });
  expect((await loadAppState(db)).accounts.find(a => a.id === added.id)?.name).toBe('fd');
});

it('rolls back earlier writes on a late settings failure', async () => {
  const beforeFailedWrite = await loadAppState(db);
  failSettingsWrite();
  await expect(applyFdAtomic(db, funding, due, epoch)).rejects.toThrow('settings failure');
  const afterFailedWrite = await loadAppState(other);
  expect(afterFailedWrite).toEqual(beforeFailedWrite);
});

it('checks revision, command, local date and epoch at write time', async () => {
  const revision = review(await loadAppState(db), funding, start).revision;
  await expect(applyFdAtomic(db, funding, due, epoch, revision)).rejects.toBeInstanceOf(StaleDataError);
  await expect(applyFdAtomic(db, catchUp, start, epoch, revision)).rejects.toBeInstanceOf(StaleDataError);
  await saveAccount(other, { ...savings, name: 'Updated' });
  const stalePreviewError = await applyFdAtomic(db, funding, start, epoch, revision).catch(e => e);
  expect(stalePreviewError).toBeInstanceOf(StaleDataError);
  await applyFdAtomic(db, funding, due, epoch);
  await clearAllDataAtomic(other);
  await expect(applyFdAtomic(db, funding, due, epoch)).rejects.toBeInstanceOf(StaleDataError);
  const afterClear = await loadAppState(db);
  expect(afterClear.deposits).toEqual([]);
  expect(afterClear.payments).toEqual([]);
});

it('blocks ordinary writes over linked movements, FD adjustments and active FD archive', async () => {
  const state = await applyFdAtomic(db, funding, due, epoch);
  const tx = state.transactions.find(t => t.id === annual50k.fundingId)!;
  const ordinary = { ...tx, fd: undefined, accountId: savings.id };
  for (const write of [createTransactionAtomic, updateTransactionAtomic, restoreDeletedTransactionAtomic]) {
    await expect(write(other, ordinary, epoch)).rejects.toThrow();
    await expect(write(other, { ...tx, id: 'fake' }, epoch)).rejects.toThrow();
  }
  await expect(deleteTransactionAtomic(other, tx.id, epoch)).rejects.toThrow();
  await expect(createTransactionAtomic(other, { ...ordinary, id: 'new', accountId: fd.id })).rejects.toThrow();
  await expect(saveAccount(other, { ...fd, startingBalancePaise: 1 })).rejects.toThrow();
  await expect(softDeleteAccountAtomic(other, fd.id, due)).rejects.toThrow();
  const archiveBlocked = await saveAccount(other, { ...fd, archived: true }).then(() => false, () => true);
  expect(archiveBlocked).toBe(true);
  expect(await loadAppState(db)).toEqual(state);
});

it('protects future recipients, unresolved links and linked manual entries', async () => {
  const state = await applyFdAtomic(db, { type: 'fund', input: { deposit: sixPayments,
    newAccount: { ...fd, fd: sixPayments.terms } } }, '2026-10-01', epoch);
  expect(state.payments).toHaveLength(6);
  await expect(saveAccount(db, { ...savings, archived: true })).rejects.toThrow();
  await expect(softDeleteAccountAtomic(db, savings.id, due)).rejects.toThrow();
  const payment = state.payments[0];
  const manual = { ...state.transactions.find(t => t.id === payment.transactionId)!, id: 'manual', fd: undefined };
  await createTransactionAtomic(db, manual, epoch);
  const cmd: FdCommand = { type: 'link', transactionId: manual.id, paymentId: payment.id };
  const before = await loadAppState(db);
  const revision = review(before, cmd, '2026-10-01').revision;
  await expect(applyFdAtomic(db, cmd, '2026-10-01', epoch, revision)).rejects.toThrow();
  expect(await loadAppState(db)).toEqual(before);
  await applyFdAtomic(db, { ...cmd, source: 'manual' }, '2026-10-01', epoch);
  await expect(updateTransactionAtomic(other, manual, epoch)).rejects.toThrow();
  await expect(deleteTransactionAtomic(other, manual.id, epoch)).rejects.toThrow();
  await applyFdAtomic(db, catchUp, due, epoch);
  await saveAccount(other, { ...savings, archived: true });
});

it('replaces both FD stores on legacy restore and invalidates prior writers', async () => {
  await applyFdAtomic(db, funding, due, epoch);
  const restored = await restoreBackupAtomic(other, { schemaVersion: 1, _note: '', exportedAt: due,
    accounts: [savings], categories: [], transactions: [] });
  expect(restored.deposits).toEqual([]);
  expect((await loadAppState(db)).payments).toEqual([]);
  await expect(applyFdAtomic(db, catchUp, due, epoch)).rejects.toBeInstanceOf(StaleDataError);
});

it('rechecks funds across simultaneous transfers from one Savings balance', async () => {
  await saveAccount(db, fd);
  const results = await Promise.allSettled([db, other].map((conn, i) =>
    applyFdAtomic(conn, { type: 'fund', input: { sourceId: savings.id,
      deposit: { ...annual50k, id: 'deposit-' + i, fundingId: 'tx-' + i } } }, start, epoch)));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  await expect(saveAccount(other, savings, false, epoch, savings, 5_000_000))
    .rejects.toBeInstanceOf(StaleDataError);
  expect((await loadAppState(db)).deposits).toHaveLength(1);
});

it('restores pending history, catches up missing dates once and rejects stale replacements', async () => {
  const initial = await applyFdAtomic(db, { type: 'fund', input: { deposit: sixPayments,
    newAccount: { ...fd, fd: sixPayments.terms } } }, '2026-05-01', epoch);
  const state = await applyFdAtomic(db, { type: 'payment', paymentId: initial.payments[0].id,
    status: 'pending', included: false }, '2026-05-01', epoch);
  const payload = { ...state, schemaVersion: 1, exportedAt: start, _note: '' };
  const restored = await restoreStateAtomic(other, payload, epoch, '2026-10-01');
  expect(restored.payments).toHaveLength(6);
  expect(restored.settings.changesSinceLastBackup).toBe(1);
  const reopened = await loadAppState(db, '2026-10-01');
  expect(reopened.payments[0]).toEqual(state.payments[0]);
  expect(reopened.transactions.filter(t => t.fd?.paymentId)).toHaveLength(5);
  expect(reopened.settings.changesSinceLastBackup).toBe(1);
  await expect(restoreStateAtomic(db, payload, epoch, due)).rejects.toBeInstanceOf(StaleDataError);
  await expect(clearAllDataAtomic(db, epoch)).rejects.toBeInstanceOf(StaleDataError);
});

function mountProvider() {
  return renderHook(useApp, { wrapper: ({ children }: { children: ReactNode }) =>
    createElement(AppProvider, { dbName: db.name, children }) });
}

it('refreshes stale previews and posts silently at load, midnight and resume', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(2026, 4, 31, 23, 59, 59));
  await applyFdAtomic(db, { type: 'fund', input: { deposit: sixPayments,
    newAccount: { ...fd, fd: sixPayments.terms } } }, start, epoch);
  const { result, unmount } = mountProvider();
  async function waitForPayments(count: number) {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });
      expect(result.current.payments).toHaveLength(count);
    });
  }
  await waitForPayments(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await waitForPayments(2);
  vi.setSystemTime(new Date(2026, 9, 1));
  window.dispatchEvent(new Event('focus'));
  await waitForPayments(6);
  expect(result.current.statusToast).toBeNull();
  const preview = result.current.previewFd(catchUp);
  await saveAccount(other, { ...savings, name: 'New name' });
  await act(async () => {
    await expect(result.current.commitFd(catchUp, preview.revision)).rejects.toBeInstanceOf(StaleDataError);
  });
  expect(result.current.accounts.map(a => a.name)).toContain('New name');
  unmount();
});

async function savePin(pin: string) {
  await saveSecurityRecord(other, {
    key: 'lock', pinHash: await hashSecret(pin), masterPasswordHash: await hashSecret('test-password'),
    updatedAt: new Date().toISOString(),
  });
}

function failSettingsWrite() {
  const put = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value) {
    if (this.name === 'settings') throw new Error('settings failure');
    return put.call(this, value);
  });
}

it('starts locked and reports failed catch-up even when initialization cannot write', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 3, 1));
  await applyFdAtomic(db, funding, start, epoch);
  await savePin('1234');
  failSettingsWrite();
  const { result, unmount } = mountProvider();
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.storageError).toBeTruthy();
  expect(result.current.isLocked).toBe(true);
  expect(() => result.current.previewFd(funding)).toThrow();
  unmount();
});

it('locks on a changed PIN despite a failed resume write and retries silently', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 3, 1));
  await applyFdAtomic(db, funding, start, epoch);
  await savePin('1234');
  const { result, unmount } = mountProvider();
  await waitFor(() => expect(result.current.loading).toBe(false));
  await act(async () => { await result.current.verifyPinAndUnlock('1234'); });
  expect(result.current.isUnlocked).toBe(true);
  act(() => result.current.openBankHistory(savings.id));
  expect(result.current.view).toBe('bank-tx');
  vi.setSystemTime(new Date(2027, 3, 1));
  await savePin('5678');
  const failure = failSettingsWrite();
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(result.current.isLocked).toBe(true));
  await waitFor(() => expect(result.current.storageError).toBeTruthy());
  expect(result.current.view).toBe('home');
  expect(() => result.current.previewFd(catchUp)).toThrow();
  expect((await loadAppState(other)).payments).toHaveLength(0);
  failure.mockRestore();
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(result.current.payments).toHaveLength(1));
  expect(result.current.isLocked).toBe(true);
  expect(result.current.storageError).toBeNull();
  expect(result.current.statusToast).toBeNull();
  unmount();
});

it('requires unlock for previews and commits while permitting silent catch-up', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 3, 1));
  const { result, unmount } = mountProvider();
  await waitFor(() => expect(result.current.loading).toBe(false));
  await act(async () => { expect(await result.current.setupPin('1234', 'test-password')).toEqual({ ok: true }); });
  const preview = result.current.previewFd(funding);
  act(() => result.current.lockApp());
  expect(() => result.current.previewFd(funding)).toThrow();
  await act(async () => { await expect(result.current.commitFd(funding, preview.revision)).rejects.toThrow(); });
  expect((await loadAppState(db)).deposits).toHaveLength(0);
  await act(async () => { await result.current.verifyPinAndUnlock('1234'); });
  await act(async () => { await result.current.commitFd(funding, preview.revision); });
  act(() => result.current.lockApp());
  vi.setSystemTime(new Date(2027, 3, 1));
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(result.current.payments).toHaveLength(1));
  expect(result.current.isLocked).toBe(true);
  unmount();
});

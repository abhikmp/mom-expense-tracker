import { createElement, type ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProvider, useApp, type AppContextValue } from '../../src/state/AppContext';
import * as credentials from '../../src/security/crypto';
import * as storage from '../../src/storage/db';
import {
  clearAllDataAtomic, deleteSecurityRecord, loadSecurityRecord, openAppDb, saveSecurityRecord, StaleDataError,
} from '../../src/storage/db';

let db: Awaited<ReturnType<typeof openAppDb>>;
afterEach(() => {
  cleanup();
  db.close();
  vi.restoreAllMocks();
});

async function openLockedTab() {
  db = await openAppDb(crypto.randomUUID());
  const record = {
    key: 'lock' as const,
    pinHash: await credentials.hashSecret('1234'),
    masterPasswordHash: await credentials.hashSecret('master-password'),
    updatedAt: '2026-12-01T12:00:00.000Z',
  };
  await saveSecurityRecord(db, record);
  const { result } = renderHook(useApp, {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(AppProvider, { dbName: db.name, children }),
  });
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.isLocked).toBe(true);
  const replaceCredentials = async () => {
    const replacement = {
      ...record,
      pinHash: await credentials.hashSecret('5678'),
      updatedAt: '2026-12-02T12:00:00.000Z',
    };
    await saveSecurityRecord(db, replacement);
    return replacement;
  };
  return { result, db, replaceCredentials };
}

const unlock = (app: AppContextValue) => app.verifyPinAndUnlock('1234');
const recover = (app: AppContextValue) => app.verifyMasterAndProceed('master-password');

it.each(['pin', 'master'])('locks a stale unlocked session when a %s check sees changed credentials', async kind => {
  const { result, replaceCredentials } = await openLockedTab();
  await act(async () => { await unlock(result.current); });
  expect(result.current.isUnlocked).toBe(true);
  await replaceCredentials();
  await act(async () => {
    const response = kind === 'pin'
      ? await unlock(result.current)
      : await result.current.verifyMasterAndProceed('wrong-password');
    expect(response.ok).toBe(false);
  });
  expect(result.current.isLocked).toBe(true);
});

it.each([
  ['PIN unlock', unlock],
  ['master recovery', recover],
  ['PIN change', (app: AppContextValue) => app.changePin('1234', '9999')],
  ['PIN removal', (app: AppContextValue) => app.disablePin('1234')],
  ['data reset', (app: AppContextValue) => app.clearAllData('master-password')],
] as const)('rejects %s when another tab replaces credentials during verification', async (_, authenticate) => {
  const { result, db, replaceCredentials } = await openLockedTab();
  const verify = credentials.verifySecret;
  let replacement: Awaited<ReturnType<typeof replaceCredentials>> | undefined;
  vi.spyOn(credentials, 'verifySecret').mockImplementationOnce(async (...args) => {
    const matched = await verify(...args);
    replacement = await replaceCredentials();
    return matched;
  });
  await act(async () => { expect((await authenticate(result.current)).ok).toBe(false); });
  expect(result.current.isLocked).toBe(true);
  expect(await loadSecurityRecord(db)).toEqual(replacement);
});

it.each([unlock, recover])('discards a pending %s result after a local relock', async authenticate => {
  const { result } = await openLockedTab();
  const verify = credentials.verifySecret;
  vi.spyOn(credentials, 'verifySecret').mockImplementationOnce(async (...args) => {
    const matched = await verify(...args);
    result.current.lockApp();
    return matched;
  });
  await act(async () => { expect((await authenticate(result.current)).ok).toBe(false); });
  expect(result.current.isLocked).toBe(true);
  expect(result.current.pinModalMode).toBeNull();
});

it.each(['relock', 'replacement'])('invalidates a recovery grant after %s', async event => {
  const { result, db, replaceCredentials } = await openLockedTab();
  await act(async () => { expect((await recover(result.current)).ok).toBe(true); });
  if (event === 'relock') act(() => result.current.lockApp());
  else await replaceCredentials();
  const expected = await loadSecurityRecord(db);
  await act(async () => { expect((await result.current.resetPinAfterMaster('9999')).ok).toBe(false); });
  expect(result.current.isLocked).toBe(true);
  expect(await loadSecurityRecord(db)).toEqual(expected);
});

it.each(['change', 'reset'])('rejects a PIN %s when credentials change during hashing', async operation => {
  const { result, db, replaceCredentials } = await openLockedTab();
  if (operation === 'reset') await act(async () => { await recover(result.current); });
  const hash = credentials.hashSecret;
  let replacement: Awaited<ReturnType<typeof replaceCredentials>> | undefined;
  vi.spyOn(credentials, 'hashSecret').mockImplementationOnce(async secret => {
    const hashed = await hash(secret);
    replacement = await replaceCredentials();
    return hashed;
  });
  await act(async () => {
    const response = operation === 'reset'
      ? await result.current.resetPinAfterMaster('9999')
      : await result.current.changePin('1234', '9999');
    expect(response.ok).toBe(false);
  });
  expect(result.current.isLocked).toBe(true);
  expect(await loadSecurityRecord(db)).toEqual(replacement);
});

it.each(['disable', 'clear'])('rejects a stale %s request inside the storage transaction', async operation => {
  const { db, replaceCredentials } = await openLockedTab();
  const original = await loadSecurityRecord(db);
  const replacement = await replaceCredentials();
  const write = operation === 'disable'
    ? deleteSecurityRecord(db, original!.updatedAt)
    : clearAllDataAtomic(db, undefined, original!.updatedAt);
  await expect(write).rejects.toBeInstanceOf(StaleDataError);
  expect(await loadSecurityRecord(db)).toEqual(replacement);
});

it('advances the revision when a PIN is changed within the same millisecond', async () => {
  const { result, db } = await openLockedTab();
  const original = await loadSecurityRecord(db);
  vi.setSystemTime(new Date(original!.updatedAt));
  try {
    await act(async () => { expect((await result.current.changePin('1234', '5678')).ok).toBe(true); });
    const changed = await loadSecurityRecord(db);
    expect(changed!.updatedAt).toEqual(original!.updatedAt);
    expect(changed!.revision).toBeTruthy();
    expect(storage.lockRevision(changed)).not.toEqual(storage.lockRevision(original));
  } finally {
    vi.useRealTimers();
  }
});

it('discards an older sync result delivered after a successful PIN change', async () => {
  const { result, db } = await openLockedTab();
  const read = storage.loadSecurityRecord;
  let started = false;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(storage, 'loadSecurityRecord').mockImplementationOnce(async db => {
    const old = await read(db);
    started = true;
    await pause;
    return old;
  });
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(started).toBe(true));
  await act(async () => { expect((await result.current.changePin('1234', '5678')).ok).toBe(true); });
  await storage.saveAccount(db, {
    id: 'other-tab', name: 'Savings', startingBalancePaise: 0, archived: false,
    createdAt: '2026-12-01T12:00:00.000Z',
  });
  await act(async () => { release(); });
  await waitFor(() => expect(result.current.accounts).toHaveLength(1));
  expect(result.current.isUnlocked).toBe(true);
});
async function openTabWithBalance() {
  const { result } = await openLockedTab();
  await storage.saveAccount(db, {
    id: 'savings', name: 'Savings', startingBalancePaise: 10000, archived: false,
    createdAt: '2026-12-01T12:00:00.000Z',
  });
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(result.current.accounts).toHaveLength(1));
  return result;
}

it.each([['PIN', unlock], ['master password', recover]] as const)(
  'keeps cached balances locked if a %s check sees a reset and refresh fails',
  async (_, authenticate) => {
    const result = await openTabWithBalance();
    await clearAllDataAtomic(db);
    vi.spyOn(storage, 'loadAppState').mockRejectedValueOnce(new Error('Refresh failed'));
    await act(async () => { expect((await authenticate(result.current)).ok).toBe(false); });
    expect(result.current.isLocked).toBe(true);
    expect(result.current.accounts).toHaveLength(1);
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(result.current.accounts).toHaveLength(0));
    expect(result.current.hasPin).toBe(false);
  }
);

it.each(['local reset', 'newer sync'])('does not restore balances from a delayed refresh after a %s', async event => {
  const result = await openTabWithBalance();
  const load = storage.loadAppState;
  let started = false;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(storage, 'loadAppState').mockImplementationOnce(async (...args) => {
    const old = await load(...args);
    started = true;
    await pause;
    return old;
  });
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(started).toBe(true));
  if (event === 'local reset') {
    await act(async () => { expect((await result.current.clearAllData('master-password')).ok).toBe(true); });
  } else {
    await clearAllDataAtomic(db);
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(result.current.hasPin).toBe(false));
  }
  expect(result.current.accounts).toHaveLength(0);
  await act(async () => { release(); });
  expect(result.current.accounts).toHaveLength(0);
  expect(result.current.hasPin).toBe(false);
});
it('preserves failed attempts if a proposed PIN is invalid', async () => {
  const { result } = await openLockedTab();
  await act(async () => { await result.current.verifyPinAndUnlock('9999'); });
  await act(async () => { expect((await result.current.changePin('1234', 'bad')).ok).toBe(false); });
  expect((await storage.loadSecurityThrottle(db)).failedPinAttempts).toBe(1);
});

it.each(['hashing', 'creation'])('does not unlock after a local relock during setup %s', async stage => {
  const { result } = await openLockedTab();
  await act(async () => { await result.current.disablePin('1234'); });
  if (stage === 'hashing') {
    const hash = credentials.hashSecret;
    vi.spyOn(credentials, 'hashSecret').mockImplementationOnce(async secret => {
      const value = await hash(secret);
      result.current.lockApp();
      return value;
    });
  } else {
    const create = storage.createSecurityRecordIfAbsent;
    vi.spyOn(storage, 'createSecurityRecordIfAbsent').mockImplementationOnce(async (...args) => {
      const value = await create(...args);
      result.current.lockApp();
      return value;
    });
  }
  await act(async () => { expect((await result.current.setupPin('5678', 'master-password')).ok).toBe(false); });
  expect(result.current.isUnlocked).toBe(false);
  expect(result.current.hasPin).toBe(stage === 'creation');
  expect(Boolean(await loadSecurityRecord(db))).toBe(stage === 'creation');
});

it('keeps a newly created lock active when its confirmation read fails', async () => {
  const { result } = await openLockedTab();
  await act(async () => { await result.current.disablePin('1234'); });
  vi.spyOn(storage, 'loadSecurityRecord').mockRejectedValueOnce(new Error('Read failed'));
  await act(async () => { expect((await result.current.setupPin('5678', 'master-password')).ok).toBe(false); });
  expect(await loadSecurityRecord(db)).not.toBeNull();
  expect(result.current.isLocked).toBe(true);
});

it.each(['change', 'reset', 'disable'])('rejects a stale %s completion after another tab replaces the lock', async operation => {
  const { result, replaceCredentials } = await openLockedTab();
  if (operation === 'reset') await act(async () => { await recover(result.current); });
  if (operation === 'disable') {
    const remove = storage.deleteSecurityRecord;
    vi.spyOn(storage, 'deleteSecurityRecord').mockImplementationOnce(async (...args) => {
      await remove(...args);
      await replaceCredentials();
    });
  } else {
    const save = storage.saveSecurityRecord;
    vi.spyOn(storage, 'saveSecurityRecord').mockImplementationOnce(async (...args) => {
      await save(...args);
      await replaceCredentials();
    });
  }
  await act(async () => {
    const response = operation === 'reset'
      ? await result.current.resetPinAfterMaster('9999')
      : operation === 'disable'
        ? await result.current.disablePin('1234')
        : await result.current.changePin('1234', '9999');
    expect(response.ok).toBe(false);
  });
  expect(result.current.isLocked).toBe(true);
});

it('distinguishes a recreated lock from an older lock with the same timestamp', async () => {
  const { result } = await openLockedTab();
  const original = await loadSecurityRecord(db);
  vi.setSystemTime(new Date(original!.updatedAt));
  try {
    const verify = credentials.verifySecret;
    vi.spyOn(credentials, 'verifySecret').mockImplementationOnce(async (...args) => {
      const matched = await verify(...args);
      await deleteSecurityRecord(db);
      await saveSecurityRecord(db, {
        ...original!, pinHash: await credentials.hashSecret('5678'), revision: crypto.randomUUID(),
      });
      return matched;
    });
    await act(async () => { expect((await unlock(result.current)).ok).toBe(false); });
    expect(result.current.isLocked).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
async function openPinFreeTab() {
  const result = await openTabWithBalance();
  const record = await loadSecurityRecord(db);
  await act(async () => { await result.current.disablePin('1234'); });
  expect(result.current.isLocked).toBe(false);
  return { result, record: record! };
}

it.each(['notification', 'stale write', 'PIN', 'master'])(
  'hides PIN-free data when a %s cannot read a newly installed lock',
  async trigger => {
    const { result, record } = await openPinFreeTab();
    const command = { type: 'catchUp' } as const;
    const { revision } = result.current.previewFd(command);
    if (trigger === 'stale write') await clearAllDataAtomic(db);
    await saveSecurityRecord(db, record);
    vi.spyOn(storage, 'loadSecurityRecord').mockRejectedValueOnce(new Error('Read failed'));
    if (trigger === 'notification') {
      const channel = new BroadcastChannel('mom-expense-security-' + db.name);
      channel.postMessage({ type: 'security-changed' });
      channel.close();
      await waitFor(() => expect(result.current.storageError).toBeTruthy());
    } else {
      await act(async () => {
        if (trigger === 'stale write') {
          await expect(result.current.commitFd(command, revision)).rejects.toBeInstanceOf(StaleDataError);
        } else {
          expect((await (trigger === 'PIN' ? unlock : recover)(result.current)).ok).toBe(false);
        }
      });
    }
    expect(result.current.hasPin).toBe(false);
    expect(result.current.isLocked).toBe(true);
    expect(() => result.current.previewFd(command)).toThrow('Unlock');
    await expect(result.current.commitFd(command, revision)).rejects.toThrow('Unlock');
    await act(async () => { expect((await recover(result.current)).ok).toBe(false); });
    expect(result.current.isUnlocked).toBe(false);
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(result.current.hasPin).toBe(true));
    expect(result.current.isLocked).toBe(true);
    await act(async () => { expect((await unlock(result.current)).ok).toBe(true); });
    expect(result.current.isLocked).toBe(false);
  }
);

it.each(['older', 'newer', 'older data'])('respects the latest security refresh when the %s read fails', async failed => {
  const { result } = await openPinFreeTab();
  const read = storage.loadSecurityRecord;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  if (failed === 'older data') {
    vi.spyOn(storage, 'loadAppState').mockImplementationOnce(async () => {
      started = true;
      await pause;
      throw new Error('Read failed');
    });
  }
  const reads = vi.spyOn(storage, 'loadSecurityRecord');
  if (failed !== 'older data') reads.mockImplementationOnce(async db => {
    const old = await read(db);
    started = true;
    await pause;
    if (failed === 'older') throw new Error('Read failed');
    return old;
  });
  if (failed === 'newer') reads.mockRejectedValueOnce(new Error('Read failed'));
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(started).toBe(true));
  await storage.saveAccount(db, {
    id: 'new', name: 'New account', startingBalancePaise: 500, archived: false,
    createdAt: '2026-12-01T12:00:00.000Z',
  });
  window.dispatchEvent(new Event('focus'));
  if (failed === 'newer') {
    await waitFor(() => expect(result.current.storageError).toBeTruthy());
  } else {
    await waitFor(() => expect(result.current.accounts).toHaveLength(2));
  }
  await act(async () => { release(); });
  expect(result.current.isLocked).toBe(failed === 'newer');
  expect(result.current.hasPin).toBe(false);
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(result.current.isLocked).toBe(false));
  expect(result.current.storageError).toBeNull();
});

it.each(['observed', 'missed', 'data only', 'unlocked'])('preserves newer state after a delayed reset commits (%s)', async notification => {
  const { result } = await openPinFreeTab();
  if (notification !== 'data only') {
    await act(async () => { await result.current.setupPin('1234', 'master-password'); });
  }
  const record = await loadSecurityRecord(db);
  const clear = storage.clearAllDataAtomic;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  let committed = false;
  vi.spyOn(storage, 'clearAllDataAtomic').mockImplementationOnce(async (...args) => {
    const reset = await clear(...args);
    if (record) await saveSecurityRecord(db, { ...record, revision: crypto.randomUUID() });
    await storage.saveAccount(db, {
      id: 'new', name: 'New account', startingBalancePaise: 500, archived: false,
      createdAt: '2026-12-01T12:00:00.000Z',
    });
    committed = true;
    await pause;
    return reset;
  });
  const pending = result.current.clearAllData('master-password');
  await waitFor(() => expect(committed).toBe(true));
  if (notification !== 'missed') {
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(result.current.accounts[0]?.id).toBe('new'));
  }
  if (notification === 'unlocked') {
    await act(async () => { expect((await unlock(result.current)).ok).toBe(true); });
  }
  await act(async () => {
    release();
    expect((await pending).ok).toBe(false);
  });
  expect(result.current.hasPin).toBe(Boolean(record));
  expect(result.current.isLocked).toBe(Boolean(record) && notification !== 'unlocked');
  expect(result.current.accounts[0]?.id).toBe('new');
});
it.each([unlock, recover])('closes an unlocked session when final verification fails for %s', async authenticate => {
  const { result } = await openLockedTab();
  await act(async () => { await unlock(result.current); });
  expect(result.current.isUnlocked).toBe(true);
  const read = storage.loadSecurityRecord;
  vi.spyOn(storage, 'loadSecurityRecord').mockImplementationOnce(read).mockRejectedValueOnce(new Error('Read failed'));
  await act(async () => { expect((await authenticate(result.current)).ok).toBe(false); });
  expect(result.current.isLocked).toBe(true);
  expect(result.current.isUnlocked).toBe(false);
  expect(result.current.pinModalMode).toBeNull();
});

it('keeps a pending data refresh when a newer security-only sync completes', async () => {
  const { result } = await openPinFreeTab();
  const read = storage.loadSecurityRecord;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  vi.spyOn(storage, 'loadSecurityRecord').mockImplementationOnce(async db => {
    const old = await read(db);
    started = true;
    await pause;
    return old;
  });
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(started).toBe(true));
  await storage.saveAccount(db, {
    id: 'new', name: 'New account', startingBalancePaise: 500, archived: false,
    createdAt: '2026-12-01T12:00:00.000Z',
  });
  const channel = new BroadcastChannel('mom-expense-security-' + db.name);
  channel.postMessage({ type: 'security-changed' });
  channel.close();
  await waitFor(() => expect(storage.loadSecurityRecord).toHaveBeenCalledTimes(2));
  await act(async () => { release(); });
  await waitFor(() => expect(result.current.accounts).toHaveLength(2));
});

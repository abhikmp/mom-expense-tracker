import { afterEach, describe, expect, it } from 'vitest';
import { openDB, type IDBPDatabase } from 'idb';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_SETTINGS,
  type BackupPayload,
  type BankAccount,
  type Category,
  type SecurityRecord,
  type Transaction,
} from '../../src/domain/types';
import {
  clearAllDataAtomic,
  clearSecurityThrottle,
  createSecurityRecordIfAbsent,
  createTransactionAtomic,
  deleteSecurityRecord,
  deleteTransactionAtomic,
  loadAppState,
  loadSecurityRecord,
  loadSecurityThrottle,
  markBackupOrExportCompleted,
  openAppDb,
  recordFailedAttemptAtomic,
  restoreBackupAtomic,
  restoreDeletedTransactionAtomic,
  saveAccount,
  saveCategory,
  saveSecurityRecord,
  saveSettings,
  softDeleteAccountAtomic,
  StaleDataError,
  updateTransactionAtomic,
  type MomExpenseDbSchema,
} from '../../src/storage/db';

let testCounter = 0;
const openDbs: IDBPDatabase<MomExpenseDbSchema>[] = [];

async function createTestDb(): Promise<IDBPDatabase<MomExpenseDbSchema>> {
  testCounter += 1;
  const dbName = `mom-expense-test-${Date.now()}-${testCounter}`;
  const db = await openAppDb(dbName);
  openDbs.push(db);
  return db;
}

function makeAccount(overrides: Partial<BankAccount> = {}): BankAccount {
  return {
    id: 'acc-1',
    name: 'SBI Savings',
    startingBalancePaise: 100_000,
    createdAt: '2026-11-01T08:00:00.000Z',
    archived: false,
    ...overrides,
  };
}

function makeTransaction(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: 'tx-1',
    type: 'expense',
    direction: 'outgoing',
    amountPaise: 4550,
    accountId: 'acc-1',
    categoryId: 'cat-groceries',
    mode: 'GPay',
    date: '2026-11-26',
    note: 'Milk and vegetables',
    createdAt: '2026-11-26T09:00:00.000Z',
    updatedAt: '2026-11-26T09:00:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    db?.close();
  }
});

describe('IndexedDB persistence layer', () => {
  it('loadAppState on fresh DB seeds 0 accounts, 0 transactions, 6 DEFAULT_CATEGORIES, and DEFAULT_SETTINGS', async () => {
    const db = await createTestDb();

    const state = await loadAppState(db);

    expect(state.accounts).toEqual([]);
    expect(state.transactions).toEqual([]);
    expect(state.categories).toEqual(DEFAULT_CATEGORIES);
    expect(state.categories).toHaveLength(6);
    expect(state.settings).toEqual(DEFAULT_SETTINGS);

    // Reloading again does not duplicate seeded records
    const reloaded = await loadAppState(db);
    expect(reloaded.categories).toEqual(DEFAULT_CATEGORIES);
    expect(reloaded.settings).toEqual(DEFAULT_SETTINGS);
  });

  it('createTransactionAtomic stores the transaction, updates lastUsedAccountId, and increments changesSinceLastBackup', async () => {
    const db = await createTestDb();
    await loadAppState(db);
    await saveAccount(db, makeAccount({ id: 'acc-sbi' }));

    const tx = makeTransaction({ id: 'tx-100', accountId: 'acc-sbi', amountPaise: 25000 });
    const updatedSettings = await createTransactionAtomic(db, tx);

    expect(updatedSettings.lastUsedAccountId).toBe('acc-sbi');
    expect(updatedSettings.changesSinceLastBackup).toBe(1);

    const state = await loadAppState(db);
    expect(state.transactions).toEqual([tx]);
    expect(state.settings.lastUsedAccountId).toBe('acc-sbi');
    expect(state.settings.changesSinceLastBackup).toBe(1);
  });

  it('updateTransactionAtomic and deleteTransactionAtomic modify/remove the record and increment changesSinceLastBackup', async () => {
    const db = await createTestDb();
    await loadAppState(db);
    await saveAccount(db, makeAccount({ id: 'acc-1' }));

    const original = makeTransaction({ id: 'tx-1', amountPaise: 1000, note: 'Initial' });
    await createTransactionAtomic(db, original);

    const modified: Transaction = {
      ...original,
      amountPaise: 2250,
      note: 'Updated note',
      updatedAt: '2026-11-26T10:30:00.000Z',
    };
    const afterUpdate = await updateTransactionAtomic(db, modified);
    expect(afterUpdate.changesSinceLastBackup).toBe(2);

    let state = await loadAppState(db);
    expect(state.transactions).toEqual([modified]);

    const afterDelete = await deleteTransactionAtomic(db, 'tx-1');
    expect(afterDelete.changesSinceLastBackup).toBe(3);

    state = await loadAppState(db);
    expect(state.transactions).toEqual([]);
    expect(state.settings.changesSinceLastBackup).toBe(3);
  });

  it('saveAccount creates, renames, adjusts startingBalancePaise, toggles archived, and optionally updates lastUsedAccountId', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    const created = makeAccount({ id: 'acc-hdfc', name: 'HDFC', startingBalancePaise: 50_000 });
    await saveAccount(db, created, true);

    let state = await loadAppState(db);
    expect(state.accounts).toEqual([created]);
    expect(state.settings.lastUsedAccountId).toBe('acc-hdfc');

    const updated: BankAccount = {
      ...created,
      name: 'HDFC Primary',
      startingBalancePaise: 75_000,
      archived: true,
    };
    await saveAccount(db, updated);

    state = await loadAppState(db);
    expect(state.accounts).toEqual([updated]);
    expect(state.settings.lastUsedAccountId).toBe('acc-hdfc');
  });

  it('saveCategory creates, renames, and toggles hidden while preserving id', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    const custom: Category = {
      id: 'cat-gifts',
      name: 'Gifts',
      hidden: false,
      sortOrder: 7,
      isDefault: false,
    };
    await saveCategory(db, custom);

    let state = await loadAppState(db);
    expect(state.categories.find((c) => c.id === 'cat-gifts')).toEqual(custom);

    const edited: Category = {
      ...custom,
      name: 'Family Gifts',
      hidden: true,
    };
    await saveCategory(db, edited);

    state = await loadAppState(db);
    const saved = state.categories.find((c) => c.id === 'cat-gifts');
    expect(saved).toEqual({
      id: 'cat-gifts',
      name: 'Family Gifts',
      hidden: true,
      sortOrder: 7,
      isDefault: false,
    });
  });

  it('saveSettings persists theme, expensePaymentModes, and transferPaymentModes', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    const saved = await saveSettings(db, {
      theme: 'dark',
      expensePaymentModes: ['GPay', 'Cash', 'UPI Lite'],
      transferPaymentModes: ['NEFT', 'Cash'],
    });

    expect(saved.theme).toBe('dark');
    expect(saved.expensePaymentModes).toEqual(['GPay', 'Cash', 'UPI Lite']);
    expect(saved.transferPaymentModes).toEqual(['NEFT', 'Cash']);

    const state = await loadAppState(db);
    expect(state.settings.theme).toBe('dark');
    expect(state.settings.expensePaymentModes).toEqual(['GPay', 'Cash', 'UPI Lite']);
    expect(state.settings.transferPaymentModes).toEqual(['NEFT', 'Cash']);
    expect(state.settings.depositModes).toEqual(DEFAULT_SETTINGS.depositModes);
  });

  it('markBackupOrExportCompleted resets changesSinceLastBackup to 0 and sets lastBackupOrExportAt', async () => {
    const db = await createTestDb();
    await loadAppState(db);
    await saveAccount(db, makeAccount({ id: 'acc-1' }));
    await createTransactionAtomic(db, makeTransaction({ id: 'tx-1', accountId: 'acc-1' }));
    await createTransactionAtomic(db, makeTransaction({ id: 'tx-2', accountId: 'acc-1' }));

    const exportIso = '2026-11-26T12:00:00.000Z';
    const settings = await markBackupOrExportCompleted(db, exportIso);

    expect(settings.changesSinceLastBackup).toBe(0);
    expect(settings.lastBackupOrExportAt).toBe(exportIso);

    const state = await loadAppState(db);
    expect(state.settings.changesSinceLastBackup).toBe(0);
    expect(state.settings.lastBackupOrExportAt).toBe(exportIso);
  });

  it('restoreBackupAtomic replaces all stores, resets changesSinceLastBackup, and sets lastUsedAccountId to first active account', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    // Existing data that must be wiped on restore
    await saveAccount(db, makeAccount({ id: 'old-acc', name: 'Old Bank' }), true);
    await saveCategory(db, {
      id: 'old-cat',
      name: 'Old Category',
      hidden: false,
      sortOrder: 99,
      isDefault: false,
    });
    await createTransactionAtomic(
      db,
      makeTransaction({ id: 'old-tx', accountId: 'old-acc', amountPaise: 999 })
    );

    const payload: BackupPayload = {
      _note: "Monetary fields ending in 'Paise' store integer paise.",
      schemaVersion: 1,
      exportedAt: '2026-11-25T15:00:00.000Z',
      accounts: [
        makeAccount({ id: 'acc-archived', name: 'Closed Account', archived: true }),
        makeAccount({ id: 'acc-active-1', name: 'ICICI', archived: false }),
        makeAccount({ id: 'acc-active-2', name: 'SBI', archived: false }),
      ],
      categories: [
        ...DEFAULT_CATEGORIES,
        { id: 'cat-puja', name: 'Puja', hidden: false, sortOrder: 7, isDefault: false },
      ],
      expensePaymentModes: ['Cash', 'PhonePe'],
      transferPaymentModes: ['IMPS', 'Cheque'],
      transactions: [
        makeTransaction({
          id: 'restored-tx-1',
          accountId: 'acc-active-1',
          categoryId: 'cat-puja',
          amountPaise: 50_000,
        }),
      ],
    };

    const restored = await restoreBackupAtomic(db, payload);

    expect(restored.accounts).toHaveLength(3);
    expect(restored.accounts.map((a) => a.id)).not.toContain('old-acc');
    expect(restored.categories.map((c) => c.id)).not.toContain('old-cat');
    expect(restored.categories).toHaveLength(7);
    expect(restored.transactions).toEqual(payload.transactions);
    expect(restored.settings.expensePaymentModes).toEqual(['Cash', 'PhonePe']);
    expect(restored.settings.transferPaymentModes).toEqual(['IMPS', 'Cheque']);
    expect(restored.settings.changesSinceLastBackup).toBe(0);
    expect(restored.settings.lastUsedAccountId).toBe('acc-active-1');

    const persisted = await loadAppState(db);
    expect(persisted).toEqual(restored);
  });

  it('restoreBackupAtomic sets lastUsedAccountId to null when no restored account is active and rejects invalid payloads', async () => {
    const db = await createTestDb();
    await loadAppState(db);
    await saveAccount(db, makeAccount({ id: 'existing-acc' }), true);

    const allArchivedPayload: BackupPayload = {
      _note: '',
      schemaVersion: 1,
      exportedAt: '2026-11-25T15:00:00.000Z',
      accounts: [makeAccount({ id: 'acc-closed', archived: true })],
      categories: DEFAULT_CATEGORIES,
      transactions: [],
    };

    const restored = await restoreBackupAtomic(db, allArchivedPayload);
    expect(restored.settings.lastUsedAccountId).toBeNull();
    expect(restored.settings.changesSinceLastBackup).toBe(0);

    const invalidPayload = { ...allArchivedPayload, schemaVersion: 99 } as unknown as BackupPayload;
    await expect(restoreBackupAtomic(db, invalidPayload)).rejects.toThrow();

    // Existing DB state remains intact after rejected restore
    const afterFailed = await loadAppState(db);
    expect(afterFailed.accounts.map((a) => a.id)).toEqual(['acc-closed']);
  });

  it('upgrades an existing v1 database to v2 preserving all data and creating the security store', async () => {
    testCounter += 1;
    const dbName = `mom-expense-v1-upgrade-${Date.now()}-${testCounter}`;

    const seededAccount = makeAccount({ id: 'acc-v1', name: 'SBI v1' });
    const seededTx = makeTransaction({ id: 'tx-v1', accountId: 'acc-v1', amountPaise: 12345 });

    const v1Db = await openDB(dbName, 1, {
      upgrade(db) {
        db.createObjectStore('accounts', { keyPath: 'id' });
        db.createObjectStore('categories', { keyPath: 'id' });
        const txStore = db.createObjectStore('transactions', { keyPath: 'id' });
        txStore.createIndex('by-date', 'date');
        txStore.createIndex('by-account', 'accountId');
        db.createObjectStore('settings', { keyPath: 'key' });
      },
    });
    await v1Db.put('accounts', seededAccount);
    await v1Db.put('categories', DEFAULT_CATEGORIES[0]);
    await v1Db.put('transactions', seededTx);
    await v1Db.put('settings', {
      key: 'app',
      ...DEFAULT_SETTINGS,
      lastUsedAccountId: 'acc-v1',
      changesSinceLastBackup: 4,
    });
    v1Db.close();

    const upgradedDb = await openAppDb(dbName);
    openDbs.push(upgradedDb);

    expect(upgradedDb.version).toBe(2);
    expect(upgradedDb.objectStoreNames.contains('security')).toBe(true);

    const state = await loadAppState(upgradedDb);
    expect(state.accounts).toEqual([seededAccount]);
    expect(state.categories).toEqual([DEFAULT_CATEGORIES[0]]);
    expect(state.transactions).toEqual([seededTx]);
    expect(state.settings.lastUsedAccountId).toBe('acc-v1');
    expect(state.settings.changesSinceLastBackup).toBe(4);
    await expect(loadSecurityRecord(upgradedDb)).resolves.toBeNull();
  });

  it('loads, saves, and deletes the security lock record', async () => {
    const db = await createTestDb();

    await expect(loadSecurityRecord(db)).resolves.toBeNull();

    const record: SecurityRecord = {
      key: 'lock',
      pinHash: {
        algorithm: 'PBKDF2-SHA256',
        iterations: 100_000,
        saltB64: 'c2FsdDE=',
        hashB64: 'aGFzaDE=',
      },
      masterPasswordHash: {
        algorithm: 'PBKDF2-SHA256',
        iterations: 100_000,
        saltB64: 'c2FsdDI=',
        hashB64: 'aGFzaDI=',
      },
      updatedAt: '2026-11-27T10:00:00.000Z',
    };

    await saveSecurityRecord(db, record);
    await expect(loadSecurityRecord(db)).resolves.toEqual(record);

    await deleteSecurityRecord(db);
    await expect(loadSecurityRecord(db)).resolves.toBeNull();
  });

  it('restoreBackupAtomic does not delete or overwrite an existing security lock record', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    const lockRecord: SecurityRecord = {
      key: 'lock',
      pinHash: {
        algorithm: 'PBKDF2-SHA256',
        iterations: 100_000,
        saltB64: 'c2FsdDE=',
        hashB64: 'aGFzaDE=',
      },
      masterPasswordHash: {
        algorithm: 'PBKDF2-SHA256',
        iterations: 100_000,
        saltB64: 'c2FsdDI=',
        hashB64: 'aGFzaDI=',
      },
      updatedAt: '2026-11-27T10:00:00.000Z',
    };
    await saveSecurityRecord(db, lockRecord);

    const payload: BackupPayload = {
      _note: '',
      schemaVersion: 1,
      exportedAt: '2026-11-27T11:00:00.000Z',
      accounts: [makeAccount({ id: 'acc-restored' })],
      categories: DEFAULT_CATEGORIES,
      transactions: [],
    };

    await restoreBackupAtomic(db, payload);

    await expect(loadSecurityRecord(db)).resolves.toEqual(lockRecord);
  });

  it('restoreDeletedTransactionAtomic restores a deleted transaction and decrements changesSinceLastBackup clamped at 0', async () => {
    const db = await createTestDb();
    await loadAppState(db);
    await saveAccount(db, makeAccount({ id: 'acc-1' }));

    const txRecord = makeTransaction({ id: 'tx-undo', accountId: 'acc-1', amountPaise: 5000 });
    await createTransactionAtomic(db, txRecord);
    const afterDelete = await deleteTransactionAtomic(db, 'tx-undo');
    expect(afterDelete.changesSinceLastBackup).toBe(2);

    const afterUndo = await restoreDeletedTransactionAtomic(db, txRecord);
    expect(afterUndo.changesSinceLastBackup).toBe(1);

    const state = await loadAppState(db);
    expect(state.transactions).toEqual([txRecord]);

    // Clamps at 0 when changesSinceLastBackup is already 0
    await saveSettings(db, { changesSinceLastBackup: 0 });
    const clamped = await restoreDeletedTransactionAtomic(
      db,
      makeTransaction({ id: 'tx-undo-2', accountId: 'acc-1' })
    );
    expect(clamped.changesSinceLastBackup).toBe(0);
  });

  it('createSecurityRecordIfAbsent stores when empty and refuses to overwrite an existing lock record', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    const first = {
      key: 'lock' as const,
      pinHash: {
        algorithm: 'PBKDF2-SHA256' as const,
        iterations: 100_000,
        saltB64: 'c2FsdDE=',
        hashB64: 'aGFzaDE=',
      },
      masterPasswordHash: {
        algorithm: 'PBKDF2-SHA256' as const,
        iterations: 100_000,
        saltB64: 'c2FsdDI=',
        hashB64: 'aGFzaDI=',
      },
      updatedAt: '2026-11-27T10:00:00.000Z',
    };
    const second = {
      ...first,
      pinHash: { ...first.pinHash, hashB64: 'b3ZlcndyaXRl' },
      updatedAt: '2026-11-27T11:00:00.000Z',
    };

    const res1 = await createSecurityRecordIfAbsent(db, first);
    expect(res1).toEqual({ created: true });

    const res2 = await createSecurityRecordIfAbsent(db, second);
    expect(res2).toEqual({ created: false, existing: first });
    await expect(loadSecurityRecord(db)).resolves.toEqual(first);
  });

  it('persists independent PIN and Master Password throttle counts/cooldowns, preserves them across restoreBackupAtomic, and clears them cleanly', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    await expect(loadSecurityThrottle(db)).resolves.toEqual({
      key: 'throttle',
      failedPinAttempts: 0,
      pinCooldownUntil: 0,
      failedMasterAttempts: 0,
      masterCooldownUntil: 0,
    });

    // 4 failed PIN attempts: no cooldown yet
    for (let i = 1; i <= 4; i += 1) {
      const updated = await recordFailedAttemptAtomic(db, 'pin', 100_000 + i);
      expect(updated.failedPinAttempts).toBe(i);
      expect(updated.pinCooldownUntil).toBe(0);
    }

    // 5th failed PIN attempt sets 30s cooldown, leaving Master counter untouched
    const pinLocked = await recordFailedAttemptAtomic(db, 'pin', 100_005);
    expect(pinLocked).toEqual({
      key: 'throttle',
      failedPinAttempts: 5,
      pinCooldownUntil: 130_005,
      failedMasterAttempts: 0,
      masterCooldownUntil: 0,
    });

    // 5 failed Master attempts trigger Master cooldown independently
    for (let i = 1; i <= 4; i += 1) {
      await recordFailedAttemptAtomic(db, 'master', 200_000 + i);
    }
    const bothLocked = await recordFailedAttemptAtomic(db, 'master', 200_005);
    expect(bothLocked).toEqual({
      key: 'throttle',
      failedPinAttempts: 5,
      pinCooldownUntil: 130_005,
      failedMasterAttempts: 5,
      masterCooldownUntil: 230_005,
    });

    // Restoring a backup must not clear persisted throttle state
    await restoreBackupAtomic(db, {
      _note: '',
      schemaVersion: 1,
      exportedAt: '2026-11-27T11:00:00.000Z',
      accounts: [makeAccount({ id: 'acc-restored' })],
      categories: DEFAULT_CATEGORIES,
      transactions: [],
    });
    await expect(loadSecurityThrottle(db)).resolves.toEqual(bothLocked);

    // Clearing only PIN resets PIN fields without clearing Master fields
    await expect(clearSecurityThrottle(db, 'pin')).resolves.toEqual({
      key: 'throttle',
      failedPinAttempts: 0,
      pinCooldownUntil: 0,
      failedMasterAttempts: 5,
      masterCooldownUntil: 230_005,
    });

    // deleteSecurityRecord wipes both lock and throttle records
    await deleteSecurityRecord(db);
    await expect(loadSecurityThrottle(db)).resolves.toEqual({
      key: 'throttle',
      failedPinAttempts: 0,
      pinCooldownUntil: 0,
      failedMasterAttempts: 0,
      masterCooldownUntil: 0,
    });

    // createSecurityRecordIfAbsent and saveSecurityRecord clear stale throttle atomically
    await recordFailedAttemptAtomic(db, 'pin', 300_000);
    const lockRecord: SecurityRecord = {
      key: 'lock',
      pinHash: {
        algorithm: 'PBKDF2-SHA256',
        iterations: 100_000,
        saltB64: 'c2FsdDE=',
        hashB64: 'aGFzaDE=',
      },
      masterPasswordHash: {
        algorithm: 'PBKDF2-SHA256',
        iterations: 100_000,
        saltB64: 'c2FsdDI=',
        hashB64: 'aGFzaDI=',
      },
      updatedAt: '2026-11-27T12:00:00.000Z',
    };
    await expect(createSecurityRecordIfAbsent(db, lockRecord)).resolves.toEqual({ created: true });
    await expect(loadSecurityThrottle(db)).resolves.toEqual({
      key: 'throttle',
      failedPinAttempts: 0,
      pinCooldownUntil: 0,
      failedMasterAttempts: 0,
      masterCooldownUntil: 0,
    });

    await recordFailedAttemptAtomic(db, 'master', 300_005);
    await saveSecurityRecord(db, { ...lockRecord, updatedAt: '2026-11-27T12:05:00.000Z' });
    await expect(loadSecurityThrottle(db)).resolves.toEqual({
      key: 'throttle',
      failedPinAttempts: 0,
      pinCooldownUntil: 0,
      failedMasterAttempts: 0,
      masterCooldownUntil: 0,
    });
  });

  it('softDeleteAccountAtomic marks account deleted while preserving transactions and clears matching lastUsedAccountId', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    const accKeep = makeAccount({ id: 'acc-keep', name: 'SBI Savings', archived: false });
    const accDel = makeAccount({ id: 'acc-del', name: 'Canara Old', archived: true });
    await saveAccount(db, accKeep, false);
    await saveAccount(db, accDel, true); // sets lastUsedAccountId = 'acc-del'
    await createTransactionAtomic(db, makeTransaction({ id: 'tx-del', accountId: 'acc-del' }));

    const result = await softDeleteAccountAtomic(db, 'acc-del', '2026-11-28T12:00:00.000Z');
    expect(result).not.toBeNull();
    expect(result?.account).toMatchObject({
      id: 'acc-del',
      archived: true,
      deleted: true,
      deletedAt: '2026-11-28T12:00:00.000Z',
    });
    expect(result?.settings.lastUsedAccountId).toBeNull();

    const loaded = await loadAppState(db);
    expect(loaded.transactions).toHaveLength(1);
    expect(loaded.transactions[0].accountId).toBe('acc-del');
    expect(loaded.accounts.find((a) => a.id === 'acc-del')?.deleted).toBe(true);

    // Returns null for missing account
    await expect(
      softDeleteAccountAtomic(db, 'acc-missing', '2026-11-28T12:00:00.000Z')
    ).resolves.toBeNull();
  });

  it('restoreBackupAtomic skips deleted accounts when choosing lastUsedAccountId', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    const payload: BackupPayload = {
      _note: '',
      schemaVersion: 1,
      exportedAt: '2026-11-28T10:00:00.000Z',
      accounts: [
        makeAccount({ id: 'acc-deleted', archived: false, deleted: true }),
        makeAccount({ id: 'acc-arch', archived: true }),
        makeAccount({ id: 'acc-active', archived: false }),
      ],
      categories: DEFAULT_CATEGORIES,
      transactions: [],
    };

    const restored = await restoreBackupAtomic(db, payload);
    expect(restored.settings.lastUsedAccountId).toBe('acc-active');
  });

  it('clearAllDataAtomic wipes accounts, transactions, custom categories/settings, and security records back to fresh defaults', async () => {
    const db = await createTestDb();
    await loadAppState(db);

    await saveAccount(db, makeAccount({ id: 'acc-1' }), true);
    await createTransactionAtomic(db, makeTransaction({ id: 'tx-1', accountId: 'acc-1' }));
    await saveCategory(db, {
      id: 'cat-custom',
      name: 'Gifts',
      hidden: false,
      sortOrder: 7,
      isDefault: false,
    });
    await saveSettings(db, {
      theme: 'dark',
      expensePaymentModes: ['GPay', 'Cash', 'Card', 'Crypto'],
      lastBackupOrExportAt: '2026-11-20T00:00:00.000Z',
      changesSinceLastBackup: 12,
    });
    await saveSecurityRecord(db, {
      key: 'lock',
      pinHash: { algorithm: 'PBKDF2-SHA256', iterations: 100_000, saltB64: 'YQ==', hashB64: 'Yg==' },
      masterPasswordHash: { algorithm: 'PBKDF2-SHA256', iterations: 100_000, saltB64: 'Yw==', hashB64: 'ZA==' },
      updatedAt: '2026-11-27T12:00:00.000Z',
    });
    await recordFailedAttemptAtomic(db, 'master', 500_000);

    const reset = await clearAllDataAtomic(db);

    expect(reset.accounts).toEqual([]);
    expect(reset.transactions).toEqual([]);
    expect(reset.categories).toEqual(DEFAULT_CATEGORIES);
    expect(reset.settings).toEqual(DEFAULT_SETTINGS);

    const reloaded = await loadAppState(db);
    expect(reloaded.accounts).toEqual([]);
    expect(reloaded.transactions).toEqual([]);
    expect(reloaded.categories).toEqual(DEFAULT_CATEGORIES);
    expect(reloaded.settings).toEqual(DEFAULT_SETTINGS);
    await expect(loadSecurityRecord(db)).resolves.toBeNull();
    await expect(loadSecurityThrottle(db)).resolves.toEqual({
      key: 'throttle',
      failedPinAttempts: 0,
      pinCooldownUntil: 0,
      failedMasterAttempts: 0,
      masterCooldownUntil: 0,
    });
  });

  it('rejects stale-epoch writes with StaleDataError after clearAllDataAtomic', async () => {
    const db = await createTestDb();
    const initial = await loadAppState(db);
    await saveAccount(db, makeAccount({ id: 'acc-1' }), true, initial.dataEpoch);
    const tx = makeTransaction({ id: 'tx-1', accountId: 'acc-1' });
    await createTransactionAtomic(db, tx, initial.dataEpoch);

    const reset = await clearAllDataAtomic(db);
    expect(reset.dataEpoch).not.toBe(initial.dataEpoch);

    await expect(
      updateTransactionAtomic(db, { ...tx, note: 'Resurrected' }, initial.dataEpoch)
    ).rejects.toBeInstanceOf(StaleDataError);
    await expect(
      restoreDeletedTransactionAtomic(db, tx, initial.dataEpoch)
    ).rejects.toBeInstanceOf(StaleDataError);
    await expect(
      saveAccount(db, makeAccount({ id: 'acc-2' }), false, initial.dataEpoch)
    ).rejects.toBeInstanceOf(StaleDataError);

    const after = await loadAppState(db);
    expect(after.accounts).toEqual([]);
    expect(after.transactions).toEqual([]);
  });
});

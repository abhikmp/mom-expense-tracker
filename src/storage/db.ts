import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_SETTINGS,
  type AppSettings,
  type BackupPayload,
  type BankAccount,
  type Category,
  type DataEpochRecord,
  type SecurityRecord,
  type SecurityThrottleRecord,
  type Transaction,
} from '../domain/types';
import { validateBackupPayload } from '../domain/validation';

const DEFAULT_DB_NAME = 'mom-expense-tracker';
const DB_VERSION = 2;
const SETTINGS_KEY = 'app' as const;
const SECURITY_KEY = 'lock' as const;
const SECURITY_THROTTLE_KEY = 'throttle' as const;
const DATA_EPOCH_KEY = 'data-epoch' as const;
const INITIAL_DATA_EPOCH = 'initial' as const;
const MAX_FAILED_AUTH_ATTEMPTS = 5;
const AUTH_COOLDOWN_MS = 30_000;

export class StaleDataError extends Error {
  constructor(message: string = 'App data was reset or replaced in another tab.') {
    super(message);
    this.name = 'StaleDataError';
  }
}

export interface SettingsRecord extends AppSettings {
  key: typeof SETTINGS_KEY;
}

export interface MomExpenseDbSchema extends DBSchema {
  accounts: {
    key: string;
    value: BankAccount;
  };
  categories: {
    key: string;
    value: Category;
  };
  transactions: {
    key: string;
    value: Transaction;
    indexes: {
      'by-date': string;
      'by-account': string;
    };
  };
  settings: {
    key: typeof SETTINGS_KEY;
    value: SettingsRecord;
  };
  security: {
    key: typeof SECURITY_KEY | typeof SECURITY_THROTTLE_KEY | typeof DATA_EPOCH_KEY;
    value: SecurityRecord | SecurityThrottleRecord | DataEpochRecord;
  };
}

export interface AppDbState {
  accounts: BankAccount[];
  categories: Category[];
  transactions: Transaction[];
  settings: AppSettings;
  dataEpoch: string;
}

type SecurityStoreValue = SecurityRecord | SecurityThrottleRecord | DataEpochRecord;

function createEpochToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `epoch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isDataEpochRecord(record: SecurityStoreValue | undefined): record is DataEpochRecord {
  return Boolean(record && record.key === DATA_EPOCH_KEY && typeof record.epoch === 'string');
}

function readEpochFromRecord(record: SecurityStoreValue | undefined): string {
  return isDataEpochRecord(record) ? record.epoch : INITIAL_DATA_EPOCH;
}

async function assertExpectedEpoch(
  securityStore: { get: (key: typeof DATA_EPOCH_KEY) => Promise<SecurityStoreValue | undefined> },
  expectedEpoch?: string
): Promise<void> {
  if (expectedEpoch === undefined) return;
  const currentEpoch = readEpochFromRecord(await securityStore.get(DATA_EPOCH_KEY));
  if (currentEpoch !== expectedEpoch) {
    throw new StaleDataError();
  }
}

function cloneDefaultSettings(): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    expensePaymentModes: [...DEFAULT_SETTINGS.expensePaymentModes],
    transferPaymentModes: [...DEFAULT_SETTINGS.transferPaymentModes],
    depositModes: [...DEFAULT_SETTINGS.depositModes],
  };
}

function toAppSettings(record: SettingsRecord | undefined): AppSettings {
  const defaults = cloneDefaultSettings();
  if (!record) return defaults;
  return {
    theme: record.theme ?? defaults.theme,
    expensePaymentModes: Array.isArray(record.expensePaymentModes)
      ? [...record.expensePaymentModes]
      : defaults.expensePaymentModes,
    transferPaymentModes: Array.isArray(record.transferPaymentModes)
      ? [...record.transferPaymentModes]
      : defaults.transferPaymentModes,
    depositModes: Array.isArray(record.depositModes)
      ? [...record.depositModes]
      : defaults.depositModes,
    lastUsedAccountId: record.lastUsedAccountId ?? defaults.lastUsedAccountId,
    lastBackupOrExportAt: record.lastBackupOrExportAt ?? defaults.lastBackupOrExportAt,
    changesSinceLastBackup:
      typeof record.changesSinceLastBackup === 'number'
        ? record.changesSinceLastBackup
        : defaults.changesSinceLastBackup,
  };
}

function toSettingsRecord(settings: AppSettings): SettingsRecord {
  return {
    key: SETTINGS_KEY,
    ...settings,
    expensePaymentModes: [...settings.expensePaymentModes],
    transferPaymentModes: [...settings.transferPaymentModes],
    depositModes: [...settings.depositModes],
  };
}

function sortCategories(categories: Category[]): Category[] {
  return [...categories].sort((a, b) => a.sortOrder - b.sortOrder);
}

function sortAccounts(accounts: BankAccount[]): BankAccount[] {
  return [...accounts].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
}

function sortTransactions(transactions: Transaction[]): Transaction[] {
  return [...transactions].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Opens (and upgrades if needed) the IndexedDB database for Mom Expense Tracker.
 */
export async function openAppDb(
  dbName: string = DEFAULT_DB_NAME
): Promise<IDBPDatabase<MomExpenseDbSchema>> {
  return openDB<MomExpenseDbSchema>(dbName, DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('accounts')) {
        db.createObjectStore('accounts', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('categories')) {
        db.createObjectStore('categories', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('transactions')) {
        const txStore = db.createObjectStore('transactions', { keyPath: 'id' });
        txStore.createIndex('by-date', 'date');
        txStore.createIndex('by-account', 'accountId');
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('security')) {
        db.createObjectStore('security', { keyPath: 'key' });
      }
    },
  });
}

/**
 * Loads the persisted dataset epoch token used to reject writes from stale tabs.
 */
export async function loadDataEpoch(db: IDBPDatabase<MomExpenseDbSchema>): Promise<string> {
  const record = await db.get('security', DATA_EPOCH_KEY);
  return readEpochFromRecord(record);
}

/**
 * Loads all persisted state, seeding default categories and settings on first launch.
 */
export async function loadAppState(
  db: IDBPDatabase<MomExpenseDbSchema>
): Promise<AppDbState> {
  const tx = db.transaction(
    ['accounts', 'categories', 'transactions', 'settings', 'security'],
    'readwrite'
  );
  const [accounts, rawCategories, transactions, rawSettings, rawEpoch] = await Promise.all([
    tx.objectStore('accounts').getAll(),
    tx.objectStore('categories').getAll(),
    tx.objectStore('transactions').getAll(),
    tx.objectStore('settings').get(SETTINGS_KEY),
    tx.objectStore('security').get(DATA_EPOCH_KEY),
  ]);

  let categories = rawCategories;
  if (categories.length === 0) {
    const categoryStore = tx.objectStore('categories');
    categories = DEFAULT_CATEGORIES.map((category) => ({ ...category }));
    await Promise.all(categories.map((category) => categoryStore.put(category)));
  }

  const settings = toAppSettings(rawSettings);
  if (!rawSettings) {
    await tx.objectStore('settings').put(toSettingsRecord(settings));
  }

  await tx.done;

  return {
    accounts: sortAccounts(accounts),
    categories: sortCategories(categories),
    transactions: sortTransactions(transactions),
    settings,
    dataEpoch: readEpochFromRecord(rawEpoch),
  };
}

/**
 * Atomically persists a new transaction and updates `lastUsedAccountId` and `changesSinceLastBackup`.
 */
export async function createTransactionAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  record: Transaction,
  expectedEpoch?: string
): Promise<AppSettings> {
  const tx = db.transaction(['transactions', 'settings', 'accounts', 'security'], 'readwrite');
  const settingsStore = tx.objectStore('settings');

  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
  if (expectedEpoch !== undefined) {
    const targetAccount = await tx.objectStore('accounts').get(record.accountId);
    if (!targetAccount || targetAccount.deleted) {
      throw new StaleDataError();
    }
  }

  await tx.objectStore('transactions').put(record);
  const current = toAppSettings(await settingsStore.get(SETTINGS_KEY));
  const nextSettings: AppSettings = {
    ...current,
    lastUsedAccountId: record.accountId,
    changesSinceLastBackup: current.changesSinceLastBackup + 1,
  };
  await settingsStore.put(toSettingsRecord(nextSettings));
  await tx.done;

  return nextSettings;
}

/**
 * Atomically updates an existing transaction and increments `changesSinceLastBackup`.
 */
export async function updateTransactionAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  record: Transaction,
  expectedEpoch?: string
): Promise<AppSettings> {
  const tx = db.transaction(['transactions', 'settings', 'accounts', 'security'], 'readwrite');
  const txStore = tx.objectStore('transactions');
  const settingsStore = tx.objectStore('settings');

  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
  if (expectedEpoch !== undefined) {
    const [existingTx, targetAccount] = await Promise.all([
      txStore.get(record.id),
      tx.objectStore('accounts').get(record.accountId),
    ]);
    if (!existingTx || !targetAccount) {
      throw new StaleDataError();
    }
  }

  await txStore.put(record);
  const current = toAppSettings(await settingsStore.get(SETTINGS_KEY));
  const nextSettings: AppSettings = {
    ...current,
    changesSinceLastBackup: current.changesSinceLastBackup + 1,
  };
  await settingsStore.put(toSettingsRecord(nextSettings));
  await tx.done;

  return nextSettings;
}

/**
 * Atomically deletes a transaction by ID and increments `changesSinceLastBackup` if it existed.
 */
export async function deleteTransactionAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  txId: string,
  expectedEpoch?: string
): Promise<AppSettings> {
  const tx = db.transaction(['transactions', 'settings', 'security'], 'readwrite');
  const txStore = tx.objectStore('transactions');
  const settingsStore = tx.objectStore('settings');

  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);

  const existing = await txStore.get(txId);
  const current = toAppSettings(await settingsStore.get(SETTINGS_KEY));

  if (!existing) {
    await tx.done;
    return current;
  }

  await txStore.delete(txId);
  const nextSettings: AppSettings = {
    ...current,
    changesSinceLastBackup: current.changesSinceLastBackup + 1,
  };
  await settingsStore.put(toSettingsRecord(nextSettings));
  await tx.done;

  return nextSettings;
}

/**
 * Saves a bank account and optionally marks it as `lastUsedAccountId`.
 */
export async function saveAccount(
  db: IDBPDatabase<MomExpenseDbSchema>,
  account: BankAccount,
  updateLastUsed: boolean = false,
  expectedEpoch?: string
): Promise<void> {
  const tx = db.transaction(['accounts', 'settings', 'security'], 'readwrite');
  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
  await tx.objectStore('accounts').put(account);
  if (updateLastUsed) {
    const settingsStore = tx.objectStore('settings');
    const current = toAppSettings(await settingsStore.get(SETTINGS_KEY));
    const nextSettings: AppSettings = {
      ...current,
      lastUsedAccountId: account.id,
    };
    await settingsStore.put(toSettingsRecord(nextSettings));
  }
  await tx.done;
}

/**
 * Soft-deletes a bank account (marking `archived: true` and `deleted: true`) while preserving
 * all historical transactions, and clears `lastUsedAccountId` if it referenced the deleted account.
 */
export async function softDeleteAccountAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  accountId: string,
  deletedAtIso: string,
  expectedEpoch?: string
): Promise<{ account: BankAccount; settings: AppSettings } | null> {
  const tx = db.transaction(['accounts', 'settings', 'security'], 'readwrite');
  const accountsStore = tx.objectStore('accounts');
  const settingsStore = tx.objectStore('settings');

  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);

  const existing = await accountsStore.get(accountId);
  if (!existing) {
    await tx.done;
    return null;
  }

  const updated: BankAccount = {
    ...existing,
    archived: true,
    deleted: true,
    deletedAt: deletedAtIso,
  };
  await accountsStore.put(updated);

  const current = toAppSettings(await settingsStore.get(SETTINGS_KEY));
  const nextSettings: AppSettings =
    current.lastUsedAccountId === accountId
      ? { ...current, lastUsedAccountId: null }
      : current;
  if (current.lastUsedAccountId === accountId) {
    await settingsStore.put(toSettingsRecord(nextSettings));
  }
  await tx.done;

  return { account: updated, settings: nextSettings };
}

/**
 * Saves a category record (create, rename, or toggle hidden while preserving `id`).
 */
export async function saveCategory(
  db: IDBPDatabase<MomExpenseDbSchema>,
  category: Category,
  expectedEpoch?: string
): Promise<void> {
  const tx = db.transaction(['categories', 'security'], 'readwrite');
  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
  await tx.objectStore('categories').put(category);
  await tx.done;
}

/**
 * Applies a partial patch to app settings and returns the updated settings.
 */
export async function saveSettings(
  db: IDBPDatabase<MomExpenseDbSchema>,
  patch: Partial<AppSettings>,
  expectedEpoch?: string
): Promise<AppSettings> {
  const tx = db.transaction(['settings', 'security'], 'readwrite');
  const settingsStore = tx.objectStore('settings');
  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
  const current = toAppSettings(await settingsStore.get(SETTINGS_KEY));
  const nextSettings = toAppSettings({
    key: SETTINGS_KEY,
    ...current,
    ...patch,
  });
  await settingsStore.put(toSettingsRecord(nextSettings));
  await tx.done;

  return nextSettings;
}

/**
 * Records a completed JSON backup or CSV export and resets `changesSinceLastBackup` to `0`.
 */
export async function markBackupOrExportCompleted(
  db: IDBPDatabase<MomExpenseDbSchema>,
  exportedAtIso: string,
  expectedEpoch?: string
): Promise<AppSettings> {
  return saveSettings(
    db,
    {
      lastBackupOrExportAt: exportedAtIso,
      changesSinceLastBackup: 0,
    },
    expectedEpoch
  );
}

/**
 * Atomically validates and restores a backup payload, replacing all stored data.
 */
export async function restoreBackupAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  payload: BackupPayload
): Promise<AppDbState> {
  const validation = validateBackupPayload(payload);
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  const valid = validation.payload;
  const tx = db.transaction(
    ['accounts', 'categories', 'transactions', 'settings', 'security'],
    'readwrite'
  );
  const accountsStore = tx.objectStore('accounts');
  const categoriesStore = tx.objectStore('categories');
  const transactionsStore = tx.objectStore('transactions');
  const settingsStore = tx.objectStore('settings');
  const securityStore = tx.objectStore('security');

  const currentSettings = toAppSettings(await settingsStore.get(SETTINGS_KEY));

  await Promise.all([
    accountsStore.clear(),
    categoriesStore.clear(),
    transactionsStore.clear(),
  ]);

  const accounts = valid.accounts.map((account) => ({ ...account }));
  const categories = valid.categories.map((category) => ({ ...category }));
  const transactions = valid.transactions.map((item) => ({ ...item }));

  const firstActiveAccount = accounts.find((account) => !account.archived && !account.deleted);
  const nextSettings: AppSettings = {
    ...currentSettings,
    expensePaymentModes: valid.expensePaymentModes
      ? [...valid.expensePaymentModes]
      : [...DEFAULT_SETTINGS.expensePaymentModes],
    transferPaymentModes: valid.transferPaymentModes
      ? [...valid.transferPaymentModes]
      : [...DEFAULT_SETTINGS.transferPaymentModes],
    lastUsedAccountId: firstActiveAccount ? firstActiveAccount.id : null,
    changesSinceLastBackup: 0,
  };
  const nextEpoch = createEpochToken();

  await Promise.all([
    ...accounts.map((account) => accountsStore.put(account)),
    ...categories.map((category) => categoriesStore.put(category)),
    ...transactions.map((item) => transactionsStore.put(item)),
    settingsStore.put(toSettingsRecord(nextSettings)),
    securityStore.put({ key: DATA_EPOCH_KEY, epoch: nextEpoch }),
  ]);

  await tx.done;

  return {
    accounts: sortAccounts(accounts),
    categories: sortCategories(categories),
    transactions: sortTransactions(transactions),
    settings: nextSettings,
    dataEpoch: nextEpoch,
  };
}

function isSecurityLockRecord(
  record: SecurityStoreValue | undefined
): record is SecurityRecord {
  return Boolean(record && record.key === SECURITY_KEY);
}

function toNonNegativeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function toNonNegativeTimestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeThrottleRecord(
  record: SecurityStoreValue | undefined
): SecurityThrottleRecord {
  if (!record || record.key !== SECURITY_THROTTLE_KEY) {
    return {
      key: SECURITY_THROTTLE_KEY,
      failedPinAttempts: 0,
      pinCooldownUntil: 0,
      failedMasterAttempts: 0,
      masterCooldownUntil: 0,
    };
  }
  return {
    key: SECURITY_THROTTLE_KEY,
    failedPinAttempts: toNonNegativeCount(record.failedPinAttempts),
    pinCooldownUntil: toNonNegativeTimestamp(record.pinCooldownUntil),
    failedMasterAttempts: toNonNegativeCount(record.failedMasterAttempts),
    masterCooldownUntil: toNonNegativeTimestamp(record.masterCooldownUntil),
  };
}

/**
 * Loads the persisted PIN/Master Password security record, or `null` if lock is not enabled.
 */
export async function loadSecurityRecord(
  db: IDBPDatabase<MomExpenseDbSchema>
): Promise<SecurityRecord | null> {
  const record = await db.get('security', SECURITY_KEY);
  return isSecurityLockRecord(record) ? record : null;
}

/**
 * Persists the PIN/Master Password security record and clears any stale throttle state atomically.
 */
export async function saveSecurityRecord(
  db: IDBPDatabase<MomExpenseDbSchema>,
  record: SecurityRecord
): Promise<void> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  await Promise.all([store.put(record), store.delete(SECURITY_THROTTLE_KEY)]);
  await tx.done;
}

/**
 * Atomically creates the PIN/Master Password security record only if none exists yet, clearing stale throttle state.
 */
export async function createSecurityRecordIfAbsent(
  db: IDBPDatabase<MomExpenseDbSchema>,
  record: SecurityRecord
): Promise<{ created: true } | { created: false; existing: SecurityRecord }> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  const existing = await store.get(SECURITY_KEY);
  if (isSecurityLockRecord(existing)) {
    await tx.done;
    return { created: false, existing };
  }
  await Promise.all([store.put(record), store.delete(SECURITY_THROTTLE_KEY)]);
  await tx.done;
  return { created: true };
}

/**
 * Loads persisted PIN and Master Password attempt counts and cooldown deadlines.
 */
export async function loadSecurityThrottle(
  db: IDBPDatabase<MomExpenseDbSchema>
): Promise<SecurityThrottleRecord> {
  const record = await db.get('security', SECURITY_THROTTLE_KEY);
  return normalizeThrottleRecord(record);
}

/**
 * Atomically records a failed PIN or Master Password attempt and activates a 30s cooldown at 5 failures.
 */
export async function recordFailedAttemptAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  target: 'pin' | 'master',
  nowMs: number = Date.now(),
  maxAttempts: number = MAX_FAILED_AUTH_ATTEMPTS,
  cooldownMs: number = AUTH_COOLDOWN_MS
): Promise<SecurityThrottleRecord> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  const current = normalizeThrottleRecord(await store.get(SECURITY_THROTTLE_KEY));

  let next: SecurityThrottleRecord;
  if (target === 'pin') {
    const failedPinAttempts = current.failedPinAttempts + 1;
    next = {
      ...current,
      failedPinAttempts,
      pinCooldownUntil: failedPinAttempts >= maxAttempts ? nowMs + cooldownMs : current.pinCooldownUntil,
    };
  } else {
    const failedMasterAttempts = current.failedMasterAttempts + 1;
    next = {
      ...current,
      failedMasterAttempts,
      masterCooldownUntil:
        failedMasterAttempts >= maxAttempts ? nowMs + cooldownMs : current.masterCooldownUntil,
    };
  }

  await store.put(next);
  await tx.done;
  return next;
}

/**
 * Atomically clears persisted PIN, Master Password, or all throttle counters and cooldowns.
 */
export async function clearSecurityThrottle(
  db: IDBPDatabase<MomExpenseDbSchema>,
  scope: 'all' | 'pin' | 'master' = 'all'
): Promise<SecurityThrottleRecord> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  if (scope === 'all') {
    await store.delete(SECURITY_THROTTLE_KEY);
    await tx.done;
    return normalizeThrottleRecord(undefined);
  }

  const current = normalizeThrottleRecord(await store.get(SECURITY_THROTTLE_KEY));
  const next: SecurityThrottleRecord =
    scope === 'pin'
      ? { ...current, failedPinAttempts: 0, pinCooldownUntil: 0 }
      : { ...current, failedMasterAttempts: 0, masterCooldownUntil: 0 };

  if (
    next.failedPinAttempts === 0 &&
    next.pinCooldownUntil === 0 &&
    next.failedMasterAttempts === 0 &&
    next.masterCooldownUntil === 0
  ) {
    await store.delete(SECURITY_THROTTLE_KEY);
  } else {
    await store.put(next);
  }
  await tx.done;
  return next;
}

/**
 * Removes the persisted PIN/Master Password security lock and throttle records.
 */
export async function deleteSecurityRecord(
  db: IDBPDatabase<MomExpenseDbSchema>
): Promise<void> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  await Promise.all([store.delete(SECURITY_KEY), store.delete(SECURITY_THROTTLE_KEY)]);
  await tx.done;
}

/**
 * Atomically restores a previously deleted transaction and decrements `changesSinceLastBackup` (clamped to `>= 0`).
 */
export async function restoreDeletedTransactionAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  record: Transaction,
  expectedEpoch?: string
): Promise<AppSettings> {
  const tx = db.transaction(['transactions', 'settings', 'accounts', 'security'], 'readwrite');
  const settingsStore = tx.objectStore('settings');

  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
  if (expectedEpoch !== undefined) {
    const targetAccount = await tx.objectStore('accounts').get(record.accountId);
    if (!targetAccount) {
      throw new StaleDataError();
    }
  }

  await tx.objectStore('transactions').put(record);
  const current = toAppSettings(await settingsStore.get(SETTINGS_KEY));
  const nextSettings: AppSettings = {
    ...current,
    changesSinceLastBackup: Math.max(0, current.changesSinceLastBackup - 1),
  };
  await settingsStore.put(toSettingsRecord(nextSettings));
  await tx.done;

  return nextSettings;
}

/**
 * Atomically clears all stored accounts, transactions, custom categories/settings, and security
 * credentials/throttles, then seeds default categories and settings for a fresh start.
 */
export async function clearAllDataAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>
): Promise<AppDbState> {
  const tx = db.transaction(
    ['accounts', 'categories', 'transactions', 'settings', 'security'],
    'readwrite'
  );
  const accountsStore = tx.objectStore('accounts');
  const categoriesStore = tx.objectStore('categories');
  const transactionsStore = tx.objectStore('transactions');
  const settingsStore = tx.objectStore('settings');
  const securityStore = tx.objectStore('security');

  await Promise.all([
    accountsStore.clear(),
    categoriesStore.clear(),
    transactionsStore.clear(),
    settingsStore.clear(),
    securityStore.clear(),
  ]);

  const categories = DEFAULT_CATEGORIES.map((category) => ({ ...category }));
  const settings = cloneDefaultSettings();
  const nextEpoch = createEpochToken();
  await Promise.all([
    ...categories.map((category) => categoriesStore.put(category)),
    settingsStore.put(toSettingsRecord(settings)),
    securityStore.put({ key: DATA_EPOCH_KEY, epoch: nextEpoch }),
  ]);
  await tx.done;

  return {
    accounts: [],
    categories: sortCategories(categories),
    transactions: [],
    settings,
    dataEpoch: nextEpoch,
  };
}

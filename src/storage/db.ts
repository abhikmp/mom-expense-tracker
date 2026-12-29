import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import { computeAdjustedStartingBalancePaise } from '../domain/calculations';
import type { FdCommand, FdDeposit, FdPayment, FdState } from '../domain/fdTypes';
import { review } from '../domain/fdReview';
import { checkAccountName, hasUnpostedPayouts, postDue } from '../domain/fdLedger';
import { getTodayLocalISO } from '../domain/dates';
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
import { safeBalances, validateBackupPayload } from '../domain/validation';

const DEFAULT_DB_NAME = 'mom-expense-tracker';
const DB_VERSION = 3;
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
  deposits: { key: string; value: FdDeposit };
  payments: { key: string; value: FdPayment };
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

export interface AppDbState extends FdState {
  categories: Category[];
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

export function lockRevision(record: SecurityRecord): string;
export function lockRevision(record: SecurityRecord | null): string | null;
export function lockRevision(record: SecurityRecord | null): string | null {
  return record?.revision ?? record?.updatedAt ?? null;
}

async function assertExpectedLock(
  securityStore: { get: (key: typeof SECURITY_KEY) => Promise<SecurityStoreValue | undefined> },
  expectedLock?: string | null
): Promise<void> {
  if (expectedLock === undefined) return;
  const lock = await securityStore.get(SECURITY_KEY);
  if (lockRevision(isSecurityLockRecord(lock) ? lock : null) !== expectedLock) throw new StaleDataError();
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
      for (const name of ['deposits', 'payments'] as const) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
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

const allStores = ['accounts', 'categories', 'transactions', 'deposits', 'payments', 'settings', 'security'] as const;
type AppWrite = IDBPTransaction<MomExpenseDbSchema, typeof allStores, 'readwrite'>;

async function writeState(db: IDBPDatabase<MomExpenseDbSchema>, action: (tx: AppWrite) => Promise<AppDbState>) {
  const tx = db.transaction(allStores, 'readwrite');
  try {
    const result = await action(tx);
    await tx.done;
    return result;
  } catch (error) {
    // Synchronous failures (including cloning errors) do not abort earlier puts.
    try { tx.abort(); } catch { /* Already aborted by IndexedDB. */ }
    await tx.done.catch(() => {});
    throw error;
  }
}

async function readState(tx: AppWrite): Promise<AppDbState> {
  const [accounts, categories, transactions, deposits, payments, settings, epoch] = await Promise.all([
    tx.objectStore('accounts').getAll(),
    tx.objectStore('categories').getAll(),
    tx.objectStore('transactions').getAll(),
    tx.objectStore('deposits').getAll(),
    tx.objectStore('payments').getAll(),
    tx.objectStore('settings').get(SETTINGS_KEY),
    tx.objectStore('security').get(DATA_EPOCH_KEY),
  ]);
  if (!categories.length) {
    categories.push(...DEFAULT_CATEGORIES.map(category => ({ ...category })));
    await Promise.all(categories.map(category => tx.objectStore('categories').put(category)));
  }
  if (!settings) await tx.objectStore('settings').put(toSettingsRecord(cloneDefaultSettings()));
  return {
    accounts: sortAccounts(accounts), categories: sortCategories(categories),
    transactions: sortTransactions(transactions), deposits, payments,
    settings: toAppSettings(settings), dataEpoch: readEpochFromRecord(epoch),
  };
}

export function loadAppState(db: IDBPDatabase<MomExpenseDbSchema>, today?: string): Promise<AppDbState> {
  return writeState(db, async tx => {
    const state = await readState(tx);
    return today ? persistChanges(tx, state, postDue(state, today)) : state;
  });
}

async function persistChanges(tx: AppWrite, before: AppDbState, next: FdState): Promise<AppDbState> {
  if (next === before) return before;
  const writes: Promise<unknown>[] = [];
  for (const key of ['accounts', 'transactions', 'deposits', 'payments'] as const) {
    const previous = new Map(before[key].map(row => [row.id, JSON.stringify(row)]));
    const store = tx.objectStore(key);
    for (const row of next[key]) {
      if (previous.get(row.id) !== JSON.stringify(row)) writes.push(store.put(row));
      previous.delete(row.id);
    }
    for (const id of previous.keys()) writes.push(store.delete(id));
  }
  if (!writes.length) return before;
  await Promise.all(writes);
  const settings = { ...before.settings, changesSinceLastBackup: before.settings.changesSinceLastBackup + 1 };
  await tx.objectStore('settings').put(toSettingsRecord(settings));
  return { ...before, ...next, accounts: sortAccounts(next.accounts),
    transactions: sortTransactions(next.transactions), settings };
}

export function applyFdAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  command: FdCommand,
  today: string,
  expectedEpoch: string,
  expectedRevision?: string,
  expectedLock?: string | null
): Promise<AppDbState> {
  return writeState(db, async tx => {
    await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
    await assertExpectedLock(tx.objectStore('security'), expectedLock);
    const state = await readState(tx);
    const { accounts, transactions, deposits, payments } = state;
    let preview;
    try {
      preview = review({ accounts, transactions, deposits, payments }, command, today);
    } catch (error) {
      // A concurrent settlement or deletion can make a previously valid command impossible.
      if (expectedRevision !== undefined) throw new StaleDataError();
      throw error;
    }
    if (expectedRevision !== undefined && expectedRevision !== preview.revision) throw new StaleDataError();
    if (preview.unresolved.length) throw new Error('Resolve the FD review before saving.');
    return persistChanges(tx, state, preview.next);
  });
}

function guardOrdinary(record: Transaction, existing?: Transaction, account?: BankAccount) {
  if (record.fd || existing?.fd || account?.fd) throw new StaleDataError('Use FD review for this movement.');
}

async function guardArchive(tx: AppWrite, accountId: string) {
  const deposits = await tx.objectStore('deposits').getAll();
  let payments: FdPayment[] | undefined;
  for (const deposit of deposits) {
    if (deposit.closedOn) continue;
    if (deposit.accountId === accountId) throw new Error('Outstanding FD deposits remain.');
    if (deposit.terms.recipientId !== accountId) continue;
    payments ??= await tx.objectStore('payments').getAll();
    if (hasUnpostedPayouts(deposit, payments)) throw new Error('Future FD payouts remain.');
  }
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
  const targetAccount = await tx.objectStore('accounts').get(record.accountId);
  const existing = await tx.objectStore('transactions').get(record.id);
  guardOrdinary(record, existing, targetAccount);
  if (existing || (expectedEpoch !== undefined && (!targetAccount || targetAccount.deleted))) {
    throw new StaleDataError();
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
  const [existingTx, targetAccount] = await Promise.all([
    txStore.get(record.id),
    tx.objectStore('accounts').get(record.accountId),
  ]);
  guardOrdinary(record, existingTx, targetAccount);
  if (!existingTx || (expectedEpoch !== undefined && !targetAccount)) throw new StaleDataError();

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

  guardOrdinary(existing);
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
  expectedEpoch?: string,
  expectedAccount?: BankAccount,
  desiredBalancePaise?: number
): Promise<void> {
  const tx = db.transaction(allStores, 'readwrite');
  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
  const prior = await tx.objectStore('accounts').get(account.id);
  if (expectedAccount && JSON.stringify(expectedAccount) !== JSON.stringify(prior)) throw new StaleDataError();
  if (desiredBalancePaise !== undefined) {
    const transactions = await tx.objectStore('transactions').getAll();
    if (account.fd || account.startingBalancePaise !==
      computeAdjustedStartingBalancePaise(desiredBalancePaise, account.id, transactions)) {
      throw new StaleDataError();
    }
  }
  if (prior && (prior.deleted || JSON.stringify(prior.fd) !== JSON.stringify(account.fd))) {
    throw new StaleDataError();
  }
  if (!account.deleted && prior?.name !== account.name) {
    checkAccountName(await tx.objectStore('accounts').getAll(), account);
  }
  if (account.fd && account.startingBalancePaise !== 0) throw new Error('Fund the FD instead.');
  if (account.archived || account.deleted) await guardArchive(tx, account.id);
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
  const tx = db.transaction(allStores, 'readwrite');
  const accountsStore = tx.objectStore('accounts');
  const settingsStore = tx.objectStore('settings');

  await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);

  const existing = await accountsStore.get(accountId);
  if (!existing) {
    await tx.done;
    return null;
  }

  await guardArchive(tx, accountId);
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
  payload: BackupPayload,
  expectedEpoch?: string
): Promise<AppDbState> {
  const validation = validateBackupPayload(payload);
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  return restoreStateAtomic(db, validation.payload, expectedEpoch);
}

// Storage boundary for an already validated dataset. Legacy backups omit both collections.
export function restoreStateAtomic(
  db: IDBPDatabase<MomExpenseDbSchema>,
  valid: BackupPayload,
  expectedEpoch?: string,
  today = getTodayLocalISO()
): Promise<AppDbState> {
  return writeState(db, async tx => {
    await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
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
      tx.objectStore('deposits').clear(),
      tx.objectStore('payments').clear(),
    ]);

    const accounts = valid.accounts.map((account) => ({ ...account }));
    const categories = valid.categories.map((category) => ({ ...category }));
    const transactions = valid.transactions.map((item) => ({ ...item }));

    const restored = { accounts, transactions, deposits: valid.deposits ?? [], payments: valid.payments ?? [] };
    const next = postDue(restored, today);
    if (!safeBalances(next)) throw new Error('Unsafe balance after restore.');
    const firstActiveAccount = accounts.find((account) => !account.fd && !account.archived && !account.deleted);
    const nextSettings: AppSettings = {
      ...currentSettings,
      expensePaymentModes: valid.expensePaymentModes
        ? [...valid.expensePaymentModes]
        : [...DEFAULT_SETTINGS.expensePaymentModes],
      transferPaymentModes: valid.transferPaymentModes
        ? [...valid.transferPaymentModes]
        : [...DEFAULT_SETTINGS.transferPaymentModes],
      lastUsedAccountId: firstActiveAccount ? firstActiveAccount.id : null,
      changesSinceLastBackup: next === restored ? 0 : 1,
    };
    const nextEpoch = createEpochToken();

    await Promise.all([
      ...accounts.map((account) => accountsStore.put(account)),
      ...categories.map((category) => categoriesStore.put(category)),
      ...next.transactions.map(item => transactionsStore.add(item)),
      ...next.deposits.map(item => tx.objectStore('deposits').add(item)),
      ...next.payments.map(item => tx.objectStore('payments').add(item)),
      settingsStore.put(toSettingsRecord(nextSettings)),
      securityStore.put({ key: DATA_EPOCH_KEY, epoch: nextEpoch }),
    ]);

    return {
      ...next,
      accounts: sortAccounts(accounts),
      categories: sortCategories(categories),
      transactions: sortTransactions(next.transactions),
      settings: nextSettings,
      dataEpoch: nextEpoch,
    };
  });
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
  record: SecurityRecord,
  expectedLock?: string
): Promise<void> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  await assertExpectedLock(store, expectedLock);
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
  cooldownMs: number = AUTH_COOLDOWN_MS,
  expectedLock?: string
): Promise<SecurityThrottleRecord> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  await assertExpectedLock(store, expectedLock);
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
  scope: 'all' | 'pin' | 'master' = 'all',
  expectedLock?: string
): Promise<SecurityThrottleRecord> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  await assertExpectedLock(store, expectedLock);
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
  db: IDBPDatabase<MomExpenseDbSchema>,
  expectedLock?: string
): Promise<void> {
  const tx = db.transaction('security', 'readwrite');
  const store = tx.objectStore('security');
  await assertExpectedLock(store, expectedLock);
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
  const targetAccount = await tx.objectStore('accounts').get(record.accountId);
  const existing = await tx.objectStore('transactions').get(record.id);
  guardOrdinary(record, existing, targetAccount);
  if (existing || (expectedEpoch !== undefined && !targetAccount)) {
    throw new StaleDataError();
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
  db: IDBPDatabase<MomExpenseDbSchema>,
  expectedEpoch?: string,
  expectedLock?: string | null
): Promise<AppDbState> {
  return writeState(db, async tx => {
    await assertExpectedEpoch(tx.objectStore('security'), expectedEpoch);
    await assertExpectedLock(tx.objectStore('security'), expectedLock);
    const accountsStore = tx.objectStore('accounts');
    const categoriesStore = tx.objectStore('categories');
    const transactionsStore = tx.objectStore('transactions');
    const settingsStore = tx.objectStore('settings');
    const securityStore = tx.objectStore('security');

    await Promise.all([
      accountsStore.clear(),
      categoriesStore.clear(),
      transactionsStore.clear(),
      tx.objectStore('deposits').clear(),
      tx.objectStore('payments').clear(),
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

    return {
      deposits: [],
      payments: [],
      accounts: [],
      categories: sortCategories(categories),
      transactions: [],
      settings,
      dataEpoch: nextEpoch,
    };
  });
}

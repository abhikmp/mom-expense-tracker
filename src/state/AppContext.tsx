import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { IDBPDatabase } from 'idb';
import { computeAdjustedStartingBalancePaise } from '../domain/calculations';
import { review } from '../domain/fdReview';
import type { FdCommand, FdPayment, FdPreview, FdState } from '../domain/fdTypes';
import { getCurrentMonthYM, getTodayLocalISO } from '../domain/dates';
import { formatRupees } from '../domain/money';
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type BackupPayload,
  type BankAccount,
  type Category,
  type FilterState,
  type SecurityRecord,
  type SecurityThrottleRecord,
  type Transaction,
  type ViewId,
} from '../domain/types';
import { buildBackupPayload, downloadJsonBackup } from '../export/backup';
import { exportCsvFiles } from '../export/csv';
import {
  hashSecret,
  validateMasterPassword,
  validatePin,
  verifySecret,
} from '../security/crypto';
import {
  applyFdAtomic,
  clearAllDataAtomic,
  clearSecurityThrottle,
  createSecurityRecordIfAbsent,
  createTransactionAtomic,
  deleteSecurityRecord,
  deleteTransactionAtomic,
  loadAppState,
  loadSecurityRecord,
  lockRevision,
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
  type AppDbState,
  type MomExpenseDbSchema,
  loadDataEpoch,
} from '../storage/db';

export type NewTransactionInput = Omit<Transaction, 'id' | 'createdAt' | 'updatedAt'>;

const STALE_CREDENTIALS = { ok: false, error: 'Lock settings changed. Please try again.' } as const;

type AuthResult =
  | { ok: true; record: SecurityRecord | null; generation: number }
  | { ok: false; error: string };

export type PinModalMode = 'unlock' | 'forgot-master' | 'reset-pin' | 'setup' | 'change' | 'disable';

export interface ShowToastOptions {
  durationMs?: number | null;
  isDeleteUndo?: boolean;
}

export interface NavigateOptions {
  manageJumpTarget?: string | null;
  bankId?: string | null;
}

export interface AppContextValue extends FdState {
  fdReview: FdCommand | null;
  setFdReview(command: FdCommand | null): void;
  previewFd(command: FdCommand): FdPreview;
  commitFd(command: FdCommand, revision: string): Promise<void>;
  loading: boolean;
  categories: Category[];
  settings: AppSettings;
  view: ViewId;
  selectedBankId: string | null;
  preselectedAccountId: string | null;
  selectedMonth: string;
  filters: FilterState;
  manageJumpTarget: string | null;
  saveBanner: string | null;
  statusToast: string | null;
  statusToastTone: 'success' | 'error';
  storageError: string | null;
  backupDismissed: boolean;
  hasPin: boolean;
  securityUnresolved: boolean;
  isUnlocked: boolean;
  isLocked: boolean;
  dataEpoch: string;
  pinModalMode: PinModalMode | null;
  failedPinAttempts: number;
  pinCooldownUntil: number;
  failedMasterAttempts: number;
  masterCooldownUntil: number;
  lastDeletedTx: Transaction | null;
  navigate: (view: ViewId, opts?: NavigateOptions) => void;
  openFixedDeposit: (accountId: string) => void;
  openBankHistory: (bankId: string) => void;
  openRecordForBank: (bankId: string) => void;
  clearPreselectedAccount: () => void;
  clearManageJumpTarget: () => void;
  toggleTheme: () => Promise<void>;
  setSelectedMonth: (ym: string) => void;
  setFilters: (patch: Partial<FilterState>) => void;
  resetFilters: () => void;
  dismissSaveBanner: () => void;
  showToast: (
    message: string,
    tone?: 'success' | 'error',
    options?: number | ShowToastOptions
  ) => void;
  dismissToast: () => void;
  dismissBackupReminder: () => void;
  openPinModal: (mode: PinModalMode) => void;
  closePinModal: () => void;
  lockApp: (toastMessage?: string) => void;
  verifyPinAndUnlock: (pin: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  verifyMasterAndProceed: (
    masterPassword: string
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  setupPin: (
    pin: string,
    masterPassword: string
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  resetPinAfterMaster: (newPin: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  changePin: (
    currentPin: string,
    newPin: string
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  disablePin: (currentPin: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  recordTransaction: (input: NewTransactionInput) => Promise<Transaction>;
  updateTransaction: (tx: Transaction) => Promise<void>;
  deleteTransaction: (txId: string) => Promise<void>;
  undoDeleteTransaction: () => Promise<void>;
  addAccount: (name: string, startingBalancePaise: number) => Promise<void>;
  renameAccount: (id: string, name: string) => Promise<void>;
  adjustAccountBalance: (id: string, desiredBalancePaise: number) => Promise<void>;
  setAccountArchived: (id: string, archived: boolean) => Promise<void>;
  deleteAccount: (id: string) => Promise<void>;
  addCategory: (name: string) => Promise<void>;
  renameCategory: (id: string, name: string) => Promise<void>;
  setCategoryHidden: (id: string, hidden: boolean) => Promise<void>;
  addCustomPaymentMode: (txType: 'expense' | 'transfer', mode: string) => Promise<string>;
  exportCsv: (
    scope: 'all' | 'filtered' | 'bank',
    txList: Transaction[],
    bankId?: string
  ) => Promise<{ method: 'share' | 'download' | 'cancelled'; files: [string, string] }>;
  downloadBackup: () => Promise<void>;
  restoreBackup: (payload: BackupPayload) => Promise<void>;
  clearAllData: (masterPassword?: string) => Promise<{ ok: true } | { ok: false; error: string }>;
}

const INITIAL_FILTERS: FilterState = {
  fromDate: '',
  toDate: '',
  typeKey: 'all',
  categoryId: 'all',
};

const STORAGE_REFRESH_ERROR = 'Could not refresh on-device data. Please reload to try again.';
const STORAGE_OPEN_ERROR =
  'Could not open on-device storage. Please make sure browser storage is allowed and reload.';

export function matchingPayments(state: FdState, tx: Transaction): FdPayment[] {
  if (tx.fd || tx.type !== 'deposit' || tx.direction !== 'incoming') return [];
  return state.payments.filter(payment => {
    const deposit = state.deposits.find(d => d.id === payment.depositId);
    return deposit && !deposit.reversedOn && !payment.manual && payment.status !== 'unpaid' &&
      (payment.recipientId ?? deposit.accountId) === tx.accountId &&
      (payment.actualPaise ?? payment.estimatedPaise) === tx.amountPaise &&
      (payment.actualDate ?? payment.due) === tx.date;
  });
}

const AppContext = createContext<AppContextValue | null>(null);

export function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Provides persisted IndexedDB state, navigation, theme syncing, and atomic actions for the app.
 */
export function AppProvider({
  dbName,
  children,
}: {
  dbName?: string;
  children: ReactNode;
}) {
  const [loading, setLoading] = useState(true);
  const [accounts, setAccounts] = useState<BankAccount[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [deposits, setDeposits] = useState<FdState['deposits']>([]);
  const [payments, setPayments] = useState<FdState['payments']>([]);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  const [view, setView] = useState<ViewId>('home');
  const [selectedBankId, setSelectedBankId] = useState<string | null>(null);
  const [preselectedAccountId, setPreselectedAccountId] = useState<string | null>(null);
  const [selectedMonth, setSelectedMonthState] = useState<string>(() => getCurrentMonthYM());
  const [filters, setFiltersState] = useState<FilterState>(INITIAL_FILTERS);
  const [manageJumpTarget, setManageJumpTarget] = useState<string | null>(null);
  const [saveBanner, setSaveBanner] = useState<string | null>(null);
  const [saveBannerSeq, setSaveBannerSeq] = useState(0);
  const [statusToast, setStatusToast] = useState<string | null>(null);
  const [statusToastTone, setStatusToastTone] = useState<'success' | 'error'>('success');
  const [statusToastDurationMs, setStatusToastDurationMs] = useState<number | null>(null);
  const [statusToastSeq, setStatusToastSeq] = useState(0);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [backupDismissed, setBackupDismissed] = useState(false);

  const [securityRecord, setSecurityRecord] = useState<SecurityRecord | null>(null);
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [pinModalMode, setPinModalMode] = useState<PinModalMode | null>(null);
  const [failedPinAttempts, setFailedPinAttempts] = useState(0);
  const [pinCooldownUntil, setPinCooldownUntil] = useState(0);
  const [failedMasterAttempts, setFailedMasterAttempts] = useState(0);
  const [masterCooldownUntil, setMasterCooldownUntil] = useState(0);
  const [fdReview, setFdReview] = useState<FdCommand | null>(null);
  const [lastDeletion, setLastDeletion] = useState<{
    tx: Transaction;
    undo?: Extract<FdCommand, { type: 'undo' }>;
  } | null>(null);
  const lastDeletedTx = lastDeletion?.tx ?? null;
  const [dataEpoch, setDataEpoch] = useState<string>('initial');

  const hasPin = securityRecord !== null;
  const [securityUnresolved, setSecurityUnresolved] = useState(false);
  const isLocked = securityUnresolved || (hasPin && !isUnlocked);

  const dbRef = useRef<IDBPDatabase<MomExpenseDbSchema> | null>(null);
  const dbReadyRef = useRef<Promise<IDBPDatabase<MomExpenseDbSchema>> | null>(null);
  const dataEpochRef = useRef<string>('initial');
  const themeToggledDuringInitRef = useRef(false);
  const backgroundedAtRef = useRef<number | null>(null);
  const lastHiddenAtRef = useRef<number | null>(null);
  const undoInFlightRef = useRef(false);
  const securityRecordRef = useRef<SecurityRecord | null>(null);
  const isUnlockedRef = useRef(false);
  const securityUnresolvedRef = useRef(false);
  const sessionGeneration = useRef(0);
  const syncSequence = useRef(0);
  const lastSuccessfulSync = useRef(0);
  const pendingDataRefresh = useRef(false);
  const dataRefreshVersion = useRef(0);
  const recoveryGrant = useRef<SecurityRecord | null>(null);
  const pendingUndoEpochRef = useRef(0);
  const viewRef = useRef<ViewId>(view);
  const broadcastChannelRef = useRef<BroadcastChannel | null>(null);

  const updateUnlocked = useCallback((next: boolean) => {
    sessionGeneration.current += 1;
    recoveryGrant.current = null;
    isUnlockedRef.current = next;
    setIsUnlocked(next);
    if (!next) {
      setSaveBanner(null);
      setStatusToast(null);
    }
  }, []);

  const blockUntilRefresh = useCallback(() => {
    securityUnresolvedRef.current = true;
    setSecurityUnresolved(true);
    updateUnlocked(false);
    setPinModalMode(null);
    setLastDeletion(null);
    setStorageError(STORAGE_REFRESH_ERROR);
  }, [updateUnlocked]);

  const applyThrottleState = useCallback((throttle: SecurityThrottleRecord) => {
    setFailedPinAttempts(throttle.failedPinAttempts);
    setPinCooldownUntil(throttle.pinCooldownUntil);
    setFailedMasterAttempts(throttle.failedMasterAttempts);
    setMasterCooldownUntil(throttle.masterCooldownUntil);
  }, []);

  const resetThrottleState = useCallback(() => {
    setFailedPinAttempts(0);
    setPinCooldownUntil(0);
    setFailedMasterAttempts(0);
    setMasterCooldownUntil(0);
  }, []);

  const checkIsLocked = useCallback(
    () => securityUnresolvedRef.current || (securityRecordRef.current !== null && !isUnlockedRef.current),
    []
  );

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    let cancelled = false;
    themeToggledDuringInitRef.current = false;
    setLoading(true);
    setStorageError(null);

    const initPromise = openAppDb(dbName).then(async (db) => {
      if (cancelled) {
        db.close();
        throw new Error('AppProvider unmounted before DB initialization completed.');
      }
      dbRef.current = db;
      const [loadedSecurity, loadedThrottle] = await Promise.all([
        loadSecurityRecord(db),
        loadSecurityThrottle(db),
      ]);
      if (cancelled) return db;
      securityRecordRef.current = loadedSecurity;
      setSecurityRecord(loadedSecurity);
      updateUnlocked(false);
      setPinModalMode(null);
      applyThrottleState(loadedThrottle);

      const loaded = await loadAppState(db, getTodayLocalISO()).catch(() => null);
      if (!cancelled && !loaded) {
        setStorageError(STORAGE_REFRESH_ERROR);
        setLoading(false);
      }
      if (!cancelled && loaded) {
        dataEpochRef.current = loaded.dataEpoch;
        setDataEpoch(loaded.dataEpoch);
        setAccounts(loaded.accounts);
        setCategories(loaded.categories);
        setTransactions(loaded.transactions);
        setDeposits(loaded.deposits);
        setPayments(loaded.payments);
        setSettings((prev) =>
          themeToggledDuringInitRef.current
            ? { ...loaded.settings, theme: prev.theme }
            : loaded.settings
        );
        setStorageError(null);
        setLoading(false);
      }
      return db;
    });

    dbReadyRef.current = initPromise;
    initPromise.catch(() => {
      if (dbReadyRef.current === initPromise) {
        dbReadyRef.current = null;
      }
      if (!cancelled) {
        blockUntilRefresh();
        setStorageError(STORAGE_OPEN_ERROR);
        setStatusToastTone('error');
        setStatusToastDurationMs(null);
        setStatusToast(STORAGE_OPEN_ERROR);
        setLoading(false);
      }
    });

    return () => {
      cancelled = true;
      dbReadyRef.current = null;
      if (dbRef.current) {
        dbRef.current.close();
        dbRef.current = null;
      }
    };
  }, [dbName, blockUntilRefresh]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', settings.theme === 'dark' ? '#0B0F17' : '#F8FAFC');
    }
  }, [settings.theme]);

  useEffect(() => {
    if (!saveBanner) return;
    const timer = window.setTimeout(() => {
      setSaveBanner(null);
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [saveBanner, saveBannerSeq]);

  useEffect(() => {
    if (!statusToast || statusToastDurationMs === null) return;
    const timer = window.setTimeout(() => {
      pendingUndoEpochRef.current += 1;
      setStatusToast(null);
      setStatusToastTone('success');
      setStatusToastDurationMs(null);
      setLastDeletion(null);
    }, statusToastDurationMs);
    return () => window.clearTimeout(timer);
  }, [statusToast, statusToastDurationMs, statusToastSeq]);

  const getDb = useCallback(async (): Promise<IDBPDatabase<MomExpenseDbSchema>> => {
    if (dbRef.current) {
      return dbRef.current;
    }
    if (dbReadyRef.current) {
      return dbReadyRef.current;
    }
    const db = await openAppDb(dbName);
    dbRef.current = db;
    return db;
  }, [dbName]);

  const navigate = useCallback((targetView: ViewId, opts?: NavigateOptions) => {
    setView(targetView);
    setManageJumpTarget(opts?.manageJumpTarget ?? null);
    if (opts?.bankId !== undefined) {
      setSelectedBankId(opts.bankId);
    }
    if (targetView !== 'record') {
      setPreselectedAccountId(null);
    }
    if (targetView === 'record' || checkIsLocked()) {
      setSaveBanner(null);
    }
  }, [checkIsLocked]);

  const openFixedDeposit = useCallback((accountId: string) => {
    navigate('fd', { bankId: accountId });
  }, [navigate]);

  const openBankHistory = useCallback((bankId: string) => {
    setSelectedBankId(bankId);
    setPreselectedAccountId(null);
    setView('bank-tx');
  }, []);

  const openRecordForBank = useCallback((bankId: string) => {
    setPreselectedAccountId(bankId);
    setSaveBanner(null);
    setView('record');
  }, []);

  const clearPreselectedAccount = useCallback(() => {
    setPreselectedAccountId(null);
  }, []);

  const clearManageJumpTarget = useCallback(() => {
    setManageJumpTarget(null);
  }, []);

  const dismissSaveBanner = useCallback(() => {
    setSaveBanner(null);
  }, []);

  const showToast = useCallback(
    (
      message: string,
      tone: 'success' | 'error' = 'success',
      options?: number | ShowToastOptions
    ) => {
      const resolvedOptions: ShowToastOptions =
        typeof options === 'number' ? { durationMs: options } : (options ?? {});
      const durationMs =
        resolvedOptions.durationMs !== undefined
          ? resolvedOptions.durationMs
          : tone === 'success'
            ? 2000
            : null;
      if (!resolvedOptions.isDeleteUndo) {
        pendingUndoEpochRef.current += 1;
        setLastDeletion(null);
      }
      setStatusToastSeq((n) => n + 1);
      setStatusToastDurationMs(durationMs);
      setStatusToastTone(tone);
      setStatusToast(message);
    },
    []
  );

  const showAccountToast = useCallback((message: string) => {
    if (!checkIsLocked()) showToast(message);
  }, [checkIsLocked, showToast]);

  const dismissToast = useCallback(() => {
    pendingUndoEpochRef.current += 1;
    setStatusToast(null);
    setStatusToastTone('success');
    setStatusToastDurationMs(null);
    setLastDeletion(null);
  }, []);

  const dismissBackupReminder = useCallback(() => {
    setBackupDismissed(true);
  }, []);

  const openPinModal = useCallback((mode: PinModalMode) => {
    setPinModalMode(mode);
  }, []);

  const closePinModal = useCallback(() => {
    recoveryGrant.current = null;
    setPinModalMode(null);
  }, []);

  const lockApp = useCallback(
    (toastMessage?: string) => {
      pendingUndoEpochRef.current += 1;
      updateUnlocked(false);
      setPinModalMode(null);
      setLastDeletion(null);
      backgroundedAtRef.current = null;
      if (view === 'fd' || view === 'bank-tx' || view === 'all') {
        setView('home');
        setSelectedBankId(null);
      }
      if (toastMessage) {
        showToast(toastMessage, 'success', 2000);
      } else {
        dismissToast();
      }
    },
    [dismissToast, showToast, updateUnlocked, view]
  );

  const applyCrossTabDataSync = useCallback((loaded: AppDbState) => {
    dataRefreshVersion.current += 1;
    pendingUndoEpochRef.current += 1;
    setLastDeletion(null);
    setStatusToast(null);
    setStatusToastTone('success');
    setStatusToastDurationMs(null);
    themeToggledDuringInitRef.current = false;
    dataEpochRef.current = loaded.dataEpoch;
    setDataEpoch(loaded.dataEpoch);
    setAccounts(loaded.accounts);
    setCategories(loaded.categories);
    setTransactions(loaded.transactions);
    setDeposits(loaded.deposits);
    setPayments(loaded.payments);
    setSettings(loaded.settings);
    setBackupDismissed(false);
    setSelectedBankId(null);
    setPreselectedAccountId(null);
    setSaveBanner(null);
    setFiltersState(INITIAL_FILTERS);
    setSelectedMonthState(getCurrentMonthYM());
    setManageJumpTarget(null);
    setView('home');
  }, []);

  const applyDataRefresh = useCallback((loaded: AppDbState, invalidateUndo = true) => {
    dataRefreshVersion.current += 1;
    if (invalidateUndo) {
      pendingUndoEpochRef.current += 1;
      setLastDeletion(null);
    }
    themeToggledDuringInitRef.current = false;
    dataEpochRef.current = loaded.dataEpoch;
    setDataEpoch(loaded.dataEpoch);
    setAccounts(loaded.accounts);
    setCategories(loaded.categories);
    setTransactions(loaded.transactions);
    setDeposits(loaded.deposits);
    setPayments(loaded.payments);
    setSettings(loaded.settings);
  }, []);

  const postSecurityChanged = useCallback(() => {
    try {
      broadcastChannelRef.current?.postMessage({ type: 'security-changed' });
    } catch {
      // Ignore BroadcastChannel errors (e.g., closed channel during teardown)
    }
  }, []);

  const postDataChanged = useCallback(() => {
    try {
      broadcastChannelRef.current?.postMessage({ type: 'data-reset' });
    } catch {
      // Ignore BroadcastChannel errors (e.g., closed channel during teardown)
    }
  }, []);

  const observeSecurityRecord = useCallback((latest: SecurityRecord | null) => {
    if (lockRevision(latest) === lockRevision(securityRecordRef.current)) return;
    securityRecordRef.current = latest;
    setSecurityRecord(latest);
    updateUnlocked(false);
    backgroundedAtRef.current = null;
    if (!latest) {
      setPinModalMode((prev) => (prev && prev !== 'setup' ? null : prev));
      return;
    }
    pendingUndoEpochRef.current += 1;
    setLastDeletion(null);
    setPinModalMode((prev) =>
      prev === 'setup' || prev === 'change' || prev === 'disable' || prev === 'reset-pin'
        ? null
        : prev
    );
    if (viewRef.current === 'fd' || viewRef.current === 'bank-tx' || viewRef.current === 'all') {
      setView('home');
      setSelectedBankId(null);
    }
  }, [updateUnlocked]);

  const syncSecurityFromDb = useCallback(
    async (forceDataReload: boolean = false, resume = false): Promise<SecurityRecord | null> => {
      const sequence = ++syncSequence.current;
      // A security-only notification can supersede a pending focus or data refresh.
      if (forceDataReload || resume) pendingDataRefresh.current = true;
      const db = await getDb();
      while (sequence > lastSuccessfulSync.current) {
        const generation = sessionGeneration.current;
        const snapshot = await Promise.all([
          loadSecurityRecord(db),
          loadSecurityThrottle(db),
          loadDataEpoch(db),
        ]).catch(() => null);
        if (sequence < lastSuccessfulSync.current) return null;
        if (!snapshot) {
          if (generation === sessionGeneration.current) blockUntilRefresh();
          return null;
        }
        const [latest, latestThrottle, latestEpoch] = snapshot;
        // A delayed response may predate a local credential change or a newer tab sync.
        if (generation !== sessionGeneration.current) continue;
        const current = securityRecordRef.current;
        const epochChanged = latestEpoch !== dataEpochRef.current;

        // Enforce a new lock before catch-up can fail. Keep an old lock until reset data loads.
        if (latest) observeSecurityRecord(latest);
        applyThrottleState(latestThrottle);
        if (epochChanged || pendingDataRefresh.current || securityUnresolvedRef.current) {
          const refreshVersion = dataRefreshVersion.current;
          const refreshGeneration = sessionGeneration.current;
          const loaded = await loadAppState(db, getTodayLocalISO()).catch(() => null);
          if (sequence < lastSuccessfulSync.current) return null;
          if (!loaded) {
            if (refreshGeneration === sessionGeneration.current && refreshVersion === dataRefreshVersion.current) {
              blockUntilRefresh();
            }
            return null;
          }
          if (refreshVersion !== dataRefreshVersion.current ||
              refreshGeneration !== sessionGeneration.current || loaded.dataEpoch !== latestEpoch) {
            continue;
          }
          if (loaded.dataEpoch !== dataEpochRef.current) {
            applyCrossTabDataSync(loaded);
          } else {
            applyDataRefresh(loaded, forceDataReload || lockRevision(current) !== lockRevision(latest));
          }
          pendingDataRefresh.current = false;
          securityUnresolvedRef.current = false;
          setSecurityUnresolved(false);
          setStorageError(null);
          if (!latest && (epochChanged || forceDataReload)) setPinModalMode(null);
        }
        if (!latest) observeSecurityRecord(null);
        lastSuccessfulSync.current = sequence;
        return latest;
      }
      return null;
    },
    [applyCrossTabDataSync, applyDataRefresh, applyThrottleState, getDb, observeSecurityRecord, blockUntilRefresh]
  );

  useEffect(() => {
    const sync = (reload: boolean) => {
      void syncSecurityFromDb(false, reload).catch(blockUntilRefresh);
    };
    const channelName = `mom-expense-security-${dbName ?? 'default'}`;
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(channelName);
      broadcastChannelRef.current = channel;
      channel.onmessage = event => {
        sync(event.data?.type === 'fd-changed');
      };
    }

    let midnight: number;
    const handleFocus = () => {
      sync(true);
      scheduleMidnight();
    };
    function scheduleMidnight() {
      window.clearTimeout(midnight);
      const next = new Date();
      const now = next.getTime();
      next.setHours(24, 0, 0, 0);
      midnight = window.setTimeout(handleFocus, next.getTime() - now);
    }
    scheduleMidnight();
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') handleFocus();
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearTimeout(midnight);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (channel) {
        channel.close();
        if (broadcastChannelRef.current === channel) {
          broadcastChannelRef.current = null;
        }
      }
    };
  }, [dbName, syncSecurityFromDb, blockUntilRefresh]);

  useEffect(() => {
    const trackHidden = () => {
      lastHiddenAtRef.current ??= Date.now();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        trackHidden();
      } else if (document.visibilityState === 'visible') {
        lastHiddenAtRef.current = null;
      }
    };
    if (document.visibilityState === 'hidden') {
      trackHidden();
    }
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', trackHidden);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', trackHidden);
    };
  }, []);

  useEffect(() => {
    if (!hasPin || !isUnlocked) {
      backgroundedAtRef.current = null;
      return;
    }

    const markBackgrounded = () => {
      backgroundedAtRef.current ??= lastHiddenAtRef.current ?? Date.now();
    };

    if (document.visibilityState === 'hidden') {
      markBackgrounded();
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        markBackgrounded();
        return;
      }
      if (document.visibilityState === 'visible' && backgroundedAtRef.current !== null) {
        const elapsed = Date.now() - backgroundedAtRef.current;
        if (elapsed > 60_000) {
          lockApp('Auto-locked after being away for over 1 minute.');
        } else {
          backgroundedAtRef.current = null;
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', markBackgrounded);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', markBackgrounded);
    };
  }, [hasPin, isUnlocked, lockApp]);

  const runWithErrorToast = useCallback(
    async <T,>(
      errorMessage: string,
      action: () => Promise<T>,
      onError?: () => void
    ): Promise<T> => {
      try {
        if (securityUnresolvedRef.current) throw new Error('Unlock after refreshing app data.');
        return await action();
      } catch (error) {
        onError?.();
        if (error instanceof StaleDataError) {
          pendingUndoEpochRef.current += 1;
          setLastDeletion(null);
          await syncSecurityFromDb(true).catch(() => {});
          showToast('App data was reset or updated in another tab. Refreshing.', 'error');
          throw error;
        }
        showToast(errorMessage, 'error');
        throw error;
      }
    },
    [showToast, syncSecurityFromDb]
  );

  const previewFd = useCallback((command: FdCommand) => {
    if (loading || checkIsLocked()) throw new Error('Unlock to review FD changes.');
    return review({ accounts, transactions, deposits, payments }, command, getTodayLocalISO());
  }, [accounts, transactions, deposits, payments, loading, checkIsLocked]);

  const commitFd = useCallback((command: FdCommand, revision: string) =>
    runWithErrorToast('Could not save FD changes.', async () => {
      const db = await getDb();
      if (loading || checkIsLocked()) throw new Error('Unlock to save FD changes.');
      const next = await applyFdAtomic(db, command, getTodayLocalISO(), dataEpoch, revision,
        lockRevision(securityRecordRef.current));
      applyDataRefresh(next);
      if (command.type === 'delete' && !checkIsLocked()) {
        const funding = transactions.find(tx => tx.fd?.depositId === command.depositId && tx.fd.kind === 'funding')!;
        setLastDeletion({
          tx: funding,
          undo: { type: 'undo', depositId: command.depositId,
            beforeDelete: { accounts, transactions, deposits, payments } },
        });
        showToast('Deposit deleted and balances updated.', 'error', { durationMs: 4000, isDeleteUndo: true });
      } else if (command.type === 'fund') showToast('Fixed deposit saved.');
      else if (command.type !== 'catchUp' && !checkIsLocked()) {
        setSaveBanner(null);
        showToast(command.type === 'undo' ? 'Deposit restored.' : 'FD changes saved.');
      }
      try {
        broadcastChannelRef.current?.postMessage({ type: 'fd-changed' });
      } catch { /* Channel closed during teardown. */ }
    }), [accounts, transactions, deposits, payments, applyDataRefresh, checkIsLocked, dataEpoch,
      getDb, loading, runWithErrorToast, showToast]);

  const toggleTheme = useCallback(async () => {
    themeToggledDuringInitRef.current = true;
    const previousTheme = settings.theme;
    const nextTheme = previousTheme === 'light' ? 'dark' : 'light';
    setSettings((prev) => ({ ...prev, theme: nextTheme }));
    await runWithErrorToast(
      'Could not save theme preference. Please try again.',
      async () => {
        const db = await getDb();
        const updated = await saveSettings(db, { theme: nextTheme }, dataEpochRef.current);
        setSettings((prev) => ({ ...prev, theme: updated.theme }));
      },
      () => {
        setSettings((prev) => ({ ...prev, theme: previousTheme }));
      }
    );
  }, [getDb, runWithErrorToast, settings.theme]);

  const setSelectedMonth = useCallback((ym: string) => {
    setSelectedMonthState(ym);
  }, []);

  const setFilters = useCallback((patch: Partial<FilterState>) => {
    setFiltersState((prev) => ({ ...prev, ...patch }));
  }, []);

  const resetFilters = useCallback(() => {
    setFiltersState(INITIAL_FILTERS);
  }, []);

  const recordTransaction = useCallback(
    async (input: NewTransactionInput): Promise<Transaction> =>
      runWithErrorToast(
        'Could not save this entry. Please check storage permissions and try again.',
        async () => {
          const now = new Date().toISOString();
          const record: Transaction = {
            ...input,
            id: createId('tx'),
            categoryId: input.type === 'expense' ? input.categoryId : null,
            note: input.note.trim(),
            createdAt: now,
            updatedAt: now,
          };
          const db = await getDb();
          const nextSettings = await createTransactionAtomic(db, record, dataEpochRef.current);
          setTransactions((prev) => [record, ...prev]);
          setSettings(nextSettings);

          const accName = accounts.find((a) => a.id === record.accountId)?.name ?? 'account';
          const label =
            record.type === 'expense'
              ? categories.find((c) => c.id === record.categoryId)?.name ?? 'Expense'
              : record.type === 'deposit'
                ? `Deposit (${record.mode})`
                : `Transfer (${record.mode})`;
          const startedLocked = hasPin && !isUnlocked;
          const locked = checkIsLocked();
          // A save started while unlocked may finish after a manual or cross-tab lock.
          if (!locked || (startedLocked && viewRef.current === 'record')) {
            setSaveBannerSeq((n) => n + 1);
            setSaveBanner(`Saved ${label} (${formatRupees(record.amountPaise)}) to ${accName}.`);
          }
          setPreselectedAccountId(null);
          if (!startedLocked && !locked) {
            setView('home');
            const [match] = matchingPayments({ accounts, deposits, payments, transactions }, record);
            if (match) setFdReview({ type: 'link', paymentId: match.id, transactionId: record.id });
          }
          return record;
        }
      ),
    [accounts, categories, deposits, payments, transactions, checkIsLocked, getDb, hasPin, isUnlocked, runWithErrorToast]
  );

  const updateTransaction = useCallback(
    async (tx: Transaction): Promise<void> =>
      runWithErrorToast('Could not update this entry. Please try again.', async () => {
        const updated: Transaction = {
          ...tx,
          categoryId: tx.type === 'expense' ? tx.categoryId : null,
          note: tx.note.trim(),
          updatedAt: new Date().toISOString(),
        };
        const db = await getDb();
        const nextSettings = await updateTransactionAtomic(db, updated, dataEpochRef.current);
        setTransactions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
        setSettings(nextSettings);
        showToast('Updated entry and recalculated bank balances.');
        if (!checkIsLocked()) {
          const [match] = matchingPayments({ accounts, deposits, payments, transactions }, updated);
          if (match) setFdReview({ type: 'link', paymentId: match.id, transactionId: updated.id });
        }
      }),
    [accounts, deposits, payments, transactions, checkIsLocked, getDb, runWithErrorToast, showToast]
  );

  const deleteTransaction = useCallback(
    async (txId: string): Promise<void> =>
      runWithErrorToast('Could not delete this entry. Please try again.', async () => {
        const targetTx = transactions.find((item) => item.id === txId) ?? null;
        const db = await getDb();
        const nextSettings = await deleteTransactionAtomic(db, txId, dataEpochRef.current);
        setTransactions((prev) => prev.filter((item) => item.id !== txId));
        setSettings(nextSettings);
        if (checkIsLocked()) {
          pendingUndoEpochRef.current += 1;
          setLastDeletion(null);
          return;
        }
        pendingUndoEpochRef.current += 1;
        setLastDeletion(targetTx && { tx: targetTx });
        showToast('Transaction deleted and balances updated.', 'error', {
          durationMs: 4000,
          isDeleteUndo: true,
        });
      }),
    [checkIsLocked, getDb, runWithErrorToast, showToast, transactions]
  );

  const undoDeleteTransaction = useCallback(async (): Promise<void> => {
    const txToRestore = lastDeletedTx;
    if (!txToRestore || undoInFlightRef.current || checkIsLocked()) return;
    const attemptEpoch = pendingUndoEpochRef.current;
    undoInFlightRef.current = true;
    try {
      const db = await getDb();
      if (lastDeletion?.undo) {
        if (pendingUndoEpochRef.current !== attemptEpoch || checkIsLocked()) return;
        const command = lastDeletion.undo;
        await commitFd(command, previewFd(command).revision);
        return;
      }
      const nextSettings = await restoreDeletedTransactionAtomic(
        db,
        txToRestore,
        dataEpochRef.current
      );
      setTransactions((prev) =>
        prev.some((item) => item.id === txToRestore.id) ? prev : [txToRestore, ...prev]
      );
      setSettings(nextSettings);
      if (attemptEpoch === pendingUndoEpochRef.current && !checkIsLocked()) {
        pendingUndoEpochRef.current += 1;
        setLastDeletion(null);
        showToast('Transaction restored and balances updated.', 'success');
      } else {
        setLastDeletion(null);
      }
    } catch (error) {
      if (lastDeletion?.undo) {
        setLastDeletion(null);
        return;
      }
      if (error instanceof StaleDataError) {
        pendingUndoEpochRef.current += 1;
        setLastDeletion(null);
        await syncSecurityFromDb(true).catch(() => {});
        showToast('App data was reset or updated in another tab. Refreshing.', 'error');
        return;
      }
      if (attemptEpoch === pendingUndoEpochRef.current && !checkIsLocked()) {
        setLastDeletion({ tx: txToRestore });
        showToast('Could not restore this entry. Please try again.', 'error', {
          isDeleteUndo: true,
        });
      }
    } finally {
      undoInFlightRef.current = false;
    }
  }, [checkIsLocked, getDb, lastDeletion, lastDeletedTx, commitFd, previewFd, showToast, syncSecurityFromDb]);

  const rejectStaleCredentials = useCallback(async () => {
    updateUnlocked(false);
    setPinModalMode(null);
    await syncSecurityFromDb().catch(blockUntilRefresh);
    return STALE_CREDENTIALS;
  }, [syncSecurityFromDb, updateUnlocked, blockUntilRefresh]);

  const verifyCredentials = useCallback(async (
    target: 'pin' | 'master',
    secret: string,
    wrongMessage: string,
    purpose: 'unlock' | 'write' | 'clear'
  ): Promise<AuthResult> => {
    const generation = sessionGeneration.current;
    if (securityUnresolvedRef.current) return rejectStaleCredentials();
    const cooldown = target === 'pin' ? pinCooldownUntil : masterCooldownUntil;
    const cooldownError = (until: number) => {
      const seconds = Math.ceil((until - Date.now()) / 1000);
      const attempts = target === 'pin' ? 'wrong PINs' : 'wrong attempts';
      return { ok: false, error: `Too many ${attempts}. Wait ${seconds} seconds and try again.` } as const;
    };
    if (cooldown > Date.now()) return cooldownError(cooldown);
    if (target === 'pin') {
      const check = validatePin(secret);
      if (!check.valid) return { ok: false, error: check.error };
    }
    try {
      const db = await getDb();
      const snapshot = await Promise.all([loadSecurityRecord(db), loadSecurityThrottle(db)]).catch(() => null);
      if (!snapshot) {
        if (generation === sessionGeneration.current) blockUntilRefresh();
        return STALE_CREDENTIALS;
      }
      const [record, throttle] = snapshot;
      if (generation !== sessionGeneration.current) return STALE_CREDENTIALS;
      if (!record && securityRecordRef.current) return rejectStaleCredentials();
      observeSecurityRecord(record);
      applyThrottleState(throttle);
      if (generation !== sessionGeneration.current) return STALE_CREDENTIALS;
      if (!record) {
        return purpose === 'clear'
          ? { ok: true, record: null, generation }
          : { ok: false, error: 'PIN lock is not set up.' };
      }
      const until = target === 'pin' ? throttle.pinCooldownUntil : throttle.masterCooldownUntil;
      if (until > Date.now()) return cooldownError(until);
      if (!secret) return { ok: false, error: 'Please enter your Master Password.' };
      const matched = await verifySecret(secret, target === 'pin' ? record.pinHash : record.masterPasswordHash);
      if (generation !== sessionGeneration.current) return STALE_CREDENTIALS;
      if (!matched) {
        const updated = await recordFailedAttemptAtomic(db, target, undefined, undefined, undefined, lockRevision(record));
        applyThrottleState(updated);
        postSecurityChanged();
        if (target === 'pin' && updated.failedPinAttempts >= 5) {
          return { ok: false, error: 'Too many wrong PINs. Please wait 30 seconds or use your Master Password.' };
        }
        if (target === 'master' && updated.failedMasterAttempts >= 5) {
          return { ok: false, error: 'Too many wrong attempts. Please wait 30 seconds and try again.' };
        }
        return { ok: false, error: wrongMessage };
      }
      if (purpose === 'unlock' && (throttle.failedPinAttempts || throttle.pinCooldownUntil ||
          throttle.failedMasterAttempts || throttle.masterCooldownUntil)) {
        try {
          await clearSecurityThrottle(db, 'all', lockRevision(record));
          postSecurityChanged();
        } catch (error) {
          // Throttle cleanup is best-effort. A changed lock always invalidates the result.
          if (error instanceof StaleDataError) return rejectStaleCredentials();
        }
      }
      const latest = await loadSecurityRecord(db).catch(() => undefined);
      if (generation !== sessionGeneration.current) return STALE_CREDENTIALS;
      if (latest === undefined) {
        blockUntilRefresh();
        return STALE_CREDENTIALS;
      }
      if (lockRevision(latest) !== lockRevision(record)) return rejectStaleCredentials();
      return { ok: true, record, generation };
    } catch (error) {
      if (error instanceof StaleDataError) return rejectStaleCredentials();
      return { ok: false, error: 'Could not verify credentials. Please try again.' };
    }
  }, [applyThrottleState, getDb, masterCooldownUntil, observeSecurityRecord, pinCooldownUntil,
      postSecurityChanged, rejectStaleCredentials, blockUntilRefresh]);

  const unlockAfterVerification = useCallback((auth: AuthResult, recovery: boolean) => {
    if (!auth.ok) return auth;
    if (!auth.record || auth.generation !== sessionGeneration.current) return STALE_CREDENTIALS;
    resetThrottleState();
    backgroundedAtRef.current =
      document.visibilityState === 'hidden' ? (lastHiddenAtRef.current ?? Date.now()) : null;
    updateUnlocked(true);
    if (recovery) recoveryGrant.current = auth.record;
    setPinModalMode(recovery ? 'reset-pin' : null);
    return { ok: true } as const;
  }, [resetThrottleState, updateUnlocked]);

  const verifyPinAndUnlock = useCallback(async (pin: string) => {
    const auth = await verifyCredentials('pin', pin, 'Incorrect PIN. Please try again.', 'unlock');
    return unlockAfterVerification(auth, false);
  }, [unlockAfterVerification, verifyCredentials]);

  const verifyMasterAndProceed = useCallback(async (masterPassword: string) => {
    const auth = await verifyCredentials('master', masterPassword, 'Incorrect Master Password. Please try again.', 'unlock');
    return unlockAfterVerification(auth, true);
  }, [unlockAfterVerification, verifyCredentials]);

  // A write can commit before another tab changes the lock or this tab relocks.
  const confirmLockWrite = useCallback(async (
    db: IDBPDatabase<MomExpenseDbSchema>,
    expected: SecurityRecord | null,
    generation: number
  ) => {
    postSecurityChanged();
    try {
      const latest = await loadSecurityRecord(db);
      if (generation === sessionGeneration.current && lockRevision(latest) === lockRevision(expected)) {
        return true;
      }
      if (latest) observeSecurityRecord(latest);
    } catch {
      // Keep a committed setup locked even if the confirmation read fails.
      if (expected && !securityRecordRef.current) observeSecurityRecord(expected);
      updateUnlocked(false);
      setPinModalMode(null);
      return false;
    }
    await rejectStaleCredentials();
    return false;
  }, [observeSecurityRecord, postSecurityChanged, rejectStaleCredentials, updateUnlocked]);

  const setupPin = useCallback(
    async (
      pin: string,
      masterPassword: string
    ): Promise<{ ok: true } | { ok: false; error: string }> => {
      const generation = sessionGeneration.current;
      if (securityUnresolvedRef.current) return rejectStaleCredentials();
      const pinCheck = validatePin(pin);
      if (!pinCheck.valid) {
        return { ok: false, error: pinCheck.error };
      }
      const pwCheck = validateMasterPassword(masterPassword);
      if (!pwCheck.valid) {
        return { ok: false, error: pwCheck.error };
      }
      try {
        const [pinHash, masterPasswordHash] = await Promise.all([
          hashSecret(pin),
          hashSecret(masterPassword),
        ]);
        const record: SecurityRecord = {
          key: 'lock',
          revision: createId('lock'),
          pinHash,
          masterPasswordHash,
          updatedAt: new Date().toISOString(),
        };
        const db = await getDb();
        if (generation !== sessionGeneration.current) return STALE_CREDENTIALS;
        const created = await createSecurityRecordIfAbsent(db, record);
        if (!created.created) {
          if (generation !== sessionGeneration.current) return rejectStaleCredentials();
          securityRecordRef.current = created.existing;
          setSecurityRecord(created.existing);
          updateUnlocked(false);
          backgroundedAtRef.current = null;
          const existingThrottle = await loadSecurityThrottle(db);
          applyThrottleState(existingThrottle);
          return {
            ok: false,
            error: 'PIN lock is already enabled. Please unlock with your existing PIN.',
          };
        }
        if (!await confirmLockWrite(db, record, generation)) return STALE_CREDENTIALS;
        securityRecordRef.current = record;
        setSecurityRecord(record);
        backgroundedAtRef.current =
          document.visibilityState === 'hidden' ? (lastHiddenAtRef.current ?? Date.now()) : null;
        updateUnlocked(true);
        resetThrottleState();
        setPinModalMode(null);
        showToast('PIN lock enabled.', 'success');
        return { ok: true };
      } catch {
        return { ok: false, error: 'Could not save PIN lock settings. Please try again.' };
      }
    },
    [applyThrottleState, confirmLockWrite, getDb, resetThrottleState, showToast, updateUnlocked, rejectStaleCredentials]
  );

  const saveNewPin = useCallback(async (
    record: SecurityRecord,
    generation: number,
    newPin: string,
    message: string
  ) => {
    const check = validatePin(newPin);
    if (!check.valid) return { ok: false, error: check.error } as const;
    try {
      const db = await getDb();
      const pinHash = await hashSecret(newPin);
      if (generation !== sessionGeneration.current) return STALE_CREDENTIALS;
      const updated = {
        ...record,
        pinHash,
        updatedAt: new Date().toISOString(),
        revision: createId('lock'),
      };
      await saveSecurityRecord(db, updated, lockRevision(record));
      if (!await confirmLockWrite(db, updated, generation)) return STALE_CREDENTIALS;
      securityRecordRef.current = updated;
      setSecurityRecord(updated);
      backgroundedAtRef.current =
        document.visibilityState === 'hidden' ? (lastHiddenAtRef.current ?? Date.now()) : null;
      updateUnlocked(true);
      resetThrottleState();
      setPinModalMode(null);
      showToast(message, 'success');
      return { ok: true } as const;
    } catch (error) {
      if (error instanceof StaleDataError) return rejectStaleCredentials();
      return { ok: false, error: 'Could not update PIN. Please try again.' } as const;
    }
  }, [confirmLockWrite, getDb, rejectStaleCredentials, resetThrottleState, showToast, updateUnlocked]);

  const resetPinAfterMaster = useCallback(async (newPin: string) => {
    const record = recoveryGrant.current;
    if (!record) return STALE_CREDENTIALS;
    return saveNewPin(record, sessionGeneration.current, newPin, 'PIN updated and app unlocked.');
  }, [saveNewPin]);

  const changePin = useCallback(async (currentPin: string, newPin: string) => {
    const auth = await verifyCredentials('pin', currentPin, 'Current PIN is incorrect.', 'write');
    if (!auth.ok) return auth;
    if (!auth.record) return STALE_CREDENTIALS;
    return saveNewPin(auth.record, auth.generation, newPin, 'PIN changed.');
  }, [saveNewPin, verifyCredentials]);

  const disablePin = useCallback(
    async (currentPin: string): Promise<{ ok: true } | { ok: false; error: string }> => {
      const auth = await verifyCredentials('pin', currentPin, 'Current PIN is incorrect.', 'write');
      if (!auth.ok) {
        return { ok: false, error: auth.error };
      }
      try {
        const db = await getDb();
        if (!auth.record || auth.generation !== sessionGeneration.current) return STALE_CREDENTIALS;
        await deleteSecurityRecord(db, lockRevision(auth.record));
        if (!await confirmLockWrite(db, null, auth.generation)) return STALE_CREDENTIALS;
        securityRecordRef.current = null;
        setSecurityRecord(null);
        updateUnlocked(false);
        backgroundedAtRef.current = null;
        resetThrottleState();
        setPinModalMode(null);
        showToast('PIN lock turned off.', 'success');
        return { ok: true };
      } catch (error) {
        if (error instanceof StaleDataError) return rejectStaleCredentials();
        return { ok: false, error: 'Could not turn off PIN lock. Please try again.' };
      }
    },
    [confirmLockWrite, getDb, resetThrottleState, showToast, updateUnlocked, verifyCredentials, rejectStaleCredentials]
  );

  const addAccount = useCallback(
    async (name: string, startingBalancePaise: number): Promise<void> =>
      runWithErrorToast('Could not save bank account. Please try again.', async () => {
        const trimmed = name.trim();
        if (!trimmed) return;
        const account: BankAccount = {
          id: createId('acc'),
          name: trimmed,
          startingBalancePaise,
          createdAt: new Date().toISOString(),
          archived: false,
        };
        const db = await getDb();
        await saveAccount(db, account, true, dataEpochRef.current);
        setAccounts((prev) => [...prev, account]);
        setSettings((prev) => ({ ...prev, lastUsedAccountId: account.id }));
        showAccountToast(`Added ${trimmed} with balance ${formatRupees(startingBalancePaise)}.`);
      }),
    [getDb, runWithErrorToast, showAccountToast]
  );

  const renameAccount = useCallback(
    async (id: string, name: string): Promise<void> =>
      runWithErrorToast('Could not rename bank account. Please try again.', async () => {
        const trimmed = name.trim();
        if (!trimmed) return;
        const target = accounts.find((a) => a.id === id);
        if (!target) return;
        const updated: BankAccount = { ...target, name: trimmed };
        const db = await getDb();
        await saveAccount(db, updated, false, dataEpochRef.current, target);
        setAccounts((prev) => prev.map((a) => (a.id === id ? updated : a)));
      }),
    [accounts, getDb, runWithErrorToast]
  );

  const adjustAccountBalance = useCallback(
    async (id: string, desiredBalancePaise: number): Promise<void> =>
      runWithErrorToast('Could not update bank balance. Please try again.', async () => {
        const target = accounts.find((a) => a.id === id);
        if (!target) return;
        if (target.fd) throw new Error('Fund the FD instead.');
        const startingBalancePaise = computeAdjustedStartingBalancePaise(
          desiredBalancePaise,
          id,
          transactions
        );
        const updated: BankAccount = { ...target, startingBalancePaise };
        const db = await getDb();
        await saveAccount(db, updated, false, dataEpochRef.current, target, desiredBalancePaise);
        setAccounts((prev) => prev.map((a) => (a.id === id ? updated : a)));
        showAccountToast(`Updated ${target.name} balance to ${formatRupees(desiredBalancePaise)}.`);
      }),
    [accounts, getDb, runWithErrorToast, showAccountToast, transactions]
  );

  const setAccountArchived = useCallback(
    async (id: string, archived: boolean): Promise<void> =>
      runWithErrorToast('Could not update bank account status. Please try again.', async () => {
        const target = accounts.find((a) => a.id === id);
        if (!target || target.deleted) return;
        const updated: BankAccount = { ...target, archived };
        const db = await getDb();
        await saveAccount(db, updated, false, dataEpochRef.current, target);
        setAccounts((prev) => prev.map((a) => (a.id === id ? updated : a)));
        showAccountToast(`${target.name} ${archived ? 'archived' : 'restored to active'}.`);
      }),
    [accounts, getDb, runWithErrorToast, showAccountToast]
  );

  const deleteAccount = useCallback(
    async (id: string): Promise<void> =>
      runWithErrorToast('Could not delete bank account. Please try again.', async () => {
        const target = accounts.find((a) => a.id === id);
        if (!target || !target.archived || target.deleted) return;
        const db = await getDb();
        const result = await softDeleteAccountAtomic(
          db,
          id,
          new Date().toISOString(),
          dataEpochRef.current
        );
        if (!result) return;
        setAccounts((prev) => prev.map((a) => (a.id === id ? result.account : a)));
        setSettings(result.settings);
        if (selectedBankId === id) {
          setSelectedBankId(null);
        }
        showAccountToast(`Deleted ${target.name}. Historical transactions remain intact.`);
      }),
    [accounts, getDb, runWithErrorToast, selectedBankId, showAccountToast]
  );

  const addCategory = useCallback(
    async (name: string): Promise<void> =>
      runWithErrorToast('Could not add category. Please try again.', async () => {
        const trimmed = name.trim();
        if (!trimmed) return;
        const maxSortOrder = categories.reduce((max, c) => Math.max(max, c.sortOrder), 0);
        const category: Category = {
          id: createId('cat'),
          name: trimmed,
          hidden: false,
          sortOrder: maxSortOrder + 1,
          isDefault: false,
        };
        const db = await getDb();
        await saveCategory(db, category, dataEpochRef.current);
        setCategories((prev) => [...prev, category]);
      }),
    [categories, getDb, runWithErrorToast]
  );

  const renameCategory = useCallback(
    async (id: string, name: string): Promise<void> =>
      runWithErrorToast('Could not rename category. Please try again.', async () => {
        const trimmed = name.trim();
        if (!trimmed) return;
        const target = categories.find((c) => c.id === id);
        if (!target) return;
        const updated: Category = { ...target, name: trimmed };
        const db = await getDb();
        await saveCategory(db, updated, dataEpochRef.current);
        setCategories((prev) => prev.map((c) => (c.id === id ? updated : c)));
      }),
    [categories, getDb, runWithErrorToast]
  );

  const setCategoryHidden = useCallback(
    async (id: string, hidden: boolean): Promise<void> =>
      runWithErrorToast('Could not update category visibility. Please try again.', async () => {
        const target = categories.find((c) => c.id === id);
        if (!target) return;
        const updated: Category = { ...target, hidden };
        const db = await getDb();
        await saveCategory(db, updated, dataEpochRef.current);
        setCategories((prev) => prev.map((c) => (c.id === id ? updated : c)));
      }),
    [categories, getDb, runWithErrorToast]
  );

  const addCustomPaymentMode = useCallback(
    async (txType: 'expense' | 'transfer', mode: string): Promise<string> =>
      runWithErrorToast('Could not save payment mode. Please try again.', async () => {
        const trimmed = mode.trim();
        if (!trimmed) return '';
        const field = txType === 'transfer' ? 'transferPaymentModes' : 'expensePaymentModes';
        const existing = settings[field].find((m) => m.toLowerCase() === trimmed.toLowerCase());
        if (existing) {
          return existing;
        }
        const nextList = [...settings[field], trimmed];
        const db = await getDb();
        const nextSettings = await saveSettings(db, { [field]: nextList }, dataEpochRef.current);
        setSettings(nextSettings);
        return trimmed;
      }),
    [getDb, runWithErrorToast, settings]
  );

  const exportCsv = useCallback(
    async (
      scope: 'all' | 'filtered' | 'bank',
      txList: Transaction[],
      bankId?: string
    ): Promise<{ method: 'share' | 'download' | 'cancelled'; files: [string, string] }> =>
      runWithErrorToast('Could not export spreadsheet files. Please try again.', async () => {
        const result = await exportCsvFiles({
          transactions: txList,
          allTransactions: transactions,
          accounts,
          categories,
          scope,
          bankId,
          bankName: accounts.find(a => a.id === bankId)?.name,
        });

        if (result.method !== 'cancelled') {
          const db = await getDb();
          const nextSettings = await markBackupOrExportCompleted(
            db,
            new Date().toISOString(),
            dataEpochRef.current
          );
          setSettings(nextSettings);
          setBackupDismissed(false);
          showAccountToast(
            result.method === 'share'
              ? `Shared ${result.files[0]} & ${result.files[1]}.`
              : `Exported ${result.files[0]} & ${result.files[1]}.`
          );
        }

        return result;
      }),
    [accounts, categories, getDb, runWithErrorToast, showAccountToast, transactions]
  );

  const downloadBackup = useCallback(
    async (): Promise<void> =>
      runWithErrorToast('Could not save backup file. Please try again.', async () => {
        const exportedAt = new Date().toISOString();
        const payload = buildBackupPayload({
          accounts,
          categories,
          transactions,
          deposits,
          payments,
          settings,
          exportedAt,
        });
        const filename = downloadJsonBackup(payload);
        const db = await getDb();
        const nextSettings = await markBackupOrExportCompleted(
          db,
          exportedAt,
          dataEpochRef.current
        );
        setSettings(nextSettings);
        setBackupDismissed(false);
        showToast(`Downloaded backup ${filename}.`);
      }),
    [accounts, categories, deposits, payments, getDb, runWithErrorToast, settings, showToast, transactions]
  );

  const restoreBackup = useCallback(
    async (payload: BackupPayload): Promise<void> =>
      runWithErrorToast(
        'Could not restore backup. Your existing data was not changed.',
        async () => {
          const db = await getDb();
          const restored = await restoreBackupAtomic(db, payload, dataEpoch);
          dataRefreshVersion.current += 1;
          pendingUndoEpochRef.current += 1;
          setLastDeletion(null);
          dataEpochRef.current = restored.dataEpoch;
          setDataEpoch(restored.dataEpoch);
          setAccounts(restored.accounts);
          setCategories(restored.categories);
          setTransactions(restored.transactions);
          setDeposits(restored.deposits);
          setPayments(restored.payments);
          setSettings(restored.settings);
          setBackupDismissed(false);
          setSelectedBankId(null);
          setPreselectedAccountId(null);
          setSaveBanner(null);
          setFiltersState(INITIAL_FILTERS);
          setManageJumpTarget(null);
          const visibleAccountsCount = restored.accounts.filter((a) => !a.deleted).length;
          postDataChanged();
          showAccountToast(
            `Restored ${visibleAccountsCount} accounts and ${restored.transactions.length} transactions.`
          );
          setView('home');
        }
      ),
    [dataEpoch, getDb, postDataChanged, runWithErrorToast, showAccountToast]
  );

  const clearAllData = useCallback(
    async (masterPassword: string = ''): Promise<{ ok: true } | { ok: false; error: string }> => {
      const auth = await verifyCredentials('master', masterPassword, 'Incorrect Master Password. Please try again.', 'clear');
      if (!auth.ok) {
        return { ok: false, error: auth.error };
      }
      try {
        const db = await getDb();
        if (auth.generation !== sessionGeneration.current) return STALE_CREDENTIALS;
        const refreshVersion = dataRefreshVersion.current;
        const reset = await clearAllDataAtomic(db, dataEpoch, lockRevision(auth.record));
        postDataChanged();
        const latest = await Promise.all([loadSecurityRecord(db), loadDataEpoch(db)]).catch(() => null);
        if (!latest || auth.generation !== sessionGeneration.current ||
            refreshVersion !== dataRefreshVersion.current || latest[0] || latest[1] !== reset.dataEpoch) {
          // A superseding session may already have unlocked the replacement PIN.
          await syncSecurityFromDb(true).catch(blockUntilRefresh);
          return STALE_CREDENTIALS;
        }
        applyCrossTabDataSync(reset);
        securityRecordRef.current = null;
        setSecurityRecord(null);
        updateUnlocked(false);
        backgroundedAtRef.current = null;
        resetThrottleState();
        setPinModalMode(null);
        showToast('All app data cleared. Starting fresh.', 'success');
        return { ok: true };
      } catch (error) {
        if (error instanceof StaleDataError) return rejectStaleCredentials();
        return { ok: false, error: 'Could not clear app data. Please try again.' };
      }
    },
    [
      dataEpoch,
      getDb,
      applyCrossTabDataSync,
      blockUntilRefresh,
      syncSecurityFromDb,
      postDataChanged,
      resetThrottleState,
      showToast,
      updateUnlocked,
      verifyCredentials,
      rejectStaleCredentials,
    ]
  );

  const value = useMemo<AppContextValue>(
    () => ({
      loading,
      deposits,
      payments,
      fdReview,
      setFdReview,
      previewFd,
      commitFd,
      accounts,
      categories,
      transactions,
      settings,
      view,
      selectedBankId,
      preselectedAccountId,
      selectedMonth,
      filters,
      manageJumpTarget,
      saveBanner,
      statusToast,
      statusToastTone,
      storageError,
      backupDismissed,
      hasPin,
      securityUnresolved,
      isUnlocked,
      isLocked,
      dataEpoch,
      pinModalMode,
      failedPinAttempts,
      pinCooldownUntil,
      failedMasterAttempts,
      masterCooldownUntil,
      lastDeletedTx,
      navigate,
      openFixedDeposit,
      openBankHistory,
      openRecordForBank,
      clearPreselectedAccount,
      clearManageJumpTarget,
      toggleTheme,
      setSelectedMonth,
      setFilters,
      resetFilters,
      dismissSaveBanner,
      showToast,
      dismissToast,
      dismissBackupReminder,
      openPinModal,
      closePinModal,
      lockApp,
      verifyPinAndUnlock,
      verifyMasterAndProceed,
      setupPin,
      resetPinAfterMaster,
      changePin,
      disablePin,
      recordTransaction,
      updateTransaction,
      deleteTransaction,
      undoDeleteTransaction,
      addAccount,
      renameAccount,
      adjustAccountBalance,
      setAccountArchived,
      deleteAccount,
      addCategory,
      renameCategory,
      setCategoryHidden,
      addCustomPaymentMode,
      exportCsv,
      downloadBackup,
      restoreBackup,
      clearAllData,
    }),
    [
      loading,
      deposits,
      payments,
      fdReview,
      setFdReview,
      previewFd,
      commitFd,
      accounts,
      categories,
      transactions,
      settings,
      view,
      selectedBankId,
      preselectedAccountId,
      selectedMonth,
      filters,
      manageJumpTarget,
      saveBanner,
      statusToast,
      statusToastTone,
      storageError,
      backupDismissed,
      hasPin,
      securityUnresolved,
      isUnlocked,
      isLocked,
      dataEpoch,
      pinModalMode,
      failedPinAttempts,
      pinCooldownUntil,
      failedMasterAttempts,
      masterCooldownUntil,
      lastDeletedTx,
      navigate,
      openFixedDeposit,
      openBankHistory,
      openRecordForBank,
      clearPreselectedAccount,
      clearManageJumpTarget,
      toggleTheme,
      setSelectedMonth,
      setFilters,
      resetFilters,
      dismissSaveBanner,
      showToast,
      dismissToast,
      dismissBackupReminder,
      openPinModal,
      closePinModal,
      lockApp,
      verifyPinAndUnlock,
      verifyMasterAndProceed,
      setupPin,
      resetPinAfterMaster,
      changePin,
      disablePin,
      recordTransaction,
      updateTransaction,
      deleteTransaction,
      undoDeleteTransaction,
      addAccount,
      renameAccount,
      adjustAccountBalance,
      setAccountArchived,
      deleteAccount,
      addCategory,
      renameCategory,
      setCategoryHidden,
      addCustomPaymentMode,
      exportCsv,
      downloadBackup,
      restoreBackup,
      clearAllData,
    ]
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

/**
 * Returns the current AppContext value; throws if called outside `AppProvider`.
 */
export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used within an AppProvider.');
  }
  return ctx;
}

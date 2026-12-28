import { effects } from './calculations';
import { anniversary, schedule } from './fdInterest';
import type { FdDeposit, FdPayment, FdState, FdTerms } from './fdTypes';
import { parseRupeesToPaise } from './money';
import type {
  BackupPayload,
  BankAccount,
  Category,
  Transaction,
  TransactionDirection,
  TransactionType,
} from './types';

const VALID_TYPES = new Set<TransactionType>(['expense', 'deposit', 'transfer']);
const VALID_DIRECTIONS = new Set<TransactionDirection>(['outgoing', 'incoming']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Number.isSafeInteger(value);
}

function validDate(value: unknown): value is string {
  return typeof value === 'string' && ISO_DATE_RE.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

function validTimestamp(value: string) {
  return typeof value === 'string' && validDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
}

export function safeBalances({ accounts, transactions }: Pick<FdState, 'accounts' | 'transactions'>) {
  const net = new Map<string, number>();
  for (const tx of transactions) {
    for (const { accountId, deltaPaise } of effects(tx)) {
      const sum = (net.get(accountId) ?? 0) + deltaPaise;
      if (!isSafeInt(sum)) return false;
      net.set(accountId, sum);
    }
  }
  let total = 0;
  for (const a of accounts) {
    const balance = a.startingBalancePaise + (net.get(a.id) ?? 0);
    if (!isSafeInt(balance)) return false;
    if (!a.archived && !a.deleted) total += balance;
    if (!isSafeInt(total)) return false;
  }
  return true;
}

function positive(value: unknown): value is number {
  return isSafeInt(value) && value > 0;
}

function uniqueIds(rows: { id: string }[]) {
  return rows.every(row => row && isNonEmptyString(row.id)) &&
    new Set(rows.map(row => row.id)).size === rows.length;
}

function validFdState(state: FdState, accountIds: Set<string>): boolean {
  const { accounts, transactions, deposits, payments } = state;
  if (!uniqueIds(deposits) || !uniqueIds(payments)) return false;
  const banks = new Map(accounts.map(a => [a.id, a]));
  const movements = new Map(transactions.map(t => [t.id, t]));
  const contracts = new Map(deposits.map(d => [d.id, d]));
  const credits = new Map(payments.map(p => [p.id, p]));
  const savings = (id: string) => banks.has(id) && !banks.get(id)?.fd;
  const recipient = (id: string | null) => id === null || savings(id);
  const dueDates = new Map<string, Map<string, number>>();
  const allocations = new Map<string, number>();
  const occupied = new Map<string, Set<string>>();
  const reversals = new Set<string>();

  function terms(t: FdTerms) {
    return t && positive(t.rateBps) && positive(t.termMonths) && t.termMonths < 120000 &&
      ['monthly', 'quarterly', 'half-yearly', 'annual', 'maturity', 'custom'].includes(t.schedule) &&
      (t.customMonths === undefined && t.schedule !== 'custom' || positive(t.customMonths)) &&
      recipient(t.recipientId);
  }

  for (const a of accounts) {
    if (!validTimestamp(a.createdAt) || a.deletedAt !== undefined && !validTimestamp(a.deletedAt)) return false;
    if (a.fd !== undefined && (!terms(a.fd) || a.startingBalancePaise !== 0)) return false;
  }
  for (const d of deposits) {
    const account = banks.get(d.accountId);
    const funding = movements.get(d.fundingId);
    if (!account?.fd || !terms(d.terms) || !validDate(d.start) ||
        !funding?.fd || funding.date !== d.start || funding.amountPaise !== d.principalPaise ||
        !(funding.fd.kind === 'funding' && funding.fd.depositId === d.id ||
          funding.fd.kind === 'renewal' && funding.fd.linkedDepositId === d.id) ||
        funding.fd.reversedOn !== d.reversedOn) return false;
    if (d.closedOn === undefined) {
      if (account.archived || account.deleted || d.settlementId !== undefined ||
          d.reversedOn !== undefined || d.successorId !== undefined) return false;
    } else {
      if (!validDate(d.closedOn) || d.closedOn < d.start) return false;
      if (d.reversedOn !== undefined) {
        if (d.reversedOn !== d.closedOn || d.settlementId !== undefined || d.successorId !== undefined) return false;
      } else {
        const tx = d.settlementId && movements.get(d.settlementId);
        if (!tx || !tx.fd || tx.fd.depositId !== d.id || tx.fd.reversedOn !== undefined ||
            tx.date !== d.closedOn || tx.fd.linkedDepositId !== d.successorId ||
            tx.fd.kind !== (d.successorId === undefined ? 'withdrawal' : 'renewal')) return false;
      }
    }
    occupied.set(d.id, new Set());
    dueDates.set(d.id, new Map(schedule(d).map(c => [c.due, c.estimatedPaise])));
  }

  // History may point to credits removed by a review. Only live links require a live transaction.
  function values(p: Omit<FdPayment, 'id' | 'depositId' | 'history'>, d: FdDeposit) {
    const received = p.status === 'confirmed' || p.status === 'included';
    const allocation = p.openingAllocation;
    return validDate(p.due) && recipient(p.recipientId) &&
      isSafeInt(p.estimatedPaise) && p.estimatedPaise >= 0 &&
      (p.originalEstimatePaise === undefined || isSafeInt(p.originalEstimatePaise) && p.originalEstimatePaise >= 0) &&
      (p.note === undefined || typeof p.note === 'string') &&
      [p.included, p.separate, p.manual].every(v => v === undefined || typeof v === 'boolean') &&
      (p.transactionId === undefined || isNonEmptyString(p.transactionId)) &&
      (!p.manual || p.status === 'confirmed' && !!p.transactionId) &&
      (!p.included || received) && !(p.status === 'included' && p.included === false) &&
      (received || ['scheduled', 'pending', 'unpaid'].includes(p.status)) &&
      (p.actualDate === undefined && p.actualPaise === undefined && p.status !== 'confirmed' ||
        received && validDate(p.actualDate) && positive(p.actualPaise)) &&
      (allocation === undefined || allocation && allocation.transactionId === d.fundingId + '-retained' &&
        positive(allocation.amountPaise)) &&
      (!['pending', 'unpaid'].includes(p.status) || !allocation && !p.transactionId);
  }

  // A reviewed scheduled credit can be matched to another due date without
  // moving the original receipt. Only a recorded match permits the old date.
  function receiptDate(p: FdPayment, date: string) {
    if (p.actualDate !== undefined) return date === p.actualDate;
    return date === p.due || p.history.some(h =>
      h.transactionId === p.transactionId && h.due === date && h.due !== p.due);
  }

  for (const p of payments) {
    const d = contracts.get(p.depositId);
    if (!d || !values(p, d) || !Array.isArray(p.history) ||
        !p.history.every(h => validDate(h.date) && values(h, d) &&
          (h.recalculated === undefined || typeof h.recalculated === 'boolean'))) return false;
    if (p.history.length && p.originalEstimatePaise !== p.history[0].estimatedPaise) return false;
    const recorded = occupied.get(d.id)!;
    const estimate = dueDates.get(d.id)!.get(p.due);
    if (!p.separate) {
      if (recorded.has(p.due) || estimate === undefined || d.closedOn && p.due > d.closedOn) return false;
      recorded.add(p.due);
    } else if (!p.history.length) return false;
    if (p.history.every(h => h.recalculated) &&
        (p.estimatedPaise !== estimate || p.recipientId !== d.terms.recipientId)) return false;
    if (d.reversedOn) {
      const previous = p.history.at(-1);
      if (p.status !== 'unpaid' || !previous || previous.date !== d.reversedOn) return false;
      if (previous.transactionId && (!previous.manual || previous.included)) {
        const credit = movements.get(previous.transactionId);
        if (credit?.fd?.paymentId !== p.id || credit.fd.reversedOn !== d.reversedOn) return false;
      }
    }
    const share = p.openingAllocation;
    if (share) {
      const opening = movements.get(share.transactionId);
      const total = (allocations.get(share.transactionId) ?? 0) + share.amountPaise;
      if (!opening?.fd || opening.fd.kind !== 'interest' || opening.fd.paymentId !== undefined ||
          opening.fd.depositId !== d.id || total > opening.amountPaise ||
          share.amountPaise > p.estimatedPaise) return false;
      allocations.set(share.transactionId, total);
    }
    const included = p.included || p.status === 'included';
    const amount = p.actualPaise ?? p.estimatedPaise;
    const remainder = amount - (share?.amountPaise ?? 0);
    const credited = !included && (p.status === 'scheduled' || p.status === 'confirmed');
    if (credited && (remainder < 0 || share && (p.recipientId !== null || p.manual))) return false;
    if (p.transactionId !== undefined) {
      const tx = movements.get(p.transactionId);
      if (!tx?.fd || tx.fd.kind !== 'interest' || tx.fd.paymentId !== p.id ||
          tx.fd.depositId !== d.id || tx.fd.reversedOn !== undefined ||
          tx.accountId !== (p.recipientId ?? d.accountId) ||
          !receiptDate(p, tx.date) || tx.amountPaise !== (p.manual ? amount : remainder) ||
          included && !p.manual) return false;
    } else if (p.manual || credited && remainder !== 0) return false;
  }

  for (const d of deposits) {
    const target = d.terms.recipientId && banks.get(d.terms.recipientId);
    // Catch-up may append a suffix. A gap inside recorded payouts would
    // silently recreate a missing reviewed credit on the next open.
    const recorded = occupied.get(d.id)!;
    let missing = false;
    for (const due of dueDates.get(d.id)!.keys()) {
      if (recorded.has(due)) {
        if (missing) return false;
        continue;
      }
      missing = true;
      if (d.closedOn && !d.reversedOn && due <= d.closedOn) return false;
      if (!d.closedOn && target && (target.archived || target.deleted)) return false;
    }
  }

  // Settlement review recomputes the debit. Later funding or payment reviews
  // leave it intact, so use the values at the last settlement edit.
  function matchesSettlement(tx: Transaction, d: FdDeposit, includeSameDay: boolean) {
    const day = tx.updatedAt.slice(0, 10);
    const later = (h: { date: string }) => h.date > day || includeSameDay && h.date === day;
    const funding = movements.get(d.fundingId)!;
    const prior = funding.fd!.history?.find(later)?.previous;
    const start = prior?.date ?? d.start;
    const principal = prior?.amountPaise ?? d.principalPaise;
    const openingId = d.fundingId + '-retained';
    // Count each opening share with its payment and the unallocated part once.
    const opening = (movements.get(openingId)?.amountPaise ?? 0) - (allocations.get(openingId) ?? 0);
    const atClose = payments.filter(p => p.depositId === d.id).map(p => p.history.find(later) ?? p);

    // Funding corrections can replace untouched credits. The scheme keeps
    // the original terms while the deposit carries the corrected terms.
    const candidates = prior ? [banks.get(d.accountId)!.fd!, d.terms] : [d.terms];
    return candidates.some(terms => {
      if (tx.date < start || tx.fd!.early !== (tx.date < anniversary(start, terms.termMonths))) return false;
      const due = new Map(schedule({ ...d, start, principalPaise: principal, terms })
        .filter(c => c.due <= tx.date).map(c => [c.due, c.estimatedPaise]));
      let balance = principal + opening;
      for (const p of atClose) {
        if (!p.separate && !due.delete(p.due)) continue;
        if ((p.actualDate ?? p.due) > tx.date) continue;
        if (p.recipientId === null && !p.included && (p.status === 'scheduled' || p.status === 'confirmed')) {
          balance += p.actualPaise ?? p.estimatedPaise;
        } else {
          balance += p.openingAllocation?.amountPaise ?? 0;
        }
      }
      // Only scheduled credits can disappear without a review record.
      if (terms.recipientId === null) {
        for (const estimate of due.values()) balance += estimate;
      }
      return isSafeInt(balance) && balance === -tx.fd!.effects[0].deltaPaise;
    });
  }

  function movement(tx: Transaction, historical = false): boolean {
    const fd = tx.fd!;
    const d = contracts.get(fd.depositId);
    if (!d || !Array.isArray(fd.effects) || !fd.effects.every(e => banks.has(e.accountId) && isSafeInt(e.deltaPaise)) ||
        fd.reversedOn !== undefined && (!validDate(fd.reversedOn) || fd.reversedOn < tx.date) ||
        fd.kind !== 'reversal' && fd.reversalOf !== undefined ||
        fd.kind !== 'interest' && fd.paymentId !== undefined ||
        fd.kind !== 'renewal' && fd.kind !== 'reversal' && fd.linkedDepositId !== undefined ||
        !['renewal', 'withdrawal'].includes(fd.kind) && (fd.early !== undefined || fd.differencePaise !== undefined)) return false;
    const [first, last] = fd.effects;
    const amount = tx.amountPaise;
    const incoming = tx.type === 'deposit' && tx.direction === 'incoming';
    const outgoing = tx.type === 'transfer' && tx.direction === 'outgoing';
    switch (fd.kind) {
      case 'funding':
        return d.fundingId === tx.id && (incoming && tx.accountId === d.accountId && fd.effects.length === 1 &&
          first.accountId === d.accountId && first.deltaPaise === amount ||
          outgoing && savings(tx.accountId) && fd.effects.length === 2 && first.accountId === tx.accountId &&
          first.deltaPaise === -amount && last.accountId === d.accountId && last.deltaPaise === amount);
      case 'interest': {
        if (!incoming || !historical && fd.reversedOn !== d.reversedOn) return false;
        let suppressed = false;
        if (fd.paymentId === undefined) {
          if (tx.id !== d.fundingId + '-retained' || tx.accountId !== d.accountId) return false;
        } else {
          const p = credits.get(fd.paymentId);
          if (!p || p.depositId !== d.id) return false;
          const source = d.reversedOn ? p.history.at(-1) : p;
          if (!source || source.transactionId !== tx.id) return false;
          if (!historical && d.reversedOn) {
            const value = source.actualPaise ?? source.estimatedPaise;
            const covered = source.manual ? 0 : source.openingAllocation?.amountPaise ?? 0;
            if (tx.accountId !== (source.recipientId ?? d.accountId) || amount !== value - covered ||
                !receiptDate({ ...p, ...source }, tx.date)) return false;
          }
          suppressed = !!source.manual && !!source.included;
        }
        return suppressed ? fd.effects.length === 0 : fd.effects.length === 1 &&
          first.accountId === tx.accountId && first.deltaPaise === amount;
      }
      case 'renewal':
      case 'withdrawal': {
        if (!outgoing || tx.accountId !== d.accountId || fd.effects.length !== 2 ||
            first.accountId !== d.accountId || first.deltaPaise >= 0 || last.deltaPaise !== amount ||
            !isSafeInt(fd.differencePaise) || fd.differencePaise !== amount + first.deltaPaise ||
            typeof fd.early !== 'boolean' || !historical && !fd.reversedOn && d.settlementId !== tx.id) return false;
        // History records calendar dates only. On the edit day a review
        // can precede or follow settlement.
        if (!matchesSettlement(tx, d, false) && !matchesSettlement(tx, d, true)) return false;
        if (fd.kind === 'withdrawal') return savings(last.accountId);
        const successor = fd.linkedDepositId && contracts.get(fd.linkedDepositId);
        return !fd.early && !!successor && successor !== d && successor.fundingId === tx.id &&
          (historical ? !!banks.get(last.accountId)?.fd : successor.accountId === last.accountId);
      }
      case 'reversal': {
        const original = fd.reversalOf && movements.get(fd.reversalOf);
        if (historical || !original || !original.fd || original.fd.kind === 'reversal' ||
            fd.reversedOn !== undefined || original.fd.reversedOn !== tx.date ||
            original.fd.depositId !== d.id || original.fd.linkedDepositId !== fd.linkedDepositId ||
            original.type !== tx.type || original.direction === tx.direction || original.accountId !== tx.accountId ||
            original.amountPaise !== amount || reversals.has(original.id)) return false;
        reversals.add(original.id);
        return original.fd.effects.length === fd.effects.length && original.fd.effects.every((e, i) =>
          e.accountId === fd.effects[i].accountId && e.deltaPaise === -fd.effects[i].deltaPaise);
      }
      default: return false;
    }
  }

  for (const tx of transactions) {
    if (!validTimestamp(tx.createdAt) || !validTimestamp(tx.updatedAt)) return false;
    if (tx.fd === undefined) {
      if (banks.get(tx.accountId)?.fd) return false;
      continue;
    }
    if (!tx.fd || !movement(tx)) return false;
    const history = tx.fd.history;
    if (history !== undefined && (!Array.isArray(history) || !history.every(({ date, previous }) =>
      validDate(date) && validateTransaction(previous, accountIds) && previous.id === tx.id &&
      validTimestamp(previous.createdAt) && validTimestamp(previous.updatedAt) &&
      previous.fd && previous.fd.kind === tx.fd?.kind && previous.fd.depositId === tx.fd.depositId &&
      previous.fd.history === undefined && previous.fd.reversedOn === undefined && movement(previous, true)))) return false;
  }
  return safeBalances(state) && transactions.every(tx => !tx.fd?.reversedOn || reversals.has(tx.id));
}

function validateModeList(value: unknown, fieldName: string): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
    return `Invalid ${fieldName} list in backup file.`;
  }
  return null;
}

function validateAccount(item: unknown): item is BankAccount {
  if (!isPlainObject(item)) return false;
  return (
    isNonEmptyString(item.id) &&
    isNonEmptyString(item.name) &&
    isSafeInt(item.startingBalancePaise) &&
    typeof item.createdAt === 'string' &&
    typeof item.archived === 'boolean' &&
    (item.deleted === undefined || typeof item.deleted === 'boolean') &&
    (item.deletedAt === undefined || typeof item.deletedAt === 'string')
  );
}

function validateCategory(item: unknown): item is Category {
  if (!isPlainObject(item)) return false;
  return (
    isNonEmptyString(item.id) &&
    isNonEmptyString(item.name) &&
    typeof item.hidden === 'boolean' &&
    typeof item.sortOrder === 'number' &&
    Number.isFinite(item.sortOrder) &&
    typeof item.isDefault === 'boolean'
  );
}

function validateTransaction(item: unknown, accountIds: Set<string>): item is Transaction {
  if (!isPlainObject(item)) return false;
  if (!isNonEmptyString(item.id)) return false;
  if (typeof item.type !== 'string' || !VALID_TYPES.has(item.type as TransactionType)) {
    return false;
  }
  if (
    typeof item.direction !== 'string' ||
    !VALID_DIRECTIONS.has(item.direction as TransactionDirection)
  ) {
    return false;
  }
  // Interest may round to zero paise on very small deposits.
  const roundedCredit = isPlainObject(item.fd) &&
    (item.fd.kind === 'interest' && isNonEmptyString(item.fd.paymentId) || item.fd.kind === 'reversal');
  if (!isSafeInt(item.amountPaise) || item.amountPaise < 0 || !item.amountPaise && !roundedCredit) return false;
  if (typeof item.accountId !== 'string' || !accountIds.has(item.accountId)) return false;
  if (item.categoryId !== null && typeof item.categoryId !== 'string') return false;
  if (typeof item.mode !== 'string') return false;
  if (!validDate(item.date)) return false;
  if (typeof item.note !== 'string') return false;
  if (typeof item.createdAt !== 'string' || typeof item.updatedAt !== 'string') return false;
  return true;
}

/**
 * Validates a user-entered transaction amount string and converts it to positive integer paise.
 */
export function validateTransactionAmount(
  raw: string
): { valid: true; paise: number } | { valid: false; error: string } {
  const paise = parseRupeesToPaise(raw);
  if (paise === null) {
    return {
      valid: false,
      error: 'Please enter a valid amount (e.g. 500 or 45.50).',
    };
  }
  if (paise <= 0) {
    return {
      valid: false,
      error: 'Please enter an amount greater than ₹0.',
    };
  }
  return { valid: true, paise };
}

/**
 * Validates an imported JSON backup payload before overwriting local IndexedDB state.
 */
export function validateBackupPayload(
  raw: unknown
): { valid: true; payload: BackupPayload } | { valid: false; error: string } {
  if (!isPlainObject(raw)) {
    return { valid: false, error: 'Backup file must be a JSON object.' };
  }
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    return { valid: false, error: 'Unsupported backup schema version.' };
  }
  if (raw._note !== undefined && typeof raw._note !== 'string') {
    return { valid: false, error: 'Invalid _note field in backup file.' };
  }
  if (raw.exportedAt !== undefined && typeof raw.exportedAt !== 'string') {
    return { valid: false, error: 'Invalid exportedAt field in backup file.' };
  }
  if (!Array.isArray(raw.accounts) || !Array.isArray(raw.categories) || !Array.isArray(raw.transactions)) {
    return { valid: false, error: 'Backup file is missing accounts, categories, or transactions.' };
  }

  const expenseModesErr = validateModeList(raw.expensePaymentModes, 'expensePaymentModes');
  if (expenseModesErr) return { valid: false, error: expenseModesErr };
  const transferModesErr = validateModeList(raw.transferPaymentModes, 'transferPaymentModes');
  if (transferModesErr) return { valid: false, error: transferModesErr };

  const accountIds = new Set<string>();
  for (let i = 0; i < raw.accounts.length; i++) {
    const acc = raw.accounts[i];
    if (!validateAccount(acc) || accountIds.has(acc.id)) {
      return { valid: false, error: `Invalid bank account at index ${i}.` };
    }
    accountIds.add(acc.id);
  }

  for (let i = 0; i < raw.categories.length; i++) {
    if (!validateCategory(raw.categories[i])) {
      return { valid: false, error: `Invalid category at index ${i}.` };
    }
  }

  for (let i = 0; i < raw.transactions.length; i++) {
    if (!validateTransaction(raw.transactions[i], accountIds)) {
      return { valid: false, error: `Invalid transaction at index ${i}.` };
    }
  }

  if (!uniqueIds(raw.categories) || !uniqueIds(raw.transactions)) {
    return { valid: false, error: 'Duplicate category or transaction in backup file.' };
  }
  if (raw.schemaVersion === 1) {
    if ('deposits' in raw || 'payments' in raw || raw.accounts.some(a => 'fd' in a) ||
        raw.transactions.some(t => 'fd' in t)) {
      return { valid: false, error: 'Legacy backups cannot contain FD records.' };
    }
  } else {
    const invalid = { valid: false, error: 'Invalid fixed deposit records or links in backup file.' } as const;
    if (typeof raw.exportedAt !== 'string' || !validTimestamp(raw.exportedAt) || typeof raw._note !== 'string') return invalid;
    if (!Array.isArray(raw.deposits) || !Array.isArray(raw.payments)) return invalid;
    try {
      if (!validFdState({ accounts: raw.accounts, transactions: raw.transactions,
        deposits: raw.deposits, payments: raw.payments }, accountIds)) return invalid;
    } catch {
      // Invalid schedule arithmetic or malformed nested records must fail before replacement.
      return invalid;
    }
  }

  const payload: BackupPayload = {
    _note: typeof raw._note === 'string' ? raw._note : '',
    schemaVersion: raw.schemaVersion,
    ...(raw.schemaVersion === 2 ? {
      deposits: raw.deposits as FdDeposit[], payments: raw.payments as FdPayment[],
    } : {}),
    exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : '',
    accounts: raw.accounts as BankAccount[],
    categories: raw.categories as Category[],
    transactions: raw.transactions as Transaction[],
    ...(raw.expensePaymentModes !== undefined
      ? { expensePaymentModes: raw.expensePaymentModes as string[] }
      : {}),
    ...(raw.transferPaymentModes !== undefined
      ? { transferPaymentModes: raw.transferPaymentModes as string[] }
      : {}),
  };

  return { valid: true, payload };
}

/**
 * Converts a bank account name into a safe lowercase slug for CSV filenames.
 */
export function slugifyAccountName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'account';
}

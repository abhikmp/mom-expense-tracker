import { anniversary } from '../domain/fdInterest';
import type { FdState } from '../domain/fdTypes';
import { computeAccountBalancePaise, effects } from '../domain/calculations';
import { getTodayLocalISO } from '../domain/dates';
import { formatDecimalRupeesPlain } from '../domain/money';
import type { BankAccount, Category, Transaction } from '../domain/types';
import { slugifyAccountName } from '../domain/validation';
import { triggerBlobDownload } from './backup';

const UTF8_BOM = '\uFEFF';
const CSV_MIME = 'text/csv;charset=utf-8';
const TX_HEADER = [
  'Date',
  'Type',
  'Direction',
  'Account',
  'Category',
  'Mode',
  'Amount',
  'Signed Amount',
  'Note',
];
const BAL_HEADER = [
  'Account',
  'Status',
  'Starting Balance',
  'Current Balance',
  'As Of Date',
];

const paymentLabels = {
  scheduled: 'Scheduled credit', confirmed: 'Confirmed', included: 'Already included',
  pending: 'Pending', unpaid: 'Not paid',
};

export function buildPassbookCsv(state: FdState, accountId: string): string {
  const names = new Map(state.accounts.map(a => [a.id, a.deleted ? a.name + ' (Deleted)' : a.name]));
  const deposits = new Map(state.deposits.filter(d => d.accountId === accountId).map(d => [d.id, d]));
  const transactions = new Map(state.transactions.map(tx => [tx.id, tx]));
  const header = ['Date', 'Event', 'Deposit', 'Due', 'Status', 'Estimate', 'Actual', 'Destination',
    'Balance Effect', 'Source', 'Note'];
  const rows: [string, ...(string | number)[]][] = [];
  for (const payment of state.payments) {
    const deposit = deposits.get(payment.depositId);
    if (!deposit) continue;
    // The reversal has its own movement. Export the receipt as it stood
    // before reversal, including payments already covered by opening funds.
    const p = deposit.reversedOn ? payment.history.at(-1)! : payment;
    const tx = p.transactionId ? transactions.get(p.transactionId) : undefined;
    const status = p.included && p.status === 'confirmed' ? 'Confirmed (Already included)' : paymentLabels[p.status];
    rows.push([p.actualDate ?? tx?.date ?? p.due, 'Interest', payment.depositId, p.due, status, p.estimatedPaise,
      p.actualPaise === undefined ? '' : p.actualPaise, names.get(p.recipientId ?? accountId) ?? '',
      tx ? effects(tx)[0]?.deltaPaise ?? 0 : 0, names.get(accountId) ?? '', p.note ?? tx?.note ?? '']);
  }
  // The opening entry carries all allocated shares. Linked credits above carry only the remainder.
  for (const tx of state.transactions) {
    const fd = tx.fd;
    if (!fd || !(deposits.has(fd.depositId) || fd.linkedDepositId && deposits.has(fd.linkedDepositId))) continue;
    if (fd.paymentId) continue;
    const [first, second] = effects(tx);
    const event = fd.kind === 'interest' && !fd.paymentId ? 'Retained opening interest' : 'FD ' + fd.kind;
    const destination = second && fd.reversalOf ? first : second ?? first;
    const source = fd.reversalOf ? second : first;
    const paymentId = fd.paymentId ?? (fd.reversalOf && transactions.get(fd.reversalOf)?.fd?.paymentId);
    const delta = effects(tx).filter(e => e.accountId === accountId).reduce((sum, e) => sum + e.deltaPaise, 0);
    rows.push([tx.date, event, fd.depositId, '', fd.reversedOn ? 'Reversed' : '', '', tx.amountPaise,
      destination ? names.get(destination.accountId) ?? '' : '', paymentId ? first?.deltaPaise ?? 0 : delta,
      second ? names.get(source.accountId) ?? '' : '', tx.note]);
  }
  for (const d of deposits.values()) {
    const maturity = anniversary(d.start, d.terms.termMonths);
    if (maturity <= (d.closedOn ?? getTodayLocalISO())) {
      rows.push([maturity, 'Maturity', d.id, '', '', '', '', '', 0, '', '']);
    }
  }
  rows.sort((a, b) => b[0].localeCompare(a[0]));
  return UTF8_BOM + [header, ...rows].map(csvRow).join('\r\n');
}

export function downloadPassbook(state: FdState, account: BankAccount) {
  triggerBlobDownload(`passbook-${slugifyAccountName(account.name)}-${getTodayLocalISO()}.csv`,
    buildPassbookCsv(state, account.id), CSV_MIME);
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

function getTransactionsFilename(
  scope: 'all' | 'filtered' | 'bank',
  todayIso: string,
  bankName?: string
): string {
  if (scope === 'all') {
    return `transactions-${todayIso}.csv`;
  }
  if (scope === 'filtered') {
    return `transactions-filtered-${todayIso}.csv`;
  }
  return `transactions-${slugifyAccountName(bankName ?? '')}-filtered-${todayIso}.csv`;
}

/**
 * Mark formula-like text before escaping it for CSV. Quoting alone does not stop spreadsheet evaluation.
 */
export function csvCell(val: unknown): string {
  const s = String(val ?? '');
  const formulaLike = /^[\t\r\n]|^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(s);
  const text = formulaLike ? "'" + s : s;
  return formulaLike || /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Numeric columns are integer paise. Text, even when it looks like a number, goes through csvCell.
function csvRow(cells: (string | number)[]): string {
  return cells.map(cell => typeof cell === 'number' ? formatDecimalRupeesPlain(cell) : csvCell(cell)).join(',');
}

/**
 * Builds a UTF-8 BOM, CRLF-delimited CSV string of transactions, preserving archived accounts and hidden categories.
 */
export function buildTransactionsCsv(
  txList: Transaction[],
  accounts: BankAccount[],
  categories: Category[],
  bankId?: string
): string {
  const accountById = new Map(accounts.map((acc) => [acc.id, acc]));
  const categoryById = new Map(categories.map((cat) => [cat.id, cat]));

  const rows = txList.map((tx) => {
    const acc = accountById.get(bankId ?? tx.accountId);
    const cat = tx.categoryId ? categoryById.get(tx.categoryId) : undefined;
    const signedPaise = effects(tx).filter(e => !bankId || e.accountId === bankId).reduce((sum, effect) => sum + effect.deltaPaise, 0);
    const categoryName = tx.type === 'expense' ? (cat ? cat.name : 'Other') : '';

    return csvRow([
      tx.date,
      tx.fd ? 'FD ' + tx.fd.kind : tx.type,
      bankId && signedPaise !== 0 ? (signedPaise > 0 ? 'incoming' : 'outgoing') : tx.direction,
      acc ? (acc.deleted ? `${acc.name} (Deleted)` : acc.name) : 'Unknown',
      categoryName,
      tx.mode || '',
      tx.amountPaise,
      signedPaise,
      tx.note || '',
    ]);
  });

  return UTF8_BOM + [TX_HEADER.join(','), ...rows].join('\r\n');
}

/**
 * Builds a UTF-8 BOM, CRLF-delimited CSV summary of all bank accounts and their computed balances.
 */
export function buildBalancesCsv(
  accounts: BankAccount[],
  transactions: Transaction[],
  asOfDate: string
): string {
  const rows = accounts
    .filter((acc) => !acc.deleted)
    .map((acc) => csvRow([
      acc.fd ? acc.name + ' (FD)' : acc.name,
      acc.archived ? 'Archived' : 'Active',
      acc.startingBalancePaise,
      computeAccountBalancePaise(acc, transactions),
      asOfDate,
    ]));

  return UTF8_BOM + [BAL_HEADER.join(','), ...rows].join('\r\n');
}

/**
 * Exports transactions and bank balances CSV files via Android/Web Share Sheet when supported,
 * falling back to Blob URL downloads on unsupported platforms or non-abort share errors.
 */
export async function exportCsvFiles(params: {
  transactions: Transaction[];
  allTransactions: Transaction[];
  accounts: BankAccount[];
  categories: Category[];
  scope: 'all' | 'filtered' | 'bank';
  bankName?: string;
  bankId?: string;
  todayIso?: string;
}): Promise<{ method: 'share' | 'download' | 'cancelled'; files: [string, string] }> {
  const todayIso = params.todayIso ?? getTodayLocalISO();
  const txName = getTransactionsFilename(params.scope, todayIso, params.bankName);
  const balName = `bank-balances-${todayIso}.csv`;
  const files: [string, string] = [txName, balName];

  const bankId = params.scope === 'bank' ? params.bankId : undefined;
  const txCsv = buildTransactionsCsv(params.transactions, params.accounts, params.categories, bankId);
  const balCsv = buildBalancesCsv(params.accounts, params.allTransactions, todayIso);

  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'
  ) {
    const shareFiles = [
      new File([txCsv], txName, { type: CSV_MIME }),
      new File([balCsv], balName, { type: CSV_MIME }),
    ];

    if (navigator.canShare({ files: shareFiles })) {
      try {
        await navigator.share({ files: shareFiles });
        return { method: 'share', files };
      } catch (err) {
        if (isAbortError(err)) {
          return { method: 'cancelled', files };
        }
      }
    }
  }

  triggerBlobDownload(txName, txCsv, CSV_MIME);
  triggerBlobDownload(balName, balCsv, CSV_MIME);
  return { method: 'download', files };
}

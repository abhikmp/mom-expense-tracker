import type { BankAccount, Transaction } from './types';
import type { Funding } from './fdLedger';

export interface FdTerms {
  rateBps: number;
  termMonths: number;
  schedule: 'monthly' | 'quarterly' | 'half-yearly' | 'annual' | 'maturity' | 'custom';
  customMonths?: number;
  recipientId: string | null;
}

export interface FdDeposit {
  id: string;
  accountId: string;
  start: string;
  principalPaise: number;
  terms: FdTerms;
  fundingId: string;
  // Removed automatic credits referenced by settlement snapshots. Never posted as live payments.
  discardedPayments?: {
    id: string;
    due: string;
    reclosureId?: string;
    revisions: { date: string; estimatedPaise: number; recipientId: string | null }[];
  }[];
  closedOn?: string;
  settlementId?: string;
  // Reversal order is independent of backdated closures and same-day timestamps.
  reversedSettlementIds?: string[];
  successorId?: string;
  reversedOn?: string;
}

interface FdPaymentValues {
  originalEstimatePaise?: number;
  included?: boolean;
  separate?: boolean;
  note?: string;
  manual?: boolean;
  due: string;
  estimatedPaise: number;
  status: 'scheduled' | 'confirmed' | 'included' | 'pending' | 'unpaid';
  recipientId: string | null;
  actualPaise?: number;
  actualDate?: string;
  transactionId?: string;
  /**
   * Share of the deposit's single retained opening entry, also saved in review history.
   * For Task 4, the prior effect is this share plus the linked payment credit, if any.
   * Apply only the difference on correction. Pending excludes both shares from settlement.
   * Reverse only this payment's share of the opening entry and preserve other allocations.
   */
  openingAllocation?: { transactionId: string; amountPaise: number };
}

export interface FdPayment extends FdPaymentValues {
  id: string;
  depositId: string;
  history: (FdPaymentValues & { date: string; recalculated?: boolean })[];
}

export interface AccountEffect {
  accountId: string;
  deltaPaise: number;
}

export interface SettlementSnapshot {
  start: string;
  principalPaise: number;
  terms: FdTerms;
  fundingRevision: number;
  heldPaise: number;
  payments: { id: string; due: string; revision: number; retainedPaise: number }[];
}

export interface FdTransaction {
  settlement?: SettlementSnapshot;
  depositId: string;
  kind: 'funding' | 'interest' | 'withdrawal' | 'renewal' | 'reversal';
  effects: AccountEffect[];
  paymentId?: string;
  linkedDepositId?: string;
  differencePaise?: number;
  early?: boolean;
  reversalOf?: string;
  reversedOn?: string;
  history?: { date: string; previous: Transaction; fundingTerms?: FdTerms }[];
}

export interface FdState {
  accounts: BankAccount[];
  transactions: Transaction[];
  deposits: FdDeposit[];
  payments: FdPayment[];
}

export interface Settlement {
  depositId: string;
  date?: string;
  amountPaise: number;
  destinationId: string;
  note?: string;
}

// Map a payment ID to a revised due date, 'separate' to keep it, or
// 'unpaid' to retire a post-closure credit while retaining its history.
export type PaymentMatches = Record<string, string>;
export type DepositReplacement = Partial<Pick<FdDeposit, 'principalPaise' | 'start' | 'terms'>>;
export type SettlementReplacement = Partial<Pick<Settlement, 'date' | 'amountPaise' | 'destinationId' | 'note'>>;

export type FdCommand =
  | { type: 'fund'; input: Funding }
  | { type: 'catchUp' }
  | { type: 'payment'; paymentId: string; status: FdPayment['status']; included: boolean;
      actualPaise?: number; actualDate?: string; recipientId?: string | null; note?: string }
  | { type: 'link'; paymentId: string; transactionId: string; source?: 'manual' | 'included' }
  | { type: 'unlink'; paymentId: string; choice: 'separate' | 'pending' }
  | ({ type: 'settle'; renewal?: Funding } & Settlement)
  | { type: 'closeEarly'; settlements: readonly (Settlement & { matches?: PaymentMatches })[] }
  | { type: 'correct'; depositId: string; replacement: DepositReplacement; matches?: PaymentMatches }
  | { type: 'correct'; settlementId: string; replacement: SettlementReplacement; matches?: PaymentMatches }
  | { type: 'delete'; depositId: string }
  | { type: 'undo'; depositId: string; beforeDelete: FdState }
  | { type: 'reverse'; depositId: string }
  | { type: 'reverse'; settlementId: string };

export interface FdPreview {
  next: FdState;
  changes: AccountEffect[];
  warnings: string[];
  unresolved: string[];
  revision: string;
}

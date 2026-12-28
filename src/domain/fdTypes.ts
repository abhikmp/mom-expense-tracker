import type { BankAccount, Transaction } from './types';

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
  closedOn?: string;
  settlementId?: string;
  successorId?: string;
}

interface FdPaymentValues {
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
  history: (FdPaymentValues & { date: string })[];
}

export interface AccountEffect {
  accountId: string;
  deltaPaise: number;
}

export interface FdTransaction {
  depositId: string;
  kind: 'funding' | 'interest' | 'withdrawal' | 'renewal' | 'reversal';
  effects: AccountEffect[];
  paymentId?: string;
  linkedDepositId?: string;
}

export interface FdState {
  accounts: BankAccount[];
  transactions: Transaction[];
  deposits: FdDeposit[];
  payments: FdPayment[];
}

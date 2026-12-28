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

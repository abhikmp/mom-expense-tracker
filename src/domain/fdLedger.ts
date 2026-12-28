import { computeAccountBalancePaise, effects } from './calculations';
import { anniversary, schedule } from './fdInterest';
import type { AccountEffect, FdDeposit, FdState } from './fdTypes';
import type { BankAccount, Transaction } from './types';

export { effects };

export interface Funding {
  deposit: FdDeposit;
  newAccount?: BankAccount;
  sourceId?: string;
  existingFd?: boolean;
  includedInterest?: boolean;
  retainedPaise?: number;
}

export function accountHistory(transactions: Transaction[], accountId: string): Transaction[] {
  return transactions.filter(tx => effects(tx).some(effect => effect.accountId === accountId));
}

function activeSavings(accounts: BankAccount[], id: string): BankAccount {
  const account = accounts.find(candidate => candidate.id === id);
  if (!account || account.fd || account.archived || account.deleted) {
    throw new Error('An active Savings account is required');
  }
  return account;
}

export function fund(state: FdState, input: Funding, today: string): FdState {
  const { newAccount, sourceId, existingFd, retainedPaise = 0 } = input;
  const { accountId, start, principalPaise, fundingId, id } = input.deposit;
  if (start > anniversary(today, 0)) throw new Error('Funding date is in the future');
  if (input.deposit.closedOn || input.deposit.settlementId || input.deposit.successorId ||
      state.deposits.some(item => item.id === id)) {
    throw new Error('Expected a new outstanding deposit');
  }

  const accounts = newAccount ? [...state.accounts, newAccount] : state.accounts;
  const fd = newAccount ?? accounts.find(account => account.id === accountId);
  if (!fd?.fd || fd.id !== accountId || fd.archived || fd.deleted) {
    throw new Error('An active FD scheme is required');
  }
  if (newAccount) {
    const name = newAccount.name.trim().toLowerCase();
    if (!name || newAccount.startingBalancePaise !== 0 || state.accounts.some(account =>
      account.id === accountId || (!account.deleted && account.name.trim().toLowerCase() === name)
    )) {
      throw new Error('A new FD requires a unique name and zero opening balance');
    }
  }

  const deposit = { ...input.deposit, terms: { ...fd.fd } };
  schedule(deposit);
  if (deposit.terms.recipientId !== null) activeSavings(accounts, deposit.terms.recipientId);
  if (!Number.isSafeInteger(retainedPaise) || retainedPaise < 0 || (retainedPaise && !existingFd)) {
    throw new Error('Invalid retained opening interest');
  }

  const movements: AccountEffect[] = [];
  if (sourceId !== undefined) {
    const source = activeSavings(accounts, sourceId);
    if (computeAccountBalancePaise(source, state.transactions) < principalPaise) {
      throw new Error('Insufficient Savings balance');
    }
    movements.push({ accountId: sourceId, deltaPaise: -principalPaise });
  }
  movements.push({ accountId, deltaPaise: principalPaise });

  const timestamp = today + 'T00:00:00';
  const funding: Transaction = {
    id: fundingId,
    type: sourceId === undefined ? 'deposit' : 'transfer',
    direction: sourceId === undefined ? 'incoming' : 'outgoing',
    accountId: sourceId ?? accountId,
    amountPaise: principalPaise,
    date: start,
    createdAt: timestamp,
    updatedAt: timestamp,
    categoryId: null,
    mode: 'FD',
    note: '',
    fd: { depositId: id, kind: 'funding', effects: movements },
  };
  const additions = [funding];
  if (retainedPaise > 0) {
    additions.push({
      ...funding,
      id: fundingId + '-retained',
      type: 'deposit',
      direction: 'incoming',
      accountId,
      amountPaise: retainedPaise,
      note: 'Retained opening interest',
      fd: { depositId: id, kind: 'interest', effects: [{ accountId, deltaPaise: retainedPaise }] },
    });
  }
  if (state.transactions.some(tx => additions.some(entry => entry.id === tx.id))) {
    throw new Error('Duplicate funding transaction');
  }
  return {
    ...state,
    accounts,
    deposits: [...state.deposits, deposit],
    transactions: [...state.transactions, ...additions],
  };
}

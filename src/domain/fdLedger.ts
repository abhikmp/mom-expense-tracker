import { computeAccountBalancePaise, effects } from './calculations';
import { anniversary, schedule } from './fdInterest';
import type { AccountEffect, FdDeposit, FdPayment, FdState } from './fdTypes';
import type { BankAccount, Transaction } from './types';

export { effects };

export interface Funding {
  deposit: FdDeposit;
  newAccount?: BankAccount;
  sourceId?: string;
  replacementRecipientId?: string | null;
  existingFd?: boolean;
  includedInterest?: boolean;
  retainedPaise?: number;
}

export function accountHistory(transactions: Transaction[], accountId: string): Transaction[] {
  return transactions.filter(tx => tx.accountId === accountId ||
    effects(tx).some(effect => effect.accountId === accountId));
}

export function checkAccountName(accounts: BankAccount[], candidate: BankAccount) {
  const name = candidate.name.trim().toLowerCase();
  const conflict = accounts.some(account => account.id !== candidate.id && !account.deleted &&
    (candidate.fd || account.fd) && account.name.trim().toLowerCase() === name);
  if (conflict || (candidate.fd && !name)) throw new Error('Fixed deposit names must be unique.');
}

export function hasUnpostedPayouts(deposit: FdDeposit, payments: FdPayment[]) {
  const recorded = new Set(payments.filter(p => p.depositId === deposit.id && !p.separate).map(p => p.due));
  return schedule(deposit).some(p => !recorded.has(p.due));
}

export function activeSavings(accounts: BankAccount[], id: string): BankAccount {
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
  if (input.deposit.closedOn || input.deposit.settlementId || input.deposit.successorId || input.deposit.reversedOn ||
      state.deposits.some(item => item.id === id)) {
    throw new Error('Expected a new outstanding deposit');
  }

  let accounts = newAccount ? [...state.accounts, newAccount] : state.accounts;
  const fd = newAccount ?? accounts.find(account => account.id === accountId);
  if (!fd?.fd || fd.id !== accountId || fd.archived || fd.deleted) {
    throw new Error('An active FD scheme is required');
  }
  if (newAccount) {
    checkAccountName(state.accounts, newAccount);
    if (newAccount.startingBalancePaise !== 0 || state.accounts.some(account => account.id === accountId)) {
      throw new Error('A new FD requires a unique name and zero opening balance');
    }
  }

  let terms = fd.fd;
  if (input.replacementRecipientId !== undefined) {
    const previous = accounts.find(account => account.id === terms.recipientId);
    if (newAccount || !previous || previous.fd || (!previous.archived && !previous.deleted)) {
      throw new Error('Only an unavailable interest destination can be replaced');
    }
    // Existing deposits keep their own terms and payment history.
    terms = { ...terms, recipientId: input.replacementRecipientId };
    accounts = accounts.map(account => account.id === accountId ? { ...account, fd: terms } : account);
  }
  const deposit = { ...input.deposit, terms: { ...terms } };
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
  const retained: Transaction | undefined = retainedPaise > 0 ? {
    ...funding,
    id: fundingId + '-retained',
    type: 'deposit',
    direction: 'incoming',
    accountId,
    amountPaise: retainedPaise,
    note: 'Retained opening interest',
    fd: { depositId: id, kind: 'interest', effects: [{ accountId, deltaPaise: retainedPaise }] },
  } : undefined;
  if (retained) additions.push(retained);
  if (state.transactions.some(tx => additions.some(entry => entry.id === tx.id))) {
    throw new Error('Duplicate funding transaction');
  }
  const funded = {
    ...state,
    accounts,
    deposits: [...state.deposits, deposit],
    transactions: [...state.transactions, ...additions],
  };
  if (!existingFd) return funded;
  const retainedCoverage = deposit.terms.recipientId === null ? retained : undefined;
  return postPayments(funded, today, [deposit], input.includedInterest, retainedCoverage);
}

export function maturities(state: FdState, today: string): FdDeposit[] {
  const date = anniversary(today, 0);
  return state.deposits.filter(deposit =>
    !deposit.closedOn && anniversary(deposit.start, deposit.terms.termMonths) <= date
  );
}

export function postDue(state: FdState, today: string): FdState {
  return postPayments(state, today, state.deposits);
}

function postPayments(
  state: FdState,
  today: string,
  deposits: FdDeposit[],
  included = false,
  retainedCoverage?: Transaction,
): FdState {
  const date = anniversary(today, 0);
  const recorded = new Set(state.payments.map(payment => payment.id));
  // A reviewed payment can move to another due date without changing its ID.
  const occupied = new Set(state.payments.filter(p => !p.separate).map(p => [p.depositId, p.due].join(':')));
  const payments: FdPayment[] = [];
  const transactions: Transaction[] = [];

  for (const deposit of deposits) {
    if (deposit.closedOn) continue;
    for (const discarded of deposit.discardedPayments ?? []) recorded.add(discarded.id);
    let remaining = retainedCoverage?.amountPaise ?? 0;
    const { recipientId } = deposit.terms;
    const accountId = recipientId ?? deposit.accountId;
    for (const credit of schedule(deposit)) {
      if (credit.due > date) break;
      if (occupied.has([deposit.id, credit.due].join(':'))) continue;
      if (recipientId !== null) activeSavings(state.accounts, recipientId);
      const base = `fd-payment-${deposit.id}-${credit.due}`;
      let id = base;
      for (let n = 1; recorded.has(id); n++) id = base + '-' + n;
      recorded.add(id);

      const covered = Math.min(remaining, credit.estimatedPaise);
      remaining -= covered;
      const amountPaise = credit.estimatedPaise - covered;
      const alreadyIncluded = included || (covered > 0 && amountPaise === 0);
      const payment: FdPayment = {
        ...credit,
        id,
        depositId: deposit.id,
        recipientId,
        status: alreadyIncluded ? 'included' : 'scheduled',
        history: [],
      };
      if (retainedCoverage && covered > 0) {
        payment.openingAllocation = { transactionId: retainedCoverage.id, amountPaise: covered };
      }
      payments.push(payment);
      if (alreadyIncluded) continue;

      payment.transactionId = `interest-${id}`;
      if (state.transactions.some(tx => tx.id === payment.transactionId)) {
        throw new Error('Duplicate interest transaction');
      }
      transactions.push({
        id: payment.transactionId,
        type: 'deposit',
        direction: 'incoming',
        accountId,
        amountPaise,
        date: credit.due,
        createdAt: today + 'T00:00:00',
        updatedAt: today + 'T00:00:00',
        categoryId: null,
        mode: 'FD',
        note: '',
        fd: {
          depositId: deposit.id,
          kind: 'interest',
          paymentId: id,
          effects: [{ accountId, deltaPaise: amountPaise }],
        },
      });
    }
  }

  if (!payments.length) return state;
  payments.sort((a, b) => a.due.localeCompare(b.due));
  transactions.sort((a, b) => a.date.localeCompare(b.date));
  return {
    ...state,
    payments: [...state.payments, ...payments],
    transactions: [...state.transactions, ...transactions],
  };
}

import { computeAccountBalancePaise } from './calculations';
import { anniversary, schedule } from './fdInterest';
import { activeSavings, effects, fund, hasUnpostedPayouts, maturities, postDue } from './fdLedger';
import type {
  AccountEffect, DepositReplacement, FdCommand, FdDeposit, FdPayment, FdPreview, FdState,
  PaymentMatches, Settlement, SettlementSnapshot,
} from './fdTypes';
import type { Transaction } from './types';

type Command<T extends FdCommand['type']> = Extract<FdCommand, { type: T }>;
type Draft = Pick<FdPreview, 'warnings' | 'unresolved'> & { state: FdState; today: string };

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function record<T extends { id: string }>(rows: T[], id: string): T {
  const matches = rows.filter(row => row.id === id);
  check(id && matches.length === 1, 'Missing or ambiguous FD record');
  return matches[0];
}

function amount(value: number) {
  check(Number.isSafeInteger(value) && value > 0, 'Invalid amount in paise');
  return value;
}

function dateInRange(date: string, start: string, today: string) {
  check(anniversary(date, 0) >= start && date <= today, 'Date outside allowed range');
  return date;
}

function addTransaction(state: FdState, tx: Transaction) {
  check(!state.transactions.some(t => t.id === tx.id), 'Duplicate transaction');
  state.transactions.push(tx);
}

function remember(payment: FdPayment, date: string, recalculated = false) {
  const { id, depositId, history, ...previous } = payment;
  history.push({ ...previous, date, recalculated });
  payment.originalEstimatePaise ??= payment.estimatedPaise;
}

function rememberMovement(tx: Transaction, date: string, fundingTerms?: FdDeposit['terms']) {
  const fd = tx.fd!;
  const previous = { ...tx, fd: { ...fd, history: undefined } };
  (fd.history ??= []).push({ date, previous, fundingTerms });
  tx.updatedAt = date + 'T00:00:00';
}

function removeCredit(state: FdState, p: FdPayment) {
  if (!p.transactionId) return;
  const tx = record(state.transactions, p.transactionId);
  check(tx.fd?.paymentId === p.id && tx.fd.depositId === p.depositId && tx.fd.kind === 'interest',
    'Stale payment link');
  if (p.manual) delete tx.fd;
  else state.transactions.splice(state.transactions.indexOf(tx), 1);
  delete p.transactionId;
  delete p.manual;
}

// Only release the part belonging to this payment. Other allocations and any
// unallocated opening balance must survive even when the separate credit goes.
function trimOpening(draft: Draft, p: FdPayment, limit: number) {
  const share = p.openingAllocation;
  if (!share || share.amountPaise <= limit) return;
  const { state, today } = draft;
  const tx = record(state.transactions, share.transactionId);
  check(tx.fd?.depositId === p.depositId && tx.fd.kind === 'interest' && !tx.fd.paymentId &&
    tx.amountPaise >= share.amountPaise, 'Invalid opening allocation');
  const remaining = tx.amountPaise - share.amountPaise + limit;
  if (remaining) {
    tx.amountPaise = remaining;
    tx.fd.effects = [{ accountId: tx.accountId, deltaPaise: remaining }];
    tx.updatedAt = today + 'T00:00:00';
  } else state.transactions.splice(state.transactions.indexOf(tx), 1);
  if (limit) p.openingAllocation = { ...share, amountPaise: limit };
  else delete p.openingAllocation;
}

function writeCredit(draft: Draft, d: FdDeposit, p: FdPayment) {
  const { state, today } = draft;
  removeCredit(state, p);
  if (p.status === 'pending' || p.status === 'unpaid') {
    trimOpening(draft, p, 0);
    return;
  }
  if (p.included || p.status === 'included') return;
  const value = p.actualPaise ?? p.estimatedPaise;
  trimOpening(draft, p, p.recipientId === null ? value : 0);
  const amountPaise = value - (p.openingAllocation?.amountPaise ?? 0);
  if (!amountPaise) return;
  const accountId = p.recipientId ?? d.accountId;
  const timestamp = today + 'T00:00:00';
  p.transactionId = 'interest-' + p.id;
  addTransaction(state, {
    id: p.transactionId, type: 'deposit', direction: 'incoming', accountId, amountPaise,
    date: p.actualDate ?? p.due, categoryId: null, mode: 'FD', note: p.note ?? '',
    createdAt: timestamp, updatedAt: timestamp,
    fd: { kind: 'interest', depositId: d.id, paymentId: p.id, effects: [{ accountId, deltaPaise: amountPaise }] },
  });
}

function editPayment(draft: Draft, cmd: Command<'payment' | 'link' | 'unlink'>) {
  const { state, today, unresolved } = draft;
  const p = record(state.payments, cmd.paymentId);
  const d = record(state.deposits, p.depositId);
  check(!d.reversedOn, 'Reversed deposit');
  if (d.closedOn) draft.warnings.push('Review settlement');
  if (cmd.type === 'link') {
    check(!p.manual && p.status !== 'unpaid', 'Invalid manual link');
    const tx = record(state.transactions, cmd.transactionId);
    check(!tx.fd && tx.type === 'deposit' && tx.direction === 'incoming' &&
      tx.amountPaise === (p.actualPaise ?? p.estimatedPaise) && tx.date === (p.actualDate ?? p.due) &&
      tx.accountId === (p.recipientId ?? d.accountId), 'Manual deposit does not match');
    const included = p.status === 'included' || p.included || p.openingAllocation;
    if (!cmd.source) return unresolved.push(p.id);
    check(cmd.source === 'manual' || (cmd.source === 'included' && included), 'Choose balance source');
    if (p.recipientId !== null) activeSavings(state.accounts, p.recipientId);
    else if (d.closedOn && !p.transactionId && !p.openingAllocation) return unresolved.push(p.id);
    remember(p, today);
    removeCredit(state, p);
    if (cmd.source === 'manual') trimOpening(draft, p, 0);
    p.manual = true;
    p.included = cmd.source === 'included';
    p.transactionId = tx.id;
    p.status = 'confirmed';
    p.actualDate = tx.date;
    p.actualPaise = tx.amountPaise;
    tx.fd = { kind: 'interest', depositId: d.id, paymentId: p.id, effects: p.included ? [] : effects(tx) };
    return;
  }

  if (cmd.type === 'unlink') {
    check(p.manual, 'No manual transaction linked');
    if (cmd.choice !== 'pending' && cmd.choice !== 'separate') return unresolved.push(p.id);
    remember(p, today);
    p.included = false;
    if (cmd.choice === 'pending') {
      p.status = 'pending';
      delete p.actualDate;
      delete p.actualPaise;
    } else if (p.recipientId !== null) activeSavings(state.accounts, p.recipientId);
  } else {
    if (p.manual || typeof cmd.included !== 'boolean') return unresolved.push(p.id);
    const received = cmd.status === 'confirmed' || cmd.status === 'included';
    check(received || ['scheduled', 'pending', 'unpaid'].includes(cmd.status), 'Invalid payment status');
    check(cmd.status !== 'included' || cmd.included, 'Conflicting inclusion');
    check(received || !cmd.included, 'Invalid inclusion');
    const recipient = cmd.recipientId === undefined ? p.recipientId : cmd.recipientId;
    const date = cmd.actualDate ?? p.actualDate ?? p.due;
    const crediting = received || cmd.status === 'scheduled';
    if (recipient !== null && (crediting || recipient !== p.recipientId)) activeSavings(state.accounts, recipient);
    if (crediting && recipient === null && d.closedOn) {
      const retained = p.recipientId === null && (p.transactionId || p.openingAllocation);
      const historical = cmd.included && (p.status === 'included' || p.included);
      if ((!retained && !historical) || date > d.closedOn) return unresolved.push(p.id);
    }
    remember(p, today);
    p.status = cmd.status;
    p.recipientId = recipient;
    p.included = cmd.included;
    if (cmd.note !== undefined) p.note = cmd.note;
    if (received) {
      p.actualDate = dateInRange(date, d.start, today);
      p.actualPaise = amount(cmd.actualPaise ?? p.actualPaise ?? p.estimatedPaise);
    } else {
      delete p.actualDate;
      delete p.actualPaise;
    }
  }
  writeCredit(draft, d, p);
}

function held(draft: Draft, d: FdDeposit, date: string) {
  const { state, unresolved } = draft;
  // A retained opening share may predate the actual receipt it covers.
  for (const p of state.payments) {
    if (p.depositId === d.id && p.openingAllocation && (p.actualDate ?? p.due) > date) {
      unresolved.push(p.id);
    }
  }
  let total = d.principalPaise;
  for (const tx of state.transactions) {
    if (tx.fd?.depositId !== d.id || tx.fd.kind !== 'interest') continue;
    for (const effect of effects(tx)) {
      if (effect.accountId !== d.accountId) continue;
      if (tx.date > date) {
        const id = tx.fd.paymentId ?? tx.id;
        if (!unresolved.includes(id)) unresolved.push(id);
      } else total += effect.deltaPaise;
    }
  }
  return amount(total);
}

// History is append-only. Its length identifies the exact version even
// when multiple reviews share a calendar date.
function settlementSnapshot(state: FdState, d: FdDeposit, heldPaise: number): SettlementSnapshot {
  const funding = record(state.transactions, d.fundingId);
  const payments = state.payments.filter(p => p.depositId === d.id).map(p => {
    const retained = p.recipientId === null && !p.included &&
      (p.status === 'scheduled' || p.status === 'confirmed');
    return {
      id: p.id, due: p.due, revision: p.history.length,
      retainedPaise: retained ? p.actualPaise ?? p.estimatedPaise : p.openingAllocation?.amountPaise ?? 0,
    };
  });
  return {
    start: d.start, principalPaise: d.principalPaise, terms: { ...d.terms },
    fundingRevision: funding.fd!.history?.length ?? 0, heldPaise, payments,
  };
}

function settlementDate(d: FdDeposit, date: string, today: string, early: boolean) {
  dateInRange(date, d.start, today);
  check(early === (date < anniversary(d.start, d.terms.termMonths)), 'Invalid settlement date');
  return date;
}

function settle(draft: Draft, input: Settlement & { matches?: PaymentMatches }, early: boolean,
  renewal?: Command<'settle'>['renewal']) {
  const { state, today } = draft;
  const d = record(state.deposits, input.depositId);
  check(!d.closedOn && !d.settlementId, 'Already settled');
  const date = settlementDate(d, input.date ?? today, today, early);
  if (!early) check(maturities(state, today).includes(d), 'Not mature');
  const base = 'settlement-' + d.id;
  let id = base;
  if (!renewal) {
    for (let n = 1; state.transactions.some(tx => tx.id === id); n++) id = base + '-' + n;
  }
  if (early) {
    recalculate(draft, d, input.matches, date, id);
    if (draft.unresolved.length) return;
  } else postForDeposit(state, d, date);
  const balance = held(draft, d, date);
  if (draft.unresolved.length) return;
  const value = amount(input.amountPaise);
  check(early || value === balance, 'Settlement balance has changed');
  const destination = input.destinationId;
  const timestamp = today + 'T00:00:00';
  if (renewal) {
    check(!early && !renewal.sourceId && !renewal.existingFd && !renewal.retainedPaise &&
      !renewal.includedInterest && renewal.deposit.accountId === destination, 'Invalid renewal');
    const deposit = { ...renewal.deposit, start: date, principalPaise: value };
    const funded = fund(state, { ...renewal, deposit }, today);
    state.accounts = funded.accounts;
    state.deposits = funded.deposits;
    d.successorId = deposit.id;
    id = deposit.fundingId;
  } else {
    activeSavings(state.accounts, destination);
  }
  d.closedOn = date;
  d.settlementId = id;
  addTransaction(state, {
    id, type: 'transfer', direction: 'outgoing', accountId: d.accountId, amountPaise: value,
    date, categoryId: null, mode: 'FD', note: input.note ?? '', createdAt: timestamp, updatedAt: timestamp,
    fd: { depositId: d.id, kind: renewal ? 'renewal' : 'withdrawal', linkedDepositId: d.successorId,
      settlement: settlementSnapshot(state, d, balance), early, differencePaise: value - balance, effects: [
        { accountId: d.accountId, deltaPaise: -balance },
        { accountId: destination, deltaPaise: value },
      ] },
  });
  if (d.successorId) postForDeposit(state, record(state.deposits, d.successorId), today);
}

function postForDeposit(state: FdState, d: FdDeposit, cutoff: string) {
  const posted = postDue({ ...state, deposits: [{ ...d, closedOn: undefined }] }, cutoff);
  state.transactions = posted.transactions;
  state.payments = posted.payments;
}

function untouched(p: FdPayment) {
  return p.status === 'scheduled' && p.history.every(h => h.recalculated) && !p.manual;
}

function discardScheduled(state: FdState, d: FdDeposit, p: FdPayment, today: string, reclosureId?: string) {
  check(!p.openingAllocation, 'Review allocated payment first');
  // Each revision ends at recalculation or removal. Keep only the evidence
  // needed to resolve earlier snapshots, outside the live passbook.
  const referenced = state.transactions.some(({ fd }) => fd?.depositId === d.id &&
    (fd.settlement?.payments.some(row => row.id === p.id) ||
      fd.history?.some(h => h.previous.fd?.settlement?.payments.some(row => row.id === p.id))));
  if (referenced) {
    const revisions = [...p.history, { ...p, date: today }]
      .map(({ date, estimatedPaise, recipientId }) => ({ date, estimatedPaise, recipientId }));
    (d.discardedPayments ??= []).push({ id: p.id, due: p.due, revisions, ...(reclosureId && { reclosureId }) });
  }
  removeCredit(state, p);
  state.payments.splice(state.payments.indexOf(p), 1);
}

function recalculate(draft: Draft, d: FdDeposit, matches: PaymentMatches = {},
  cutoff = d.closedOn ?? draft.today, reclosureId?: string) {
  const { state, today, unresolved } = draft;
  dateInRange(d.start, '0000-01-01', cutoff);
  const credits = new Map(schedule(d).filter(c => c.due <= cutoff).map(c => [c.due, c]));
  const payments = state.payments.filter(p => p.depositId === d.id);
  const reviewed = payments.filter(p => !untouched(p) ||
    (p.openingAllocation && (!credits.has(p.due) || Object.hasOwn(matches, p.id))));
  for (const id of Object.keys(matches)) record(reviewed, id);
  // Reserve reviewed dates first. A moved payment can displace an automatic one.
  for (const p of reviewed) {
    const match = Object.hasOwn(matches, p.id) ? matches[p.id] : undefined;
    if (match === 'unpaid' && (p.due > cutoff || (p.actualDate && p.actualDate > cutoff))) {
      // Manual receipts need an explicit unlink decision before removing a credit.
      const separate = p.separate || p.due > cutoff;
      if (p.manual || (!separate && !credits.delete(p.due))) {
        unresolved.push(p.id);
        continue;
      }
      editPayment(draft, { type: 'payment', paymentId: p.id, status: 'unpaid', included: false });
      p.separate = separate;
      continue;
    }
    if (p.separate && match === undefined) continue;
    const due = match ?? p.due;
    if (due !== 'separate' && !credits.delete(due)) {
      unresolved.push(p.id);
      continue;
    }
    if (match !== undefined) {
      remember(p, today);
      p.separate = due === 'separate';
      if (!p.separate) p.due = due;
    }
  }
  if (unresolved.length) return;
  for (const p of payments.filter(p => !reviewed.includes(p))) {
    const credit = credits.get(p.due);
    if (!credit && p.openingAllocation) unresolved.push(p.id);
    else if (!credit) discardScheduled(state, d, p, today, reclosureId);
    else if (credit.estimatedPaise !== p.estimatedPaise || p.recipientId !== d.terms.recipientId ||
      (p.transactionId && record(state.transactions, p.transactionId).accountId !== (p.recipientId ?? d.accountId))) {
      remember(p, today, true);
      p.estimatedPaise = credit.estimatedPaise;
      p.recipientId = d.terms.recipientId;
      writeCredit(draft, d, p);
    }
  }
  // Rebuild through the historical close without reopening the deposit.
  if (!unresolved.length) postForDeposit(state, d, cutoff);
  if (d.settlementId) draft.warnings.push('Review settlement');
}

function correctDeposit(draft: Draft, d: FdDeposit, change: DepositReplacement, matches?: PaymentMatches) {
  const { state, today } = draft;
  const tx = record(state.transactions, d.fundingId);
  check(!d.reversedOn && tx.fd?.kind === 'funding' && tx.fd.depositId === d.id,
    'Correct the linked renewal instead');
  rememberMovement(tx, today, { ...d.terms });
  if (change.terms) {
    if (change.terms.recipientId !== null) activeSavings(state.accounts, change.terms.recipientId);
    d.terms = { ...change.terms };
  }
  d.start = change.start ?? d.start;
  d.principalPaise = change.principalPaise ?? d.principalPaise;
  tx.amountPaise = d.principalPaise;
  tx.date = d.start;
  tx.fd.effects = tx.fd.effects.map(e => ({
    accountId: e.accountId, deltaPaise: e.accountId === d.accountId ? d.principalPaise : -d.principalPaise,
  }));
  recalculate(draft, d, matches);
}

function settlementRecords(state: FdState, id: string) {
  const tx = record(state.transactions, id);
  check(tx.fd && (tx.fd.kind === 'withdrawal' || tx.fd.kind === 'renewal') && !tx.fd.reversedOn,
    'Invalid settlement');
  const d = record(state.deposits, tx.fd.depositId);
  check(d.settlementId === id && d.closedOn === tx.date && d.successorId === tx.fd.linkedDepositId,
    'Stale settlement');
  const successor = d.successorId ? record(state.deposits, d.successorId) : undefined;
  check(successor ? successor.fundingId === id && tx.fd.kind === 'renewal' : tx.fd.kind === 'withdrawal',
    'Broken renewal link');
  return { d, tx, successor, fd: tx.fd };
}

function correctSettlement(draft: Draft, cmd: Extract<Command<'correct'>, { settlementId: string }>) {
  const { state, today } = draft;
  const { d, tx, successor, fd } = settlementRecords(state, cmd.settlementId);
  const change = cmd.replacement;
  const destination = change.destinationId ?? fd.effects[1].accountId;
  const date = settlementDate(d, change.date ?? tx.date, today, !!fd.early);
  const value = amount(change.amountPaise ?? tx.amountPaise);
  rememberMovement(tx, today, successor && { ...successor.terms });
  if (!successor && !(d.closedOn !== date && fd.early)) {
    check(!Object.keys(cmd.matches ?? {}).length, 'Unexpected payment matches');
  }
  if (d.closedOn !== date) {
    d.closedOn = date;
    // Renewal matches belong to the successor, which has its own schedule.
    recalculate(draft, d, fd.early ? cmd.matches : undefined);
    if (draft.unresolved.length) return;
  }
  if (successor) {
    check(!successor.reversedOn, 'Reversed successor');
    if (destination !== successor.accountId) {
      check(!successor.closedOn, 'Review downstream settlement first');
      const retained = state.payments.filter(p => p.depositId === successor.id && !untouched(p) &&
        p.recipientId === null && p.transactionId);
      for (const p of retained) {
        if (!Object.hasOwn(cmd.matches ?? {}, p.id) || typeof cmd.matches?.[p.id] !== 'string') {
          draft.unresolved.push(p.id);
          continue;
        }
        // Keep the linked movement and its actual amount. Recalculation below
        // validates the date or separate decision before exposing the preview.
        const credit = record(state.transactions, p.transactionId!);
        check(credit.fd?.kind === 'interest' && credit.fd.paymentId === p.id &&
          credit.fd.depositId === successor.id && credit.accountId === successor.accountId, 'Stale payment link');
        rememberMovement(credit, today);
        credit.accountId = destination;
        credit.fd.effects = credit.fd.effects.map(effect => ({ ...effect, accountId: destination }));
      }
      if (draft.unresolved.length) return;
      const account = record(state.accounts, destination);
      check(account.fd && !account.archived && !account.deleted, 'Active FD required');
      if (account.fd.recipientId !== null) activeSavings(state.accounts, account.fd.recipientId);
      successor.accountId = destination;
      successor.terms = { ...account.fd };
    }
    successor.start = date;
    successor.principalPaise = value;
    recalculate(draft, successor, cmd.matches);
  } else activeSavings(state.accounts, destination);
  const balance = held(draft, d, date);
  if (draft.unresolved.length) return;
  d.closedOn = tx.date = date;
  tx.amountPaise = value;
  tx.note = change.note ?? tx.note;
  fd.settlement = settlementSnapshot(state, d, balance);
  fd.differencePaise = value - balance;
  fd.effects = [
    { accountId: d.accountId, deltaPaise: -balance },
    { accountId: destination, deltaPaise: value },
  ];
  draft.warnings.push('Review settlement');
}

function reverseMovement(draft: Draft, tx: Transaction) {
  const { state, today } = draft;
  const fd = tx.fd!;
  check(!fd.reversedOn && fd.kind !== 'reversal', 'Already reversed');
  fd.reversedOn = today;
  const timestamp = today + 'T00:00:00';
  addTransaction(state, {
    ...tx, id: 'reverse-' + tx.id, date: today, createdAt: timestamp, updatedAt: timestamp,
    direction: tx.direction === 'incoming' ? 'outgoing' : 'incoming',
    fd: { kind: 'reversal', depositId: fd.depositId, reversalOf: tx.id, linkedDepositId: fd.linkedDepositId,
      effects: effects(tx).map(e => ({ accountId: e.accountId, deltaPaise: -e.deltaPaise })) },
  });
}

function reverseDeposit(draft: Draft, d: FdDeposit) {
  const { state, today } = draft;
  check(!d.closedOn && !d.settlementId, 'Reverse settlement first');
  for (const p of state.payments.filter(p => p.depositId === d.id)) {
    remember(p, today);
    // Detach ordinary manual receipts. Included receipts must keep their
    // empty effects through reversal or they become fresh Savings credits.
    if (p.manual && !p.included) removeCredit(state, p);
    delete p.manual;
    p.status = 'unpaid';
    p.included = false;
    delete p.actualDate;
    delete p.actualPaise;
    delete p.openingAllocation;
    delete p.transactionId;
  }
  for (const tx of state.transactions.filter(t => t.fd?.depositId === d.id && !t.fd.reversedOn &&
    (t.fd.kind === 'interest' || t.fd.kind === 'funding'))) reverseMovement(draft, tx);
  d.closedOn = d.reversedOn = today;
}

function reverse(draft: Draft, cmd: Command<'reverse'>) {
  const { state } = draft;
  if ('depositId' in cmd) {
    const d = record(state.deposits, cmd.depositId);
    const funding = record(state.transactions, d.fundingId);
    check(funding.fd?.kind === 'funding' && funding.fd.depositId === d.id, 'Reverse linked settlement');
    reverseDeposit(draft, d);
  } else {
    const { d, tx, successor } = settlementRecords(state, cmd.settlementId);
    const scheme = record(state.accounts, d.accountId);
    check(scheme.fd && !scheme.archived && !scheme.deleted, 'An active FD scheme is required');
    if (d.terms.recipientId !== null && hasUnpostedPayouts(d, state.payments)) {
      activeSavings(state.accounts, d.terms.recipientId);
    }
    if (successor) reverseDeposit(draft, successor);
    reverseMovement(draft, tx);
    delete d.closedOn;
    (d.reversedSettlementIds ??= []).push(tx.id);
    delete d.settlementId;
    delete d.successorId;
    postForDeposit(state, d, draft.today);
  }
  draft.warnings.push('Review reversal');
}

function deleteFunding(state: FdState, id: string) {
  const d = record(state.deposits, id);
  const tx = record(state.transactions, d.fundingId);
  check(!d.closedOn && !d.settlementId && tx.fd?.kind === 'funding' && tx.fd.depositId === id &&
    !state.payments.some(p => p.depositId === id) &&
    !state.transactions.some(t => t !== tx && (t.fd?.depositId === id || t.fd?.linkedDepositId === id)),
    'Reverse the complete operation instead');
  state.deposits.splice(state.deposits.indexOf(d), 1);
  state.transactions.splice(state.transactions.indexOf(tx), 1);
}

// IndexedDB can return records in a different order from the original preview.
function snapshot(state: FdState) {
  const sorted = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return [sorted(state.accounts), sorted(state.transactions), sorted(state.deposits), sorted(state.payments)];
}

function apply(draft: Draft, cmd: FdCommand) {
  const { state, today } = draft;
  switch (cmd.type) {
    case 'fund': draft.state = postDue(fund(state, cmd.input, today), today); break;
    case 'catchUp': draft.state = postDue(state, today); break;
    case 'payment':
    case 'link':
    case 'unlink': editPayment(draft, cmd); break;
    case 'settle': settle(draft, cmd, false, cmd.renewal); break;
    case 'closeEarly':
      check(cmd.settlements.length, 'Select deposits');
      for (const entry of cmd.settlements) settle(draft, entry, true);
      break;
    case 'correct':
      if ('settlementId' in cmd) correctSettlement(draft, cmd);
      else correctDeposit(draft, record(state.deposits, cmd.depositId), cmd.replacement, cmd.matches);
      break;
    case 'reverse': reverse(draft, cmd); break;
    case 'delete': deleteFunding(state, cmd.depositId); break;
    case 'undo': {
      const deleted = structuredClone(cmd.beforeDelete);
      deleteFunding(deleted, cmd.depositId);
      check(JSON.stringify(snapshot(deleted)) === JSON.stringify(snapshot(state)), 'Stale undo');
      state.transactions = cmd.beforeDelete.transactions;
      state.deposits = cmd.beforeDelete.deposits;
      break;
    }
    default: throw new Error('Unknown FD command');
  }
}

export function review(state: FdState, command: FdCommand, today: string): FdPreview {
  anniversary(today, 0);
  const revision = JSON.stringify([snapshot(state), command, today]);
  // Helpers edit a private copy. Never expose a partially resolved operation.
  const draft: Draft = { state: structuredClone(state), today, warnings: [], unresolved: [] };
  apply(draft, structuredClone(command));
  const next = draft.unresolved.length ? state : draft.state;
  const changes: AccountEffect[] = [];
  for (const account of next.accounts) {
    const old = state.accounts.find(a => a.id === account.id);
    const balance = computeAccountBalancePaise(account, next.transactions);
    const deltaPaise = balance - (old ? computeAccountBalancePaise(old, state.transactions) : 0);
    check(Number.isSafeInteger(balance) && Number.isSafeInteger(deltaPaise), 'Unsafe balance');
    if (deltaPaise) changes.push({ accountId: account.id, deltaPaise });
    if (balance < 0 && deltaPaise < 0) draft.warnings.push('Negative balance');
  }
  return { next, changes, revision, warnings: [...new Set(draft.warnings)], unresolved: draft.unresolved };
}

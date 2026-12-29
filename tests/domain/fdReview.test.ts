import { expect, it } from 'vitest';
import { computeAccountBalancePaise } from '../../src/domain/calculations';
import { fund, postDue } from '../../src/domain/fdLedger';
import { review } from '../../src/domain/fdReview';
import type { FdCommand, FdDeposit, FdState } from '../../src/domain/fdTypes';
import { annual50k, monthly50k, october40k, sixPayments } from './fdFixtures';

const today = '2026-05-01';
const savings = { id: 'savings', name: 'Bank', startingBalancePaise: 0, createdAt: today, archived: false };
const monthly = { ...sixPayments, principalPaise: 6000000, terms: { ...sixPayments.terms, rateBps: 660 } };
function empty(deposit: FdDeposit = monthly): FdState {
  return { accounts: [savings, { ...savings, id: 'fd', name: 'FD', fd: deposit.terms }],
    transactions: [], deposits: [], payments: [] };
}
const initial = postDue(fund(empty(), { deposit: monthly }, today), today);
const paymentId = initial.payments[0].id;
const confirm = { type: 'payment', paymentId, status: 'confirmed', actualPaise: 30000, included: false } as const;
const pending = { ...confirm, status: 'pending', actualPaise: undefined } as const;
const included = fund(empty(), { deposit: monthly, existingFd: true, includedInterest: true }, today);
function deltaFrom(before: FdState) {
  const opening = computeAccountBalancePaise(savings, before.transactions);
  return (state: FdState) => computeAccountBalancePaise(savings, state.transactions) - opening;
}
const savingsDelta = deltaFrom(empty());

it('changes only the difference and keeps the original credit in history', () => {
  const corrected330to300 = review(initial, confirm, today).next;
  const savingsDelta = deltaFrom(initial);
  expect(savingsDelta(corrected330to300)).toBe(-3000)
  const markedPending = review(initial, pending, today).next;
  expect(savingsDelta(markedPending)).toBe(-33000)
  expect(postDue(markedPending, today)).toEqual(markedPending)
  expect(corrected330to300.payments[0]).toMatchObject({ estimatedPaise: 33000, history: [{ status: 'scheduled' }] });
});

it('distinguishes confirmation from inclusion and unpaid', () => {
  const correctedIncluded = review(included, { ...confirm, included: true }, today).next;
  expect(savingsDelta(correctedIncluded)).toBe(0)
  const includedThenMissing = review(correctedIncluded, confirm, today).next;
  expect(savingsDelta(includedThenMissing)).toBe(30000)
  const missingThenIncluded = review(includedThenMissing, { ...confirm, included: true }, today).next;
  expect(savingsDelta(missingThenIncluded)).toBe(0)
  const unpaid = review(initial, { ...pending, status: 'unpaid', note: 'declined' }, today).next;
  expect(savingsDelta(unpaid)).toBe(0)
});

const closureDate = '2026-11-01';
const close = { type: 'closeEarly', settlements: [{ depositId: annual50k.id, date: closureDate,
  destinationId: savings.id, amountPaise: 4900000 }] } as const;
it('closes only selected deposits and records the difference', () => {
  const first = fund(empty(annual50k), { deposit: annual50k }, closureDate);
  const both = fund(first, { deposit: october40k }, closureDate);
  const earlyClosure = review(both, close, closureDate);
  expect(earlyClosure.next.deposits.find(d => d.id === annual50k.id)?.closedOn).toBe(closureDate)
  expect(earlyClosure.next.deposits.find(d => d.id === october40k.id)?.closedOn).toBeUndefined()
  const earlyDifferencePaise = earlyClosure.next.transactions.at(-1)?.fd?.differencePaise;
  expect(earlyDifferencePaise).toBe(-100000)
  expect(() => review(earlyClosure.next, close, closureDate)).toThrow();
});

it('blocks reopening with an inactive scheme or unposted payouts to unavailable Savings', () => {
  const closed = review(initial, { type: 'closeEarly', settlements: [{
    depositId: monthly.id, date: today, amountPaise: 6000000, destinationId: savings.id,
  }] }, today).next;
  const settlementId = closed.deposits[0].settlementId!;
  const reverse = { type: 'reverse', settlementId } as const;
  const inactive = (id: string) => ({ ...closed, accounts: closed.accounts.map(a =>
    a.id === id ? { ...a, archived: true } : a) });
  expect(() => review(inactive('fd'), reverse, today)).toThrow(/active FD/i);
  expect(() => review(inactive('savings'), reverse, today)).toThrow(/active Savings/i);
  const destination = { ...savings, id: 'other' };
  const archived = inactive('savings');
  archived.accounts.push(destination);
  expect(() => review(archived, { type: 'correct', settlementId,
    replacement: { date: '2026-06-01', destinationId: destination.id } }, '2026-06-01')).toThrow(/active Savings/i);
});

it('can pay pending interest after closure', () => {
  const marked = review(initial, pending, today).next;
  const closed = review(marked, { type: 'closeEarly', settlements: [{ depositId: monthly.id, date: today,
    amountPaise: 6000000, destinationId: savings.id }] }, today).next;
  const confirmedAfterClosure = review(closed, { ...confirm, actualDate: '2026-05-05' }, '2026-05-05').next;
  const savingsDelta = deltaFrom(closed);
  expect(savingsDelta(confirmedAfterClosure)).toBe(30000)
});

it('requires a source and preserves the manual transaction when unlinking', () => {
  const manualId = 'manual';
  const manual = { ...initial.transactions[1], id: manualId, fd: undefined, mode: 'cash' };
  const state = { ...included, transactions: [...included.transactions, manual] };
  const link = { type: 'link', paymentId, transactionId: manualId } as const;
  const unresolvedDuplicate = review(state, link, today);
  expect(unresolvedDuplicate.unresolved).toContain(paymentId)
  const linked = review(state, { ...link, source: 'manual' }, today).next;
  expect(linked.transactions.filter(t => t.id === manualId)).toHaveLength(1)
  expect(savingsDelta(linked)).toBe(33000);
  const unlinked = review(linked, { type: 'unlink', paymentId, choice: 'pending' }, today).next;
  expect(unlinked.transactions.some(t => t.id === manualId)).toBe(true)
  expect(unlinked.transactions.at(-1)).toEqual(manual);
});

it('requires explicit matches and preserves payment identity', () => {
  const paid = review(initial, confirm, today).next;
  const change = { type: 'correct', depositId: monthly.id, replacement: { start: '2026-03-29' } } as const;
  const ambiguousCorrection = review(paid, change, today);
  expect(ambiguousCorrection.unresolved).toContain(paymentId)
  const revised = review(paid, { ...change, matches: { [paymentId]: '2026-04-29' } }, today);
  const revisedPayment = revised.next.payments[0];
  expect(revisedPayment.actualPaise).toBe(30000)
  expect(revisedPayment.id).toBe(paymentId);
  expect(postDue(revised.next, today)).toEqual(revised.next);
});

const later = '2027-06-10';
const matured = fund(empty(annual50k), { deposit: annual50k }, later);
const renew: FdCommand = { type: 'settle', depositId: annual50k.id, date: '2027-04-10',
  amountPaise: 5350000, destinationId: 'new', renewal: { deposit: { ...monthly50k, accountId: 'new' },
    newAccount: { ...savings, id: 'new', name: 'New', fd: monthly50k.terms } } };
it('starts renewal on the actual date and protects it from upstream corrections', () => {
  const renewalCatchUp = review(matured, renew, later).next;
  const renewed = renewalCatchUp.deposits[1];
  expect(renewed.start).toBe('2027-04-10')
  expect(renewalCatchUp.payments.filter(p => p.depositId === renewed.id)).toHaveLength(2)
  const successor = structuredClone(renewed);
  const revised = review(renewalCatchUp, { type: 'correct', depositId: annual50k.id,
    replacement: { principalPaise: 5100000 } }, later);
  expect(revised.next.deposits.find(d => d.id === successor.id)).toEqual(successor)
  expect(revised.warnings).toContain('Review settlement')
  expect(() => review(renewalCatchUp, { type: 'reverse', depositId: annual50k.id }, later)).toThrow();
});

it('warns for overdrafts and restores complete uncredited funding', () => {
  const bank = empty();
  bank.accounts[0] = { ...savings, startingBalancePaise: 6000000 };
  const beforeDelete = fund(bank, { deposit: monthly, sourceId: savings.id }, monthly.start);
  const negativeCorrection = review(beforeDelete, { type: 'correct', depositId: monthly.id,
    replacement: { principalPaise: 6100000 } }, monthly.start);
  expect(negativeCorrection.warnings).toContain('Negative balance')
  const deleted = review(beforeDelete, { type: 'delete', depositId: monthly.id }, monthly.start);
  const undo = review(deleted.next, { type: 'undo', depositId: monthly.id, beforeDelete }, monthly.start);
  expect(undo.next.transactions).toEqual(beforeDelete.transactions)
});

it('reverses linked credits with history and no retry', () => {
  const reversal = review(initial, { type: 'reverse', depositId: monthly.id }, today);
  expect(reversal.next.payments.find(p => p.id === paymentId)?.history.length).toBeGreaterThan(0)
  expect(savingsDelta(reversal.next)).toBe(0);
  expect(postDue(reversal.next, today)).toEqual(reversal.next);
});

it('removes both shares of one split credit and preserves the other allocation', () => {
  const date = '2026-06-01';
  const state = fund(empty(monthly50k), { deposit: monthly50k, existingFd: true, retainedPaise: 40000 }, date);
  const result = review(state, { ...pending, paymentId: state.payments[1].id }, date);
  expect(result.changes).toEqual([{ accountId: 'fd', deltaPaise: -29167 }]);
  expect(result.next.transactions[1].amountPaise).toBe(29167);
  expect(result.next.payments[0]).toEqual(state.payments[0]);
});

it('binds the preview to the command, clock and all records without mutating inputs', () => {
  const copy = structuredClone(initial);
  const preview = review(initial, confirm, today);
  expect(review(initial, confirm, today)).toEqual(preview);
  expect(initial).toEqual(copy);
  expect(review(initial, pending, today).revision).not.toBe(preview.revision);
  expect(review(initial, confirm, '2026-05-02').revision).not.toBe(preview.revision);
  copy.accounts[0].name = 'renamed';
  expect(review(copy, confirm, today).revision).not.toBe(preview.revision);
});

it('blocks stale undo, deleting credited funding and stale settlement amounts', () => {
  const beforeDelete = fund(empty(), { deposit: monthly }, monthly.start);
  const deleted = review(beforeDelete, { type: 'delete', depositId: monthly.id }, monthly.start);
  deleted.next.accounts[0].startingBalancePaise++;
  expect(() => review(deleted.next, { type: 'undo', depositId: monthly.id, beforeDelete }, today)).toThrow(/Stale/);
  expect(() => review(initial, { type: 'delete', depositId: monthly.id }, today)).toThrow();
  expect(() => review(matured, { ...renew, amountPaise: 5000000 }, later)).toThrow();
  for (const date of ['2027-03-31', '2027-06-11', '2027-04-31']) {
    expect(() => review(matured, { ...renew, date }, later)).toThrow();
  }
});

it('corrects a recipient only for one payment and refuses unavailable recipients', () => {
  const date = '2026-06-01';
  const state = postDue(initial, date);
  const result = review(state, { ...confirm, recipientId: null }, date);
  expect(result.changes).toEqual([{ accountId: 'savings', deltaPaise: -33000 },
    { accountId: 'fd', deltaPaise: 30000 }]);
  expect(result.next.payments[1]).toEqual(state.payments[1]);
  expect(() => review(state, { ...confirm, recipientId: 'missing' }, date)).toThrow();
});

it('requires a new Savings destination for pending retained interest after closure', () => {
  const due = postDue(matured, later);
  const id = due.payments[0].id;
  const marked = review(due, { ...pending, paymentId: id }, later).next;
  const closed = review(marked, { type: 'settle', depositId: annual50k.id, amountPaise: 5000000,
    destinationId: savings.id }, later).next;
  expect(closed.deposits[0].closedOn).toBe(later);
  const pay = { ...confirm, paymentId: id };
  expect(review(closed, pay, later).unresolved).toContain(id);
  expect(review(closed, { ...pay, recipientId: savings.id }, later).changes[0].deltaPaise).toBe(30000);
});

it('recalculates only untouched payments on repeated principal corrections', () => {
  const date = '2026-06-01';
  const state = review(postDue(initial, date), confirm, date).next;
  const correct = (s: FdState, principalPaise: number) => review(s, { type: 'correct',
    depositId: monthly.id, replacement: { principalPaise } }, date).next;
  const result = correct(correct(state, 5000000), 4000000);
  expect(result.payments[0]).toEqual(state.payments[0]);
  expect(result.payments[1]).toMatchObject({ originalEstimatePaise: 33000, estimatedPaise: 22000 });
  expect(result.payments[1].history.map(h => h.estimatedPaise)).toEqual([33000, 27500]);
  expect(savingsDelta(result)).toBe(52000);
});

it('keeps a separate confirmed payment across catch-up without stealing a revised date', () => {
  const paid = review(initial, confirm, today).next;
  const result = review(paid, { type: 'correct', depositId: monthly.id, replacement: { start: '2026-03-29' },
    matches: { [paymentId]: 'separate' } }, today).next;
  expect(result.payments.map(p => p.due)).toEqual([today, '2026-04-29']);
  expect(postDue(result, today)).toEqual(result);
});

it('corrects a renewal explicitly and reverses all successor effects before funding', () => {
  const state = review(matured, renew, later).next;
  const settlementId = state.deposits[0].settlementId!;
  const changed = review(state, { type: 'correct', settlementId,
    replacement: { date: '2027-04-11', amountPaise: 5300000 } }, later).next;
  expect(changed.deposits[1]).toMatchObject({ start: '2027-04-11', principalPaise: 5300000, fundingId: settlementId });
  expect(changed.payments.filter(p => p.depositId === monthly50k.id).map(p => p.due)).toEqual(['2027-05-11']);
  const reopened = review(changed, { type: 'reverse', settlementId }, later).next;
  expect(reopened.deposits[0]).toEqual({ ...annual50k, reversedSettlementIds: [settlementId] });
  expect(computeAccountBalancePaise(reopened.accounts[2], reopened.transactions)).toBe(0);
  expect(() => review(reopened, { type: 'reverse', settlementId }, later)).toThrow();
  const reversed = review(reopened, { type: 'reverse', depositId: annual50k.id }, later).next;
  expect(computeAccountBalancePaise(reversed.accounts[1], reversed.transactions)).toBe(0);
});

it('moves automatic retained credits with a corrected renewal destination', () => {
  const state = review(matured, renew, later).next;
  state.accounts.push({ ...state.accounts[2], id: 'other', name: 'Other' });
  const result = review(state, { type: 'correct', settlementId: state.deposits[0].settlementId!,
    replacement: { destinationId: 'other' } }, later);
  expect(result.changes).toEqual([{ accountId: 'new', deltaPaise: -5412416 },
    { accountId: 'other', deltaPaise: 5412416 }]);
  expect(result.next.payments.map(p => p.id)).toEqual(state.payments.map(p => p.id));
});

it('uses included balance as the only source until explicit unlink', () => {
  const manual = { ...initial.transactions[1], id: 'cash', fd: undefined };
  const state = { ...included, transactions: [...included.transactions, manual] };
  const linked = review(state, { type: 'link', paymentId, transactionId: manual.id, source: 'included' }, today);
  expect(savingsDelta(linked.next)).toBe(0);
  expect(review(linked.next, pending, today).unresolved).toContain(paymentId);
  const independent = review(linked.next, { type: 'unlink', paymentId, choice: 'separate' }, today);
  expect(savingsDelta(independent.next)).toBe(66000);
  expect(independent.next.transactions).toContainEqual(manual);
});

it('adjusts a split payment without consuming another opening share', () => {
  const date = '2026-06-01';
  const state = fund(empty(monthly50k), { deposit: monthly50k, existingFd: true, retainedPaise: 40000 }, date);
  const result = review(state, { ...confirm, paymentId: state.payments[1].id, actualPaise: 9000 }, date);
  expect(result.changes).toEqual([{ accountId: 'fd', deltaPaise: -20167 }]);
  expect(result.next.transactions[1].amountPaise).toBe(38167);
  expect(result.next.payments[1].history[0].openingAllocation?.amountPaise).toBe(10833);
  expect(result.next.payments[0]).toEqual(state.payments[0]);
});

it('posts the final partial interval when a corrected maturity moves past the old settlement', () => {
  const settled = review(matured, { type: 'settle', depositId: annual50k.id, date: '2027-04-01',
    destinationId: savings.id, amountPaise: 5350000 }, later).next;
  const extended = review(settled, { type: 'correct', depositId: annual50k.id,
    replacement: { terms: { ...annual50k.terms, termMonths: 13 } } }, later).next;
  const settlementId = extended.deposits[0].settlementId!;
  const revised = review(extended, { type: 'correct', settlementId, replacement: { date: '2027-05-01' } }, later);
  expect(revised.next.payments.map(p => [p.due, p.estimatedPaise])).toEqual([
    ['2027-04-01', 350000], ['2027-05-01', 29167],
  ]);
  expect(revised.next.transactions.find(t => t.id === settlementId)?.fd).toMatchObject({
    differencePaise: -29167, effects: [{ accountId: 'fd', deltaPaise: -5379167 },
      { accountId: savings.id, deltaPaise: 5350000 }],
  });
  expect(revised.changes).toEqual([]);
});

it.each(['pending', 'unpaid', 'confirmed'] as const)('resolves a later %s payment on backdated closure', status => {
  const state = review(initial, { ...confirm, status }, today).next;
  const entry = { depositId: monthly.id, date: '2026-04-25', amountPaise: 6000000, destinationId: savings.id };
  const preview = (matches?: Record<string, string>) =>
    review(state, { type: 'closeEarly', settlements: [{ ...entry, matches }] }, today);
  expect(preview().unresolved).toEqual([paymentId]);
  expect(preview().next).toEqual(state);
  const kept = preview({ [paymentId]: 'separate' });
  expect(kept.unresolved).toEqual([]);
  expect(kept.next.deposits[0].closedOn).toBe(entry.date);
  expect(kept.next.payments[0]).toMatchObject({ id: paymentId, status, separate: true });
  expect(kept.next.payments[0].history.at(-1)?.status).toBe(status);
  expect(deltaFrom(state)(kept.next)).toBe(6000000);
  if (status === 'pending') expect(deltaFrom(kept.next)(review(kept.next, confirm, today).next)).toBe(30000);
  const removed = preview({ [paymentId]: 'unpaid' });
  expect(removed.unresolved).toEqual([]);
  expect(removed.next.payments[0]).toMatchObject({ id: paymentId, status: 'unpaid', separate: true });
  expect(removed.next.payments[0].history.at(-1)).toMatchObject({ status });
  expect(savingsDelta(removed.next)).toBe(6000000);
});

it.each(['manual', 'included'] as const)('preserves the %s source on funding reversal', source => {
  const manual = { ...initial.transactions[1], id: 'manual', fd: undefined };
  const linked = review({ ...included, transactions: [...included.transactions, manual] },
    { type: 'link', paymentId, transactionId: manual.id, source }, today).next;
  const reversed = review(linked, { type: 'reverse', depositId: monthly.id }, today).next;
  expect(savingsDelta(reversed)).toBe(source === 'manual' ? 33000 : 0);
  expect(reversed.transactions.filter(t => t.id === manual.id)).toHaveLength(1);
});

it.each(['manual', 'included'] as const)('preserves the %s source when reversing a renewal', source => {
  const date = '2027-05-10';
  const state = review(matured, { ...renew, renewal: { deposit: { ...monthly, accountId: 'new' },
    newAccount: { ...savings, id: 'new', name: 'New', fd: monthly.terms } } }, date).next;
  const payment = state.payments.find(p => p.depositId === monthly.id)!;
  const manual = { ...state.transactions.find(t => t.id === payment.transactionId)!, id: 'manual', fd: undefined };
  const historical = review(state, { ...confirm, paymentId: payment.id, actualPaise: manual.amountPaise,
    included: true }, date).next;
  historical.transactions.push(manual);
  const linked = review(historical, { type: 'link', paymentId: payment.id, transactionId: manual.id, source }, date).next;
  const reversed = review(linked, { type: 'reverse', settlementId: state.deposits[0].settlementId! }, date).next;
  expect(reversed.deposits[1].reversedOn).toBe(date);
  expect(savingsDelta(reversed)).toBe(source === 'manual' ? manual.amountPaise : 0);
  expect(reversed.transactions.filter(t => t.id === manual.id)).toHaveLength(1);
});

it('isolates a retained payment correction from the renewal and all successor records', () => {
  const state = review(matured, renew, later).next;
  const downstream = (s: FdState) => ({
    deposit: s.deposits.find(d => d.id === monthly50k.id),
    payments: s.payments.filter(p => p.depositId === monthly50k.id),
    transactions: s.transactions.filter(t => t.fd?.depositId === monthly50k.id || t.id === state.deposits[0].settlementId),
  });
  const before = structuredClone(downstream(state));
  const revised = review(state, { ...confirm, paymentId: state.payments[0].id, actualPaise: 340000 }, later);
  expect(revised.changes).toEqual([{ accountId: 'fd', deltaPaise: -10000 }]);
  expect(revised.warnings).toContain('Review settlement');
  expect(downstream(revised.next)).toEqual(before);
});

it.each(['pending', 'unpaid'] as const)('validates replacement recipients for %s without losing archived history', status => {
  const state = structuredClone(initial);
  state.accounts[0].archived = true;
  const command = { ...pending, status };
  expect(review(state, command, today).next.payments[0].recipientId).toBe(savings.id);
  expect(() => review(state, { ...command, recipientId: 'missing' }, today)).toThrow(/Savings/);
  expect(() => review(state, { ...command, recipientId: 'fd' }, today)).toThrow(/Savings/);
});

it.each(['2027-05-10', 'separate'])('moves reviewed retained interest only after explicit renewal approval (%s)', match => {
  const state = review(matured, renew, later).next;
  state.accounts.push({ ...state.accounts[2], id: 'other', name: 'Other' });
  const { id, transactionId } = state.payments[1];
  const paid = review(state, { ...confirm, paymentId: id, actualDate: '2027-05-12' }, later).next;
  const command = { type: 'correct', settlementId: paid.deposits[0].settlementId!,
    replacement: { destinationId: 'other' } } as const;
  expect(review(paid, command, later)).toMatchObject({ unresolved: [id], next: paid, changes: [] });
  const result = review(paid, { ...command, matches: { [id]: match } }, later);
  expect(result.unresolved).toEqual([]);
  expect(result.next.payments.find(p => p.id === id)).toMatchObject({ transactionId, status: 'confirmed',
    actualPaise: 30000, actualDate: '2027-05-12', separate: match === 'separate' });
  expect(result.next.transactions.filter(t => t.id === transactionId)).toMatchObject([{
    accountId: 'other', amountPaise: 30000, date: '2027-05-12', fd: { paymentId: id,
      effects: [{ accountId: 'other', deltaPaise: 30000 }], history: [{ previous: { accountId: 'new' } }] },
  }]);
  expect(computeAccountBalancePaise(result.next.accounts[2], result.next.transactions)).toBe(0);
});

it.each(['2026-04-25', '2026-05-02'])('requires Savings for a retained receipt after %s closure', date => {
  const now = '2026-05-05';
  const state = postDue(fund(empty(monthly50k), { deposit: monthly50k }, now), now);
  const id = state.payments[0].id;
  const receipt = { ...confirm, paymentId: id, actualDate: now };
  const paid = review(state, receipt, now).next;
  const entry = { ...close.settlements[0], depositId: monthly50k.id, date };
  const matches = date < today ? { [id]: 'separate' } : undefined;
  const command = { type: 'closeEarly', settlements: [{ ...entry, matches }] } as const;
  const blocked = review(paid, command, now);
  expect(blocked.unresolved).toEqual([id]);
  expect(blocked.next).toEqual(paid);
  const redirected = review(paid, { ...receipt, recipientId: savings.id }, now).next;
  const result = review(redirected, command, now);
  expect(result.unresolved).toEqual([]);
  expect(result.next.transactions.at(-1)?.fd).toMatchObject({ differencePaise: -100000,
    effects: [{ accountId: 'fd', deltaPaise: -5000000 }, { accountId: savings.id, deltaPaise: 4900000 }] });
  expect(savingsDelta(result.next)).toBe(4930000);
  expect(result.next.payments[0]).toMatchObject({ id, actualDate: now, actualPaise: 30000, recipientId: savings.id });
  const retired = review(paid, { type: 'closeEarly', settlements: [{ ...entry, matches: { [id]: 'unpaid' } }] }, now);
  expect(retired.next.payments[0].status).toBe('unpaid');
  expect(retired.next.transactions.at(-1)?.fd?.differencePaise).toBe(-100000);
});

it('earns nothing in the ten days between 1 April maturity and 11 April renewal', () => {
  const state = review(matured, { ...renew, date: '2027-04-11' }, '2027-06-11').next;
  expect(state.deposits[1]).toMatchObject({ start: '2027-04-11', principalPaise: 5350000 });
  expect(state.payments.map(p => [p.due, p.estimatedPaise])).toEqual([
    ['2027-04-01', 350000], ['2027-05-11', 31208], ['2027-06-11', 31208],
  ]);
});

it.each(['May', 'June'])('blocks competing claims on 1 June when %s is processed first', first => {
  const now = '2026-06-05';
  const state = postDue(fund(empty(monthly50k), { deposit: monthly50k }, now), now);
  const [may, june] = state.payments;
  const reviewed = review(state, { ...confirm, paymentId: may.id, actualDate: may.due }, now).next;
  const paid = review(reviewed, { ...confirm, paymentId: june.id, actualDate: now }, now).next;
  if (first === 'June') paid.payments.reverse();
  const matches = { [may.id]: june.due, [june.id]: 'unpaid' };
  const entry = { ...close.settlements[0], depositId: monthly50k.id, date: '2026-06-02', matches };
  const result = review(paid, { type: 'closeEarly', settlements: [entry] }, now);
  expect(result.unresolved).toEqual([first === 'May' ? june.id : may.id]);
  expect(result.next).toEqual(paid);
  expect(result.changes).toEqual([]);
});

import type { ReactNode } from 'react';
import { anniversary, estimate } from '../domain/fdInterest';
import type { FdPayment } from '../domain/fdTypes';
import { getTodayLocalISO } from '../domain/dates';
import { formatRupees as money } from '../domain/money';
import { downloadPassbook } from '../export/csv';
import { useApp } from '../state/AppContext';
import { depositLabel } from './FdReviewDialog';

const labels = {
  scheduled: 'Scheduled credit', included: 'Already included', confirmed: 'Confirmed',
  unpaid: 'Not paid', pending: 'Pending',
};

interface Event {
  id: string;
  date: string;
  title: string;
  description: string;
  amount?: number;
  details?: ReactNode;
}

export function FdPassbook({ accountId }: { accountId: string }) {
  const app = useApp();
  const account = app.accounts.find(a => a.id === accountId);
  if (app.isLocked || !account) return null;
  const name = (id: string) => app.accounts.find(a => a.id === id)?.name ?? 'Unknown account';
  const deposits = app.deposits.filter(d => d.accountId === accountId)
    .sort((a, b) => a.start.localeCompare(b.start));
  function paymentDetails(payment: FdPayment) {
    const deposit = deposits.find(d => d.id === payment.depositId)!;
    const received = payment.status !== 'pending' && payment.status !== 'unpaid';
    const status = payment.included && payment.status === 'confirmed'
      ? 'Confirmed (Already included)' : labels[payment.status];
    return (
      <>
        <div>{depositLabel(app, deposit)}</div>
        <div>{status}</div>
        <div>Due {payment.due} · Estimated {money(payment.originalEstimatePaise ?? payment.estimatedPaise)}</div>
        {received && <div>Received {money(payment.actualPaise ?? payment.estimatedPaise)}</div>}
        {payment.note && <div>{payment.note}</div>}
        {payment.history.map((entry, index) => (
          <div key={index}>
            {entry.date} · {labels[entry.status]} · {money(entry.actualPaise ?? entry.estimatedPaise)}
            {' · '}{name(entry.recipientId ?? accountId)} {entry.note}
          </div>
        ))}
        {!deposit.reversedOn && (
          <button className="btn btn-secondary btn-sm fd-action" type="button"
            onClick={() => app.setFdReview({ type: 'payment', paymentId: payment.id,
              status: payment.status, included: payment.status === 'included' || !!payment.included })}>
            Review payment
          </button>
        )}
      </>
    );
  }

  const events: Event[] = [];
  const reversedPayments = new Set(app.transactions.filter(tx => tx.fd?.reversedOn).map(tx => tx.fd?.paymentId));
  for (const payment of app.payments) {
    if (!deposits.some(d => d.id === payment.depositId)) continue;
    // The original movement and its reversal already record this payment.
    if (reversedPayments.has(payment.id)) continue;
    const received = payment.status !== 'pending' && payment.status !== 'unpaid';
    const amount = payment.actualPaise ?? payment.estimatedPaise;
    events.push({
      id: payment.id,
      date: payment.actualDate ?? payment.due,
      title: received ? 'Interest credited' : 'Interest ' + labels[payment.status].toLowerCase(),
      description: account.name + ' → ' + name(payment.recipientId ?? accountId),
      amount: received ? amount : payment.estimatedPaise,
      details: paymentDetails(payment),
    });
  }
  for (const tx of app.transactions) {
    const fd = tx.fd;
    if (!fd || (fd.paymentId && !fd.reversedOn)) continue;
    const deposit = deposits.find(d => d.id === fd.linkedDepositId)
      ?? deposits.find(d => d.id === fd.depositId);
    if (!deposit) continue;
    const { months, interestPaise } = estimate(deposit, deposit.closedOn ?? getTodayLocalISO());
    const payment = fd.paymentId && app.payments.find(item => item.id === fd.paymentId);
    const movement = fd.reversalOf ? [...fd.effects].reverse() : fd.effects;
    const title = {
      funding: movement.length > 1 ? 'Transfer' : deposits[0] === deposit ? 'Deposit' : 'Top-up',
      withdrawal: fd.early ? 'Early withdrawal' : 'Withdrawal',
      renewal: 'Renewal', reversal: 'Reversal',
      interest: fd.paymentId ? 'Interest credited' : 'Retained opening interest',
    }[fd.kind];
    const editable = !fd.reversedOn && ['funding', 'withdrawal', 'renewal'].includes(fd.kind);
    const funding = fd.kind === 'funding';
    const canDelete = funding && !deposit.closedOn &&
      !app.payments.some(p => p.depositId === deposit.id) &&
      !app.transactions.some(t => t.id !== tx.id &&
        (t.fd?.depositId === deposit.id || t.fd?.linkedDepositId === deposit.id));
    const details = payment ? paymentDetails(payment) : (
      <>
        {(funding || fd.kind === 'renewal') &&
          <><div>{depositLabel(app, deposit)}</div>
            <div>{Number(months.toFixed(2))} months · Estimated interest {money(interestPaise)}</div></>}
        {tx.note && <div>{tx.note}</div>}
        {!!fd.differencePaise && <div>Settlement difference {money(fd.differencePaise)}</div>}
        {editable && (
          <div className="row-gap-8 fd-action">
            <button type="button" className="btn btn-secondary btn-sm"
              onClick={() => app.setFdReview(funding
                ? { type: 'correct', depositId: deposit.id, replacement: {} }
                : { type: 'correct', settlementId: tx.id, replacement: {} })}>
              {funding ? 'Correct deposit' : 'Review settlement'}
            </button>
            {(!funding || !deposit.closedOn) && (
              <button type="button" className="btn btn-danger-outline btn-sm"
                onClick={() => app.setFdReview(canDelete ? { type: 'delete', depositId: deposit.id }
                  : funding ? { type: 'reverse', depositId: deposit.id }
                  : { type: 'reverse', settlementId: tx.id })}>
                {canDelete ? 'Delete deposit' : funding ? 'Reverse deposit' : 'Reverse settlement'}
              </button>
            )}
          </div>
        )}
      </>
    );
    events.push({
      id: tx.id, date: tx.date, title, amount: tx.amountPaise,
      description: movement.map(e => name(e.accountId)).join(' → ') + (fd.reversedOn ? ' · Reversed' : ''),
      details: editable || payment || tx.note || fd.differencePaise ? details : undefined,
    });
  }
  for (const deposit of deposits) {
    const date = anniversary(deposit.start, deposit.terms.termMonths);
    if (date <= (deposit.closedOn ?? getTodayLocalISO())) {
      events.push({ id: deposit.id, date, title: 'FD matured', description: 'Added ' + deposit.start });
    }
  }
  events.sort((a, b) => b.date.localeCompare(a.date));
  return (
    <>
      <button type="button" className="btn btn-secondary btn-sm"
        onClick={() => downloadPassbook(app, account)}>Export passbook</button>
      {!events.length && <p>No passbook entries</p>}
      {events.map(event => {
        const row = (
          <span className="fd-line">
            <span>{event.title}<small>{event.date} · {event.description}</small></span>
            {event.amount !== undefined && <b>{money(event.amount)}</b>}
          </span>
        );
        return event.details ? (
          <details key={event.id} className="fd-event">
            <summary>{row}</summary>
            <div className="fd-details">{event.details}</div>
          </details>
        ) : <div className="fd-event" key={event.id}>{row}</div>;
      })}
    </>
  );
}

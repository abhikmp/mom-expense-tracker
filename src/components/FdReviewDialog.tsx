import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { computeAccountBalancePaise, computeTotalActiveBalancePaise, effects } from '../domain/calculations';
import { getTodayLocalISO, shiftLocalDateISO } from '../domain/dates';
import { anniversary, schedule } from '../domain/fdInterest';
import type { FdCommand, FdDeposit, FdPayment, FdPreview, FdState, FdTerms, Settlement } from '../domain/fdTypes';
import { formatDecimalRupeesPlain as decimal, formatRupees as money, parseRupeesToPaise } from '../domain/money';
import { validateTransactionAmount } from '../domain/validation';
import { createId, matchingPayments, useApp } from '../state/AppContext';
import { DialogShell } from './ConfirmDialogs';

type Command<T extends FdCommand['type']> = Extract<FdCommand, { type: T }>;
type PaymentCommand = Command<'payment' | 'link' | 'unlink'>;
type SettlementCommand = Command<'settle' | 'closeEarly'> | Extract<Command<'correct'>, { settlementId: string }>;
const statuses = {
  scheduled: 'Scheduled credit', confirmed: 'Confirmed', included: 'Already included',
  pending: 'Pending', unpaid: 'Not paid',
};

export function heldAmount(state: FdState, deposit: FdDeposit) {
  return state.transactions.filter(tx => tx.fd?.depositId === deposit.id && tx.fd.kind === 'interest')
    .flatMap(effects).filter(e => e.accountId === deposit.accountId)
    .reduce((sum, e) => sum + e.deltaPaise, deposit.principalPaise);
}

function active(state: FdState, fixed = false) {
  return state.accounts.filter(a => !a.deleted && !a.archived && Boolean(a.fd) === fixed);
}

function accountName(state: FdState, id: string) {
  return state.accounts.find(a => a.id === id)?.name ?? 'Unknown account';
}

export function depositLabel(state: FdState, deposit: FdDeposit) {
  const label = accountName(state, deposit.accountId) + ' · ' + deposit.start + ' · ' + money(deposit.principalPaise);
  const peers = state.deposits.filter(d => d.accountId === deposit.accountId && d.start === deposit.start &&
    d.principalPaise === deposit.principalPaise);
  return peers.length > 1 ? label + ' · Ref ' + deposit.fundingId : label;
}

function manualMatches(state: FdState, paymentId: string) {
  return state.transactions.filter(tx => matchingPayments(state, tx).some(p => p.id === paymentId));
}

function ManualDepositSelector({ matches, selected, onSelect }: {
  matches: ReturnType<typeof manualMatches>; selected: string; onSelect: (id: string) => void;
}) {
  const options = matches.map(tx => ({
    id: tx.id,
    label: [tx.date, money(tx.amountPaise), tx.note || tx.mode, 'Ref ' + tx.id].join(' · '),
  }));
  return <div>
    <label className="field-label">
      Matching deposit
      <select className="select-input" value={selected} onChange={e => onSelect(e.target.value)}>
        {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
    </label>
    <p className="field-hint">{options.find(option => option.id === selected)?.label}</p>
  </div>;
}

function read(data: FormData, field: string) {
  return String(data.get(field) ?? '').trim();
}

function amount(data: FormData, name = 'amount') {
  const result = validateTransactionAmount(read(data, name));
  if (!result.valid) throw new Error(result.error);
  return result.paise;
}

function AmountField({ value, name = 'amount' }: { value: number; name?: string }) {
  return <label className="field-label">
    Amount (₹)
    <input className="text-input" name={name} inputMode="decimal" defaultValue={decimal(value)} required />
  </label>;
}

function DateField({ label, date, min, max = getTodayLocalISO(), name = 'date' }: {
  label: string; date: string; min?: string; max?: string; name?: string;
}) {
  return <label className="field-label">
    {label}
    <input className="text-input" name={name} type="date" min={min} max={max} defaultValue={date} required />
  </label>;
}

function NoteField({ note, name = 'note' }: { note?: string; name?: string }) {
  return <label className="field-label">
    Note
    <input className="text-input" name={name} defaultValue={note} />
  </label>;
}

function Destination({ label, name, value, retained, fixed }: {
  label: string; name: string; value?: string; retained?: boolean; fixed?: boolean;
}) {
  const accounts = active(useApp(), fixed);
  const selected = accounts.some(a => a.id === value) || (retained && value === 'retained') ? value : '';
  return <label className="field-label">
    {label}
    <select name={name} className="select-input" defaultValue={selected} required>
      <option value="" disabled>Select destination</option>
      {retained && <option value="retained">Keep in FD</option>}
      {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
    </select>
  </label>;
}

function TermsFields({ terms }: { terms?: FdTerms }) {
  const [payout, setPayout] = useState(terms?.schedule ?? 'annual');
  return <>
    <label className="field-label">
      Annual rate (%)
      <input className="text-input" name="rate" type="number" min="0.01" step="0.01"
        defaultValue={terms && terms.rateBps / 100} required />
    </label>
    <label className="field-label">
      Term (months)
      <input className="text-input" name="term" type="number" min="1" max="119999"
        defaultValue={terms?.termMonths} required />
    </label>
    <label className="field-label">
      Payout schedule
      <select className="select-input" name="schedule" value={payout}
        onChange={e => setPayout(e.target.value as FdTerms['schedule'])}>
        <option value="monthly">Monthly</option>
        <option value="quarterly">Quarterly</option>
        <option value="half-yearly">Half-yearly</option>
        <option value="annual">Annual</option>
        <option value="maturity">At maturity</option>
        <option value="custom">Custom</option>
      </select>
    </label>
    {payout === 'custom' && <label className="field-label">
      Months between payouts
      <input className="text-input" type="number" min="1" name="interval" defaultValue={terms?.customMonths} required />
    </label>}
    <Destination label="Interest destination" name="interest" retained
      value={terms && (terms.recipientId ?? 'retained')} />
  </>;
}

function readTerms(data: FormData): FdTerms {
  const rateBps = parseRupeesToPaise(read(data, 'rate').replace(/^\./, '0.').replace(/(\.\d{2})0+$/, '$1'));
  if (!rateBps) throw new Error('Enter a positive rate to two decimal places.');
  const payout = read(data, 'schedule') as FdTerms['schedule'];
  const recipient = read(data, 'interest');
  return {
    rateBps, termMonths: Number(read(data, 'term')), schedule: payout,
    ...(payout === 'custom' && { customMonths: Number(read(data, 'interval')) }),
    recipientId: recipient === 'retained' ? null : recipient,
  };
}

interface FieldsProps {
  onReview: (command: FdCommand) => void;
  onError: (message: string) => void;
}

function ReviewForm({ children, build, onReview, onError }: FieldsProps & {
  children: React.ReactNode; build: (data: FormData) => FdCommand;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      onReview(build(new FormData(event.currentTarget)));
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Check the entered values.');
    }
  }
  return <form className="form-stack" onSubmit={submit} onChange={() => onError('')}>
    {children}
    <button type="submit" className="btn btn-primary">Review changes</button>
  </form>;
}
function PaymentForm({ command, ...props }: FieldsProps & { command: Command<'payment'> }) {
  const app = useApp();
  const payment = app.payments.find(p => p.id === command.paymentId)!;
  const deposit = app.deposits.find(d => d.id === payment.depositId)!;
  const [status, setStatus] = useState(payment.status);
  const received = status === 'confirmed' || status === 'included';
  const retained = !deposit.closedOn || (payment.recipientId === null &&
    !!(payment.transactionId || payment.openingAllocation || payment.included || payment.status === 'included'));
  const matches = manualMatches(app, payment.id);
  const [transactionId, selectTransaction] = useState(matches[0]?.id);
  const original = payment.originalEstimatePaise ?? payment.estimatedPaise;
  const name = (id: string | null) => accountName(app, id ?? deposit.accountId);

  function build(data: FormData): FdCommand {
    const recipientId = read(data, 'recipient');
    return {
      type: 'payment', paymentId: payment.id, status,
      included: status === 'included' || (status === 'confirmed' && data.has('included')),
      recipientId: recipientId === '' ? payment.recipientId : recipientId === 'retained' ? null : recipientId,
      note: read(data, 'note'),
      ...(received && { actualPaise: amount(data), actualDate: read(data, 'date') }),
    };
  }

  return <>
    <p>{name(payment.recipientId)} · Due {payment.due}</p>
    <div className="fd-line"><span>Original estimate</span><b>{money(original)}</b></div>
    {payment.history.map((row, index) => <small key={index}>
      {row.date} · {statuses[row.status]} · {money(row.actualPaise ?? row.estimatedPaise)}
      {' · '}{name(row.recipientId)} {row.note}
    </small>)}
    {payment.manual ? (
      <button type="button" className="btn btn-secondary"
        onClick={() => props.onReview({ type: 'unlink', paymentId: payment.id, choice: 'pending' })}>
        Unlink payment
      </button>
    ) : <>
      <ReviewForm {...props} build={build}>
        <label className="field-label">
          Status
          <select className="select-input" value={status}
            onChange={e => setStatus(e.target.value as FdPayment['status'])}>
            {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {received && <>
          <AmountField value={payment.actualPaise ?? payment.estimatedPaise} />
          <DateField label="Payment date" date={payment.actualDate ?? payment.due} min={deposit.start} />
        </>}
        {status === 'confirmed' && <label className="fd-check">
          <input type="checkbox" name="included" defaultChecked={!!payment.included} />
          Already in my balance
        </label>}
        {(received || status === 'scheduled') &&
          <Destination label="Recipient" name="recipient" value={payment.recipientId ?? 'retained'} retained={retained} />}
        <NoteField note={payment.note} />
      </ReviewForm>
      {transactionId && <>
        <ManualDepositSelector matches={matches} selected={transactionId} onSelect={selectTransaction} />
        <button type="button" className="btn btn-secondary"
          onClick={() => props.onReview({ type: 'link', transactionId, paymentId: payment.id })}>
          Link deposit
        </button>
      </>}
    </>}
  </>;
}

function DepositForm({ command, ...props }: FieldsProps & { command: Extract<Command<'correct'>, { depositId: string }> }) {
  const app = useApp();
  const deposit = app.deposits.find(d => d.id === command.depositId)!;
  const tx = app.transactions.find(t => t.id === deposit.fundingId)!;
  const [changeTerms, setChangeTerms] = useState(false);
  return <ReviewForm {...props} build={data => ({
    ...command, replacement: {
      start: read(data, 'date'), principalPaise: amount(data),
      ...(changeTerms && { terms: readTerms(data) }),
    },
  })}>
    <p>{accountName(app, deposit.accountId)} · {tx.date}</p>
    <AmountField value={deposit.principalPaise} />
    <DateField label="Date added" date={deposit.start} max={deposit.closedOn} />
    <label className="fd-check">
      <input type="checkbox" checked={changeTerms} onChange={e => setChangeTerms(e.target.checked)} />
      Correct mistaken terms
    </label>
    {changeTerms && <TermsFields terms={deposit.terms} />}
  </ReviewForm>;
}

function EarlyForm({ command, ...props }: FieldsProps & { command: Command<'closeEarly'> }) {
  const app = useApp();
  const [checked, setChecked] = useState(() =>
    command.settlements.length === 1 ? [command.settlements[0].depositId] : []);
  const today = getTodayLocalISO();
  return <ReviewForm {...props} build={data => ({
    type: 'closeEarly', settlements: command.settlements.filter(s => checked.includes(s.depositId)).map(s => ({
      ...s, amountPaise: amount(data, s.depositId + '-amount'), date: read(data, s.depositId + '-date'),
      destinationId: read(data, s.depositId + '-destination'), note: read(data, s.depositId + '-note'),
    })),
  })}>
    {command.settlements.length > 1 && <p>Choose the deposits to close.</p>}
    {command.settlements.map(entry => {
      const id = entry.depositId;
      const deposit = app.deposits.find(d => d.id === id)!;
      const selected = checked.includes(id);
      return <fieldset key={id} className="form-stack">
        <label className="fd-check">
          <input type="checkbox" checked={selected}
            onChange={() => setChecked(selected ? checked.filter(item => item !== id) : [...checked, id])} />
          {deposit.start} · {money(deposit.principalPaise)}
        </label>
        {selected && <>
          <DateField label="Closure date" name={id + '-date'} date={entry.date ?? today} min={deposit.start} />
          <Destination label="Savings destination" name={id + '-destination'} value={entry.destinationId} />
          <AmountField name={id + '-amount'} value={entry.amountPaise} />
          <NoteField name={id + '-note'} note={entry.note} />
        </>}
      </fieldset>;
    })}
  </ReviewForm>;
}
function SettlementForm({ command, ...props }: FieldsProps & {
  command: Exclude<SettlementCommand, Command<'closeEarly'>>;
}) {
  const app = useApp();
  const settlement = 'settlementId' in command
    ? app.transactions.find(tx => tx.id === command.settlementId) : undefined;
  const deposit = app.deposits.find(d => d.id === ('depositId' in command
    ? command.depositId : settlement?.fd?.depositId))!;
  const [renew, setRenew] = useState(settlement?.fd?.kind === 'renewal' ||
    ('renewal' in command && !!command.renewal));
  const destination = settlement?.fd?.effects[1].accountId ?? ('destinationId' in command
    ? command.destinationId : '');
  const [scheme, setScheme] = useState(destination || deposit.accountId);
  const selected = active(app, true).find(a => a.id === scheme);
  const recipientId = selected?.fd?.recipientId;
  const needsRecipient = !!recipientId && !active(app).some(a => a.id === recipientId);
  const today = getTodayLocalISO();
  const maturity = anniversary(deposit.start, deposit.terms.termMonths);
  const early = settlement?.fd?.early;
  const value = settlement?.amountPaise ?? heldAmount(app, deposit);

  function build(data: FormData): FdCommand {
    const date = read(data, 'date');
    const note = read(data, 'note');
    const amountPaise = settlement ? amount(data) : value;
    const destinationId = renew ? scheme : read(data, 'destination');
    if ('settlementId' in command) {
      return { ...command, replacement: { date, note, amountPaise, destinationId } };
    }
    const entry: Settlement = { depositId: deposit.id, amountPaise, date, note, destinationId };
    if (!renew) return { type: 'settle', ...entry };
    const accountId = scheme || createId('acc');
    const terms = selected?.fd ?? readTerms(data);
    const name = read(data, 'account');
    const replacement = read(data, 'interest');
    return {
      type: 'settle', ...entry, destinationId: accountId,
      renewal: {
        deposit: { id: createId('fd'), fundingId: createId('tx'), start: date, principalPaise: amountPaise,
          terms, accountId },
        ...(!selected && { newAccount: { id: accountId, name, fd: terms, startingBalancePaise: 0,
          archived: false, createdAt: new Date().toISOString() } }),
        ...(needsRecipient && { replacementRecipientId: replacement === 'retained' ? null : replacement }),
      },
    };
  }

  return <ReviewForm {...props} build={build}>
    <p>{accountName(app, deposit.accountId)} · Added {deposit.start}</p>
    {settlement ? <AmountField value={value} /> :
      <div className="fd-line"><span>Available</span><b>{money(value)}</b></div>}
    {!settlement && <label className="field-label">
      Action
      <select value={renew ? 'renew' : 'withdraw'} className="select-input"
        onChange={e => setRenew(e.target.value === 'renew')}>
        <option value="withdraw">Withdraw</option>
        <option value="renew">Reinvest</option>
      </select>
    </label>}
    <DateField label="Settlement date" date={settlement?.date ?? today}
      min={early ? deposit.start : maturity} max={early ? shiftLocalDateISO(maturity, -1) : today} />
    {renew ? <>
      <label className="field-label">
        FD scheme
        <select className="select-input" value={scheme} onChange={e => setScheme(e.target.value)}>
          {active(app, true).map(a => <option key={a.id} value={a.id}>
            {a.name} {a.id === deposit.accountId ? '(same scheme)' : ''}
          </option>)}
          {!settlement && <option value="">New fixed deposit</option>}
        </select>
      </label>
      {!scheme && <>
        <label className="field-label">Account name<input className="text-input" name="account" required /></label>
        <TermsFields />
      </>}
      {selected && <p>{selected.fd!.rateBps / 100}% p.a. · {selected.fd!.termMonths} months · {selected.fd!.schedule}</p>}
      {needsRecipient && !settlement && <Destination label="Interest destination" name="interest" retained />}
    </> : <Destination label="Savings destination" name="destination" value={destination} />}
    <NoteField note={settlement?.note} />
  </ReviewForm>;
}

function LinkChoices({ command, onReview, chosen }: {
  command: Command<'link' | 'unlink'>; onReview: (command: PaymentCommand) => void; chosen: boolean;
}) {
  const app = useApp();
  const payment = app.payments.find(p => p.id === command.paymentId)!;
  const deposit = app.deposits.find(d => d.id === payment.depositId)!;
  const tx = command.type === 'link' ? app.transactions.find(t => t.id === command.transactionId) : undefined;
  const matches = tx && matchingPayments(app, tx);
  return <>
    <p>{depositLabel(app, deposit)}</p>
    <p>Due {payment.due} · {money(payment.actualPaise ?? payment.estimatedPaise)}</p>
    {command.type === 'link' ? <>
      {tx && <ManualDepositSelector matches={manualMatches(app, payment.id)} selected={tx.id}
        onSelect={transactionId => onReview({ ...command, transactionId, source: undefined })} />}
      {matches && matches.length > 1 && <label className="field-label">
        Matching payment
        <select className="select-input" value={payment.id}
          onChange={e => onReview({ ...command, paymentId: e.target.value, source: undefined })}>
          {matches.map(p => <option key={p.id} value={p.id}>
            {depositLabel(app, app.deposits.find(d => d.id === p.depositId)!)} · Due {p.due}
          </option>)}
        </select>
      </label>}
      <label className="field-label">
        Balance source
        <select className="select-input" value={command.source ?? ''}
          onChange={e => onReview({ ...command, source: e.target.value as 'manual' | 'included' })}>
          <option value="" disabled>Choose the source</option>
          <option value="manual">Use manual deposit</option>
          {(payment.included || payment.status === 'included' || payment.openingAllocation) &&
            <option value="included">Already in my balance</option>}
        </select>
      </label>
    </> : <label className="field-label">
      Unlink choice
      <select className="select-input" value={chosen ? command.choice : ''}
        onChange={e => onReview({ ...command, choice: e.target.value as 'separate' | 'pending' })}>
        <option value="" disabled>Keep the manual deposit and…</option>
        <option value="separate">Credit separately</option>
        <option value="pending">Mark interest pending</option>
      </select>
    </label>}
  </>;
}
function MatchChoices({ command, unresolved, onReview }: {
  command: Command<'correct' | 'closeEarly'>; unresolved: string[]; onReview: (command: FdCommand) => void;
}) {
  const app = useApp();
  const selected = command.type === 'correct' ? Object.keys(command.matches ?? {})
    : command.settlements.flatMap(s => Object.keys(s.matches ?? {}));
  return [...new Set([...selected, ...unresolved])].map(id => {
    const payment = app.payments.find(p => p.id === id);
    if (!payment) return null;
    const deposit = app.deposits.find(d => d.id === payment.depositId)!;
    const closure = command.type === 'closeEarly'
      ? command.settlements.find(s => s.depositId === deposit.id) : undefined;
    const replacement = command.type === 'correct' ? command.replacement : undefined;
    const settlement = command.type === 'correct' && 'settlementId' in command
      ? app.transactions.find(tx => tx.id === command.settlementId) : undefined;
    const successor = settlement?.fd?.linkedDepositId === deposit.id;
    const date = closure?.date ?? (replacement && 'date' in replacement ? replacement.date : undefined);
    const cutoff = successor ? deposit.closedOn ?? getTodayLocalISO() : date ?? deposit.closedOn ?? getTodayLocalISO();
    const destination = replacement && 'destinationId' in replacement ? replacement.destinationId : undefined;
    const revised = {
      ...deposit,
      ...(replacement && 'start' in replacement && replacement),
      ...(successor && { start: date ?? deposit.start,
        terms: destination && destination !== deposit.accountId
          ? app.accounts.find(a => a.id === destination)?.fd ?? deposit.terms : deposit.terms }),
    };
    const choices = schedule(revised).filter(row => row.due <= cutoff);
    const value = command.type === 'correct' ? command.matches?.[id] : closure?.matches?.[id];
    function select(choice: string) {
      if (command.type === 'correct') {
        onReview({ ...command, matches: { ...command.matches, [id]: choice } });
      } else {
        onReview({ ...command, settlements: command.settlements.map(entry => entry === closure
          ? { ...entry, matches: { ...entry.matches, [id]: choice } } : entry) });
      }
    }
    return <label key={id} className="field-label">
      Match payment · {payment.due} · {money(payment.actualPaise ?? payment.estimatedPaise)}
      <select className="select-input" value={value ?? ''} onChange={e => select(e.target.value)}>
        <option value="" disabled>Choose a revised date</option>
        {choices.map(row => <option key={row.due} value={row.due}>{row.due}</option>)}
        <option value="separate">Keep separate</option>
        {!payment.manual && (payment.due > cutoff || (payment.actualDate && payment.actualDate > cutoff)) &&
          <option value="unpaid">Mark not paid</option>}
      </select>
    </label>;
  });
}

function DepositChanges({ next }: { next: FdState }) {
  const app = useApp();
  const previous = new Map(app.deposits.map(d => [d.id, d]));
  const current = new Map(next.deposits.map(d => [d.id, d]));
  const status = (d?: FdDeposit) => !d ? 'Removed' : d.reversedOn ? 'Reversed' : d.closedOn ? 'Closed' : 'Active';
  function terms(state: FdState, d: FdDeposit) {
    const { rateBps, termMonths, schedule, customMonths, recipientId } = d.terms;
    const payout = schedule === 'custom' ? 'Every ' + customMonths + ' months' : schedule;
    return [rateBps / 100 + '% p.a.', termMonths + ' months', payout,
      accountName(state, recipientId ?? d.accountId)].join(' · ');
  }
  return [...new Set([...previous.keys(), ...current.keys()])].map(id => {
    const old = previous.get(id);
    const updated = current.get(id);
    if (JSON.stringify(old) === JSON.stringify(updated)) return null;
    const deposit = updated ?? old!;
    const successor = next.transactions.some(tx => tx.fd?.kind === 'renewal' && tx.fd.linkedDepositId === id);
    const label = depositLabel(updated ? next : app, deposit);
    const oldTerms = old && terms(app, old);
    const newTerms = updated && terms(next, updated);
    return <div key={id}>
      <div>{successor ? 'Successor' : 'Deposit'} · {label}</div>
      {old && updated && status(old) !== status(updated) && <small>{status(old)} → {status(updated)}</small>}
      {!old && <small>New deposit · {status(updated)}</small>}
      {!updated && <small>Removed</small>}
      {oldTerms !== newTerms && <>
        {oldTerms && <small>Before · {oldTerms}</small>}
        {newTerms && <small>After · {newTerms}</small>}
      </>}
    </div>;
  });
}

function PaymentDetails({ state, payment, label }: { state: FdState; payment: FdPayment; label: string }) {
  const deposit = state.deposits.find(d => d.id === payment.depositId)!;
  const recipient = accountName(state, payment.recipientId ?? deposit.accountId);
  const status = payment.included && payment.status === 'confirmed'
    ? 'Confirmed (Already included)' : statuses[payment.status];
  return <>
    <small>{label} · {payment.actualDate ?? payment.due} · {recipient}</small>
    {payment.actualDate && payment.actualDate !== payment.due && <small>Due {payment.due}</small>}
    <div className="fd-line"><span>{status}</span>
      <b>{money(payment.actualPaise ?? payment.estimatedPaise)}</b>
    </div>
    {payment.note && <small>{payment.note}</small>}
  </>;
}

function Changes({ preview }: { preview: FdPreview }) {
  const app = useApp();
  const { next, changes, warnings } = preview;
  const accounts = new Set(changes.map(change => change.accountId));
  const before = new Map(app.transactions.map(tx => [tx.id, tx]));
  const after = new Map(next.transactions.map(tx => [tx.id, tx]));
  const transactions = [...new Set([...before.keys(), ...after.keys()])]
    .filter(id => JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id)));
  const oldPayments = new Map(app.payments.map(p => [p.id, p]));
  const newPayments = new Map(next.payments.map(p => [p.id, p]));
  const payments = [...new Set([...oldPayments.keys(), ...newPayments.keys()])]
    .filter(id => JSON.stringify(oldPayments.get(id)) !== JSON.stringify(newPayments.get(id)));
  const transactionLabels = {
    funding: 'Deposit', interest: 'Interest', renewal: 'Renewal', withdrawal: 'Withdrawal', reversal: 'Reversal',
  };
  const entries = transactions.map(id => {
    const old = before.get(id);
    const updated = after.get(id);
    const tx = updated ?? old!;
    for (const row of [old, updated]) {
      if (row) for (const effect of effects(row)) accounts.add(effect.accountId);
    }
    if (tx.fd?.paymentId && payments.includes(tx.fd.paymentId)) return null;
    const description = tx.fd ? transactionLabels[tx.fd.kind] : 'Manual deposit';
    return <div key={id}>
      {description} · {tx.date} · {money(tx.amountPaise)}
      {updated?.fd?.reversedOn ? <small>Reversed on {updated.fd.reversedOn}</small> :
        old && updated && <small>Previously {old.date} · {money(old.amountPaise)}</small>}
      {!updated && <small>Removed</small>}
      {tx.note && <small>{tx.note}</small>}
      {!!tx.fd?.differencePaise && <div className="fd-line">
        <span>Settlement difference</span><b>{money(tx.fd.differencePaise)}</b>
      </div>}
    </div>;
  });
  return <>
    {warnings.map(warning => <p key={warning} className="field-error">{warning}</p>)}
    <DepositChanges next={next} />
    {payments.map(id => {
      const old = oldPayments.get(id);
      const updated = newPayments.get(id);
      const p = updated ?? old!;
      const deposit = next.deposits.find(d => d.id === p.depositId) ?? app.deposits.find(d => d.id === p.depositId)!;
      accounts.add(deposit.accountId);
      accounts.add(p.recipientId ?? deposit.accountId);
      if (old) accounts.add(old.recipientId ?? deposit.accountId);
      return <div key={id}>
        {old && <PaymentDetails state={app} payment={old} label="Before" />}
        {updated ? <PaymentDetails state={next} payment={updated} label="After" /> : <small>Removed</small>}
      </div>;
    })}
    {entries}
    {next.deposits.map(deposit => {
      const tx = after.get(deposit.settlementId ?? '');
      if (!tx?.fd?.settlement || before.get(tx.id)?.fd?.settlement?.heldPaise !== tx.fd.settlement.heldPaise) return null;
      const previous = app.deposits.find(d => d.id === deposit.id);
      const difference = heldAmount(next, deposit) - tx.fd.settlement.heldPaise;
      if (!previous || heldAmount(app, previous) === heldAmount(next, deposit)) return null;
      return <div key={deposit.id} className="fd-line">
        <span>Difference from recorded settlement · {tx.date}</span>
        <b>{money(difference)}</b>
      </div>;
    })}
    <div className="fd-changes">
      {next.accounts.filter(a => accounts.has(a.id)).map(a => {
        const old = app.accounts.find(item => item.id === a.id);
        const current = old ? computeAccountBalancePaise(old, app.transactions) : 0;
        const result = computeAccountBalancePaise(a, next.transactions);
        return <div className="fd-line" key={a.id}>
          <span>{a.name}</span><b>{money(current)} → {money(result)}</b>
        </div>;
      })}
      <div className="fd-line">
        <span>Total Balance</span>
        <b>{money(computeTotalActiveBalancePaise(app.accounts, app.transactions))} → {' '}
          {money(computeTotalActiveBalancePaise(next.accounts, next.transactions))}</b>
      </div>
    </div>
  </>;
}
function formTitle(command: FdCommand) {
  switch (command.type) {
    case 'settle': return 'Settle fixed deposit';
    case 'closeEarly': return 'Early withdrawal';
    case 'correct': return 'depositId' in command ? 'Correct deposit' : 'Edit settlement';
    case 'payment': return 'Review payment';
    case 'link': return 'Link FD interest';
    case 'unlink': return 'Unlink FD interest';
    case 'reverse': return 'Reverse movement';
    case 'delete': return 'Delete deposit';
    default: return 'FD review';
  }
}

function ReviewFields({ command, ...props }: FieldsProps & { command: FdCommand }) {
  if (command.type === 'payment') return <PaymentForm command={command} {...props} />;
  if (command.type === 'closeEarly') return <EarlyForm command={command} {...props} />;
  if (command.type === 'correct' && 'depositId' in command) return <DepositForm command={command} {...props} />;
  if (command.type === 'settle' || command.type === 'correct') return <SettlementForm command={command} {...props} />;
  return null;
}

export function FdReviewDialog({ command, onClose }: { command: FdCommand; onClose: () => void }) {
  const app = useApp();
  return app.isLocked ? null : <UnlockedReview command={command} onClose={onClose} />;
}

function UnlockedReview({ command, onClose }: { command: FdCommand; onClose: () => void }) {
  const app = useApp();
  const [draft, setDraft] = useState<FdCommand | null>(() =>
    ['link', 'unlink', 'reverse', 'delete'].includes(command.type) ? command : null);
  const [unlinkChosen, setUnlinkChosen] = useState(command.type === 'unlink');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [original] = useState(() => app.previewFd({ type: 'catchUp' }).revision);
  const focus = useRef<HTMLDivElement>(null);
  const reviewing = draft !== null;
  const stale = useMemo(() => app.previewFd({ type: 'catchUp' }).revision !== original, [app.previewFd, original]);
  const result = useMemo(() => {
    if (!draft || stale) return null;
    try {
      return { preview: app.previewFd(draft) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Unable to review these changes.' };
    }
  }, [app.previewFd, draft, stale]);
  const preview = result?.preview;
  const unresolved = preview?.unresolved ?? [];
  const invalid = stale || failed;
  const blocked = invalid || !preview || unresolved.length > 0 || (draft?.type === 'unlink' && !unlinkChosen);

  useEffect(() => {
    if (reviewing) focus.current?.focus();
  }, [reviewing]);

  function onReview(next: FdCommand) {
    setDraft(next);
    setError('');
    setUnlinkChosen(next.type === 'unlink' && draft?.type === 'unlink');
  }

  async function confirm() {
    if (!draft || !preview || blocked || saving) return;
    setSaving(true);
    try {
      await app.commitFd(draft, preview.revision);
      onClose();
      if (draft.type === 'payment') {
        const previous = manualMatches(app, draft.paymentId);
        const match = manualMatches(preview.next, draft.paymentId).find(tx => !previous.some(old => old.id === tx.id));
        if (match) app.setFdReview({ type: 'link', paymentId: draft.paymentId, transactionId: match.id });
      }
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  const linking = draft?.type === 'link' || draft?.type === 'unlink';
  return <DialogShell title={formTitle(draft ?? command)} onCancel={() => { if (!saving) onClose(); }}>
    <div className="form-stack fd-review" ref={focus} tabIndex={-1}>
      {!invalid && !draft && <ReviewFields command={command} onReview={onReview} onError={setError} />}
      {saving && <p role="status">Saving changes…</p>}
      {!saving && !invalid && draft && <>
        {linking && <LinkChoices command={draft} onReview={onReview} chosen={unlinkChosen} />}
        {(draft.type === 'correct' || draft.type === 'closeEarly') &&
          <MatchChoices command={draft} unresolved={unresolved} onReview={onReview} />}
        {unresolved.length > 0 && !linking && <p className="field-hint">
          Resolve each payment before saving. If a receipt falls after closure, review it separately first.
        </p>}
        {preview && !blocked && <Changes preview={preview} />}
      </>}
      {!saving && (error || result?.error || invalid) && <p role="alert" className="field-error">
        {invalid ? 'The changes could not be saved. Close this review and check the latest records.'
          : error || result?.error}
      </p>}
      <div className="row-gap-8">
        {draft && <button type="button" className="btn btn-primary btn-sm" disabled={blocked || saving}
          onClick={() => void confirm()}>Confirm changes</button>}
        {!invalid && draft && ['payment', 'settle', 'correct', 'closeEarly'].includes(command.type) &&
          <button type="button" className="btn btn-secondary btn-sm" disabled={saving}
            onClick={() => { setDraft(null); setError(''); }}>Back</button>}
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose} disabled={saving}>
          {draft?.type === 'link' ? 'Keep both' : 'Cancel'}
        </button>
        {app.hasPin && <button type="button" className="btn btn-secondary btn-sm" disabled={saving}
          onClick={() => app.lockApp('Financial details locked.')}>Lock financial details</button>}
      </div>
    </div>
  </DialogShell>;
}

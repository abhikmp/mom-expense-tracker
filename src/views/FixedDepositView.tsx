import { useState } from 'react';
import { Banners } from '../components/Banners';
import { FdFundingForm } from '../components/FdFundingForm';
import { FdPassbook } from '../components/FdPassbook';
import { LockedCard } from '../components/LockedCard';
import { TopBar } from '../components/TopBar';
import { computeAccountBalancePaise, computeTotalActiveBalancePaise } from '../domain/calculations';
import { heldAmount } from '../components/FdReviewDialog';
import { getTodayLocalISO } from '../domain/dates';
import { anniversary, estimate } from '../domain/fdInterest';
import { maturities } from '../domain/fdLedger';
import type { FdDeposit } from '../domain/fdTypes';
import { formatRupees as money } from '../domain/money';
import { useApp } from '../state/AppContext';

function dateLabel(date: string) {
  return new Date(date).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

export function outstanding(deposits: FdDeposit[], accountId: string) {
  const rows = deposits.filter(d => d.accountId === accountId && !d.closedOn)
    .map(deposit => ({ deposit, ...estimate(deposit) }));
  return {
    rows,
    interest: rows.reduce((sum, row) => sum + row.interestPaise, 0),
    principal: rows.reduce((sum, row) => sum + row.deposit.principalPaise, 0),
  };
}

export function MaturityNotices({ accountId }: { accountId?: string }) {
  const app = useApp();
  if (app.isLocked) return null;
  return maturities(app, getTodayLocalISO()).filter(d => !accountId || d.accountId === accountId).map(d => {
    const account = app.accounts.find(a => a.id === d.accountId);
    const amountPaise = heldAmount(app, d);
    return (
      <section className="card fd-notice" key={d.id}>
        <b>FD matured · {dateLabel(anniversary(d.start, d.terms.termMonths))}</b>
        <div>{account?.name} · {money(amountPaise)}</div>
        <button type="button" className="btn btn-primary btn-sm"
          onClick={() => app.setFdReview({ type: 'settle', depositId: d.id, amountPaise, destinationId: '' })}>
          Withdraw or reinvest
        </button>
        {!accountId && <button type="button" className="btn btn-secondary btn-sm"
          onClick={() => app.openFixedDeposit(d.accountId)}>View fixed deposit</button>}
      </section>
    );
  });
}

export function FixedDepositView() {
  const app = useApp();
  const account = app.accounts.find(a => a.fd && !a.deleted && !a.archived && a.id === app.selectedBankId);
  return (
    <>
      <TopBar title="Fixed deposits" showBack showLock />
      <div className="phone-scroll">
        <Banners />
        {app.isLocked ? (
          <LockedCard title="Fixed deposits are locked" copy="Unlock to view fixed deposits."
            onUnlock={() => app.openPinModal('unlock')} />
        ) : account ? (
          <DepositDetails key={account.id} accountId={account.id} />
        ) : (
          <button type="button" className="btn btn-secondary" onClick={() => app.navigate('home')}>
            Back to Home
          </button>
        )}
      </div>
    </>
  );
}

function DepositDetails({ accountId }: { accountId: string }) {
  const app = useApp();
  const [mode, setMode] = useState<'add' | 'new' | 'passbook' | 'summary'>('summary');
  const schemes = app.accounts.filter(a => a.fd && !a.deleted && !a.archived);
  const account = schemes.find(a => a.id === accountId)!;
  const terms = account.fd!;
  const { rows, principal, interest } = outstanding(app.deposits, accountId);
  const payments = app.payments.filter(p => rows.some(row => row.deposit.id === p.depositId));
  const credited = payments.filter(p => p.status !== 'pending' && p.status !== 'unpaid')
    .reduce((sum, p) => sum + (p.actualPaise ?? p.estimatedPaise), 0);
  const pending = payments.filter(p => p.status === 'pending')
    .reduce((sum, p) => sum + p.estimatedPaise, 0);
  const early = rows.filter(({ deposit }) =>
    anniversary(deposit.start, deposit.terms.termMonths) > getTodayLocalISO());
  const schedule = terms.schedule === 'custom' ? 'Every ' + terms.customMonths + ' months'
    : terms.schedule === 'maturity' ? 'At maturity' : terms.schedule;

  if (mode === 'add' || mode === 'new') {
    return (
      <section className="card">
        <h2>{mode === 'add' ? 'Add money' : 'New FD'}</h2>
        <FdFundingForm accountId={mode === 'add' ? accountId : undefined} setup={mode === 'new'}
          onClose={() => setMode('summary')} />
      </section>
    );
  }
  return (
    <>
      <section className="card fd-line">
        <span>Total Balance</span>
        <b>{money(computeTotalActiveBalancePaise(app.accounts, app.transactions))}</b>
      </section>
      <MaturityNotices accountId={accountId} />
      <section className="card fd-hero">
        <div className="fd-line">
          <select className="select-input" aria-label="Fixed deposit" value={accountId}
            onChange={event => app.openFixedDeposit(event.target.value)}>
            {schemes.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <button type="button" className="btn btn-sm" onClick={() => setMode('new')}>New FD</button>
        </div>
        <div className="fd-line"><span>FD balance</span>
          <strong>{money(computeAccountBalancePaise(account, app.transactions))}</strong>
        </div>
        <div className="fd-line"><span>Estimated interest earned</span><b>{money(interest)}</b></div>
        <div className="fd-line"><span>Credited to date</span><b>{money(credited)}</b></div>
        {pending > 0 && <div className="fd-line"><span>Pending</span><b>{money(pending)}</b></div>}
        <div className="fd-terms">
          <span>{terms.rateBps / 100}% p.a.</span><span>{schedule}</span><span>{terms.termMonths} mo. term</span>
        </div>
        <button type="button" className="btn fd-add" onClick={() => setMode('add')}>Add money</button>
      </section>
      <section className="card fd-ledger">
        <div className="card-header">
          <h2>{mode === 'passbook' ? 'Passbook' : 'Deposit summary'}</h2>
          <button type="button" className="btn btn-secondary btn-sm"
            onClick={() => setMode(mode === 'passbook' ? 'summary' : 'passbook')}>
            {mode === 'passbook' ? 'Summary' : 'View passbook'}
          </button>
        </div>
        {mode === 'passbook' ? <FdPassbook accountId={accountId} /> : rows.length ? (
          <table>
            <thead><tr><th>Added</th><th>Principal</th><th>Months</th><th>Est. interest</th></tr></thead>
            <tbody>
              {rows.map(({ deposit, months, interestPaise }) => (
                <tr key={deposit.id}>
                  <td>{dateLabel(deposit.start)}</td><td>{money(deposit.principalPaise)}</td>
                  <td>{Number(months.toFixed(2))}</td><td>{money(interestPaise)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr><th>Total</th><td>{money(principal)}</td><td /><td>{money(interest)}</td></tr></tfoot>
          </table>
        ) : <p>No active deposits</p>}
        {mode === 'summary' && early.length > 0 && (
          <button type="button" className="btn btn-secondary btn-sm fd-action"
            onClick={() => app.setFdReview({ type: 'closeEarly', settlements: early.map(({ deposit }) => ({
              depositId: deposit.id, amountPaise: heldAmount(app, deposit), destinationId: '',
            })) })}>
            Early withdrawal
          </button>
        )}
      </section>
    </>
  );
}

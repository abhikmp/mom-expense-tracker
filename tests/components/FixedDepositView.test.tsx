import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { AppShell } from '../../src/App';
import { fund, postDue } from '../../src/domain/fdLedger';
import { review } from '../../src/domain/fdReview';
import type { FdState } from '../../src/domain/fdTypes';
import { hashSecret } from '../../src/security/crypto';
import { AppProvider, useApp } from '../../src/state/AppContext';
import { openAppDb, saveSecurityRecord } from '../../src/storage/db';
import { annual50k, october40k, monthly50k } from '../domain/fdFixtures';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Unlock() {
  const app = useApp();
  return <button onClick={() => void app.verifyPinAndUnlock('1234')}>Test unlock</button>;
}

it('groups balances, switches FD summaries and protects the passbook on lock', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 2, 31, 12));
  const user = userEvent.setup();
  const dbName = 'fd-home-' + crypto.randomUUID();
  const db = await openAppDb(dbName);
  const today = '2027-03-31';
  const monthly = {
    ...monthly50k, accountId: 'hdfc', principalPaise: 6_000_000,
    terms: { ...monthly50k.terms, rateBps: 660, recipientId: 'savings' },
  };
  const base = { archived: false, createdAt: '2026-04-01T00:00:00Z', startingBalancePaise: 0 };
  const accounts = [
    { ...base, id: 'sbi', name: 'SBI Savings', startingBalancePaise: 12_500_000 },
    { ...base, id: 'savings', name: 'HDFC Savings', startingBalancePaise: 5_837_000 },
    { ...base, id: 'fd', name: 'SBI Fixed Deposit', fd: annual50k.terms },
    { ...base, id: 'hdfc', name: 'HDFC Fixed Deposit', fd: monthly.terms },
  ];
  const funded = [annual50k, october40k, monthly].reduce(
    (current, deposit) => fund(current, { deposit }, today),
    { accounts, deposits: [], payments: [], transactions: [] } as FdState
  );
  const state = postDue(funded, today);
  for (const payment of state.payments) await db.put('payments', payment);
  for (const account of accounts) await db.put('accounts', account);
  for (const deposit of state.deposits) await db.put('deposits', deposit);
  for (const tx of state.transactions) await db.put('transactions', tx);
  const pinHash = await hashSecret('1234');
  await saveSecurityRecord(db, { key: 'lock', pinHash, masterPasswordHash: pinHash, updatedAt: today });
  db.close();
  render(<AppProvider dbName={dbName}><Unlock /><AppShell /></AppProvider>);
  await user.click(await screen.findByText('Test unlock'));
  await screen.findByText('Total Balance');
  expect(screen.getByText('₹3,37,000')).toBeVisible();
  expect(screen.getByText('₹1,87,000')).toBeVisible();
  expect(screen.getByText('₹1,50,000')).toBeVisible();
  const balances = within(screen.getByRole('region', { name: 'Total and Bank Account Balances' }));
  expect(balances.getByText('SBI Savings')).not.toBeVisible();
  await user.click(balances.getByText('Savings'));
  await user.click(balances.getByText('Fixed deposits'));
  expect(balances.getByText('SBI Savings')).toBeVisible();
  expect(balances.getByText('SBI Fixed Deposit')).toBeVisible();
  expect(balances.getByText('Est. ₹4,883.06')).toBeVisible();
  await user.click(balances.getByText('SBI Fixed Deposit'));
  expect(screen.getByRole('heading', { name: 'Deposit summary' })).toBeVisible();
  expect(within(screen.getByRole('table')).getByText('₹4,883.06')).toBeVisible();
  expect(screen.getByText('Credited to date')).toBeVisible();
  expect(screen.queryByText('Next payout dates')).not.toBeInTheDocument();
  await user.click(screen.getByText('View passbook'));
  expect(screen.getByRole('heading', { name: 'Passbook' })).toBeVisible();
  await user.selectOptions(screen.getByLabelText('Fixed deposit'), 'hdfc');
  expect(screen.getByRole('heading', { name: 'Deposit summary' })).toBeVisible();
  expect(within(screen.getByText('Credited to date').parentElement!).getByText('₹3,630')).toBeVisible();
  await user.click(screen.getByText('View passbook'));
  const credit = screen.getAllByText('Interest credited')[0];
  await user.click(credit);
  expect(within(credit.closest('details')!).getByText('Scheduled credit')).toBeVisible();
  await user.click(screen.getByText('Summary'));
  await user.click(screen.getByLabelText('Lock financial details'));
  expect(screen.queryByText('₹3,37,000')).not.toBeInTheDocument();
  expect(screen.queryByText('₹3,630')).not.toBeInTheDocument();
});

async function renderReviewedDeposit(renew: boolean) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 3, 11, 12));
  const today = '2027-04-11';
  const dbName = 'fd-review-' + crypto.randomUUID();
  const db = await openAppDb(dbName);
  const account = {
    id: 'fd', name: 'SBI FD', fd: annual50k.terms, startingBalancePaise: 0,
    archived: false, createdAt: '2026-04-01T00:00:00Z',
  };
  const funded = fund({ accounts: [account], deposits: [], payments: [], transactions: [] },
    { deposit: annual50k }, today);
  const matured = postDue(funded, today);
  const beforeReview = renew ? matured : review(matured, {
    type: 'payment', paymentId: matured.payments[0].id, status: 'confirmed',
    included: false, actualPaise: 340_000, note: 'Bank adjustment',
  }, today).next;
  const state = review(beforeReview, renew ? {
    type: 'settle', depositId: annual50k.id, date: '2027-04-01', amountPaise: 5_350_000,
    destinationId: account.id, renewal: { deposit: october40k },
  } : { type: 'reverse', depositId: annual50k.id }, today).next;
  if (!renew) {
    expect(state.payments[0].status).toBe('unpaid');
    expect(state.transactions.find(tx => tx.fd?.paymentId)?.fd?.reversedOn).toBe(today);
  }
  await db.put('accounts', account);
  for (const deposit of state.deposits) await db.put('deposits', deposit);
  for (const payment of state.payments) await db.put('payments', payment);
  for (const tx of state.transactions) await db.put('transactions', tx);
  db.close();
  render(<AppProvider dbName={dbName}><AppShell /></AppProvider>);
  return userEvent.setup();
}

it('shows a single neutral same-scheme renewal and the successor estimate', async () => {
  const user = await renderReviewedDeposit(true);
  function checkRenewal() {
    const row = screen.getByRole('button', { name: /FD renewal/ });
    const amount = row.querySelector('.tx-amount');
    expect(amount).toHaveTextContent(/^₹0$/);
    expect(amount).not.toHaveClass('tx-amount-positive');
    return row;
  }
  await screen.findByText('FD renewal');
  checkRenewal();
  await user.click(screen.getByText('Show All →'));
  await user.click(checkRenewal());
  await user.click(screen.getByText('View passbook'));
  await user.click(screen.getByText('Renewal'));
  expect(screen.getByText('0.33 months · Estimated interest ₹104.03')).toBeVisible();
});

it('keeps the original scheduled credit and its reversal in the passbook', async () => {
  const user = await renderReviewedDeposit(false);
  await user.click(await screen.findByText('Fixed deposits', { selector: 'summary span' }));
  await user.click(screen.getByText('SBI FD', { selector: '.account-name' }));
  await user.click(screen.getByText('View passbook'));
  expect(screen.queryByText('Retained opening interest')).not.toBeInTheDocument();
  const credit = screen.getByText('Interest credited').closest('.fd-event')!;
  expect(credit).toHaveTextContent('Reversed');
  expect(credit).toHaveTextContent('₹3,400');
  await user.click(screen.getByText('Interest credited'));
  expect(within(credit).getByText(/Estimated ₹3,500/)).toBeVisible();
  expect(within(credit).getByText(/Confirmed.*₹3,400.*Bank adjustment/)).toBeVisible();
  const reversal = screen.getAllByText('Reversal').find(row => row.closest('.fd-event')?.textContent?.includes('₹3,400'));
  expect(reversal).toBeVisible();
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { AppShell } from '../../src/App';
import { fund, postDue } from '../../src/domain/fdLedger';
import { review } from '../../src/domain/fdReview';
import type { FdDeposit, FdState } from '../../src/domain/fdTypes';
import { hashSecret } from '../../src/security/crypto';
import { AppProvider, useApp } from '../../src/state/AppContext';
import { openAppDb, saveSecurityRecord } from '../../src/storage/db';
import { annual50k, monthly50k } from '../domain/fdFixtures';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const today = '2027-04-11';
const monthly = {
  ...monthly50k, start: '2027-03-01', principalPaise: 6_000_000,
  terms: { ...monthly50k.terms, rateBps: 660, recipientId: 'savings' },
};

async function setup(deposit: FdDeposit, options: {
  manual?: boolean | number; pin?: boolean; closed?: boolean; archived?: boolean;
  included?: boolean; duplicate?: boolean; confirmed?: boolean;
} = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 3, 11, 12));
  const dbName = 'fd-dialog-' + crypto.randomUUID();
  const db = await openAppDb(dbName);
  const base = { archived: false, createdAt: '2026-04-01T00:00:00Z', startingBalancePaise: 0 };
  const accounts = [
    { ...base, id: 'savings', name: 'Savings bank' },
    { ...base, id: 'other', name: 'Other bank' },
    { ...base, id: 'fd', name: 'SBI FD', fd: deposit.terms },
  ];
  const state: FdState = { accounts, deposits: [], payments: [], transactions: [] };
  let posted = postDue(fund(state, { deposit }, today), today);
  if (options.duplicate) {
    const second = { ...deposit, id: 'top-up', fundingId: 'top-up-funding' };
    posted = postDue(fund(posted, { deposit: second }, today), today);
  }
  if (options.included || options.confirmed) {
    for (const payment of posted.payments) {
      posted = review(posted, { type: 'payment', paymentId: payment.id, status: 'confirmed',
        included: !!options.included }, today).next;
    }
  }
  if (options.manual) {
    posted.transactions.push({
      ...posted.transactions[1], id: 'manual', fd: undefined, note: 'Bank credit', mode: 'Cash',
      amountPaise: typeof options.manual === 'number' ? options.manual : posted.transactions[1].amountPaise,
    });
  }
  if (options.closed) {
    posted = review(posted, { type: 'settle', depositId: deposit.id, destinationId: 'savings',
      amountPaise: 5_350_000 }, today).next;
  }
  if (options.archived) accounts[0].archived = true;
  for (const account of accounts) await db.put('accounts', account);
  for (const row of posted.deposits) await db.put('deposits', row);
  for (const row of posted.payments) await db.put('payments', row);
  for (const row of posted.transactions) await db.put('transactions', row);
  if (options.pin) {
    const pinHash = await hashSecret('1234');
    await saveSecurityRecord(db, { key: 'lock', pinHash, masterPasswordHash: pinHash, updatedAt: today });
  }
  db.close();
  const user = userEvent.setup();
  let app!: ReturnType<typeof useApp>;
  function Harness() {
    app = useApp();
    return <>
      {options.pin && <button onClick={() => void app.verifyPinAndUnlock('1234')}>Test unlock</button>}
      <AppShell />
    </>;
  }
  render(<AppProvider dbName={dbName}><Harness /></AppProvider>);
  await waitFor(() => expect(app.loading).toBe(false));
  if (options.pin) await user.click(screen.getByText('Test unlock'));
  await screen.findByText('Total Balance');
  const commitFd = vi.spyOn(app, 'commitFd');
  const click = (name: string) => user.click(screen.getByRole('button', { name }));
  const passbook = async () => {
    await user.click(screen.getByText('Fixed deposits', { selector: 'summary span' }));
    await user.click(screen.getByText('SBI FD', { selector: '.account-name' }));
    await click('View passbook');
  };
  return { user, click, passbook, commitFd, dbName, get app() { return app; } };
}

async function confirmAndWait(click: (name: string) => Promise<void>) {
  await click('Confirm changes');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
}

it('leaves matured funds in place when a notice is dismissed', async () => {
  const { click, commitFd, passbook } = await setup(annual50k);
  expect(screen.getByText('Withdraw or reinvest')).toBeVisible();
  await click('Withdraw or reinvest');
  expect(screen.getByLabelText('Settlement date')).toHaveValue(today);
  expect(screen.getByLabelText('Settlement date')).toHaveAttribute('min', '2027-04-01');
  expect(screen.getByLabelText('Settlement date')).toHaveAttribute('max', today);
  await click('Cancel');
  expect(commitFd).not.toHaveBeenCalled();
  expect(screen.queryByText(/catch-up payments/i)).not.toBeInTheDocument();
  await passbook();
  expect(screen.getByText('Withdraw or reinvest')).toBeVisible();
  expect(screen.queryByText('Renewal')).not.toBeInTheDocument();
});

it('shows actual and estimated interest and removes the credit when marked pending', async () => {
  const { click, user, passbook } = await setup(monthly);
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  await user.selectOptions(screen.getByLabelText('Status'), 'confirmed');
  fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: '300' } });
  await click('Review changes');
  expect(screen.getByText('₹300')).toBeVisible();
  expect(within(screen.getByRole('dialog')).getByText('₹330')).toBeVisible();
  await confirmAndWait(click);
  await screen.findByText('Received ₹300');
  await click('Review payment');
  await user.selectOptions(screen.getByLabelText('Status'), 'pending');
  await click('Review changes');
  await confirmAndWait(click);
  await screen.findByText('Interest pending');
  await click('Summary');
  expect(screen.getByText('Pending')).toBeVisible();
  expect(within(screen.getByText('Pending').parentElement!).getByText('₹330')).toBeVisible();
});

it('requires a balance source before linking and an explicit decision before unlinking', async () => {
  const { click, user, passbook } = await setup(monthly, { manual: true });
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  await click('Link deposit');
  expect(screen.getByRole('button', { name: 'Confirm changes' })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('Balance source'), 'manual');
  await confirmAndWait(click);
  await screen.findByText('Confirmed');
  await click('Review payment');
  await click('Unlink payment');
  expect(screen.getByLabelText('Unlink choice')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Confirm changes' })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('Unlink choice'), 'pending');
  await confirmAndWait(click);
  await screen.findByText('Interest pending');
  expect(screen.getByText('₹60,330')).toBeVisible();
});

it('shows the full selected receipt and its stable reference in both manual deposit selectors', async () => {
  const { app, click, user, passbook } = await setup(monthly, { manual: true });
  await act(async () => {
    await app.recordTransaction({ type: 'deposit', direction: 'incoming', accountId: 'savings',
      date: '2027-04-01', amountPaise: 33000, mode: 'Cash', categoryId: null, note: 'Bank credit' });
  });
  await screen.findByText('Keep both');
  await click('Keep both');
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  const selector = screen.getByLabelText('Matching deposit');
  const options = within(selector).getAllByRole('option') as HTMLOptionElement[];
  expect(options).toHaveLength(2);
  for (const option of options) {
    expect(option).toHaveTextContent('Ref ' + option.value);
    await user.selectOptions(selector, option.value);
    expect(screen.getByText(option.textContent!, { selector: 'p' })).toBeVisible();
  }
  await click('Link deposit');
  const linkSelector = screen.getByLabelText('Matching deposit');
  expect(linkSelector).toHaveValue(options[1].value);
  await user.selectOptions(linkSelector, options[0].value);
  expect(screen.getByText(options[0].textContent!, { selector: 'p' })).toBeVisible();
  expect(within(linkSelector).getAllByRole('option').map(option => option.textContent))
    .toEqual(options.map(option => option.textContent));
});

it('does not report a stale preview when saved records arrive before the dialog closes', async () => {
  const flow = await setup(annual50k);
  const { click, user } = flow;
  await click('Withdraw or reinvest');
  await user.selectOptions(screen.getByLabelText('Savings destination'), 'savings');
  await click('Review changes');
  const save = flow.app.commitFd;
  let finish!: () => void;
  const delay = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(flow.app, 'commitFd').mockImplementation(async (command, revision) => {
    await save(command, revision);
    await delay;
  });
  await click('Confirm changes');
  await screen.findByText('FD withdrawal');
  try {
    expect(screen.getByRole('button', { name: 'Confirm changes' })).toBeDisabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  } finally {
    finish();
  }
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it('warns that a settled deposit needs separate review when the credit changes', async () => {
  const { click, user, passbook } = await setup(annual50k, { closed: true });
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  await user.selectOptions(screen.getByLabelText('Status'), 'pending');
  await click('Review changes');
  expect(within(screen.getByRole('dialog')).getByText('Review settlement')).toBeVisible();
  expect(screen.getByText('Negative balance')).toBeVisible();
  expect(within(screen.getByRole('dialog')).getByText('-₹3,500')).toBeVisible();
  await click('Cancel');
  expect(screen.getByText('Interest credited')).toBeVisible();
});

it('closes a preview on lock and keeps the maturity prompt private', async () => {
  const { click, user, commitFd } = await setup(annual50k, { pin: true });
  await click('Withdraw or reinvest');
  await user.selectOptions(screen.getByLabelText('Savings destination'), 'savings');
  await click('Review changes');
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Lock financial details' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.queryByText('Withdraw or reinvest')).not.toBeInTheDocument();
  expect(commitFd).not.toHaveBeenCalled();
});

it('blocks a stale settlement preview after the calendar date rolls over', async () => {
  const { click, user, dbName } = await setup(annual50k);
  await click('Withdraw or reinvest');
  await user.selectOptions(screen.getByLabelText('Savings destination'), 'savings');
  await click('Review changes');
  vi.setSystemTime(new Date(2027, 3, 12, 12));
  await click('Confirm changes');
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: 'Confirm changes' })).toBeDisabled();
  const db = await openAppDb(dbName);
  expect((await db.get('deposits', annual50k.id))?.closedOn).toBeUndefined();
  db.close();
});

it('renews on the selected date, then reverses the linked movement as one operation', async () => {
  const { click, user, passbook, dbName } = await setup(annual50k);
  await click('Withdraw or reinvest');
  await user.selectOptions(screen.getByLabelText('Action'), 'renew');
  fireEvent.change(screen.getByLabelText('Settlement date'), { target: { value: '2027-04-02' } });
  await click('Review changes');
  await confirmAndWait(click);
  await screen.findByText('FD renewal');
  const db = await openAppDb(dbName);
  expect((await db.getAll('deposits')).find(d => d.id !== annual50k.id)?.start).toBe('2027-04-02');
  db.close();
  await passbook();
  await user.click(screen.getByText('Renewal'));
  await click('Reverse settlement');
  expect(screen.getByText('Review reversal')).toBeVisible();
  expect(within(screen.getByRole('dialog')).getByText(/Successor.*2027-04-02.*₹53,500/)).toBeVisible();
  expect(screen.getByText(/Active → Reversed/)).toBeVisible();
  await confirmAndWait(click);
  await screen.findByText('Withdraw or reinvest');
  expect(screen.getByText('Reversal')).toBeVisible();
});

it('deletes an uncredited deposit with an Undo that restores its funding and principal', async () => {
  const { click, user, passbook } = await setup({ ...annual50k, start: today });
  await passbook();
  await user.click(screen.getByText('Deposit'));
  await click('Delete deposit');
  await confirmAndWait(click);
  await screen.findByText('Undo');
  await click('Undo');
  await screen.findByText('Deposit');
  expect(screen.getByText('₹50,000', { selector: '.fd-hero strong' })).toBeVisible();
});

it('corrects a deposit after resolving an ambiguous payment date', async () => {
  const { click, user, passbook } = await setup(monthly);
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  await user.selectOptions(screen.getByLabelText('Status'), 'confirmed');
  await click('Review changes');
  await confirmAndWait(click);
  await screen.findByText('Confirmed');
  await user.click(screen.getByText('Deposit'));
  await click('Correct deposit');
  fireEvent.change(screen.getByLabelText('Date added'), { target: { value: '2027-03-02' } });
  await click('Review changes');
  expect(screen.getByRole('button', { name: 'Confirm changes' })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText(/Match payment/), '2027-04-02');
  expect(screen.getByLabelText(/Match payment/)).toHaveValue('2027-04-02');
  await confirmAndWait(click);
  await screen.findByText(/Due 2027-04-02/);
});

it('allows early withdrawal with a difference and preserves the actual date', async () => {
  const { user, click, dbName } = await setup(monthly);
  await user.click(screen.getByText('Fixed deposits', { selector: 'summary span' }));
  await user.click(screen.getByText('SBI FD', { selector: '.account-name' }));
  await click('Early withdrawal');
  await user.selectOptions(screen.getByLabelText('Savings destination'), 'savings');
  fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: '59000' } });
  await click('Review changes');
  expect(screen.getByText('-₹1,000')).toBeVisible();
  await confirmAndWait(click);
  await screen.findByText('No active deposits');
  const db = await openAppDb(dbName);
  expect((await db.get('deposits', monthly.id))?.closedOn).toBe(today);
  db.close();
});

it('allows pending after closure and requires a Savings recipient for a later receipt', async () => {
  const { click, user, passbook } = await setup(annual50k, { closed: true });
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  await user.selectOptions(screen.getByLabelText('Status'), 'pending');
  await click('Review changes');
  await confirmAndWait(click);
  await screen.findByText('Interest pending');
  await click('Review payment');
  await user.selectOptions(screen.getByLabelText('Status'), 'confirmed');
  expect(screen.getByLabelText('Recipient')).toHaveValue('');
  await user.selectOptions(screen.getByLabelText('Recipient'), 'other');
  await click('Review changes');
  await confirmAndWait(click);
  await screen.findByText('Interest credited');
  expect(screen.getByText(/SBI FD → Other bank/)).toBeVisible();
});

it('keeps the original archived destination when changing status to not paid', async () => {
  const { click, user, passbook } = await setup({
    ...annual50k, terms: { ...annual50k.terms, recipientId: 'savings' },
  }, { archived: true });
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  await user.selectOptions(screen.getByLabelText('Status'), 'unpaid');
  await click('Review changes');
  await confirmAndWait(click);
  await screen.findByText('Interest not paid');
  expect(screen.getByText(/SBI FD → Savings bank/)).toBeVisible();
});

it('offers a matching manual entry and keeps both if declined', async () => {
  const { click, app } = await setup(monthly);
  await act(async () => {
    await app.recordTransaction({ type: 'deposit', direction: 'incoming', accountId: 'savings',
      date: '2027-04-01', amountPaise: 33000, mode: 'Cash', categoryId: null, note: 'Bank receipt' });
  });
  await screen.findByText('Keep both');
  await click('Keep both');
  expect(screen.getByText('₹60,660')).toBeVisible();
  expect(screen.getByText('FD interest')).toBeVisible();
  expect(screen.getByText('Cash Deposit')).toBeVisible();
});

it.each(['note', 'amount'])('keeps a confirmed included credit out of the balance on a %s edit', async field => {
  const { user, passbook, click, dbName } = await setup(monthly, { included: true });
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  if (field === 'note') await user.type(screen.getByLabelText('Note'), 'Verified');
  else fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: '300' } });
  await click('Review changes');
  await confirmAndWait(click);
  expect(within(screen.getByText('Total Balance').parentElement!).getByText('₹60,000')).toBeVisible();
  const db = await openAppDb(dbName);
  const [payment] = await db.getAll('payments');
  expect(payment).toMatchObject({ included: true, status: 'confirmed',
    actualPaise: field === 'amount' ? 30000 : 33000, note: field === 'note' ? 'Verified' : '' });
  expect(await db.getAll('transactions')).toHaveLength(1);
  db.close();
});

it('shows before and after terms even when funding and balances stay unchanged', async () => {
  const { user, passbook, click } = await setup({ ...annual50k, start: today });
  await passbook();
  await user.click(screen.getByText('Deposit'));
  await click('Correct deposit');
  await user.click(screen.getByLabelText('Correct mistaken terms'));
  fireEvent.change(screen.getByLabelText('Annual rate (%)'), { target: { value: '8' } });
  fireEvent.change(screen.getByLabelText('Term (months)'), { target: { value: '24' } });
  await click('Review changes');
  expect(screen.getByText(/7%.*12 months/)).toBeVisible();
  expect(screen.getByText(/8%.*24 months/)).toBeVisible();
});

it('shows both receipt dates and recipients, then offers a second explicit link review', async () => {
  const { user, passbook, click, dbName } = await setup(monthly, { manual: 30000 });
  await passbook();
  await user.click(screen.getByText('Interest credited'));
  await click('Review payment');
  await user.selectOptions(screen.getByLabelText('Status'), 'confirmed');
  fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: '300' } });
  fireEvent.change(screen.getByLabelText('Payment date'), { target: { value: '2027-04-02' } });
  await user.selectOptions(screen.getByLabelText('Recipient'), 'other');
  await click('Review changes');
  const preview = within(screen.getByRole('dialog'));
  expect(preview.getByText(/2027-04-01.*Savings bank/)).toBeVisible();
  expect(preview.getByText(/2027-04-02.*Other bank/)).toBeVisible();
  await click('Back');
  await user.selectOptions(screen.getByLabelText('Status'), 'confirmed');
  fireEvent.change(screen.getByLabelText('Amount (₹)'), { target: { value: '300' } });
  await click('Review changes');
  await click('Confirm changes');
  await screen.findByText('Keep both');
  expect(screen.getByRole('button', { name: 'Confirm changes' })).toBeDisabled();
  const db = await openAppDb(dbName);
  expect((await db.get('transactions', 'manual'))?.fd).toBeUndefined();
  await user.selectOptions(screen.getByLabelText('Balance source'), 'manual');
  await confirmAndWait(click);
  expect((await db.get('transactions', 'manual'))?.fd?.kind).toBe('interest');
  db.close();
});

it('distinguishes equal payouts from same-day top-ups in the same FD', async () => {
  const { app } = await setup(monthly, { duplicate: true });
  await act(async () => {
    await app.recordTransaction({ type: 'deposit', direction: 'incoming', accountId: 'savings',
      date: '2027-04-01', amountPaise: 33000, mode: 'Cash', categoryId: null, note: 'Bank receipt' });
  });
  const choices = within(screen.getByLabelText('Matching payment')).getAllByRole('option');
  expect(choices).toHaveLength(2);
  expect(choices[0]).toHaveTextContent(/2027-03-01.*₹60,000/);
  expect(choices[1]).toHaveTextContent(/2027-03-01.*₹60,000/);
  expect(choices[0].textContent).not.toEqual(choices[1].textContent);
});

it('lets a user resolve a collision by editing the first match in place', async () => {
  const { user, passbook, click } = await setup({ ...monthly, start: '2027-02-01' }, { confirmed: true });
  await passbook();
  await user.click(screen.getByText('Deposit'));
  await click('Correct deposit');
  fireEvent.change(screen.getByLabelText('Date added'), { target: { value: '2027-02-02' } });
  await click('Review changes');
  const first = screen.getByLabelText(/Match payment.*2027-03-01/);
  const second = screen.getByLabelText(/Match payment.*2027-04-01/);
  await user.selectOptions(first, '2027-03-02');
  await user.selectOptions(second, '2027-03-02');
  expect(screen.getByRole('button', { name: 'Confirm changes' })).toBeDisabled();
  await user.selectOptions(screen.getByLabelText(/Match payment.*2027-03-01/), '2027-04-02');
  expect(screen.getByRole('button', { name: 'Confirm changes' })).toBeEnabled();
});

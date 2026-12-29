import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppShell } from '../../src/App';
import { computeTotalActiveBalancePaise } from '../../src/domain/calculations';
import { parseRupeesToPaise } from '../../src/domain/money';
import type { BackupPayload } from '../../src/domain/types';
import type { FdDeposit } from '../../src/domain/fdTypes';
import { AppProvider } from '../../src/state/AppContext';
import { loadAppState, openAppDb } from '../../src/storage/db';
import { annual50k, monthly50k, october40k } from '../domain/fdFixtures';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function startApp() {
  const dbName = 'lifecycle-' + crypto.randomUUID();
  const user = userEvent.setup();
  const click = (name: string) => user.click(screen.getByRole('button', { name }));
  const change = (name: string, value: string) =>
    fireEvent.change(screen.getByLabelText(name), { target: { value } });

  async function reload(day: string) {
    cleanup();
    vi.setSystemTime(new Date(day + 'T12:00:00'));
    render(<AppProvider dbName={dbName}><AppShell /></AppProvider>);
    await screen.findByRole('button', { name: 'Manage' });
  }

  async function readState() {
    const db = await openAppDb(dbName);
    try {
      return await loadAppState(db);
    } finally {
      db.close();
    }
  }

  async function total() {
    const { accounts, transactions } = await readState();
    return computeTotalActiveBalancePaise(accounts, transactions);
  }

  async function fund(deposit: FdDeposit, scheme?: string) {
    await click('Record');
    await click('Transfer');
    await click('Fixed Deposit');
    if (scheme) {
      change('FD scheme', scheme);
    } else {
      change('Account name', 'SBI FD');
      change('Annual rate (%)', String(deposit.terms.rateBps / 100));
      change('Term (months)', String(deposit.terms.termMonths));
      change('Payout schedule', deposit.terms.schedule);
      change('Interest destination', 'retained');
    }
    await user.selectOptions(screen.getByLabelText('Funding source'), 'Savings bank');
    change('Amount (₹)', String(deposit.principalPaise / 100));
    change('Date added', deposit.start);
    await click(scheme ? 'Add money' : 'Create FD');
    await waitFor(() => expect(screen.queryByLabelText('FD scheme')).toBeNull());
    await click('Home');
  }

  async function restore(file: File) {
    await click('Manage');
    await user.upload(screen.getByLabelText('Restore Backup'), file);
    const dialog = await screen.findByRole('dialog', { name: 'Restore Backup?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restore Now' }));
    await screen.findByText('Total Balance');
  }

  async function clear() {
    await click('Home');
    await click('Manage');
    const danger = screen.getByRole('region', { name: 'Clear All Data' });
    await user.click(within(danger).getByRole('button', { name: 'Clear All Data' }));
    const dialog = screen.getByRole('dialog', { name: 'Clear All App Data?' });
    change('Type "Delete" to confirm', 'Delete');
    await user.click(within(dialog).getByRole('button', { name: 'Clear All Data' }));
    await screen.findByText('No bank accounts added yet');
  }

  return { user, click, change, reload, readState, total, fund, restore, clear };
}

// Capture the actual JSON at the browser download boundary. jsdom cannot save files.
async function downloadBackup() {
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:backup');
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = vi.fn();
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'Download Backup' }));
  await screen.findByText(/Downloaded backup/);
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalled(), { timeout: 3000 });
  const [blob] = createObjectURL.mock.calls[0];
  return new File([blob], 'backup.json', { type: blob.type });
}

it('posts each annual credit once across reloads and restore, then clears the entire ledger', async () => {
  const { user, click, change, reload, readState, total, fund, restore, clear } = startApp();
  await reload(annual50k.start);
  await click('Manage');
  change('Account Name', 'Savings bank');
  change('Current Balance (₹)', '125000');
  await click('+ Add Bank Account');
  await screen.findByText('Savings bank');

  await click('Home');
  const totalBeforeTransfer = await total();
  expect(totalBeforeTransfer).toBe(12_500_000);
  await fund(annual50k);
  const totalAfterTransfer = await total();
  expect(totalAfterTransfer).toBe(totalBeforeTransfer);
  expect(screen.getByText('Fixed deposits').parentElement).toHaveTextContent('₹50,000');

  await reload(october40k.start);
  const scheme = (await readState()).deposits[0].accountId;
  await fund(october40k, scheme);
  expect(await total()).toBe(totalBeforeTransfer);
  expect(screen.getByText('Fixed deposits').parentElement).toHaveTextContent('₹90,000');

  await reload('2027-04-01');
  expect(screen.queryAllByRole('status')).toHaveLength(0);
  await reload('2027-04-01');
  expect(screen.getByText('Total Balance').parentElement).toHaveTextContent('₹1,28,500');
  const april = await readState();
  const firstAprilCreditCount = april.transactions.filter(tx =>
    tx.fd?.kind === 'interest' && tx.date === '2027-04-01' && tx.amountPaise === 350_000
  ).length;
  expect(firstAprilCreditCount).toBe(1);
  expect(april.transactions.filter(tx => tx.fd?.kind === 'interest')).toHaveLength(1);
  expect(screen.getByText('Withdraw or reinvest')).toBeVisible();

  await reload('2027-10-01');
  const automaticCatchUpNotices = screen.queryAllByRole('status');
  expect(automaticCatchUpNotices).toHaveLength(0);
  await reload('2027-10-01');
  const october = await readState();
  const secondOctoberCreditCount = october.transactions.filter(tx =>
    tx.fd?.kind === 'interest' && tx.date === '2027-10-01' && tx.amountPaise === 280_000
  ).length;
  expect(secondOctoberCreditCount).toBe(1);
  expect(october.transactions.filter(tx => tx.fd?.kind === 'interest')).toHaveLength(2);
  const renewalsBeforeConfirmation = october.transactions.filter(tx => tx.fd?.kind === 'renewal');
  expect(renewalsBeforeConfirmation).toHaveLength(0);
  expect(screen.getAllByText('Withdraw or reinvest')).toHaveLength(2);
  expect(await total()).toBe(13_130_000);
  expect(screen.getByText('Total Balance').parentElement).toHaveTextContent('₹1,31,300');

  await user.click(screen.getByText('Fixed deposits'));
  await click('View SBI FD');
  await click('View passbook');
  const aprilCredit = screen.getAllByText('Interest credited').find(row =>
    row.closest('details')?.textContent?.includes('2027-04-01')
  )!;
  await user.click(aprilCredit);
  await user.click(within(aprilCredit.closest('details')!).getByRole('button', { name: 'Review payment' }));
  change('Status', 'confirmed');
  change('Amount (₹)', '3400');
  await click('Review changes');
  await click('Confirm changes');
  await screen.findByText('Received ₹3,400');
  expect(await total()).toBe(13_120_000);

  const maturity = screen.getByText('SBI FD · ₹53,400').parentElement!;
  await user.click(within(maturity).getByRole('button', { name: 'Withdraw or reinvest' }));
  await user.selectOptions(screen.getByLabelText('Savings destination'), 'Savings bank');
  await click('Review changes');
  await click('Confirm changes');
  await screen.findByText('Withdrawal');
  expect(screen.getByText('Withdraw or reinvest')).toBeVisible();
  const totalBeforeRestore = await total();
  expect(totalBeforeRestore).toBe(13_120_000);
  await click('Home');
  await click('Manage');
  const backup = await downloadBackup();
  await clear();
  await restore(backup);
  await reload('2027-10-01');
  const totalAfterRestore = await total();
  expect(totalAfterRestore).toBe(totalBeforeRestore);
  expect(screen.getByText('Total Balance').parentElement).toHaveTextContent('₹1,31,200');
  expect(screen.getByText('SBI FD · ₹42,800')).toBeVisible();
  const restored = await readState();
  expect(restored.transactions.filter(tx => tx.fd?.kind === 'interest')).toHaveLength(2);
  expect(restored.transactions.filter(tx => tx.fd?.kind === 'withdrawal')).toHaveLength(1);
  expect(restored.payments.find(p => p.due === '2027-04-01')).toMatchObject({
    status: 'confirmed', actualPaise: 340_000,
  });

  await clear();
  await reload('2027-10-01');
  const { deposits, payments, transactions } = await readState();
  const remainingAfterClear = {
    deposits: deposits.length, payments: payments.length, transactions: transactions.length,
  };
  expect(remainingAfterClear).toEqual({ deposits: 0, payments: 0, transactions: 0 });
}, 20_000);

it('restores version 1 Savings and shows the difference between monthly credits and annual interest', async () => {
  const { user, click, reload, fund, restore, readState } = startApp();
  await reload(monthly50k.start);
  const legacy: BackupPayload = {
    schemaVersion: 1, _note: 'Amounts in paise', exportedAt: '2026-03-31T12:00:00Z',
    accounts: [{
      id: 'savings', name: 'Savings bank', startingBalancePaise: 5_000_000,
      createdAt: '2026-03-01T12:00:00Z', archived: false,
    }],
    categories: [], transactions: [],
  };
  await restore(new File([JSON.stringify(legacy)], 'legacy.json', { type: 'application/json' }));
  await fund(monthly50k);
  await reload('2027-04-01');
  const automaticCatchUpNotices = screen.queryAllByRole('status');
  expect(automaticCatchUpNotices).toHaveLength(0);
  await reload('2027-04-01');
  const { transactions } = await readState();
  const credits = transactions.filter(tx => tx.fd?.kind === 'interest');
  expect(credits).toHaveLength(12);
  const postedMonthlyPaise = credits.reduce((sum, tx) => sum + tx.amountPaise, 0);
  expect(postedMonthlyPaise).toBe(350004);
  await click('View fixed deposit');
  const estimate = screen.getByText('Estimated interest earned').parentElement!;
  const estimatedAnnualPaise = parseRupeesToPaise(estimate.textContent!.replace(/[^\d.]/g, ''));
  expect(estimatedAnnualPaise).toBe(350000);
  expect(screen.getByText('Credited to date').parentElement).toHaveTextContent('₹3,500.04');
  await user.click(screen.getByText('View passbook'));
  expect(screen.getAllByText('Interest credited')).toHaveLength(12);
});

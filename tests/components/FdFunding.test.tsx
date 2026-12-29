import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { FdFundingForm } from '../../src/components/FdFundingForm';
import { computeAccountBalancePaise } from '../../src/domain/calculations';
import { getTodayLocalISO, shiftLocalDateISO } from '../../src/domain/dates';
import { validateBackupPayload } from '../../src/domain/validation';
import { buildBackupPayload } from '../../src/export/backup';
import { hashSecret } from '../../src/security/crypto';
import { AppProvider, useApp } from '../../src/state/AppContext';
import * as context from '../../src/state/AppContext';
import { applyFdAtomic, loadAppState, loadDataEpoch, openAppDb, saveAccount, saveSecurityRecord } from '../../src/storage/db';
import { ManageView } from '../../src/views/ManageView';
import { RecordView } from '../../src/views/RecordView';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const today = getTodayLocalISO();

function Fixture({ view }: { view: 'manage' | 'record' | 'top-up' }) {
  const app = useApp();
  if (app.loading) return null;
  const View = view === 'manage' ? ManageView : RecordView;
  return view === 'top-up'
    ? <FdFundingForm accountId="fd" onClose={vi.fn()} />
    : <View />;
}

async function setup(view: 'manage' | 'record' | 'top-up', options: {
  locked?: boolean;
  recipientId?: string;
  archivedRecipient?: boolean;
} = {}) {
  const dbName = 'funding-' + crypto.randomUUID();
  const db = await openAppDb(dbName);
  const savings = {
    id: 'savings', name: 'SBI Savings', startingBalancePaise: 12_500_000,
    createdAt: new Date().toISOString(), archived: false,
  };
  await saveAccount(db, savings);
  const terms = {
    rateBps: 700, termMonths: 24, schedule: 'annual' as const, recipientId: options.recipientId ?? null,
  };
  await saveAccount(db, { ...savings, id: 'fd', name: 'SBI FD', startingBalancePaise: 0, fd: terms });
  if (options.archivedRecipient) {
    const old = { ...savings, id: 'old', name: 'Old Savings' };
    await saveAccount(db, old);
    await applyFdAtomic(db, {
      type: 'fund',
      input: {
        deposit: {
          id: 'prior', fundingId: 'prior-tx', accountId: 'fd', terms,
          start: shiftLocalDateISO(today, -750), principalPaise: 100_000,
        },
      },
    }, today, await loadDataEpoch(db));
    await saveAccount(db, { ...old, archived: true });
  }
  if (options.locked) {
    await saveSecurityRecord(db, {
      key: 'lock', pinHash: await hashSecret('1234'),
      masterPasswordHash: await hashSecret('test-password'), updatedAt: new Date().toISOString(),
    });
  }
  db.close();
  render(<AppProvider dbName={dbName}><Fixture view={view} /></AppProvider>);
  return { user: userEvent.setup(), dbName };
}

const click = (name: string) => screen.findByRole('button', { name });
const field = (name: string) => screen.getByLabelText(name);
const change = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

async function readState(dbName: string) {
  const db = await openAppDb(dbName);
  const state = await loadAppState(db);
  db.close();
  return state;
}

it.each([['7.25', 725], ['.5', 50], ['7.000', 700]] as const)(
  'creates an annual FD with rate %s and opt-in opening interest',
  async (rate, bps) => {
    const { user, dbName } = await setup('manage');
    await user.click(await click('Fixed Deposit'));
    expect(field('Payout schedule')).toHaveValue('annual');
    expect(field('Date added')).toHaveValue(today);
    await user.click(field('Existing deposit'));
    expect(field('Interest already included in my balance')).not.toBeChecked();
    change('Account name', 'New FD');
    change('Annual rate (%)', rate);
    change('Term (months)', '24');
    change('Amount (₹)', '10000');
    change('Interest destination', 'retained');
    await user.click(await click('Create FD'));
    expect(await screen.findByText('New FD')).toBeVisible();
    expect((await readState(dbName)).deposits[0].terms.rateBps).toBe(bps);
  }
);

it('preselects the current scheme and locks the rate for Add money', async () => {
  await setup('top-up');
  const rate = await screen.findByLabelText('Annual rate (%)');
  expect(rate).toHaveValue(7);
  expect(rate).toBeDisabled();
  expect(field('Date added')).toHaveValue(today);
});

it('rejects an insufficient transfer and saves one linked movement on retry', async () => {
  const { user, dbName } = await setup('record');
  await user.click(await click('Transfer'));
  await user.click(await click('Fixed Deposit'));
  change('FD scheme', 'fd');
  change('Funding source', 'savings');
  change('Amount (₹)', '125001');
  await user.click(await click('Add money'));
  expect(await screen.findByText('Insufficient Savings balance')).toBeVisible();
  change('Amount (₹)', '5000');
  await user.click(await click('Add money'));
  await waitFor(() => expect(screen.queryByLabelText('FD scheme')).toBeNull());
  const { accounts, transactions } = await readState(dbName);
  expect(transactions).toHaveLength(1);
  const balance = (id: string) => computeAccountBalancePaise(accounts.find(a => a.id === id)!, transactions);
  expect(balance('savings')).toBe(12_000_000);
  expect(balance('fd')).toBe(500_000);
});

it('replaces an archived destination for future deposits and preserves prior payouts', async () => {
  const { user, dbName } = await setup('record', { recipientId: 'old', archivedRecipient: true });
  await user.click(await click('Deposit'));
  await user.click(await click('Fixed Deposit'));
  change('FD scheme', 'fd');
  expect(field('Interest destination')).toBeEnabled();
  expect(field('Interest destination')).toHaveValue('');
  change('Interest destination', 'savings');
  change('Amount (₹)', '5000');
  await user.click(await click('Add money'));
  await waitFor(() => expect(screen.queryByLabelText('FD scheme')).toBeNull());
  const state = await readState(dbName);
  expect(state.accounts.find(a => a.id === 'fd')?.fd?.recipientId).toBe('savings');
  expect(state.deposits.find(d => d.id === 'prior')?.terms.recipientId).toBe('old');
  expect(state.deposits.find(d => d.id !== 'prior')?.terms.recipientId).toBe('savings');
  expect(state.payments.map(p => p.recipientId)).toEqual(['old', 'old']);
  expect(validateBackupPayload(buildBackupPayload(state)).valid).toBe(true);
});

it('imports an existing deposit under a selected scheme without crediting included interest again', async () => {
  const { user, dbName } = await setup('record', { recipientId: 'savings' });
  await user.click(await click('Deposit'));
  await user.click(await click('Fixed Deposit'));
  change('FD scheme', 'fd');
  await user.click(field('Existing deposit'));
  change('Original deposit date', shiftLocalDateISO(today, -400));
  change('Retained interest (₹)', '100');
  await user.click(field('Interest already included in my balance'));
  change('Amount (₹)', '5000');
  await user.click(await click('Add money'));
  await waitFor(() => expect(screen.queryByLabelText('FD scheme')).toBeNull());
  const { accounts, transactions, payments } = await readState(dbName);
  expect(payments).toMatchObject([{ status: 'included', recipientId: 'savings' }]);
  expect(computeAccountBalancePaise(accounts.find(a => a.id === 'savings')!, transactions)).toBe(12_500_000);
  expect(computeAccountBalancePaise(accounts.find(a => a.id === 'fd')!, transactions)).toBe(510_000);
});

it('blocks FD funding while locked and keeps ordinary expenses available', async () => {
  const commitFd = vi.fn();
  const useRealApp = context.useApp;
  vi.spyOn(context, 'useApp').mockImplementation(() => ({ ...useRealApp(), commitFd }));
  const { user } = await setup('record', { locked: true });
  await user.click(await click('Transfer'));
  await user.click(await click('Fixed Deposit'));
  expect(screen.queryByText('₹1,25,000')).not.toBeInTheDocument();
  expect(screen.getByText('Unlock to manage fixed deposits')).toBeVisible();
  expect(screen.queryByLabelText('Funding source')).toBeNull();
  expect(commitFd).not.toHaveBeenCalled();
  await user.click(await click('Expense'));
  change('Amount (Rupees)', '50');
  await user.click(await click('Save Expense'));
  await waitFor(() => expect(field('Amount (Rupees)')).toHaveValue(''));
});

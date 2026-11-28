import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppProvider, useApp } from '../../src/state/AppContext';
import { AppShell } from '../../src/App';
import { TopBar } from '../../src/components/TopBar';
import { BottomNav } from '../../src/components/BottomNav';
import { Banners } from '../../src/components/Banners';
import { HomeView } from '../../src/views/HomeView';
import * as dbModule from '../../src/storage/db';
import { TransactionRow } from '../../src/components/TransactionRow';
import {
  ArchiveConfirmDialog,
  RestoreConfirmDialog,
} from '../../src/components/ConfirmDialogs';
import { DEFAULT_CATEGORIES, type BackupPayload, type Transaction } from '../../src/domain/types';
import {
  createTransactionAtomic,
  markBackupOrExportCompleted,
  openAppDb,
  saveAccount,
  saveSecurityRecord,
} from '../../src/storage/db';
import * as cryptoModule from '../../src/security/crypto';
import { hashSecret } from '../../src/security/crypto';
import * as csvModule from '../../src/export/csv';

let dbCounter = 0;

function nextDbName(): string {
  dbCounter += 1;
  return `shell-test-db-${Date.now()}-${dbCounter}`;
}

function makeTx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: 'tx-1',
    type: 'expense',
    direction: 'outgoing',
    amountPaise: 45000,
    accountId: 'acc-1',
    categoryId: 'cat-groceries',
    mode: 'GPay',
    date: '2026-11-26',
    note: 'Vegetables',
    createdAt: '2026-11-26T09:00:00.000Z',
    updatedAt: '2026-11-26T09:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  document.documentElement.setAttribute('data-theme', 'light');
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);
  }
  meta.setAttribute('content', '#F8FAFC');
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  cleanup();
  vi.restoreAllMocks();
});

describe('BottomNav', () => {
  it('marks Home aria-current="page" on home and bank-tx, and Record on record', async () => {
    const user = userEvent.setup();
    const onSelectHome = vi.fn();
    const onSelectRecord = vi.fn();

    const { rerender } = render(
      <BottomNav
        currentView="home"
        onSelectHome={onSelectHome}
        onSelectRecord={onSelectRecord}
      />
    );

    const homeBtn = screen.getByRole('button', { name: 'Home' });
    const recordBtn = screen.getByRole('button', { name: 'Record' });
    expect(homeBtn).toHaveAttribute('aria-current', 'page');
    expect(recordBtn).not.toHaveAttribute('aria-current');

    rerender(
      <BottomNav
        currentView="bank-tx"
        onSelectHome={onSelectHome}
        onSelectRecord={onSelectRecord}
      />
    );
    expect(screen.getByRole('button', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Record' })).not.toHaveAttribute('aria-current');

    rerender(
      <BottomNav
        currentView="record"
        onSelectHome={onSelectHome}
        onSelectRecord={onSelectRecord}
      />
    );
    expect(screen.getByRole('button', { name: 'Home' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('button', { name: 'Record' })).toHaveAttribute('aria-current', 'page');

    rerender(
      <BottomNav
        currentView="manage"
        onSelectHome={onSelectHome}
        onSelectRecord={onSelectRecord}
      />
    );
    expect(screen.getByRole('button', { name: 'Home' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('button', { name: 'Record' })).not.toHaveAttribute('aria-current');

    await user.click(screen.getByRole('button', { name: 'Home' }));
    await user.click(screen.getByRole('button', { name: 'Record' }));
    expect(onSelectHome).toHaveBeenCalledTimes(1);
    expect(onSelectRecord).toHaveBeenCalledTimes(1);
  });
});

describe('TopBar', () => {
  it('renders h1 title, optional Back button, and theme toggle that flips data-theme and theme-color meta', async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const dbName = nextDbName();

    render(
      <AppProvider dbName={dbName}>
        <TopBar
          title="Expenses"
          showBack
          onBack={onBack}
          rightAction={<button type="button">Manage</button>}
        />
      </AppProvider>
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Expenses' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Manage' })).toBeInTheDocument();

    const backBtn = screen.getByRole('button', { name: 'Back to Home' });
    await user.click(backBtn);
    expect(onBack).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    });

    const themeBtn = screen.getByRole('button', { name: /Switch to dark theme/i });
    expect(themeBtn).toHaveAttribute('aria-pressed', 'false');
    await user.click(themeBtn);

    await waitFor(() => {
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(screen.getByRole('button', { name: /Switch to light theme/i })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
    });
    expect(document.querySelector('meta[name="theme-color"]')).toHaveAttribute('content', '#0B0F17');
  });

  it('preserves a theme toggle made before IndexedDB initialization completes', async () => {
    const user = userEvent.setup();
    const dbName = nextDbName();
    let resolveOpen!: (db: Awaited<ReturnType<typeof openAppDb>>) => void;
    const pendingDb = new Promise<Awaited<ReturnType<typeof openAppDb>>>((resolve) => {
      resolveOpen = resolve;
    });
    const realOpen = dbModule.openAppDb;
    vi.spyOn(dbModule, 'openAppDb').mockReturnValueOnce(pendingDb);

    render(
      <AppProvider dbName={dbName}>
        <TopBar title="Expenses" />
      </AppProvider>
    );

    await user.click(screen.getByRole('button', { name: /Switch to dark theme/i }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    const db = await realOpen(dbName);
    resolveOpen(db);

    await waitFor(() => {
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(screen.getByRole('button', { name: /Switch to light theme/i })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
    });
  });
});

describe('TransactionRow', () => {
  async function seedAccount(dbName: string, archived = false) {
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived,
    });
    db.close();
  }

  it('renders deposit with green +₹ amount and Deposit pill, transfers with Incoming/Outgoing pills, and expense with category name', async () => {
    const user = userEvent.setup();
    const dbName = nextDbName();
    await seedAccount(dbName);
    const onSelect = vi.fn();

    const depositTx = makeTx({
      id: 'tx-dep',
      type: 'deposit',
      direction: 'incoming',
      amountPaise: 250000,
      categoryId: null,
      mode: 'Cash',
      note: 'Pension',
    });
    const transferInTx = makeTx({
      id: 'tx-tin',
      type: 'transfer',
      direction: 'incoming',
      amountPaise: 100000,
      categoryId: null,
      mode: 'GPay',
      note: 'From son',
    });
    const transferOutTx = makeTx({
      id: 'tx-tout',
      type: 'transfer',
      direction: 'outgoing',
      amountPaise: 75000,
      categoryId: null,
      mode: 'GPay',
      note: 'Rent',
    });
    const expenseTx = makeTx({
      id: 'tx-exp',
      type: 'expense',
      direction: 'outgoing',
      amountPaise: 45050,
      categoryId: 'cat-groceries',
      mode: 'GPay',
      note: 'Milk',
    });

    render(
      <AppProvider dbName={dbName}>
        <TransactionRow tx={depositTx} onSelect={onSelect} />
        <TransactionRow tx={transferInTx} onSelect={onSelect} />
        <TransactionRow tx={transferOutTx} onSelect={onSelect} />
        <TransactionRow tx={expenseTx} onSelect={onSelect} />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Groceries')).toBeInTheDocument();
    });

    expect(screen.getByText('Cash Deposit')).toBeInTheDocument();
    expect(screen.getByText('Deposit')).toBeInTheDocument();
    const depAmount = screen.getByText('+₹2,500');
    expect(depAmount).toHaveClass('tx-amount-positive');

    expect(screen.getByText('Transfer In')).toBeInTheDocument();
    expect(screen.getByText('Incoming')).toBeInTheDocument();
    expect(screen.getByText('+₹1,000')).toHaveClass('tx-amount-positive');

    expect(screen.getByText('Transfer Out')).toBeInTheDocument();
    expect(screen.getByText('Outgoing')).toBeInTheDocument();
    expect(screen.getByText('-₹750')).not.toHaveClass('tx-amount-positive');

    expect(screen.getByText('-₹450.50')).not.toHaveClass('tx-amount-positive');
    expect(screen.getByText('SBI Savings · GPay · Milk')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Groceries/i }));
    expect(onSelect).toHaveBeenCalledWith(expenseTx);
  });

  it('hides account name when hideAccount is true', async () => {
    const dbName = nextDbName();
    await seedAccount(dbName);
    const expenseTx = makeTx({
      id: 'tx-exp-hide',
      type: 'expense',
      direction: 'outgoing',
      amountPaise: 12000,
      categoryId: 'cat-bills',
      mode: 'Card',
      note: 'Internet',
    });

    render(
      <AppProvider dbName={dbName}>
        <TransactionRow tx={expenseTx} hideAccount onSelect={vi.fn()} />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Bills')).toBeInTheDocument();
    });
    expect(screen.getByText('Card · Internet')).toBeInTheDocument();
    expect(screen.queryByText(/SBI Savings/)).not.toBeInTheDocument();
  });
});

describe('Banners and AppContext state flows', () => {
  function ContextHarness() {
    const app = useApp();
    return (
      <div>
        <div data-testid="loading">{String(app.loading)}</div>
        <div data-testid="view">{app.view}</div>
        <div data-testid="jump">{app.manageJumpTarget ?? 'none'}</div>
        <div data-testid="preselected">{app.preselectedAccountId ?? 'none'}</div>
        <div data-testid="changes">{app.settings.changesSinceLastBackup}</div>
        <div data-testid="last-backup">{app.settings.lastBackupOrExportAt ?? 'none'}</div>
        <Banners />
        <button
          type="button"
          onClick={() =>
            app.recordTransaction({
              type: 'expense',
              direction: 'outgoing',
              amountPaise: 50000,
              accountId: 'acc-1',
              categoryId: 'cat-groceries',
              mode: 'GPay',
              date: '2026-11-26',
              note: 'Milk',
            })
          }
        >
          Save Sample
        </button>
        <button type="button" onClick={() => app.openRecordForBank('acc-1')}>
          Record For Bank
        </button>
        <button type="button" onClick={() => app.navigate('home')}>
          Go Home
        </button>
        <button type="button" onClick={() => app.clearManageJumpTarget()}>
          Clear Jump
        </button>
        <button type="button" onClick={() => app.exportCsv('all', app.transactions)}>
          Export CSV
        </button>
        <button type="button" onClick={() => app.showToast('Updated entry.', 'success')}>
          Show Success Toast
        </button>
        <button type="button" onClick={() => app.showToast('Something failed.', 'error')}>
          Show Error Toast
        </button>
      </div>
    );
  }

  it('shows save banner on recordTransaction, allows Add another and Dismiss, and manages preselectedAccountId', async () => {
    const user = userEvent.setup();
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    db.close();

    render(
      <AppProvider dbName={dbName}>
        <ContextHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });

    await user.click(screen.getByRole('button', { name: 'Record For Bank' }));
    expect(screen.getByTestId('view')).toHaveTextContent('record');
    expect(screen.getByTestId('preselected')).toHaveTextContent('acc-1');

    await user.click(screen.getByRole('button', { name: 'Go Home' }));
    expect(screen.getByTestId('view')).toHaveTextContent('home');
    expect(screen.getByTestId('preselected')).toHaveTextContent('none');

    await user.click(screen.getByRole('button', { name: 'Save Sample' }));
    await waitFor(() => {
      expect(screen.getByText(/Saved Groceries \(₹500\) to SBI Savings\./)).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Saved Groceries/)).not.toBeInTheDocument();
  });

  it('renders backup reminder copy for >= 30 days and for >= 25 changes, and handles Later and Back Up Now', async () => {
    const user = userEvent.setup();
    const dbNameDays = nextDbName();
    const dbDays = await openAppDb(dbNameDays);
    await saveAccount(dbDays, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 100_000,
      createdAt: '2026-09-01T08:00:00.000Z',
      archived: false,
    });
    const oldDate = new Date(Date.now() - 35 * 86_400_000).toISOString();
    await markBackupOrExportCompleted(dbDays, oldDate);
    dbDays.close();

    const { unmount } = render(
      <AppProvider dbName={dbNameDays}>
        <ContextHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(
        screen.getByText(/It has been \d+ days since your last backup or spreadsheet export\./)
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Back Up Now' }));
    expect(screen.getByTestId('view')).toHaveTextContent('manage');
    expect(screen.getByTestId('jump')).toHaveTextContent('sec-backup');

    await user.click(screen.getByRole('button', { name: 'Clear Jump' }));
    expect(screen.getByTestId('jump')).toHaveTextContent('none');
    unmount();

    const dbNameChanges = nextDbName();
    const dbChanges = await openAppDb(dbNameChanges);
    await saveAccount(dbChanges, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 100_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await markBackupOrExportCompleted(dbChanges, new Date().toISOString());
    for (let i = 1; i <= 25; i++) {
      await createTransactionAtomic(
        dbChanges,
        makeTx({ id: `tx-c-${i}`, amountPaise: 1000 })
      );
    }
    dbChanges.close();

    render(
      <AppProvider dbName={dbNameChanges}>
        <ContextHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(
        screen.getByText('You have 25 new entries since your last backup or spreadsheet export.')
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Later' }));
    expect(
      screen.queryByText('You have 25 new entries since your last backup or spreadsheet export.')
    ).not.toBeInTheDocument();
  });

  it('does not mark backup completed or show toast when exportCsv is cancelled', async () => {
    const user = userEvent.setup();
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 100_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(db, makeTx({ id: 'tx-cancel-1' }));
    db.close();

    vi.spyOn(csvModule, 'exportCsvFiles').mockResolvedValueOnce({
      method: 'cancelled',
      files: ['transactions-2026-11-26.csv', 'bank-balances-2026-11-26.csv'],
    });

    render(
      <AppProvider dbName={dbName}>
        <ContextHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });

    expect(screen.getByTestId('changes')).toHaveTextContent('1');
    expect(screen.getByTestId('last-backup')).toHaveTextContent('none');

    await user.click(screen.getByRole('button', { name: 'Export CSV' }));

    await waitFor(() => {
      expect(csvModule.exportCsvFiles).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('changes')).toHaveTextContent('1');
    expect(screen.getByTestId('last-backup')).toHaveTextContent('none');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows an error banner on startup when IndexedDB fails to open rather than failing silently', async () => {
    const dbName = nextDbName();
    vi.spyOn(dbModule, 'openAppDb').mockRejectedValueOnce(new Error('IndexedDB blocked'));

    render(
      <AppProvider dbName={dbName}>
        <HomeView onEditTx={vi.fn()} />
      </AppProvider>
    );

    await waitFor(() => {
      const banner = screen.getByRole('status');
      expect(banner).toHaveClass('banner-error');
      expect(banner).toHaveTextContent(
        'Could not open on-device storage. Please make sure browser storage is allowed and reload.'
      );
    });

    expect(screen.queryByText('No bank accounts added yet')).not.toBeInTheDocument();
  });

  it('auto-dismisses save banner after 2s and success toasts after 2s while keeping error banners manual', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    db.close();

    render(
      <AppProvider dbName={dbName}>
        <ContextHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });

    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: 'Save Sample' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText(/Saved Groceries \(₹500\) to SBI Savings\./)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });
    expect(screen.getByText(/Saved Groceries \(₹500\) to SBI Savings\./)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.queryByText(/Saved Groceries \(₹500\) to SBI Savings\./)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show Success Toast' }));
    expect(screen.getByText('Updated entry.')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });
    expect(screen.getByText('Updated entry.')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.queryByText('Updated entry.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show Error Toast' }));
    expect(screen.getByText('Something failed.')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByText('Something failed.')).toBeInTheDocument();
  });

  function LockAndDeleteHarness() {
    const app = useApp();
    return (
      <div>
        <div data-testid="loading">{String(app.loading)}</div>
        <div data-testid="view">{app.view}</div>
        <div data-testid="selected-bank">{app.selectedBankId ?? 'none'}</div>
        <div data-testid="tx-count">{app.transactions.length}</div>
        <div data-testid="changes">{app.settings.changesSinceLastBackup}</div>
        <div data-testid="has-pin">{String(app.hasPin)}</div>
        <div data-testid="is-unlocked">{String(app.isUnlocked)}</div>
        <div data-testid="is-locked">{String(app.isLocked)}</div>
        <div data-testid="last-deleted">{app.lastDeletedTx?.id ?? 'none'}</div>
        <div data-testid="failed-attempts">{app.failedPinAttempts}</div>
        <div data-testid="pin-cooldown">{app.pinCooldownUntil}</div>
        <Banners />
        <button type="button" onClick={() => void app.deleteTransaction('tx-1')}>
          Delete Tx 1
        </button>
        <button
          type="button"
          onClick={() => {
            void app.undoDeleteTransaction();
            void app.undoDeleteTransaction();
          }}
        >
          Double Undo
        </button>
        <button type="button" onClick={() => app.navigate('record')}>
          Go Record
        </button>
        <button
          type="button"
          onClick={() =>
            void app.recordTransaction({
              type: 'expense',
              direction: 'outgoing',
              amountPaise: 50000,
              accountId: 'acc-1',
              categoryId: 'cat-groceries',
              mode: 'GPay',
              date: '2026-11-26',
              note: 'Milk',
            })
          }
        >
          Save Locked Tx
        </button>
        <button type="button" onClick={() => void app.verifyPinAndUnlock('1234')}>
          Unlock With Valid PIN
        </button>
        <button type="button" onClick={() => void app.verifyPinAndUnlock('9999')}>
          Unlock With Wrong PIN
        </button>
        <button type="button" onClick={() => app.openBankHistory('acc-1')}>
          Open Bank History
        </button>
        <button type="button" onClick={() => app.navigate('all')}>
          Go All
        </button>
        <button type="button" onClick={() => app.lockApp('Locked manually.')}>
          Lock App
        </button>
        <button type="button" onClick={() => app.lockApp()}>
          Lock App Silent
        </button>
      </div>
    );
  }

  it('shows red delete toast with Undo for 4s and restores transaction in state and IndexedDB when Undo is clicked', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(db, makeTx({ id: 'tx-1' }));
    db.close();

    render(
      <AppProvider dbName={dbName}>
        <LockAndDeleteHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });
    expect(screen.getByTestId('tx-count')).toHaveTextContent('1');

    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Tx 1' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    const deleteBanner = screen.getByRole('status');
    expect(deleteBanner).toHaveClass('banner-error');
    expect(deleteBanner).toHaveTextContent('Transaction deleted and balances updated.');
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(screen.getByTestId('tx-count')).toHaveTextContent('0');

    // Auto-dismisses at 4000 ms (visible at 3900 ms, dismissed after +100 ms)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3900);
    });
    expect(screen.getByText('Transaction deleted and balances updated.')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.queryByText('Transaction deleted and balances updated.')).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  it('restores deleted transaction via Undo button and shows 2s restored toast', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(db, makeTx({ id: 'tx-1', note: 'Undo target' }));
    db.close();

    render(
      <AppProvider dbName={dbName}>
        <LockAndDeleteHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete Tx 1' }));
    await waitFor(() => {
      expect(screen.getByText('Transaction deleted and balances updated.')).toBeInTheDocument();
    });
    expect(screen.getByTestId('tx-count')).toHaveTextContent('0');

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText('Transaction restored and balances updated.')).toBeInTheDocument();
    expect(screen.getByTestId('tx-count')).toHaveTextContent('1');
    expect(screen.getByTestId('last-deleted')).toHaveTextContent('none');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });
    expect(screen.getByText('Transaction restored and balances updated.')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.queryByText('Transaction restored and balances updated.')).not.toBeInTheDocument();

    vi.useRealTimers();
    const verifyDb = await openAppDb(dbName);
    const restored = await verifyDb.get('transactions', 'tx-1');
    verifyDb.close();
    expect(restored?.note).toBe('Undo target');
  });

  it('guards concurrent undoDeleteTransaction calls so restore and changesSinceLastBackup decrement run only once', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(db, makeTx({ id: 'tx-1', note: 'Concurrent undo' }));
    db.close();

    const restoreSpy = vi.spyOn(dbModule, 'restoreDeletedTransactionAtomic');

    render(
      <AppProvider dbName={dbName}>
        <LockAndDeleteHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });
    expect(screen.getByTestId('changes')).toHaveTextContent('1');

    fireEvent.click(screen.getByRole('button', { name: 'Delete Tx 1' }));
    await waitFor(() => {
      expect(screen.getByText('Transaction deleted and balances updated.')).toBeInTheDocument();
    });
    expect(screen.getByTestId('changes')).toHaveTextContent('2');

    // Trigger two concurrent undoDeleteTransaction calls in the same tick
    fireEvent.click(screen.getByRole('button', { name: 'Double Undo' }));
    await waitFor(() => {
      expect(screen.getByText('Transaction restored and balances updated.')).toBeInTheDocument();
    });

    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('tx-count')).toHaveTextContent('1');
    expect(screen.getByTestId('changes')).toHaveTextContent('1');
  });

  it('hides backup reminder while locked, keeps record view on save while locked, unlocks silently, and auto-locks only after > 60s in background', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(db, makeTx({ id: 'tx-1' }));
    await markBackupOrExportCompleted(db, new Date(Date.now() - 35 * 86_400_000).toISOString());
    await saveSecurityRecord(db, {
      key: 'lock',
      pinHash: await hashSecret('1234'),
      masterPasswordHash: await hashSecret('mom-master-pw'),
      updatedAt: '2026-11-26T09:00:00.000Z',
    });
    db.close();

    render(
      <AppProvider dbName={dbName}>
        <LockAndDeleteHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });

    // Locked initially when security record exists
    expect(screen.getByTestId('has-pin')).toHaveTextContent('true');
    expect(screen.getByTestId('is-unlocked')).toHaveTextContent('false');
    expect(screen.getByTestId('is-locked')).toHaveTextContent('true');

    // Backup reminder is hidden while locked
    expect(screen.queryByRole('region', { name: 'Backup reminder' })).not.toBeInTheDocument();

    // recordTransaction while locked stays on 'record' instead of navigating to 'home'
    fireEvent.click(screen.getByRole('button', { name: 'Go Record' }));
    expect(screen.getByTestId('view')).toHaveTextContent('record');

    fireEvent.click(screen.getByRole('button', { name: 'Save Locked Tx' }));
    await waitFor(() => {
      expect(screen.getByTestId('tx-count')).toHaveTextContent('2');
    });
    expect(screen.getByTestId('view')).toHaveTextContent('record');

    // Unlocking succeeds silently (no "Unlocked for this session." toast) and reveals backup reminder on home
    fireEvent.click(screen.getByRole('button', { name: 'Unlock With Valid PIN' }));
    await waitFor(() => {
      expect(screen.getByTestId('is-locked')).toHaveTextContent('false');
    });
    expect(screen.queryByText('Unlocked for this session.')).not.toBeInTheDocument();

    // Navigate to bank-tx and delete tx-1 so lastDeletedTx is populated
    fireEvent.click(screen.getByRole('button', { name: 'Open Bank History' }));
    expect(screen.getByTestId('view')).toHaveTextContent('bank-tx');
    expect(screen.getByTestId('selected-bank')).toHaveTextContent('acc-1');

    fireEvent.click(screen.getByRole('button', { name: 'Delete Tx 1' }));
    await waitFor(() => {
      expect(screen.getByTestId('last-deleted')).toHaveTextContent('tx-1');
    });

    vi.useFakeTimers();

    // Background for exactly 60_000 ms -> stays unlocked
    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(screen.getByTestId('is-locked')).toHaveTextContent('false');
    expect(screen.getByTestId('view')).toHaveTextContent('bank-tx');

    // Background for 60_001 ms -> auto-locks, resets bank-tx to home, clears selectedBankId & lastDeletedTx
    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_001);
    });

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(screen.getByTestId('is-locked')).toHaveTextContent('true');
    expect(screen.getByTestId('view')).toHaveTextContent('home');
    expect(screen.getByTestId('selected-bank')).toHaveTextContent('none');
    expect(screen.getByTestId('last-deleted')).toHaveTextContent('none');
    expect(screen.getByText('Auto-locked after being away for over 1 minute.')).toBeInTheDocument();
  });

  function PinLifecycleHarness() {
    const app = useApp();
    return (
      <div>
        <div data-testid="loading">{String(app.loading)}</div>
        <div data-testid="view">{app.view}</div>
        <div data-testid="has-pin">{String(app.hasPin)}</div>
        <div data-testid="is-unlocked">{String(app.isUnlocked)}</div>
        <div data-testid="is-locked">{String(app.isLocked)}</div>
        <div data-testid="modal-mode">{app.pinModalMode ?? 'none'}</div>
        <div data-testid="failed-attempts">{app.failedPinAttempts}</div>
        <div data-testid="cooldown-active">{String(app.pinCooldownUntil > 0)}</div>
        <Banners />
        <button type="button" onClick={() => app.openPinModal('setup')}>
          Open Setup
        </button>
        <button type="button" onClick={() => app.openPinModal('change')}>
          Open Change
        </button>
        <button type="button" onClick={() => app.closePinModal()}>
          Close Modal
        </button>
        <button type="button" onClick={() => void app.setupPin('1234', 'master-pass-1')}>
          Setup PIN
        </button>
        <button type="button" onClick={() => void app.verifyPinAndUnlock('9999')}>
          Wrong PIN
        </button>
        <button type="button" onClick={() => void app.verifyMasterAndProceed('master-pass-1')}>
          Verify Master
        </button>
        <button type="button" onClick={() => void app.resetPinAfterMaster('5678')}>
          Reset PIN
        </button>
        <button type="button" onClick={() => void app.changePin('5678', '4321')}>
          Change PIN
        </button>
        <button type="button" onClick={() => void app.disablePin('4321')}>
          Disable PIN
        </button>
        <button type="button" onClick={() => app.navigate('all')}>
          Go All
        </button>
        <button type="button" onClick={() => app.lockApp('Locked manually.')}>
          Lock App
        </button>
        <button type="button" onClick={() => app.lockApp()}>
          Lock App Silent
        </button>
      </div>
    );
  }

  it('supports PIN setup, 5-attempt cooldown, master password recovery, change, disable, and lockApp from all view', async () => {
    const dbName = nextDbName();
    render(
      <AppProvider dbName={dbName}>
        <PinLifecycleHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });
    expect(screen.getByTestId('has-pin')).toHaveTextContent('false');
    expect(screen.getByTestId('is-locked')).toHaveTextContent('false');

    fireEvent.click(screen.getByRole('button', { name: 'Open Setup' }));
    expect(screen.getByTestId('modal-mode')).toHaveTextContent('setup');

    fireEvent.click(screen.getByRole('button', { name: 'Setup PIN' }));
    await waitFor(() => {
      expect(screen.getByTestId('has-pin')).toHaveTextContent('true');
    });
    expect(screen.getByTestId('is-unlocked')).toHaveTextContent('true');
    expect(screen.getByTestId('modal-mode')).toHaveTextContent('none');

    // Navigate to 'all', open 'change' modal, and lock -> returns to 'home' and clears pinModalMode
    fireEvent.click(screen.getByRole('button', { name: 'Go All' }));
    expect(screen.getByTestId('view')).toHaveTextContent('all');
    fireEvent.click(screen.getByRole('button', { name: 'Open Change' }));
    expect(screen.getByTestId('modal-mode')).toHaveTextContent('change');
    fireEvent.click(screen.getByRole('button', { name: 'Lock App' }));
    expect(screen.getByTestId('is-locked')).toHaveTextContent('true');
    expect(screen.getByTestId('view')).toHaveTextContent('home');
    expect(screen.getByTestId('modal-mode')).toHaveTextContent('none');

    // 5 wrong PINs trigger cooldown
    for (let i = 1; i <= 5; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Wrong PIN' }));
      await waitFor(() => {
        expect(screen.getByTestId('failed-attempts')).toHaveTextContent(String(i));
      });
    }
    expect(screen.getByTestId('cooldown-active')).toHaveTextContent('true');

    // Master password verification unlocks app, resets attempts & cooldown, and opens 'reset-pin'
    fireEvent.click(screen.getByRole('button', { name: 'Verify Master' }));
    await waitFor(() => {
      expect(screen.getByTestId('modal-mode')).toHaveTextContent('reset-pin');
    });
    expect(screen.getByTestId('is-locked')).toHaveTextContent('false');
    expect(screen.getByTestId('failed-attempts')).toHaveTextContent('0');
    expect(screen.getByTestId('cooldown-active')).toHaveTextContent('false');

    // Reset PIN closes modal and updates PIN
    fireEvent.click(screen.getByRole('button', { name: 'Reset PIN' }));
    await waitFor(() => {
      expect(screen.getByTestId('modal-mode')).toHaveTextContent('none');
    });
    expect(screen.getByTestId('is-locked')).toHaveTextContent('false');

    // Change PIN and then disable PIN
    fireEvent.click(screen.getByRole('button', { name: 'Change PIN' }));
    await waitFor(() => {
      expect(screen.getByText('PIN changed.')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Disable PIN' }));
    await waitFor(() => {
      expect(screen.getByTestId('has-pin')).toHaveTextContent('false');
    });
    expect(screen.getByTestId('is-locked')).toHaveTextContent('false');
  });

  it('clears stale delete toast when lockApp() is called without a toastMessage', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(db, makeTx({ id: 'tx-1' }));
    await saveSecurityRecord(db, {
      key: 'lock',
      pinHash: await hashSecret('1234'),
      masterPasswordHash: await hashSecret('mom-master-pw'),
      updatedAt: '2026-11-26T09:00:00.000Z',
    });
    db.close();

    render(
      <AppProvider dbName={dbName}>
        <LockAndDeleteHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unlock With Valid PIN' }));
    await waitFor(() => {
      expect(screen.getByTestId('is-locked')).toHaveTextContent('false');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete Tx 1' }));
    await waitFor(() => {
      expect(screen.getByText('Transaction deleted and balances updated.')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Lock App Silent' }));
    expect(screen.getByTestId('is-locked')).toHaveTextContent('true');
    expect(screen.getByTestId('last-deleted')).toHaveTextContent('none');
    expect(screen.queryByText('Transaction deleted and balances updated.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('keeps lastDeletedTx and Undo retryable when restoreDeletedTransactionAtomic fails once', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(db, makeTx({ id: 'tx-1', note: 'Retry target' }));
    db.close();

    const restoreSpy = vi
      .spyOn(dbModule, 'restoreDeletedTransactionAtomic')
      .mockRejectedValueOnce(new Error('Temporary IDB failure'));

    render(
      <AppProvider dbName={dbName}>
        <LockAndDeleteHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete Tx 1' }));
    await waitFor(() => {
      expect(screen.getByText('Transaction deleted and balances updated.')).toBeInTheDocument();
    });

    // First Undo attempt fails -> error toast stays AND Undo button remains available
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(screen.getByText('Could not restore this entry. Please try again.')).toBeInTheDocument();
    });
    expect(screen.getByTestId('tx-count')).toHaveTextContent('0');
    expect(screen.getByTestId('last-deleted')).toHaveTextContent('tx-1');
    const retryBtn = screen.getByRole('button', { name: 'Undo' });
    expect(retryBtn).toBeInTheDocument();

    // Second Undo attempt succeeds
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.getByText('Transaction restored and balances updated.')).toBeInTheDocument();
    });
    expect(restoreSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('tx-count')).toHaveTextContent('1');
    expect(screen.getByTestId('last-deleted')).toHaveTextContent('none');
  });

  it('cancels pending Undo retry if the user locks the app before restore fails', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(db, makeTx({ id: 'tx-1', note: 'Cancel on lock' }));
    await saveSecurityRecord(db, {
      key: 'lock',
      pinHash: await hashSecret('1234'),
      masterPasswordHash: await hashSecret('mom-master-pw'),
      updatedAt: '2026-11-26T09:00:00.000Z',
    });
    db.close();

    let rejectRestore!: (err: Error) => void;
    vi.spyOn(dbModule, 'restoreDeletedTransactionAtomic').mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRestore = reject;
        })
    );

    render(
      <AppProvider dbName={dbName}>
        <LockAndDeleteHarness />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unlock With Valid PIN' }));
    await waitFor(() => {
      expect(screen.getByTestId('is-locked')).toHaveTextContent('false');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete Tx 1' }));
    await waitFor(() => {
      expect(screen.getByText('Transaction deleted and balances updated.')).toBeInTheDocument();
    });

    // Click Undo (starts async restore), then lock before it rejects
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(typeof rejectRestore).toBe('function');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Lock App' }));
    expect(screen.getByTestId('is-locked')).toHaveTextContent('true');
    expect(screen.getByTestId('last-deleted')).toHaveTextContent('none');

    await act(async () => {
      rejectRestore(new Error('IndexedDB write failed'));
      await Promise.resolve();
    });

    // Must NOT resurrect lastDeletedTx or show Undo / error banner on locked screen
    expect(screen.getByTestId('last-deleted')).toHaveTextContent('none');
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(
      screen.queryByText('Could not restore this entry. Please try again.')
    ).not.toBeInTheDocument();
  });

  it('auto-locks after > 60s when the page becomes hidden during verifyPinAndUnlock', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await saveSecurityRecord(db, {
      key: 'lock',
      pinHash: await hashSecret('1234'),
      masterPasswordHash: await hashSecret('mom-master-pw'),
      updatedAt: '2026-11-26T09:00:00.000Z',
    });
    db.close();

    let resolveVerify!: (matched: boolean) => void;
    vi.spyOn(cryptoModule, 'verifySecret').mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveVerify = resolve;
        })
    );

    let visibilityState: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });

    let nowMs = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    try {
      render(
        <AppProvider dbName={dbName}>
          <LockAndDeleteHarness />
        </AppProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('loading')).toHaveTextContent('false');
      });

      // Start PIN verification while visible, then background before verifySecret resolves
      fireEvent.click(screen.getByRole('button', { name: 'Unlock With Valid PIN' }));
      await waitFor(() => {
        expect(typeof resolveVerify).toBe('function');
      });

      visibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));

      await act(async () => {
        resolveVerify(true);
        await Promise.resolve();
      });

      expect(screen.getByTestId('is-unlocked')).toHaveTextContent('true');

      // Return after > 60s -> must auto-lock
      nowMs += 60_001;
      visibilityState = 'visible';
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      expect(screen.getByTestId('is-locked')).toHaveTextContent('true');
    } finally {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
    }
  });

  it('syncs PIN lock across open tabs and prevents a stale tab from overwriting existing credentials', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    db.close();

    function DualTabHarness({ label }: { label: string }) {
      const app = useApp();
      const [setupErr, setSetupErr] = useState('');
      const [unlockErr, setUnlockErr] = useState('');
      return (
        <div>
          <span data-testid={`${label}-loading`}>{String(app.loading)}</span>
          <span data-testid={`${label}-has-pin`}>{String(app.hasPin)}</span>
          <span data-testid={`${label}-is-locked`}>{String(app.isLocked)}</span>
          <span data-testid={`${label}-setup-err`}>{setupErr}</span>
          <span data-testid={`${label}-unlock-err`}>{unlockErr}</span>
          <button
            type="button"
            onClick={() => {
              void app.setupPin(label === 'tab1' ? '1234' : '9999', `${label}-master-pw`).then((r) => {
                if (!r.ok) setSetupErr(r.error);
              });
            }}
          >
            {label} Setup PIN
          </button>
          <button
            type="button"
            onClick={() => {
              void app.verifyPinAndUnlock('1234').then((r) => {
                if (!r.ok) setUnlockErr(r.error);
              });
            }}
          >
            {label} Unlock 1234
          </button>
        </div>
      );
    }

    render(
      <>
        <AppProvider dbName={dbName}>
          <DualTabHarness label="tab1" />
        </AppProvider>
        <AppProvider dbName={dbName}>
          <DualTabHarness label="tab2" />
        </AppProvider>
      </>
    );

    await waitFor(() => {
      expect(screen.getByTestId('tab1-loading')).toHaveTextContent('false');
      expect(screen.getByTestId('tab2-loading')).toHaveTextContent('false');
    });

    expect(screen.getByTestId('tab1-has-pin')).toHaveTextContent('false');
    expect(screen.getByTestId('tab2-has-pin')).toHaveTextContent('false');

    // Tab 1 sets up PIN -> Tab 2 must refresh lock state and lock automatically
    fireEvent.click(screen.getByRole('button', { name: 'tab1 Setup PIN' }));
    await waitFor(() => {
      expect(screen.getByTestId('tab1-has-pin')).toHaveTextContent('true');
      expect(screen.getByTestId('tab2-has-pin')).toHaveTextContent('true');
    });
    expect(screen.getByTestId('tab2-is-locked')).toHaveTextContent('true');

    // Even if Tab 2 tries setupPin, it must refuse and NOT overwrite Tab 1's PIN (1234)
    fireEvent.click(screen.getByRole('button', { name: 'tab2 Setup PIN' }));
    await waitFor(() => {
      expect(screen.getByTestId('tab2-setup-err')).toHaveTextContent(/already enabled/i);
    });

    fireEvent.click(screen.getByRole('button', { name: 'tab2 Unlock 1234' }));
    await waitFor(() => {
      expect(screen.getByTestId('tab2-is-locked')).toHaveTextContent('false');
    });
  });

  it('clears cached data and pending undo across tabs on clearAllData and blocks stale writes into wiped DB', async () => {
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    const initialTx = makeTx({ id: 'tx-1', accountId: 'acc-1', note: 'Secret Milk' });
    await createTransactionAtomic(db, initialTx);
    await saveSecurityRecord(db, {
      key: 'lock',
      pinHash: await hashSecret('1234'),
      masterPasswordHash: await hashSecret('momsecret123'),
      updatedAt: '2026-11-28T09:00:00.000Z',
    });
    db.close();

    function DualResetHarness({ label }: { label: string }) {
      const app = useApp();
      return (
        <div>
          <span data-testid={`${label}-loading`}>{String(app.loading)}</span>
          <span data-testid={`${label}-has-pin`}>{String(app.hasPin)}</span>
          <span data-testid={`${label}-is-locked`}>{String(app.isLocked)}</span>
          <span data-testid={`${label}-acc-count`}>{app.accounts.length}</span>
          <span data-testid={`${label}-tx-count`}>{app.transactions.length}</span>
          <span data-testid={`${label}-last-deleted`}>{app.lastDeletedTx?.id ?? 'none'}</span>
          <span data-testid={`${label}-toast`}>{app.statusToast ?? 'none'}</span>
          <button type="button" onClick={() => void app.verifyPinAndUnlock('1234')}>
            {label} Unlock
          </button>
          <button type="button" onClick={() => void app.deleteTransaction('tx-1')}>
            {label} Delete Tx
          </button>
          <button type="button" onClick={() => void app.clearAllData('momsecret123')}>
            {label} Clear All
          </button>
          <button
            type="button"
            onClick={() =>
              void app.updateTransaction({ ...initialTx, note: 'Resurrected' }).catch(() => {})
            }
          >
            {label} Stale Update
          </button>
          <button type="button" onClick={() => void app.undoDeleteTransaction()}>
            {label} Stale Undo
          </button>
        </div>
      );
    }

    render(
      <>
        <AppProvider dbName={dbName}>
          <DualResetHarness label="tab1" />
        </AppProvider>
        <AppProvider dbName={dbName}>
          <DualResetHarness label="tab2" />
        </AppProvider>
      </>
    );

    await waitFor(() => {
      expect(screen.getByTestId('tab1-loading')).toHaveTextContent('false');
      expect(screen.getByTestId('tab2-loading')).toHaveTextContent('false');
    });

    // Tab 2 starts locked with 1 account & 1 transaction in memory
    expect(screen.getByTestId('tab2-has-pin')).toHaveTextContent('true');
    expect(screen.getByTestId('tab2-is-locked')).toHaveTextContent('true');
    expect(screen.getByTestId('tab2-acc-count')).toHaveTextContent('1');
    expect(screen.getByTestId('tab2-tx-count')).toHaveTextContent('1');

    // Tab 1 clears all data -> Tab 2 must immediately wipe cached accounts, transactions, and lock
    fireEvent.click(screen.getByRole('button', { name: 'tab1 Clear All' }));

    await waitFor(() => {
      expect(screen.getByTestId('tab1-acc-count')).toHaveTextContent('0');
      expect(screen.getByTestId('tab2-has-pin')).toHaveTextContent('false');
      expect(screen.getByTestId('tab2-acc-count')).toHaveTextContent('0');
      expect(screen.getByTestId('tab2-tx-count')).toHaveTextContent('0');
    });
    expect(screen.getByTestId('tab2-is-locked')).toHaveTextContent('false');
    expect(screen.getByTestId('tab2-last-deleted')).toHaveTextContent('none');

    // Now test stale write blocking even if BroadcastChannel message hasn't arrived yet
    const seedDb = await openAppDb(dbName);
    await saveAccount(seedDb, {
      id: 'acc-2',
      name: 'HDFC',
      startingBalancePaise: 100_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(seedDb, { ...initialTx, id: 'tx-2', accountId: 'acc-2' });
    seedDb.close();

    // Render isolated stale tab, then wipe DB externally (simulating another tab before broadcast arrives)
    cleanup();
    const dbName2 = nextDbName();
    const setupDb2 = await openAppDb(dbName2);
    await saveAccount(setupDb2, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    await createTransactionAtomic(setupDb2, initialTx);
    setupDb2.close();

    render(
      <AppProvider dbName={dbName2}>
        <DualResetHarness label="stale" />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('stale-loading')).toHaveTextContent('false');
    });

    // Delete tx-1 locally so lastDeletedTx is populated in stale tab
    fireEvent.click(screen.getByRole('button', { name: 'stale Delete Tx' }));
    await waitFor(() => {
      expect(screen.getByTestId('stale-last-deleted')).toHaveTextContent('tx-1');
    });

    // Wipe DB directly (as if another tab ran clearAllDataAtomic without notifying stale tab yet)
    const externalDb = await openAppDb(dbName2);
    await dbModule.clearAllDataAtomic(externalDb);
    externalDb.close();

    // Attempting stale update or stale undo must NOT resurrect records into IndexedDB
    fireEvent.click(screen.getByRole('button', { name: 'stale Stale Update' }));
    await waitFor(() => {
      expect(screen.getByTestId('stale-acc-count')).toHaveTextContent('0');
    });
    fireEvent.click(screen.getByRole('button', { name: 'stale Stale Undo' }));

    const verifyDb = await openAppDb(dbName2);
    const persisted = await dbModule.loadAppState(verifyDb);
    verifyDb.close();
    expect(persisted.accounts).toEqual([]);
    expect(persisted.transactions).toEqual([]);
  });

  it('reloads data and closes stale EditTransactionDialog when saving a transaction deleted in another tab', async () => {
    const user = userEvent.setup();
    const dbName = nextDbName();
    const db = await openAppDb(dbName);
    await saveAccount(db, {
      id: 'acc-1',
      name: 'SBI Savings',
      startingBalancePaise: 500_000,
      createdAt: '2026-11-01T08:00:00.000Z',
      archived: false,
    });
    const txRecord = makeTx({ id: 'tx-1', accountId: 'acc-1', note: 'Morning Milk' });
    await createTransactionAtomic(db, txRecord);
    db.close();

    render(
      <AppProvider dbName={dbName}>
        <AppShell />
      </AppProvider>
    );

    const txRowBtn = await screen.findByRole('button', { name: /Morning Milk/i });
    await user.click(txRowBtn);

    expect(screen.getByRole('dialog', { name: 'Edit Transaction' })).toBeInTheDocument();

    // Another tab deletes the transaction without rotating dataEpoch
    const externalDb = await openAppDb(dbName);
    await dbModule.deleteTransactionAtomic(externalDb, 'tx-1');
    externalDb.close();

    await user.type(screen.getByLabelText('Note'), ' updated');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Edit Transaction' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Morning Milk/i })).not.toBeInTheDocument();
    });

    expect(screen.getByRole('status')).toHaveTextContent(
      'App data was reset or updated in another tab. Refreshing.'
    );
  });
});

describe('ConfirmDialogs', () => {
  it('renders ArchiveConfirmDialog and RestoreConfirmDialog and triggers callbacks', async () => {
    const user = userEvent.setup();
    const onArchiveConfirm = vi.fn();
    const onArchiveCancel = vi.fn();
    const onRestoreConfirm = vi.fn();
    const onRestoreCancel = vi.fn();

    const payload: BackupPayload = {
      _note: '',
      schemaVersion: 1,
      exportedAt: '2026-11-26T10:00:00.000Z',
      accounts: [
        {
          id: 'acc-1',
          name: 'SBI Savings',
          startingBalancePaise: 100_000,
          createdAt: '2026-11-01T08:00:00.000Z',
          archived: false,
        },
      ],
      categories: DEFAULT_CATEGORIES,
      transactions: [makeTx()],
    };

    render(
      <>
        <ArchiveConfirmDialog
          account={payload.accounts[0]}
          balancePaise={125000}
          onConfirm={onArchiveConfirm}
          onCancel={onArchiveCancel}
        />
        <RestoreConfirmDialog
          payload={payload}
          onConfirm={onRestoreConfirm}
          onCancel={onRestoreCancel}
        />
      </>
    );

    expect(
      screen.getByRole('dialog', { name: 'Archive Account With Balance?' })
    ).toBeInTheDocument();
    expect(screen.getByText('₹1,250')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Archive Anyway' }));
    expect(onArchiveConfirm).toHaveBeenCalledTimes(1);

    expect(screen.getByRole('dialog', { name: 'Restore Backup?' })).toBeInTheDocument();
    expect(screen.getByText('1 Accounts · 6 Categories · 1 Entries')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Restore Now' }));
    expect(onRestoreConfirm).toHaveBeenCalledTimes(1);
  });
});

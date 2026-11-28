# Delete Archived Bank Account & Clear All Data — Design Document

> **Status:** Approved
> **Interactive Prototype:** [account-delete-and-clear-data-prototype.html](account-delete-and-clear-data-prototype.html)
> **Issues:**
> - [#2 — Option to delete a bank account after archiving](https://github.com/abhikmp/mom-expense-tracker/issues/2) (`Medium` · `Feature`)
> - [#3 — Option to clear all data in Manage & Settings](https://github.com/abhikmp/mom-expense-tracker/issues/3) (`High` · `Feature`)

## 1. Intent & Why

- **#2 (Delete Archived Account):** Let the user remove closed or unused bank accounts from **Manage & Settings** once archived, without losing any historical transactions or breaking balance/spending history.
- **#3 (Clear All Data):** Give the user a safe, deliberate way to wipe all app data from the bottom of **Manage & Settings** and start fresh—protected against accidental taps by requiring the **Master Password** (when PIN Lock is enabled) and typing **`Delete`**.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Allow deleting an account only after it has been archived, while keeping every historical transaction intact and visibly tagged **`Deleted Acct`** next to its account name in transaction views and CSV exports.
- Allow creating a new account later with the same name as a previously deleted account without ID collisions or visual ambiguity.
- Provide a **Clear All Data** section at the bottom of **Manage & Settings** (always visible, even when PIN Lock is active and locked) that resets the entire app—accounts, transactions, categories, settings, and PIN Lock/Master Password—to a fresh-install state.
- Require **Master Password** (when `hasPin === true`, sharing the existing 5-attempt / 30s cooldown) plus typing **`Delete`** (case-insensitive) before clearing all data.

### Non-Goals
- Restoring/un-deleting a deleted bank account from inside the UI (restoring an earlier JSON backup can still recover it).
- Hard-deleting `BankAccount` records out of JSON backups or relaxing `validateBackupPayload` referential integrity.
- Allowing deletion of active (non-archived) accounts directly without archiving first.

### Anti-Goals
- Deleting historical transactions when an archived account is deleted.
- Exposing account or transaction counts inside the **Clear All Data** card or modal while the app is locked (`isLocked === true`).
- Allowing **Clear All Data** to bypass Master Password throttling/cooldowns.

## 3. Approaches Considered

| Feature | Approach | Trade-offs | Verdict |
|---|---|---|---|
| **#2 Delete Account** | **A. Soft-delete (`deleted?: boolean`, `deletedAt?: string`) on `BankAccount`** | Keeps `BankAccount` metadata in IndexedDB and `BackupPayload` (`schemaVersion: 1`) so names, `EditTransactionDialog`, CSV exports, and backup validation work with zero breaking schema changes. | **Selected** |
| **#2 Delete Account** | **B. Hard-delete `BankAccount` + snapshot `accountName` on `Transaction`** | Removes the account object, but mutates historical transactions on delete and weakens backup `accountId` validation. | Not selected |
| **#3 Clear All Data** | **A. Single atomic `clearAllDataAtomic(db)` transaction + `ClearDataConfirmDialog`** | Resets all 5 stores (`accounts`, `categories`, `transactions`, `settings`, `security`) atomically, avoids `indexedDB.deleteDatabase` `onblocked` hangs across open connections/tabs, and keeps React state/toasts/tests clean. | **Selected** |
| **#3 Clear All Data** | **B. `indexedDB.deleteDatabase` + full page reload** | Simpler storage call, but risks `onblocked` hangs with open connections and disrupts SPA state and testability. | Not selected |

## 4. Decided Behavior

### 4.1 Issue #2 — Delete Archived Bank Account
- **Data Model (`src/domain/types.ts`, `src/domain/validation.ts`):**
  - Add optional `deleted?: boolean` and `deletedAt?: string` to `BankAccount`.
  - `validateBackupPayload` accepts optional `deleted` (`boolean`) and `deletedAt` (`string`); `restoreBackupAtomic` picks the first account with `!account.archived && !account.deleted` for `lastUsedAccountId`.
- **Manage & Settings (`src/views/ManageView.tsx`, `src/components/ConfirmDialogs.tsx`):**
  - Filter out `deleted` accounts (`!acc.deleted`) in the **Bank Accounts** list and in `#sec-export`'s account count.
  - Show a **Delete** button (`btn-danger-outline btn-sm`) only on archived accounts (`acc.archived === true`).
  - Clicking **Delete** always opens `DeleteAccountConfirmDialog`:
    - If `computeAccountBalancePaise(acc, transactions) !== 0`, displays a warning banner with the remaining balance.
    - Explains that the account will be removed from **Manage & Settings** while historical transactions stay intact with a `Deleted Acct` tag.
    - Confirming (`Delete Account`, `btn-danger-fill`) marks `archived: true, deleted: true, deletedAt: <ISO>` in IndexedDB, clears `lastUsedAccountId` / `selectedBankId` if they pointed to that account, and shows a confirmation toast.
- **Account Calculations, Navigation & Views:**
  - `computeTotalActiveBalancePaise` and `isBackupReminderDue` (`src/domain/calculations.ts`) already ignore `archived` accounts; guard `!account.deleted` as well.
  - `HomeView` (`!a.archived && !a.deleted`), `RecordView` (`!a.archived && !a.deleted`), and `BankHistoryView` (if `!acc || acc.deleted`, fall back to `HomeView`) never show deleted accounts.
- **Transaction Rows & Edit Dialog (`src/components/TransactionRow.tsx`, `src/components/EditTransactionDialog.tsx`):**
  - In `TransactionRow`, when `!hideAccount` and `acc?.deleted`, render the account name followed by an inline **`Deleted Acct`** pill badge (`pill-danger`) in the metadata line (e.g., `HDFC [Deleted Acct] · GPay · Note`).
  - In `EditTransactionDialog`, keep full Edit & Delete support for transactions belonging to a deleted account: include `tx.accountId` in the dropdown labeled `Account Name (Deleted)` so the user can edit fields, reassign to an active account, or delete the entry.
- **CSV Export (`src/export/csv.ts`):**
  - `buildBalancesCsv` excludes accounts with `acc.deleted === true`.
  - `buildTransactionsCsv` keeps all rows and writes `Account Name (Deleted)` in the `Account` column when `acc?.deleted` is true.

### 4.2 Issue #3 — Clear All Data in Manage & Settings
- **Placement, Visual Design & Visibility (`src/views/ManageView.tsx`, `src/styles/app.css`):**
  - Place a **Clear All Data** danger section (`#sec-clear-data`) at the bottom of **Manage & Settings** (below **Backup & Restore (.json)**, above `Version X.Y.Z`), following the layout validated in [account-delete-and-clear-data-prototype.html](account-delete-and-clear-data-prototype.html):
    - `.card-danger` tinted surface (`color-mix(in srgb, var(--color-destructive-bg) 34%, var(--color-card))`) with `--color-destructive-border`.
    - Left-aligned `40×40` `.danger-badge` warning icon container (`--color-destructive-bg` / `--color-destructive-border` / `--color-destructive-ink`) next to the **`Clear All Data`** heading and a **`Danger Zone`** pill (`pill-danger`).
    - Full-width solid red action button (`btn-danger-fill btn-block`) with a trash icon.
  - Render this section **outside** the `isLocked` gate so it stays accessible even when PIN Lock is enabled and locked (and do **not** auto-close `ClearDataConfirmDialog` when `isLocked` is `true`).
  - When `isLocked === true`, do **not** display account or transaction counts in either the card or the confirmation dialog.
- **Confirmation Modal (`ClearDataConfirmDialog` in `src/components/ConfirmDialogs.tsx`):**
  - **When `hasPin === true`:** Displays a **Master Password** input (with show/hide eye toggle) and shares the persistent `failedMasterAttempts` / `masterCooldownUntil` (5 wrong attempts → 30s cooldown) in the `security` store.
  - **Always:** Displays a text input labeled `Type "Delete" to confirm` (matched trimmed and case-insensitively: `value.trim().toLowerCase() === 'delete'`).
  - **Submit button (`Clear All Data`, `btn-danger-fill`):** Stays disabled until `"Delete"` matches, Master Password is non-empty (when `hasPin === true`), and no cooldown or submission is active.
  - On submit with `hasPin === true`: verifies Master Password via `verifySecret` + `recordFailedAttemptAtomic(db, 'master')`. On wrong Master Password, clears only the Master Password field (keeping `"Delete"`), displays the inline error/cooldown message, and focuses the password input.
- **Atomic Reset (`src/storage/db.ts`, `src/state/AppContext.tsx`):**
  - `clearAllDataAtomic(db)` executes one readwrite transaction across `['accounts', 'categories', 'transactions', 'settings', 'security']`: clears all 5 stores and seeds `DEFAULT_CATEGORIES` and `DEFAULT_SETTINGS`.
  - `AppContext` resets all in-memory state (`accounts`, `categories`, `transactions`, `settings` including Light theme and default modes, `hasPin: false`, `isUnlocked: false`, `securityRecord: null`, throttle state, `lastDeletedTx: null`, `selectedBankId: null`, `preselectedAccountId: null`, `saveBanner: null`, `filters`, `selectedMonth`, `backupDismissed: false`), closes modals, broadcasts `postSecurityChanged()`, navigates to `'home'`, and shows a confirmation toast.

## 5. Left to the Builder

- Exact CSS styling for `.pill-danger` (using existing `--color-destructive-bg` / `--color-destructive-ink` tokens) and danger card layout in `src/styles/app.css`.
- Unit and component test coverage across `tests/storage/db.test.ts`, `tests/domain/validation.test.ts`, `tests/export/csv.test.ts`, `tests/components/ManageView.test.tsx`, `tests/components/AllTransactionsAndEdit.test.tsx`, and `tests/components/PinLockViews.test.tsx`.

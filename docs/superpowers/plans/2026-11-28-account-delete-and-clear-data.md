# Delete Archived Bank Account & Clear All Data Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement Issue #2 (soft-deleting archived bank accounts while keeping historical transactions intact with a `Deleted Acct` pill) and Issue #3 (a red-accented Danger Zone **Clear All Data** flow at the bottom of **Manage & Settings** gated by Master Password + `"Delete"` confirmation).

**Architecture:** Soft-delete `BankAccount` records via optional `deleted?: boolean` and `deletedAt?: string` fields so existing `schemaVersion: 1` backups, CSV transaction history, and `EditTransactionDialog` retain account names without breaking `accountId` referential integrity. Implement **Clear All Data** as a single atomic IndexedDB transaction (`clearAllDataAtomic`) across all five stores (`accounts`, `categories`, `transactions`, `settings`, `security`), reusing existing PBKDF2 Master Password verification and persistent 5-attempt / 30s cooldown logic in `AppContext`.

**Tech Stack:** React 19, TypeScript, Vite, IndexedDB (`idb`), Web Crypto (`PBKDF2-SHA256`), Phosphor Icons, Vitest + Testing Library + `fake-indexeddb`.

**Spec:** [2026-11-28-account-delete-and-clear-data-design.md](../specs/2026-11-28-account-delete-and-clear-data-design.md) and [account-delete-and-clear-data-prototype.html](../specs/account-delete-and-clear-data-prototype.html)

## Global Constraints

- Exact pill label for deleted accounts in transaction rows: `Deleted Acct` (with `.pill.pill-sm.pill-danger`).
- Exact confirmation input label in `ClearDataConfirmDialog`: `Type "Delete" to confirm` (matched trimmed and case-insensitively: `value.trim().toLowerCase() === 'delete'`).
- **Clear All Data** card (`#sec-clear-data`) sits at the bottom of **Manage & Settings** (below `#sec-backup`, above `Version X.Y.Z`) and remains visible even when `isLocked === true`; when `isLocked === true`, account and transaction counts must NOT be displayed in the card or modal.
- Only archived accounts (`acc.archived && !acc.deleted`) expose the **Delete** button in **Manage & Settings**; deleting an account never deletes its historical transactions.
- `schemaVersion` remains `1` for JSON backups (`BackupPayload`), and `DB_VERSION` remains `2`.

## Review Focus

- Restoring an older JSON backup without `deleted`/`deletedAt` fields succeeds, while malformed `deleted` (non-boolean) or `deletedAt` (non-string) values in a backup are rejected by `validateBackupPayload`.
- Creating a new bank account with the exact same name as a previously soft-deleted account causes no ID collision and keeps old (`Deleted Acct`) vs new entries visually distinct.
- Opening and submitting **Clear All Data** while `isLocked === true` keeps the modal open (does not auto-dismiss on `isLocked`), hides all counts, and shares the persistent 5-attempt / 30s Master Password cooldown with **Forgot PIN?**.
- `ClearDataConfirmDialog` enables its submit button for trimmed/case-insensitive `"Delete"` (`"  delete  "`, `"DELETE"`) and clears only the Master Password field (keeping `"Delete"`) on a wrong Master Password.
- Soft-deleting an archived account with a non-zero balance shows a warning banner in `DeleteAccountConfirmDialog`, excludes it from `computeTotalActiveBalancePaise` / `bank-balances-*.csv`, and redirects `BankHistoryView` back to `HomeView` if that bank was selected.

---

### Task 1: Domain Types, Validation, Calculations & CSV Export for Soft-Deleted Accounts (#2)

**Files:**
- Modify: `src/domain/types.ts:12-19`
- Modify: `src/domain/validation.ts:35-45`
- Modify: `src/domain/calculations.ts:52-64,159-168`
- Modify: `src/export/csv.ts:63-116`
- Test: `tests/domain/validation.test.ts`
- Test: `tests/domain/calculations.test.ts`
- Test: `tests/export/csv.test.ts`

**Interfaces:**
- Produces:
  - `BankAccount` with optional `deleted?: boolean` and `deletedAt?: string` (`src/domain/types.ts`)
  - Updated `validateBackupPayload` (`src/domain/validation.ts`), `computeTotalActiveBalancePaise` & `isBackupReminderDue` (`src/domain/calculations.ts`), and `buildTransactionsCsv` & `buildBalancesCsv` (`src/export/csv.ts`).

- [ ] **Step 1: Write failing tests for backup validation, calculations, and CSV exports with `deleted` accounts**

Add tests to:
- `tests/domain/validation.test.ts`:
  - `accepts accounts with optional deleted and deletedAt fields` (`deleted: true, deletedAt: '2026-11-28T10:00:00Z'` -> `valid: true`)
  - `rejects non-boolean deleted or non-string deletedAt on backup accounts` (`deleted: 'yes'` -> `valid: false`; `deletedAt: 123` -> `valid: false`)
- `tests/domain/calculations.test.ts`:
  - `computeTotalActiveBalancePaise` excludes accounts where `deleted: true` even if `archived` were `false`
  - `isBackupReminderDue` ignores accounts where `deleted: true` when checking for active accounts
- `tests/export/csv.test.ts`:
  - `buildBalancesCsv` excludes accounts with `deleted: true`
  - `buildTransactionsCsv` keeps rows for deleted accounts and writes `"Deleted Bank (Deleted)"` in the `Account` column

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/domain/validation.test.ts tests/domain/calculations.test.ts tests/export/csv.test.ts`
Expected: FAIL on the newly added assertions for `deleted` accounts.

- [ ] **Step 3: Implement domain, validation, calculation, and CSV changes**

- `src/domain/types.ts`: Add `deleted?: boolean; deletedAt?: string;` to `BankAccount`.
- `src/domain/validation.ts`: In `validateAccount`, validate `(item.deleted === undefined || typeof item.deleted === 'boolean')` and `(item.deletedAt === undefined || typeof item.deletedAt === 'string')`.
- `src/domain/calculations.ts`: Guard `!account.archived && !account.deleted` in `computeTotalActiveBalancePaise` and `isBackupReminderDue`.
- `src/export/csv.ts`:
  - In `buildTransactionsCsv`: render `acc ? (acc.deleted ? `${acc.name} (Deleted)` : acc.name) : 'Unknown'`.
  - In `buildBalancesCsv`: filter `accounts.filter((acc) => !acc.deleted)` before mapping rows.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/domain/validation.test.ts tests/domain/calculations.test.ts tests/export/csv.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/domain/types.ts src/domain/validation.ts src/domain/calculations.ts src/export/csv.ts tests/domain/validation.test.ts tests/domain/calculations.test.ts tests/export/csv.test.ts
git commit -m "feat: handle soft-deleted accounts in domain validation, calculations, and CSV export"
```

---

### Task 2: Storage Layer — Soft-Delete Account & Atomic Clear All Data (`src/storage/db.ts`)

**Files:**
- Modify: `src/storage/db.ts:250-385,550-580`
- Test: `tests/storage/db.test.ts`

**Interfaces:**
- Consumes: `DEFAULT_CATEGORIES`, `DEFAULT_SETTINGS`, `BankAccount`, `AppDbState` (`src/domain/types.ts`)
- Produces:
  - `softDeleteAccountAtomic(db: IDBPDatabase<MomExpenseDbSchema>, accountId: string, deletedAtIso: string): Promise<{ account: BankAccount; settings: AppSettings } | null>`
  - `clearAllDataAtomic(db: IDBPDatabase<MomExpenseDbSchema>): Promise<AppDbState>`
  - Updated `restoreBackupAtomic` picking `accounts.find((account) => !account.archived && !account.deleted)` for `lastUsedAccountId`.

- [ ] **Step 1: Write failing tests in `tests/storage/db.test.ts`**

Add tests for:
- `softDeleteAccountAtomic`:
  - Marks an archived account `archived: true, deleted: true, deletedAt`, preserves all its transactions in IndexedDB, and clears `settings.lastUsedAccountId` if it matched `accountId` (preserving `lastUsedAccountId` otherwise).
  - Throws or returns `null` if account does not exist; leaves non-archived account untouched or handles archived requirement in `AppContext` (test soft-delete persistence cleanly).
- `restoreBackupAtomic`:
  - Skips `{ archived: false, deleted: true }` or `{ archived: true, deleted: true }` when choosing `lastUsedAccountId`.
- `clearAllDataAtomic`:
  - Given populated `accounts`, `transactions`, custom `categories`, custom `settings` (`theme: 'dark'`, custom payment modes, `lastBackupOrExportAt`, `changesSinceLastBackup`), and `security` (`lock` + `throttle` records):
  - Clears `accounts`, `transactions`, and `security` completely (`loadSecurityRecord(db)` is `null`, throttle counters reset to `0`), and restores `DEFAULT_CATEGORIES` and `DEFAULT_SETTINGS` atomically.

- [ ] **Step 2: Run storage tests to verify failure**

Run: `npx vitest run tests/storage/db.test.ts`
Expected: FAIL (`softDeleteAccountAtomic` / `clearAllDataAtomic` not exported).

- [ ] **Step 3: Implement `softDeleteAccountAtomic`, `restoreBackupAtomic` guard, and `clearAllDataAtomic` in `src/storage/db.ts`**

- `softDeleteAccountAtomic(db, accountId, deletedAtIso)`: single readwrite transaction on `['accounts', 'settings']`; reads `existing = await accountsStore.get(accountId)`, returns `null` if `!existing`; writes `{ ...existing, archived: true, deleted: true, deletedAt: deletedAtIso }`; reads `current = toAppSettings(...)` and if `current.lastUsedAccountId === accountId`, writes `lastUsedAccountId: null`. Returns `{ account: updated, settings: nextSettings }`.
- `clearAllDataAtomic(db)`: single readwrite transaction on `['accounts', 'categories', 'transactions', 'settings', 'security']`; clears all 5 stores in parallel; puts cloned `DEFAULT_CATEGORIES` and `toSettingsRecord(cloneDefaultSettings())`; awaits `tx.done` and returns `{ accounts: [], categories: sortCategories(categories), transactions: [], settings: cloneDefaultSettings() }`.

- [ ] **Step 4: Run storage tests to verify they pass**

Run: `npx vitest run tests/storage/db.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/storage/db.ts tests/storage/db.test.ts
git commit -m "feat: add softDeleteAccountAtomic and clearAllDataAtomic in storage layer"
```

---

### Task 3: AppContext Actions — `deleteAccount` & `clearAllData`

**Files:**
- Modify: `src/state/AppContext.tsx:35-155,1085-1160,1275-1435`
- Test: `tests/components/ManageView.test.tsx` (tested via UI in Task 5, plus verify types/build)

**Interfaces:**
- Consumes: `softDeleteAccountAtomic`, `clearAllDataAtomic` (`src/storage/db.ts`), `verifySecret` (`src/security/crypto.ts`)
- Produces on `AppContextValue`:
  - `deleteAccount: (id: string) => Promise<void>`
  - `clearAllData: (masterPassword?: string) => Promise<{ ok: true } | { ok: false; error: string }>`

- [ ] **Step 1: Add `deleteAccount` and `clearAllData` to `AppContextValue` and implement them in `src/state/AppContext.tsx`**

- `deleteAccount(id)`:
  - Finds `target = accounts.find((a) => a.id === id)`. If `!target || !target.archived || target.deleted`, returns early.
  - Calls `softDeleteAccountAtomic(db, id, new Date().toISOString())`.
  - Updates `accounts` state (`prev.map(a => a.id === id ? result.account : a)`) and `settings` (`result.settings`).
  - If `selectedBankId === id`, sets `selectedBankId(null)`.
  - Calls `showToast(\`Deleted ${target.name}. Historical transactions remain intact.\`)`.
- `clearAllData(masterPassword?: string)`:
  - Checks `latestRecord = await loadSecurityRecord(db)` and `latestThrottle = await loadSecurityThrottle(db)` (syncing `securityRecordRef` / `setSecurityRecord` / `applyThrottleState` just like `verifyMasterAndProceed`).
  - If `latestRecord !== null`:
    - Checks `masterCooldownUntil > Date.now()` and `latestThrottle.masterCooldownUntil > Date.now()`, returning `{ ok: false, error: \`Too many wrong attempts. Wait ${remainingSec} seconds and try again.\` }` if active.
    - If `!masterPassword`, returns `{ ok: false, error: 'Please enter your Master Password.' }`.
    - Verifies `await verifySecret(masterPassword, latestRecord.masterPasswordHash)`; on mismatch, calls `recordFailedAttemptAtomic(db, 'master')`, `applyThrottleState`, `postSecurityChanged()`, returning cooldown or `'Incorrect Master Password. Please try again.'`.
  - Runs `const reset = await clearAllDataAtomic(db)`.
  - Cancels any pending delete-undo (`pendingUndoEpochRef.current += 1; setLastDeletedTx(null)`), clears `securityRecordRef.current = null; setSecurityRecord(null); updateUnlocked(false); backgroundedAtRef.current = null; resetThrottleState(); setPinModalMode(null); themeToggledDuringInitRef.current = false`.
  - Sets `accounts`, `categories`, `transactions`, `settings` from `reset`, resets `backupDismissed(false)`, `selectedBankId(null)`, `preselectedAccountId(null)`, `saveBanner(null)`, `filtersState(INITIAL_FILTERS)`, `selectedMonthState(getCurrentMonthYM())`, `view('home')`.
  - Calls `postSecurityChanged()` and `showToast('All app data cleared. Starting fresh.', 'success')`, returning `{ ok: true }`.
- Also update `restoreBackup` toast account count to `restored.accounts.filter((a) => !a.deleted).length`? Wait: check existing `ManageView.test.tsx` assertions first so we don't break existing tests unless intended; for backups with no `deleted` accounts `filter(a => !a.deleted).length === restored.accounts.length`. Using `!a.deleted` is consistent!

- [ ] **Step 2: Run TypeScript check and existing tests**

Run: `npx tsc -b; npx vitest run tests/storage/db.test.ts`
Expected: Type-check succeeds and storage tests PASS.

- [ ] **Step 3: Commit**

```bash
git add src/state/AppContext.tsx
git commit -m "feat: add deleteAccount and clearAllData actions to AppContext"
```

---

### Task 4: Transaction Views, Edit Dialog & Bank Views for `Deleted Acct` (#2)

**Files:**
- Modify: `src/styles/app.css` (add `.pill-sm`, `.pill-danger`, `.tx-meta-account`, `.tx-meta` flex alignment)
- Modify: `src/components/TransactionRow.tsx`
- Modify: `src/components/EditTransactionDialog.tsx:80-85,250-260`
- Modify: `src/views/HomeView.tsx:34`
- Modify: `src/views/RecordView.tsx:43`
- Modify: `src/views/BankHistoryView.tsx:27-31`
- Test: `tests/components/AllTransactionsAndEdit.test.tsx`
- Test: `tests/components/HomeAndBankFlow.test.tsx`

**Interfaces:**
- Consumes: `BankAccount.deleted` (`src/domain/types.ts`)
- Produces: `TransactionRow` rendering `<span className="pill pill-sm pill-danger">Deleted Acct</span>` beside deleted account names, `EditTransactionDialog` labeling deleted accounts `${acc.name} (Deleted)`, and deleted-account filtering across `HomeView`, `RecordView`, and `BankHistoryView`.

- [ ] **Step 1: Write failing component tests**

- In `tests/components/AllTransactionsAndEdit.test.tsx`:
  - `shows Deleted Acct pill on transactions for soft-deleted accounts and keeps full edit/delete support in EditTransactionDialog` (seeds a soft-deleted account `'ICICI Old'` + an active `'ICICI Old'` account with the same name to verify both rows render distinctly, only the old transaction shows `Deleted Acct`, and opening `EditTransactionDialog` shows `ICICI Old (Deleted)` and allows saving an edit).
- In `tests/components/HomeAndBankFlow.test.tsx`:
  - `excludes deleted accounts from Home balances/account list and falls back to Home if BankHistoryView targets a deleted account`

- [ ] **Step 2: Run component tests to verify failure**

Run: `npx vitest run tests/components/AllTransactionsAndEdit.test.tsx tests/components/HomeAndBankFlow.test.tsx`
Expected: FAIL (`Deleted Acct` pill not rendered).

- [ ] **Step 3: Implement UI updates across `TransactionRow`, `EditTransactionDialog`, `HomeView`, `RecordView`, `BankHistoryView`, and `app.css`**

- `src/styles/app.css`:
  - Update `.tx-meta` to flex-wrap with `gap: 5px; align-items: center;` and add `.tx-meta-account { display: inline-flex; align-items: center; gap: 5px; }`.
  - Add `.pill-sm { min-height: 19px; padding: 1px 7px; font-size: 11px; }` and `.pill-danger { background: var(--color-destructive-bg); color: var(--color-destructive-ink); }`.
- `src/components/TransactionRow.tsx`:
  - Render `!hideAccount` account label cleanly: if `acc?.deleted`, render `<span className="tx-meta-account"><span>{acc.name}</span><span className="pill pill-sm pill-danger">Deleted Acct</span></span>`, joined with `mode` and `note` via `·`.
- `src/components/EditTransactionDialog.tsx`:
  - Filter `txAccounts = accounts.filter((a) => (!a.archived && !a.deleted) || a.id === tx.accountId)`.
  - Label options: `{acc.name}{acc.deleted ? ' (Deleted)' : acc.archived ? ' (Archived)' : ''}`.
- `src/views/HomeView.tsx` & `src/views/RecordView.tsx`: filter `accounts.filter((a) => !a.archived && !a.deleted)`.
- `src/views/BankHistoryView.tsx`: `if (!acc || acc.deleted) { return <HomeView onEditTx={onEditTx} />; }`.

- [ ] **Step 4: Run component tests to verify they pass**

Run: `npx vitest run tests/components/AllTransactionsAndEdit.test.tsx tests/components/HomeAndBankFlow.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/styles/app.css src/components/TransactionRow.tsx src/components/EditTransactionDialog.tsx src/views/HomeView.tsx src/views/RecordView.tsx src/views/BankHistoryView.tsx tests/components/AllTransactionsAndEdit.test.tsx tests/components/HomeAndBankFlow.test.tsx
git commit -m "feat: render Deleted Acct tag and guard deleted accounts across transaction and bank views"
```

---

### Task 5: Confirmation Dialogs & ManageView UI (#2 Delete Archived Account & #3 Clear All Data)

**Files:**
- Modify: `src/styles/app.css` (`.card-danger`, `.danger-header`, `.danger-badge`, `.danger-copy`, `.danger-title-row`, `.section-title-danger`, `.btn-danger-fill:not(:disabled):hover`, `.btn:disabled`, `.btn-block`)
- Modify: `src/components/ConfirmDialogs.tsx` (add `DeleteAccountConfirmDialog`, `ClearDataConfirmDialog`; update `RestoreConfirmDialog` non-deleted count)
- Modify: `src/views/ManageView.tsx`
- Test: `tests/components/ManageView.test.tsx`
- Test: `tests/components/PinLockViews.test.tsx`

**Interfaces:**
- Consumes: `deleteAccount`, `clearAllData`, `hasPin`, `isLocked`, `masterCooldownUntil` (`src/state/AppContext.tsx`)
- Produces:
  - `DeleteAccountConfirmDialog` & `ClearDataConfirmDialog` (`src/components/ConfirmDialogs.tsx`)
  - Archived **Delete** button + `#sec-clear-data` Danger Zone card at the bottom of `ManageView`.

- [ ] **Step 1: Write failing tests in `tests/components/ManageView.test.tsx` and `tests/components/PinLockViews.test.tsx`**

In `tests/components/ManageView.test.tsx`:
- `shows Delete button only on archived accounts, warns when balance is non-zero, soft-deletes account while keeping historical transactions intact`
- `allows creating a new account with the same name as a deleted account without collision`
- `renders Clear All Data Danger Zone card at the bottom of Manage & Settings; when PIN is off, requires typing "Delete" (any case) before resetting all data to fresh defaults`
- `when PIN is enabled and unlocked, Clear All Data requires both Master Password and "Delete", handles wrong password and clears everything including PIN lock`

In `tests/components/PinLockViews.test.tsx`:
- `keeps Clear All Data card accessible on Manage & Settings while locked, hides account/entry counts inside modal, enforces 5-attempt Master Password cooldown, and resets app including PIN lock`

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/components/ManageView.test.tsx tests/components/PinLockViews.test.tsx`
Expected: FAIL (new Delete / Clear All Data UI elements not found).

- [ ] **Step 3: Implement `DeleteAccountConfirmDialog`, `ClearDataConfirmDialog`, `ManageView`, and `app.css` styles**

- `src/styles/app.css`:
  - Add `.btn:disabled { opacity: 0.5; cursor: not-allowed; }`, `.btn-block { width: 100%; }`, `.btn-danger-fill:not(:disabled):hover { background: #B91C1C; }`.
  - Add `.card-danger`, `.danger-header`, `.danger-badge`, `.danger-copy`, `.danger-title-row`, `.section-title-danger` matching the approved prototype (`account-delete-and-clear-data-prototype.html`).
- `src/components/ConfirmDialogs.tsx`:
  - `DeleteAccountConfirmDialog({ account, balancePaise, submitting, onConfirm, onCancel })`: always renders when `account` is non-null; if `balancePaise !== 0`, shows warning banner with remaining balance; explains historical transactions stay intact with `Deleted Acct` tag; `Cancel` + `Delete Account` (`btn-danger-fill`).
  - `ClearDataConfirmDialog({ open, hasPin, isLocked, accountCount, transactionCount, masterCooldownUntil, onConfirm, onCancel })`:
    - Uses `DialogShell` (`title="Clear All App Data?"`).
    - When `!isLocked`, shows `{accountCount} Accounts · {transactionCount} Entries` summary card; when `isLocked`, omits counts completely.
    - Shows error banner warning that everything including PIN Lock will be permanently erased.
    - When `hasPin === true`, renders **Master Password** input with show/hide eye toggle (matching `PinModal` pattern).
    - Always renders `Type "Delete" to confirm` input (`placeholder="Delete"`).
    - Ticks 500ms interval while `masterCooldownUntil > Date.now()` to display live countdown.
    - Keeps `Clear All Data` submit button (`btn-danger-fill`) disabled until `confirmText.trim().toLowerCase() === 'delete'`, `(!hasPin || masterPassword.length > 0)`, `!inCooldown`, and `!submitting`.
    - On submit, awaits `onConfirm(hasPin ? masterPassword : undefined)`; if `!result.ok`, clears only `masterPassword`, displays `result.error`, and focuses `#clear-master-input`; if `result.ok`, calls `onCancel()`/closes.
- `src/views/ManageView.tsx`:
  - Compute `visibleAccounts = accounts.filter((a) => !a.deleted)`.
  - Render `visibleAccounts` in `#sec-accounts` and `visibleAccounts.length` in `#sec-export`.
  - Render **Delete** button (`btn-danger-outline btn-sm`) when `acc.archived` is `true`.
  - Render `#sec-clear-data` Danger Zone card (with `Warning` inside `.danger-badge`, `Danger Zone` pill, `Clear All Data` heading, and full-width `btn-danger-fill` button with `Trash` icon) **outside** `{isLocked ? ... : ...}`, directly above `<p className="app-version num">Version {__APP_VERSION__}</p>`.
  - Note: in the `useEffect` that cleans up dialogs when `isLocked` becomes `true`, close `archiveConfirmAccountId`, `deleteConfirmAccountId`, and `restoreConfirmPayload`, but do **not** close `clearDataOpen` so locked users can still open and complete **Clear All Data**.

- [ ] **Step 4: Run full test suite and production build**

Run: `npx vitest run; npm run build`
Expected: All tests PASS and `tsc -b && vite build` succeeds with zero errors.

- [ ] **Step 5: Commit**

```bash
git add src/styles/app.css src/components/ConfirmDialogs.tsx src/views/ManageView.tsx tests/components/ManageView.test.tsx tests/components/PinLockViews.test.tsx
git commit -m "feat: add archived account deletion and Clear All Data danger zone UI (Fixes #2, #3)"
```

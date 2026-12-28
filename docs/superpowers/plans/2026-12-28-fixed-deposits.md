# Fixed Deposits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Track Savings and FD balances, independent top-ups, scheduled interest, corrections and manual settlements through the approved Home, summary and passbook screens.

**Architecture:** Keep one transaction per movement, with signed account effects and an FD reference. Store deposit terms and payment history separately from money movements. Calculate changes in a pure domain function, then commit all affected records in a single IndexedDB transaction. Use the same calculation for previews, account balances and exports.

**Tech Stack:** React 19, TypeScript, Vite, IndexedDB via idb, Vitest, Testing Library, fake-indexeddb, existing CSS tokens.

**Spec:** [Fixed deposits and savings accounts](../specs/2026-12-28-fixed-deposits-design.md). Read the full approved rules and examples before each task.

## Global Constraints

- All amounts are integer paise. Rates use integer basis points, so 7% is 700. Use local ISO calendar dates and stable IDs. Round each payment separately.
- Use the existing app shell, theme, account names, PIN, data epoch and backup reminder. Existing accounts default to Savings. No bank connection, message access or external notification service.
- Automatic catch-up is silent. Maturity prompts persist until settlement. Renewal always requires a user decision.
- Keep the approved prototype as a visual reference. Exclude demo controls and sample data from production.
- The tasks form one feature. Complete the storage and backup work before exposing FD writes through the UI. Commit each task separately. Use a disposable database for QA and record expected versus observed results.
- Use `npm test -- <test path>` for the focused cycle. The first run must fail for the missing behavior. Run the same command after the change and require all assertions to pass. For UI tasks, use an isolated browser profile with `npm run dev`. For domain-only tasks, use the Vitest debugger and inspect the calculated values independently of the assertions.
- Use `npm test` and `npm run build` for the final gate. Follow AGENTS.md for the release and issue closure. The current version is 1.1.0. A breaking backup format requires a major release when shipped.

## Review Focus

1. A restored pending payment must stay pending after reopening. Task 6.
2. Two tabs must never post the same payment or settle the same deposit twice. Task 5.
3. A corrected credit must never change a successor FD without review. Task 4.
4. Month-end dates must recover their original day after February. Task 1.
5. A locked record form must not reveal a source balance through an error message. Task 7.

## File map and shared contracts

- `src/domain/types.ts` and `src/domain/fdTypes.ts` define records. `fdInterest.ts` owns dates and amounts. `fdLedger.ts` owns funding, payouts and settlement. `fdReview.ts` handles corrections and reversals.
- `src/domain/calculations.ts` projects each transaction into the affected accounts. `src/storage/db.ts` owns migration and atomic persistence. `src/state/AppContext.tsx` coordinates the app lifecycle.
- `src/export/backup.ts`, `src/domain/validation.ts` and `src/export/csv.ts` handle portability. The existing views and components host setup, history and review.
- `BankAccount.fd?: FdTerms` distinguishes an FD from Savings. `FdTerms` holds `rateBps`, `termMonths`, `schedule` (monthly, quarterly, half-yearly, annual, maturity or custom), optional `customMonths`, and `recipientId` (null for the FD itself).
- `FdDeposit` holds `id, accountId, start, principalPaise, terms, fundingId` and optional `closedOn, settlementId, successorId`. Snapshot the terms at funding. `FdPayment` holds `id, depositId, due, estimatedPaise, status, recipientId` and optional `actualPaise, actualDate, transactionId`. Status values are scheduled, confirmed, included, pending and unpaid. Preserve previous values in a dated review history.
- `Transaction.fd?` stores `depositId, kind, effects` and optional `paymentId, linkedDepositId`. Each effect has `accountId, deltaPaise`. A linked movement has one transaction ID and two effects. A payment with no balance effect can remain in the payment record alone. The normal transaction fields remain usable for existing filters. Never add the ordinary amount on top of FD effects.
- `FdState` contains `accounts, transactions, deposits, payments`. A pure command returns the next state and a preview of changed records. Persist only changed records. Use `tests/domain/fdFixtures.ts` for typed fixtures with the approved amounts and dates. Keep all tests deterministic with explicit dates.
- Use `annual50k` for ₹50,000 at 7% from 1 April 2026, `october40k` for ₹40,000 at 7% from 1 October 2026 and `monthly50k` for the first deposit with monthly payouts. All three have 12-month terms. Use 1 April 2026 for `fiveMonthQuarterly`. The six-payment example uses ₹50,000 at 7.2% monthly. `savingsDelta` compares the receiving balance with the fixture's opening balance.
- In the test snippets, each named result comes from the operation described in the case. Keep the assertion with its own setup and action. For UI assertions use the named screen or dialog as the query scope when the same amount appears in multiple places.

---

### Task 1: Calendar and interest calculations

**Files:** Create `src/domain/fdTypes.ts`, `src/domain/fdInterest.ts`, `tests/domain/fdFixtures.ts`, `tests/domain/fdInterest.test.ts`. Modify `src/domain/types.ts`.

**Interfaces:** Consume `BankAccount`, `Transaction` and the shared contracts. Export `anniversary(start: string, months: number): string`, `schedule(deposit: FdDeposit): { due: string; estimatedPaise: number }[]` and `estimate(deposit: FdDeposit, today: string): { months: number; interestPaise: number }`.

- [ ] **Unit tests.** Add the following cases in `tests/domain/fdInterest.test.ts` using the named fixtures and assertions.

```ts
// Month end, partial terms and independent dates
expect(anniversary('2024-01-31', 1)).toBe('2024-02-29')
expect(anniversary('2024-01-31', 2)).toBe('2024-03-31')
expect(anniversary('2024-02-29', 12)).toBe('2025-02-28')
expect(schedule(monthly50k).map(p => p.estimatedPaise)).toEqual(Array(12).fill(29167))
expect(schedule(annual50k)[0]).toEqual({due: '2027-04-01', estimatedPaise: 350000})
expect(schedule(october40k)[0].due).toBe('2027-10-01')
expect(estimate(october40k, '2027-04-01')).toEqual({months: 6, interestPaise: 140000})
expect(estimate(annual50k, '2027-03-31').interestPaise).toBe(349059)
expect(estimate(annual50k, '2028-01-01').months).toBe(12)
expect(schedule(fiveMonthQuarterly).map(p => p.due)).toEqual(['2026-07-01','2026-09-01'])
expect(schedule(halfYearly).map(p => p.due)).toEqual(['2026-10-01','2027-04-01'])
expect(schedule(atMaturity)).toHaveLength(1)
expect(schedule(customFourMonths)).toHaveLength(3)
expect(() => schedule(invalidCustomInterval)).toThrow()
```

- [ ] **Red.** Run `npm test -- tests/domain/fdInterest.test.ts`. Expect failure for the missing behavior.
- [ ] **Implement.** Implement the shared types and pure date functions. Anchor every date to the original day. Cover all six interval choices, invalid calendar dates, zero or fractional terms, invalid rates and unsafe paise. Calculate the fractional month between anniversaries and round only the final amount. Use the existing local ISO date helper for today.
- [ ] **Green.** Run `npm test -- tests/domain/fdInterest.test.ts`. Require every case to pass.
- [ ] **Manual QA.** Inspect 31 January through March in the debugger. Verify the February clamp and March recovery. Compare the two sample deposits on 31 March, 1 April and 1 October with the design, including the combined ₹4,883.06, ₹4,900 and ₹6,300 estimates.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Add independent FD schedules and interest estimates"`.

### Task 2: Funding and account balances

**Files:** Create `src/domain/fdLedger.ts`, `tests/domain/fdLedger.test.ts`. Modify `src/domain/calculations.ts`, `tests/domain/calculations.test.ts`.

**Interfaces:** Consume the Task 1 types and calculations. Export `fund(state: FdState, input: Funding, today: string): FdState`, `effects(tx: Transaction): AccountEffect[]` and `accountHistory(transactions: Transaction[], accountId: string): Transaction[]`. Funding includes a deposit, optional new account, optional Savings source ID, existing-FD flag, included-interest flag and retained paise.

- [ ] **Unit tests.** Add the following cases in `tests/domain/fdLedger.test.ts` using the named fixtures and assertions.

```ts
// ₹1,00,000 savings, funding ₹50,000
expect(computeAccountBalancePaise(savings, moved.transactions)).toBe(5000000)
expect(computeAccountBalancePaise(fd, moved.transactions)).toBe(5000000)
expect(computeTotalActiveBalancePaise(moved.accounts, moved.transactions)).toBe(10000000)
expect(accountHistory(moved.transactions, savings.id)).toHaveLength(1)
expect(accountHistory(moved.transactions, fd.id)).toHaveLength(1)
expect(moved.transactions).toHaveLength(1)
expect(computeTotalActiveBalancePaise(outside.accounts, outside.transactions)).toBe(15000000)
expect(() => fund(base, overdraw, today)).toThrow()
expect(() => fund(base, futureDeposit, today)).toThrow()
expect(computeNetTransactionsPaise(savings.id, ordinaryExpense)).toBe(-25000)
```

- [ ] **Red.** Run `npm test -- tests/domain/fdLedger.test.ts`. Expect failure for the missing behavior.
- [ ] **Implement.** Use the normal single signed effect for legacy transactions. Build paired effects for internal funding and a single incoming effect for outside funds. Check active accounts, current available funds, unique scheme names and dates. Apply the current scheme snapshot to each top-up. Record retained opening interest separately from principal. Reuse effect projection in account histories and adjusted balance calculations.
- [ ] **Green.** Run `npm test -- tests/domain/fdLedger.test.ts`. Require every case to pass.
- [ ] **Manual QA.** Inspect both account histories for a transfer, then compare against the outside deposit. Verify the total stays ₹1,00,000 or becomes ₹1,50,000 respectively. Repeat with a backdated transfer and a later Savings deposit that makes it affordable today.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Track FD funding as a single linked movement"`.

### Task 3: Automatic posting and existing deposits

**Files:** Modify `src/domain/fdLedger.ts`, `tests/domain/fdLedger.test.ts`.

**Interfaces:** Consume `schedule`, `fund` and `effects`. Export `postDue(state: FdState, today: string): FdState` and `maturities(state: FdState, today: string): FdDeposit[]`.

- [ ] **Unit tests.** Add the following cases in `tests/domain/fdLedger.test.ts` using the named fixtures and assertions.

```ts
// Existing FD with six ₹300 monthly payments
expect(caughtUp.payments).toHaveLength(6)
expect(savingsDelta(caughtUp)).toBe(180000)
expect(savingsDelta(included)).toBe(0)
expect(included.payments.every(p => p.status === 'included')).toBe(true)
expect(postDue(caughtUp, today)).toEqual(caughtUp)
expect(april.payments.map(p => p.estimatedPaise)).toEqual([350000])
expect(maturities(april, '2027-04-01').map(d => d.id)).toEqual([annual50k.id])
expect(october.payments.map(p => p.estimatedPaise)).toEqual([350000, 280000])
expect(postDue(pending, today)).toEqual(pending)
expect(postDue(closedEarly, today)).toEqual(closedEarly)
expect(retainedOpeningBalancePaise).toBe(5180000)
expect(existingMatured.payments).toHaveLength(12)
expect(maturities(existingMatured, today)).toHaveLength(1)
```

- [ ] **Red.** Run `npm test -- tests/domain/fdLedger.test.ts`. Expect failure for the missing behavior.
- [ ] **Implement.** Create a payment for each due interval in calendar order, keyed by deposit and original due date. Post to the configured recipient once. Use the included flag only for historical payments through setup. Reconcile opening retained interest once. Stop at closure or maturity, derive pending maturities from outstanding deposits and never initiate renewal. Preserve payment status across reruns.
- [ ] **Green.** Run `npm test -- tests/domain/fdLedger.test.ts`. Require every case to pass.
- [ ] **Manual QA.** Walk through an existing monthly FD with and without the included checkbox. Inspect six dated entries in both cases, with only the first adding ₹1,800. Advance beyond maturity and verify one decision remains and no extra payments appear.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Post scheduled FD payments and catch up historical credits"`.

### Task 4: Settlement, payment review and reversals

**Files:** Create `src/domain/fdReview.ts`, `tests/domain/fdReview.test.ts`. Modify `src/domain/fdTypes.ts`, `src/domain/fdLedger.ts`.

**Interfaces:** Consume `postDue`, `fund`, `effects` and `maturities`. Export `review(state: FdState, command: FdCommand, today: string): FdPreview`. Define `FdPreview` with `next: FdState`, `changes: AccountEffect[]`, `warnings: string[]`, `unresolved: string[]` and `revision: string`. Derive the revision from all input records used in the decision. Define these `FdCommand` variants in `fdTypes.ts`.

- `fund` with `input: Funding`, and `catchUp` with no additional fields.
- `payment` with `paymentId`, `status`, optional `actualPaise, actualDate, recipientId, note` and an explicit included-balance choice. Keep inclusion separate from the actual amount so confirmed historical payments can remain balance-neutral.
- `link` with `paymentId, transactionId` and the chosen balance source. `unlink` with `paymentId` and a choice of separate credit or pending.
- `settle` with `depositId, date, amountPaise, destinationId` and optional `renewal: Funding`. `closeEarly` with an array of per-deposit settlement inputs and optional notes.
- `correct` with the affected deposit or settlement ID, replacement values and explicit payment matches. `delete`, `undo` and `reverse` operate on the complete linked operation, with the saved pre-delete records for Undo.

- [ ] **Unit tests.** Add the following cases in `tests/domain/fdReview.test.ts` using the named fixtures and assertions.

```ts
// Payment corrections and review of linked movements
expect(savingsDelta(corrected330to300)).toBe(-3000)
expect(savingsDelta(correctedIncluded)).toBe(0)
expect(savingsDelta(markedPending)).toBe(-33000)
expect(savingsDelta(confirmedAfterClosure)).toBe(30000)
expect(savingsDelta(unpaid)).toBe(0)
expect(savingsDelta(includedThenMissing)).toBe(30000)
expect(savingsDelta(missingThenIncluded)).toBe(0)
expect(unlinked.transactions.some(t => t.id === manualId)).toBe(true)
expect(revisedPayment.actualPaise).toBe(30000)
expect(ambiguousCorrection.unresolved).toContain(paymentId)
expect(earlyClosure.next.deposits.find(d => d.id === annual50k.id)?.closedOn).toBe(closureDate)
expect(renewalCatchUp.payments.filter(p => p.depositId === renewed.id)).toHaveLength(2)
expect(postDue(markedPending, today)).toEqual(markedPending)
expect(linked.transactions.filter(t => t.id === manualId)).toHaveLength(1)
expect(unresolvedDuplicate.unresolved).toContain(paymentId)
expect(revised.next.deposits.find(d => d.id === successor.id)).toEqual(successor)
expect(revised.warnings).toContain('Review settlement')
expect(renewed.start).toBe('2027-04-10')
expect(earlyClosure.next.deposits.find(d => d.id === october40k.id)?.closedOn).toBeUndefined()
expect(earlyDifferencePaise).toBe(-100000)
expect(negativeCorrection.warnings).toContain('Negative balance')
expect(undo.next.transactions).toEqual(beforeDelete.transactions)
expect(reversal.next.payments.find(p => p.id === paymentId)?.history.length).toBeGreaterThan(0)
```

- [ ] **Red.** Run `npm test -- tests/domain/fdReview.test.ts`. Expect failure for the missing behavior.
- [ ] **Implement.** Implement payment status transitions and recipient corrections with original estimate and audit history. Link a matching manual deposit only on explicit choice. Require a decision when unlinking, resolving an included duplicate or matching a confirmed payment to a changed date. Recalculate untouched credits only. Preserve actual settlements until separately reviewed. For settlement, use the actual date between maturity and today, default today, and move principal plus retained credits. Require explicit renewal and run catch-up on the successor. Close selected deposits early using actual amounts and record the difference outside spending. Leave pending credits payable to active accounts after closure. Protect links from independent deletion. Require undoing settlement before reversing funding.
- [ ] **Green.** Run `npm test -- tests/domain/fdReview.test.ts`. Require every case to pass.
- [ ] **Manual QA.** Inspect the before/after effects for a ₹330 credit corrected to ₹300, then mark it pending and confirm a later payment. Compare the results with an already-included credit. Test an early withdrawal of ₹49,000 on ₹50,000 and a renewal ten days after maturity. Confirm the gap earns nothing. Inspect a correction to the original deposit and verify the successor is unchanged until reviewed.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Review FD payments and settle individual deposits"`.

### Task 5: Atomic storage, migration and lifecycle

**Files:** Modify `src/storage/db.ts`, `src/state/AppContext.tsx`, `tests/storage/db.test.ts`. Create `tests/storage/fd.test.ts`.

**Interfaces:** Consume `review`, `fund` and `postDue`. Extend `AppDbState` with deposits and payments. Export `applyFdAtomic(db: IDBPDatabase<MomExpenseDbSchema>, command: FdCommand, today: string, expectedEpoch: string, expectedRevision?: string): Promise<AppDbState>`. Expose `previewFd(command): FdPreview` and `commitFd(command, revision): Promise<void>` through `useApp`.

- [ ] **Unit tests.** Add the following cases in `tests/storage/fd.test.ts` using the named fixtures and assertions.

```ts
// Two connections to the same isolated database
expect(upgraded.version).toBe(3)
expect(legacy.accounts[0].fd).toBeUndefined()
expect(afterConcurrentCatchUp.payments).toHaveLength(1)
expect(afterConcurrentCatchUp.transactions.filter(t => t.fd?.paymentId === paymentId)).toHaveLength(1)
expect(settlementResults.filter(r => r.status === 'fulfilled')).toHaveLength(1)
expect(afterFailedWrite).toEqual(beforeFailedWrite)
expect(stalePreviewError).toBeInstanceOf(StaleDataError)
expect(afterClear.deposits).toEqual([])
expect(afterClear.payments).toEqual([])
expect(archiveBlocked).toBe(true)
```

- [ ] **Red.** Run `npm test -- tests/storage/fd.test.ts`. Expect failure for the missing behavior.
- [ ] **Implement.** Upgrade IndexedDB 2 to 3 with deposit and payment stores, preserve existing records and update the migration assertion. Check epoch and preview revision against persisted data inside one readwrite transaction. Apply changed records, settings and reminder counters atomically. Guard generic edits, deletion, balance adjustment and archive against FD dependencies. Extend clear and restore to include both stores. Trigger silent posting at load, resume, local midnight, restore and backdated entry. Recheck persisted state before every operation. Discard stale previews and refresh the UI.
- [ ] **Green.** Run `npm test -- tests/storage/fd.test.ts`. Require every case to pass.
- [ ] **Manual QA.** Use a disposable test database in two tabs. Before the UI exists, use a temporary Vite development page that imports the real storage functions and exposes the Task 5 test fixtures. Remove it after QA. Trigger the same catch-up in both and reload. Verify one credit per date. Attempt the same withdrawal in both tabs and verify one settlement. Clear in one tab and confirm the other tab cannot restore stale data. Inspect the upgraded database for existing Savings transactions and PIN settings.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Persist FD changes atomically and guard concurrent writes"`.

### Task 6: Backup, restore and CSV history

**Files:** Modify `src/domain/types.ts`, `src/domain/validation.ts`, `src/export/backup.ts`, `src/export/csv.ts`, `src/storage/db.ts`, `src/state/AppContext.tsx`, `src/views/ManageView.tsx`, `tests/domain/validation.test.ts`, `tests/export/backup.test.ts`, `tests/export/csv.test.ts`. Create `tests/export/fdBackup.test.ts`.

**Interfaces:** Consume `FdState`, `effects`, `postDue` and existing `buildBackupPayload`, `validateBackupPayload`, `restoreBackupAtomic`. Extend `BackupPayload` with deposits and payments. Add `buildPassbookCsv(state: FdState, accountId: string): string`.

- [ ] **Unit tests.** Add the following cases in `tests/export/fdBackup.test.ts` using the named fixtures and assertions.

```ts
// Version 1 migration and FD round trip
expect(savingsOnly.schemaVersion).toBe(1)
expect(withFd.schemaVersion).toBe(2)
expect(restored.payments).toEqual(original.payments)
expect(postDue(restored, today).payments.find(p => p.id === pendingId)?.status).toBe('pending')
expect(validateBackupPayload(orphanPayment).valid).toBe(false)
expect(validateBackupPayload(duplicateDueDate).valid).toBe(false)
expect(validateBackupPayload(brokenTransfer).valid).toBe(false)
expect(afterInvalidRestore).toEqual(beforeInvalidRestore)
expect(passbookCsv).toContain('Already included')
expect(passbookCsv).toContain('Pending')
expect(exportedBalancePaise).toBe(expectedBalancePaise)
```

- [ ] **Red.** Run `npm test -- tests/export/fdBackup.test.ts`. Expect failure for the missing behavior.
- [ ] **Implement.** Preserve version 1 for Savings-only backups and use version 2 for any FD data. Require complete version 2 records, valid references, dates, safe integer amounts, unique payout identities and consistent effects. Reject FD metadata in version 1. Restore atomically with a new epoch and preserved PIN. Extend CSV with status, estimate, actual amount, destination and balance effect. Preserve existing escaping, labels and filtered export behavior.
- [ ] **Green.** Run `npm test -- tests/export/fdBackup.test.ts`. Require every case to pass.
- [ ] **Manual QA.** Seed a disposable profile using the Task 6 fixture before opening Manage. Export an FD with a confirmed amount, a pending credit and an included credit. Restore in a clean profile, reload and compare histories and totals. Verify the pending credit stays pending. Import a version 1 backup and check Savings. Try a damaged link and confirm the current data survives. Compare the CSV to the fixture's payment history and confirm each transfer is counted once.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Support FD backups and passbook exports"`.

### Task 7: FD setup and Record flows

**Files:** Create `src/components/FdFundingForm.tsx`, `tests/components/FdFunding.test.tsx`. Modify `src/views/ManageView.tsx`, `src/views/RecordView.tsx`, `src/state/AppContext.tsx`, `src/styles/app.css`.

**Interfaces:** Consume `fund`, `previewFd`, `commitFd` and existing `validateTransactionAmount`. Export `FdFundingForm({ accountId, onClose }: { accountId?: string; onClose: () => void })`. Use the same form for setup, Record and Add money.

- [ ] **Unit tests.** Add the following cases in `tests/components/FdFunding.test.tsx` using the named fixtures and assertions.

```ts
// New FD, existing FD, and locked Record
expect(screen.getByLabelText('Payout schedule')).toHaveValue('annual')
expect(screen.getByLabelText('Date added')).toHaveValue(today)
expect(screen.getByLabelText('Interest already included in my balance')).not.toBeChecked()
expect(screen.getByLabelText('Annual rate (%)')).toHaveValue(7)
expect(screen.getByLabelText('Annual rate (%)')).toBeDisabled()
expect(screen.queryByText('₹1,25,000')).not.toBeInTheDocument()
expect(screen.getByText('Unlock to manage fixed deposits')).toBeVisible()
expect(commitFd).not.toHaveBeenCalled()
```

- [ ] **Red.** Run `npm test -- tests/components/FdFunding.test.tsx`. Expect failure for the missing behavior.
- [ ] **Implement.** Add account type selection to Manage, Deposit and Transfer. Keep external transfers and ordinary locked recording available. Require unlock before any FD form or source balance check. Collect name, rate, term, schedule, recipient, amount and date. Offer outside funds or an active Savings source. For existing FDs, collect original date, already-included choice and retained interest. Preselect the current scheme for top-ups and keep its rate fixed. Validate custom months, positive amounts and required recipients.
- [ ] **Green.** Run `npm test -- tests/components/FdFunding.test.tsx`. Require every case to pass.
- [ ] **Manual QA.** Create an annual FD from outside funds. Add a top-up from Savings and confirm both balances move together. Try each schedule, a custom interval, a future date and an insufficient transfer. Lock the app and verify a normal expense still saves while FD controls require unlock and reveal no balances.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Add FD creation and funding to Manage and Record"`.

### Task 8: Home, FD summary and passbook

**Files:** Create `src/views/FixedDepositView.tsx`, `src/components/FdPassbook.tsx`, `tests/components/FixedDepositView.test.tsx`. Modify `src/App.tsx`, `src/domain/types.ts`, `src/state/AppContext.tsx`, `src/views/HomeView.tsx`, `src/views/BankHistoryView.tsx`, `src/views/AllTransactionsView.tsx`, `src/components/TransactionRow.tsx`, `src/components/BottomNav.tsx`, `src/styles/app.css`, `tests/components/HomeAndBankFlow.test.tsx`.

**Interfaces:** Consume `accountHistory`, `estimate`, `maturities`, `FdFundingForm` and `buildPassbookCsv`. Add `ViewId` value `fd`, `openFixedDeposit(accountId: string): void`, `FixedDepositView()` and `FdPassbook({ accountId }: { accountId: string })`.

- [ ] **Unit tests.** Add the following cases in `tests/components/FixedDepositView.test.tsx` using the named fixtures and assertions.

```ts
// Approved Home fixture and FD navigation
expect(screen.getByText('₹3,37,000')).toBeVisible()
expect(screen.getByText('₹1,87,000')).toBeVisible()
expect(screen.getByText('₹1,50,000')).toBeVisible()
expect(screen.getByText('SBI Savings')).toBeVisible()
expect(screen.getByText('SBI Fixed Deposit')).toBeVisible()
expect(screen.getByRole('heading', {name: 'Deposit summary'})).toBeVisible()
expect(screen.getByText('₹4,883.06')).toBeVisible()
expect(screen.getByText('Credited to date')).toBeVisible()
expect(screen.getByRole('heading', {name: 'Passbook'})).toBeVisible()
expect(screen.queryByText('Next payout dates')).not.toBeInTheDocument()
expect(screen.queryByText('₹3,37,000')).not.toBeInTheDocument() // after locking
```

- [ ] **Red.** Run `npm test -- tests/components/FixedDepositView.test.tsx`. Expect failure for the missing behavior.
- [ ] **Implement.** Put independently collapsed Savings and Fixed deposits rows inside Total Balance. Keep monthly spending and recent transactions. Route FD rows to the selected account and return to summary on account change. Show balance, rate, term, schedule, estimated and credited amounts and separate pending amounts. Use the approved high-contrast Add money button. Render the four-column summary, then replace it with newest-first passbook history on demand. Keep historical events after closure. Project the correct direction in each account history and one movement in All Transactions. Hide protected content when locked.
- [ ] **Green.** Run `npm test -- tests/components/FixedDepositView.test.tsx`. Require every case to pass.
- [ ] **Manual QA.** At 360 and 430 pixels in both themes, compare the Home card with the approved prototype. Open both groups, tap SBI FD and check the dates, months and estimates. Switch to HDFC, open the passbook and expand a credit. Confirm Summary returns to the table. Verify closed deposits retain history and the Add money label is legible.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Build the grouped Home and FD passbook"`.

### Task 9: Payment corrections and maturity actions

**Files:** Create `src/components/FdReviewDialog.tsx`, `tests/components/FdReviewDialog.test.tsx`. Modify `src/App.tsx`, `src/views/HomeView.tsx`, `src/views/FixedDepositView.tsx`, `src/components/FdPassbook.tsx`, `src/components/EditTransactionDialog.tsx`, `src/state/AppContext.tsx`, `src/styles/app.css`.

**Interfaces:** Consume `previewFd`, `commitFd`, `maturities` and the Task 4 commands. Export `FdReviewDialog({ command, onClose }: { command: FdCommand; onClose: () => void })`. Route linked transaction actions through this dialog.

- [ ] **Unit tests.** Add the following cases in `tests/components/FdReviewDialog.test.tsx` using the named fixtures and assertions.

```ts
// Maturity and review flow
expect(screen.getByText('Withdraw or reinvest')).toBeVisible()
expect(commitFd).not.toHaveBeenCalled() // after opening and dismissing
expect(screen.getByText('₹300')).toBeVisible()
expect(screen.getByText('₹330')).toBeVisible()
expect(screen.getByText('Pending')).toBeVisible()
expect(screen.getByRole('button', {name: 'Confirm changes'})).toBeDisabled() // unresolved link
expect(screen.getByText('Review settlement')).toBeVisible()
expect(screen.queryByText(/catch-up payments/i)).not.toBeInTheDocument()
expect(screen.queryByRole('dialog')).not.toBeInTheDocument() // after locking
```

- [ ] **Red.** Run `npm test -- tests/components/FdReviewDialog.test.tsx`. Expect failure for the missing behavior.
- [ ] **Implement.** Show per-deposit maturity prompts on Home and the selected FD. Offer withdrawal, renewal and early closure. Default the date to today and constrain it to the allowed window. Provide payment status, amount, date, recipient, note, link and unlink controls. Show changed entries and balances, with explicit confirmation for corrections, negative balances, reversals and settlement changes. Block unresolved choices and stale previews. Preserve the existing four-second Undo for uncredited funding. Suppress automatic catch-up notices.
- [ ] **Green.** Run `npm test -- tests/components/FdReviewDialog.test.tsx`. Require every case to pass.
- [ ] **Manual QA.** Open a matured FD, dismiss the prompt and reload. Verify no renewal. Withdraw one deposit and renew another using an earlier actual date. Compare linked history. Mark a payment pending, then confirm it after closure. Test a mismatched payment, manual link, correction preview, cancellation and reversal. Lock mid-review and confirm the dialog closes.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Add FD settlement and payment review controls"`.

### Task 10: End-to-end regression and release readiness

**Files:** Create `tests/components/FdLifecycle.test.tsx`. Update affected existing tests only where the approved workflow changes their expected behavior.

**Interfaces:** Consume `AppShell`, the existing provider, fake IndexedDB, seeded fixtures and the public app controls. Exercise the real storage and calculation paths together.

- [ ] **Unit tests.** Add the following cases in `tests/components/FdLifecycle.test.tsx` using the named fixtures and assertions.

```ts
// Reload and restore through the app
expect(firstAprilCreditCount).toBe(1)
expect(secondOctoberCreditCount).toBe(1)
expect(totalAfterTransfer).toBe(totalBeforeTransfer)
expect(totalAfterRestore).toBe(totalBeforeRestore)
expect(postedMonthlyPaise).toBe(350004)
expect(estimatedAnnualPaise).toBe(350000)
expect(automaticCatchUpNotices).toHaveLength(0)
expect(renewalsBeforeConfirmation).toHaveLength(0)
expect(remainingAfterClear).toEqual({deposits: 0, payments: 0, transactions: 0})
```

- [ ] **Red.** Run `npm test -- tests/components/FdLifecycle.test.tsx`. Expect failure for the missing behavior.
- [ ] **Implement.** Exercise a fresh install and a version 1 restore with a controlled clock. Fund both example deposits, reload across both payout dates, correct and settle one, back up and restore, then clear data. Verify no duplicate credits or automatic renewal. Run the full suite and production build after the focused test.
- [ ] **Green.** Run `npm test -- tests/components/FdLifecycle.test.tsx`. Require every case to pass.
- [ ] **Manual QA.** Use a clean browser profile and a phone-sized viewport. Follow the complete workflow offline after initial load. Verify the two dated credits, silent catch-up, the persistent maturity decision, the passbook, exported balances and PIN protection. Repeat in dark mode and check the existing expense, external transfer, backup and account-delete flows. Record the tested browser, results and any failures before release.
- [ ] **Commit.** Stage the listed files and commit with `git commit -m "Verify the FD lifecycle and existing Savings workflows"`.

## Final verification

- [ ] Run `npm test` and require all suites to pass, including the original PIN, account and backup tests.
- [ ] Run `npm run build` and require both TypeScript and Vite to succeed.
- [ ] Check the release diff for unrelated files and verify that the prototype routes and demo data are absent from the production bundle.
- [ ] Review QA results against the design. Keep issue #5 open until implementation and verification are complete. Reference `Fixes #5` in the implementation PR.

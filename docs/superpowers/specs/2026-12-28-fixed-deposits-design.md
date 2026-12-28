# Fixed deposits and savings accounts

Design for [issue #5](https://github.com/abhikmp/mom-expense-tracker/issues/5) · 28 December 2026

## Purpose

Mom can see how much money is available in savings, how much is held in fixed deposits (FDs), and what each deposit has earned. She can move money between her accounts in one step, trace every credit, and decide what to do when a deposit matures. The tracker works offline and uses dates and terms entered by the user. It never reads messages or connects to a bank.

## Approaches

- **Selected Home layout.** Keep the Accounts layout with the expandable balances from Spending. Both totals fit inside Total Balance and both groups can open together. A flat account list puts every balance on screen at the cost of more scrolling. A tab switcher saves space but hides one group.
- **Selected FD layout.** Open on a deposit summary with a one-tap passbook. A history-only screen hides the comparison of deposits. A summary-only screen hides individual credits and maturity events.
- **Selected funding and payout behavior.** One linked transfer keeps the two accounts consistent. Two manual entries could leave an unmatched debit or credit. Each top-up has its own calendar, since a shared payout date would shorten its first period. Automatic scheduled credits replace the earlier proposal to wait for manual confirmation.

## Home and FD screens

Use the approved mobile prototype's Accounts layout, FD summary and passbook. Preserve the app's theme, navigation and PIN protection. The demo clock, sample data and layout picker are prototype controls only.

Home starts with a single **Total Balance** card. Show the sum of active Savings and FD balances, then two independently expandable rows, initially collapsed.

| Example on 31 March 2027 | Balance |
| --- | ---: |
| Total Balance | ₹3,37,000 |
| Savings | ₹1,87,000 |
| Fixed deposits | ₹1,50,000 |

Expanding Savings shows each bank and available balance. Tap a bank to open its history. Expanding Fixed deposits shows each FD's name, annual rate, balance and estimated interest earned. Tap an FD to open its details. Keep monthly spending and the last ten transactions below the card. Only expenses count toward spending. With no FDs, show a zero total and an action to create one.

The FD screen shows a back action, account selector, Total Balance, and the selected FD's balance, estimated interest earned to date, annual rate, payout schedule and term. Use a white **Add money** button with dark text on the navy card, with equivalent contrast in dark mode. **New FD** opens setup. Show maturity notices for the selected FD here and for all pending maturities on Home.

**Deposit summary** is the default on opening or switching FDs. Show one row per outstanding deposit, including matured money awaiting a decision. Columns are Added, Principal, Months and Est. interest. Total the principal and interest. Months are specific to each deposit. Keep the screen readable at phone widths. Omit the next payout dates panel.

**View passbook** replaces the table with all events for this FD, newest first. Show the event, date, source or destination and amount when money moves. Include deposits, top-ups, transfers, interest credits, maturities, withdrawals and renewals. Show a credit before its same-day maturity. A maturity is an informational row. Tap a deposit to see its months and estimated interest. **Summary** returns to the table. Closed deposits remain in the passbook, even when the summary is empty.

Below the balance, show **Estimated interest earned** and **Credited to date** for outstanding deposits. The credited figure includes automatic and confirmed payments, including those already reflected in opening balances. Show pending amounts separately. When nothing remains, show **No active deposits** and keep **View passbook** available. A settled deposit's final figures stay in its history.

## Setup and funding

Existing accounts and older backups default to Savings. In Manage & Settings, choose Savings or FD when adding an account. Keep the existing Savings setup. For an FD, collect a unique name, positive annual percentage rate, term in whole months, payout schedule and interest destination. Offer the same setup inline during the first funding. Use a zero opening balance for a new FD and record its initial principal as a dated transaction.

Deposit and Transfer offer **Savings Account** and **Fixed Deposit**. For FDs, choose an existing scheme or create one. **Add money** preselects the current FD. The date defaults to today and can be changed to a past date. Require a positive amount in paise. Each addition creates a separate deposit with its own start date and the scheme's rate, term and payout settings. Keep the scheme fixed after funding. A different rate or term requires a new scheme.

- **Deposit from outside** adds the amount to the destination and Total Balance.
- **Transfer from Savings** requires an active source with sufficient funds. Debit Savings and credit the FD atomically. Total Balance stays steady. Show both sides in account histories and one movement in the combined transaction list.
- Preserve the existing one-account incoming and outgoing transfer flows for external parties. Expenses use Savings. FD principal leaves through the maturity action.

For a backdated transfer, check the source's current available balance at save time. The selected date sets the history entry and starts the FD's interest clock. The tracker does not reconstruct past spending limits. For a correction, show the resulting balance, including reversal of the original debit. Allow a negative result only after a warning and confirmation. New transfers still require sufficient funds.

### Existing FD

Enter the original deposit date and terms. Default to adding the principal as an opening FD balance. If the money is still included in tracked Savings, move it from that account instead. Allow separate entry of retained interest already in the FD. Recreate each scheduled payment through today or maturity, whichever comes first, on its original date. Add these payments by default. The optional **Interest already included in my balance** checkbox keeps the payment history and skips the corresponding balance increases. Count any retained interest entered at setup only once. A deposit already mature goes straight to the maturity prompt.

For example, six past ₹300 payments create six passbook entries. By default the receiving balance rises by ₹1,800. With the checkbox selected, the recorded balance stays steady. Mom can change the choice for each payment after seeing the adjustment. Only apply the difference from its prior effect.

## Interest and dates

Offer Monthly (1 month), Quarterly (3), Half-yearly (6), Annual (12, default), At maturity, and Custom (a positive whole number of months). Store the term separately. At maturity pays once at the end of the term. A shorter term or final partial interval pays the remaining interest at maturity.

Each deposit starts its own schedule. Calculate dates from the original start day, clamping to the last day of shorter months and returning to the original day where possible. Use local calendar dates and date-only arithmetic. A top-up never changes another deposit's dates.

Use the prototype's simple interest model. For each interval, multiply principal by the annual percentage rate and interval months, then divide by 1,200. Round each credit to the nearest paise. For the estimate to date, count whole months plus the fraction of the current month between monthly anniversaries. Cap elapsed months at the term. Display up to two decimal places for months. Calculate using unrounded elapsed time. Sum individual estimates for the FD. The estimate includes interest already paid for outstanding deposits, including payments to Savings.

On each due date, post a separate interest credit. If the destination is Savings, credit that account and show the payment in the FD passbook. If the destination is the FD, retain the interest there. In both cases Total Balance increases once by the credit. Retained interest becomes principal only on reinvestment. An estimate alone never changes a balance.

| Deposit at 7% annually | Own maturity | Credit |
| --- | --- | ---: |
| ₹50,000 on 1 April 2026 | 1 April 2027 | ₹3,500 |
| ₹40,000 on 1 October 2026 | 1 October 2027 | ₹2,800 |

On 1 April 2027 the estimate is ₹4,900 across both deposits. Only ₹3,500 is credited. On 1 October the second credit is ₹2,800. With both deposits still held, the combined estimate is ₹6,300. For a ₹60,000 FD at 6.6% paid monthly into Savings, each credit is ₹330 and the FD principal stays ₹60,000.

Round each payment independently. Twelve monthly credits on ₹50,000 at 7% total ₹3,500.04 (₹291.67 each), while the annual estimate is ₹3,500. Keep both figures visible.

## Payment review

Automated payments post without bank confirmation. Catch-up payments are silent, including when several payments are due. Keep each payment separate in the passbook. Give it a stable identity based on the deposit and scheduled date, even when the actual date changes.

| Status | Balance effect |
| --- | --- |
| Scheduled credit | Add the calculated amount once. |
| Confirmed | Use the actual amount, date and receiving account. Correct only the difference from the previous effect. |
| Already included | Count as received in the passbook. Do not add it again. Changing the historical amount alone leaves the opening balance intact. |
| Pending | Remove any prior automatic credit. Keep the expected amount visible and prevent a retry from reposting it. |
| Not paid | Keep the estimate and optional note. Exclude the payment from pending and credited totals. |

Show the original estimate and correction history when a payment is opened. Correcting its recipient affects that payment alone. When a manual deposit matches the amount, date and recipient, offer to link it or keep both. Linking uses the manual entry once in both histories. If it was also marked already included, ask which source accounts for the money. Unlinking preserves the manual transaction and requires a choice to credit the FD payment separately or mark it pending.

## Maturity and settlement

Post the final interest and record maturity once per deposit. Show a persistent in-app notice with date, account, available amount and **Withdraw or reinvest**. Leave the amount in the FD until the user acts. Stop accrual at maturity. Separate top-ups can mature independently.

Withdraw principal plus retained interest into a selected Savings account, or reinvest that amount in the same scheme, another existing scheme or a new scheme with its own rate and schedule. Renewal always requires an explicit decision. Default the settlement date to today and allow the actual date from maturity through today. A new term begins on that date. Catch up silently on any payments already due. The matured deposit earns nothing during a gap. Interest already sent to Savings stays there. Move funds and close the original deposit atomically. Preserve history and prevent repeat settlement.

**Early withdrawal** closes one or more selected deposits. For each, record the closure date, Savings destination, actual amount received on closure and optional note. Stop future credits, preserve previous payments and show the difference from the FD balance as a settlement difference outside spending. Leave other top-ups running independently. If earlier payments were deducted by the bank, the actual closure amount captures that deduction.

Pending interest stays out of the settlement. It can be confirmed later, even after closure. Default to the original Savings destination if active. For a closed FD or unavailable account, require a receiving account. Keep the link to the original passbook.

## Corrections and reversals

Before the first credit, support editing and deleting the funding entry with the existing Undo flow. Apply each linked movement as a unit. After a credit, preview the affected payments, both accounts and Total Balance before applying any correction or reversal.

- Correct amount, start date or mistaken terms. Recalculate untouched payments. Preserve confirmed amounts and ask Mom to match ambiguous payments to revised dates or keep them separate. A genuinely different scheme gets its own FD.
- A correction to a settled deposit leaves the recorded withdrawal or renewal intact. Show the difference for separate review. Correct the settlement amount, date or destination with a preview of downstream payments. Require explicit approval of all linked changes.
- To reverse a mistaken deposit, first undo any settlement and review the successor FD and its payments. Reverse linked effects together and preserve the original events and reversal in the passbook.

## Storage and safeguards

When a Savings destination is archived or deleted after its final payout, preserve the original credits. Before funding or renewing that scheme again, require an active destination. Save the replacement for future deposits only. Keep each previous deposit's payout destination in its history.

Extend the existing account and transaction records with account type, FD terms, stable deposit identifiers and linked movements. Keep integer paise and store rates with fixed decimal precision. Use a single source of truth for balances. Each posted credit has a stable identity based on deposit and due date. A payout to Savings appears in both histories but contributes to only one account balance. Keep the source FD reference even after settlement.

Process due events when the app opens, resumes, crosses a local date boundary while open, or accepts a backdated deposit. Catch up in date order using the original due dates. Recheck persisted state inside an IndexedDB write transaction to avoid duplicates on retries, concurrent tabs or restore. A locked screen hides balances, events and notices until unlock. Maturity notices are in-app and persist until settlement.

Require PIN unlock for FD funding, corrections and settlements. Ordinary transactions can still be recorded while locked. Prevent archiving or deleting an FD with outstanding deposits or a Savings account receiving future interest. Keep closed account history available through existing archive and export flows. Do not allow balance adjustment to bypass FD funding.

Use a new JSON backup version for FD data and preserve terms, links, payment identities, corrections, maturity and settlement state. Accept existing version 1 backups as Savings data. Validate references and amounts before replacing local data. Export passbook history with payment status, estimate, actual amount when known, recipient and balance effect. Preserve transaction and balance CSV exports with clear FD labels and no duplicate credits. Include new records in Clear All Data. Use the repository's versioning rules when shipping.

## Verification and scope

Verify both Home groups, account navigation, summary and passbook, all payout schedules, month-end and leap dates, late entry, missed payouts, repeat opens, concurrent writes, maturity and settlement. Check the example amounts, savings transfers, external deposits, and that estimates never inflate Total Balance. Test old backups, restore, exports, PIN lock and clear data. Run npm test and npm run build before closing #5.

This feature tracks scheduled gross interest and user-entered actual amounts. Bank-specific compounding, automatic tax or penalty calculations, bank feeds and system push notifications are outside this design. Implementation choices such as component boundaries and index names belong to the builder.

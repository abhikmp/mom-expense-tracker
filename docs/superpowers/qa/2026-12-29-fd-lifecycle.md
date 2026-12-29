# Fixed deposit lifecycle QA

Tested 29 December 2026 on Windows with Microsoft Edge 159.0.4402.78, using disposable browser profiles, the Asia/Kolkata time zone and controlled local dates. The Vite development app was checked at 430 × 850. The production build was served locally with Vite preview at 360 × 850 in light mode and 430 × 850 in dark mode. After the first load and service worker activation, the production browser went offline. Each subsequent reload came from the service worker.

| Action | Expected | Observed in both themes |
| --- | --- | --- |
| Create Savings One with ₹1,00,000. Archive and delete a zero-balance account. Download and restore the Savings backup. | Deleted account stays out of Manage. Version 1 restores the active account. | Temporary disappeared. The JSON had schema version 1. The restored total was ₹1,00,000. |
| Enable PIN. Transfer ₹50,000 dated 1 April 2026 and ₹40,000 dated 1 October 2026 into the same 7% annual FD. | Independent terms. No change to total. | Savings ₹10,000, FD ₹90,000, total ₹1,00,000. |
| Reload twice on 1 April 2027. | One ₹3,500 credit and a persistent decision for ₹53,500. | Total ₹1,03,500 on both opens. One maturity notice. No catch-up toast. |
| Reload twice on 1 October 2027. | One further ₹2,800 credit. Both decisions remain open. | Total ₹1,06,300. Two deposits, two dated interest transactions and two notices. No renewal or catch-up toast. |
| Open the passbook. | Credit precedes each same-day maturity. Both transfers remain visible. | October and April credits appeared before their maturity rows. The two funding entries showed both accounts. Credited and estimated amounts were ₹6,300. |
| Confirm the April credit at ₹3,400 and withdraw to Savings One. | Reduce total by ₹100. Keep October open. | Withdrawal ₹53,400. Total ₹1,06,200. One outstanding decision of ₹42,800. |
| Download JSON and spreadsheets. | Version 2 retains the correction and closure. The balances add up to the Home total. | Two payments and one closed deposit. Passbook showed ₹3,500 estimated and ₹3,400 confirmed. The transaction CSV had two interest entries. The balance CSV showed ₹63,400 Savings and ₹42,800 FD. |
| Restore the downloaded file and reload. | Preserve the corrected balance and remaining decision. | ₹1,06,200 and one open maturity after both actions. |
| Save a ₹100 expense and a ₹50 external outgoing transfer. | Both debit Savings. | Home showed ₹1,06,100 then ₹1,06,050. |
| Lock immediately after the transfer, then unlock. | Hide amounts, history and maturity decisions until PIN entry. | Locked Home showed the unlock prompt. After unlocking the total was ₹1,06,050. |
| Clear all data with the master password and confirmation. | Return to first-use setup. | No accounts, deposits, payments or transactions remained in IndexedDB. |

The first light-mode production run exposed a saved transfer amount and account name on Home after locking. The regression was fixed and the lock check repeated without dismissing the banner. The earlier dark-mode development run used a manual dismissal to check the remaining flow. Both final production runs used the immediate lock action. No horizontal overflow appeared on the inspected screens.

## Final review follow-up

Repeated the lifecycle on the rebuilt production app in both themes. Each offline run passed. Additional checks used the same disposable Edge profiles and phone widths.

| Scenario | Expected | Observed |
| --- | --- | --- |
| Reverse an early withdrawal with the monthly FD payout account archived. | Block reversal and leave the ledger intact. | The original build offered confirmation. The corrected build required an active Savings account and kept zero payments. |
| Reactivate the payout account and reverse on 1 December 2026. | Catch up once for November and December. | Two ₹330 credits brought the total to ₹1,60,660. Reload preserved both credits and the total. |
| Confirm December at ₹300, reverse the deposit and export the passbook. | Preserve one receipt per due date and separate reversal movements. | The CSV showed ₹330 estimated, ₹300 confirmed and a separate −₹300 reversal. No synthetic unpaid entry appeared. |
| Add a Savings account with the same name as the monthly FD, varying case and spaces. | Reject the duplicate. | The account count stayed at three. |
| Import an annual ₹50,000 FD with ₹3,500 retained interest. Withdraw ₹53,500, reverse settlement and reverse funding. | Restore the backup with both reversed deposits and no duplicate interest. | The first build rejected its own backup. The corrected build restored both histories and showed ₹1,00,000 after reload. |
| Link a ₹330 manual deposit to a payment already included in Savings. | Keep one receipt with zero effect in Savings history and CSV. | History initially showed zero entries. The corrected app showed one entry with ₹330 and a signed amount of ₹0 in the CSV. |
| Enable PIN in a second tab while the first shows an adjustment confirmation. | Hide the amount and account name on lock. | The first tab showed the PIN prompt and cleared the balance confirmation. |

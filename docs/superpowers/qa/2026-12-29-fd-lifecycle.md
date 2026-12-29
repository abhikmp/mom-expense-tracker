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

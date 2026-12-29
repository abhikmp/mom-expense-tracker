# Task 8 manual QA for grouped Home and the FD passbook

Compared the Accounts prototype with the app served by `npm run dev` in disposable Edge profiles. Used 31 March 2027 in the browser for the prototype fixture and 1 April 2027 for settlement. The app loaded at its normal entry point, with test data seeded in IndexedDB through the ledger. I inspected screenshots and opened the controls in both themes at 360 and 430 pixels.

| Check | Expected | Observed |
| --- | --- | --- |
| Home | Both groups initially closed, independently expandable | Both opened together in all four layouts. Total ₹3,37,000, Savings ₹1,87,000, Fixed deposits ₹1,50,000. Spending and the last ten transactions followed the card. |
| Account rows | Available balance for Savings and rate, balance and estimate for FDs | SBI Savings ₹1,25,000 and HDFC Savings ₹62,000. SBI FD ₹90,000 at 7% with ₹4,883.06 estimated. HDFC FD ₹60,000 at 6.6% with ₹3,949.35 estimated. |
| SBI summary | Separate dates and elapsed months | 1 Apr 2026, ₹50,000, 11.97 months, ₹3,490.59. 1 Oct 2026, ₹40,000, 5.97 months, ₹1,392.47. Total principal ₹90,000, estimate ₹4,883.06 and credited ₹0. |
| Add money | Legible label and selected terms | White button with navy text in both themes. Opening the form showed 7% and 12 months. Cancel returned to the summary. |
| Account switch | Switching from the passbook resets the view | HDFC opened on Deposit summary with ₹3,630 credited. View passbook showed the newest credit first. Expanding 1 March showed Scheduled credit, ₹330 estimated and received, and HDFC Savings as recipient. Summary restored the table. |
| Export | One entry per payment | The CSV started with 1 March and 1 February credits of ₹330 each to HDFC Savings. |
| PIN | Hide financial data when locked from the passbook | Returned to locked Home. No amounts, names, notices or passbook entries were visible. |
| Settled SBI deposit | Empty summary with original history | No active deposits. The passbook retained the original deposit, ₹3,500 credit, ₹53,500 withdrawal and maturity. The credit appeared before the same-day maturity. |
| HDFC maturity and pending payment | Only the mature principal in the notice, pending shown separately | Home and HDFC showed ₹60,000 matured. The second ₹10,000 deposit remained active. Estimate ₹4,015, credited ₹3,685, pending ₹330. |
| Linked movements | Signed account entries and one movement per transfer in All Transactions | SBI Savings showed +₹53,500 for withdrawal and −₹10,000 for funding. All Transactions displayed each once among 17 entries. |

The first visual check showed a replacement character in the Home interest label. After the fix, the estimates appeared below the respective balances and the screens fit both widths without horizontal overflow. The prototype uses a separate demo clock and variant picker. The app uses its normal navigation and theme controls.

## Review follow-up

A same-scheme renewal of ₹53,500 appeared once with ₹0 net change on Home and in All Transactions. On 2 April the expanded renewal showed 0.03 months and ₹10.40 estimated interest for the successor. A corrected HDFC credit of ₹320 on 2 March appeared once with a separate ₹320 reversal. Expanding the original credit showed the 1 March estimate of ₹330 and the confirmed ₹320 amount. The independent reviewer approved the requirements and code quality after these fixes.

## Final checks

All 303 tests passed in 23 files with `npm test -- --maxWorkers=2 --testTimeout=30000 --reporter=dot`. The production build passed with `npm run build`. The longer timeout allowed the existing Manage workflow to finish on this machine.

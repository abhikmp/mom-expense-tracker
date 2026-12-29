# Task 7 manual QA for FD setup and Record

Checked the production build in the Codex in-app browser on 29 December 2026. Used a fresh local profile with test accounts and a temporary PIN. The app displayed 29 December as the default funding date.

| Check | Observed result |
| --- | --- |
| Manage, new Savings account | Created QA Savings with ₹1,25,000. |
| Payout choices | Annual was selected by default. Selected Monthly, Quarterly, Half-yearly, At maturity and Custom in turn. Custom displayed a months field and accepted 5. |
| Future funding date | Submitting 30 December kept the form open. The browser reported that the date must be 29 December or earlier. Savings stayed at ₹1,25,000. |
| Annual FD from outside funds | Created QA Annual at 7% for 24 months, retaining interest in the FD. Manage showed ₹50,000 in QA Annual and ₹1,25,000 in QA Savings. |
| Record → Transfer → Fixed Deposit | Selected QA Annual. The rate and term were disabled. A ₹1,25,001 transfer from QA Savings showed “Insufficient Savings balance” and retained the input. |
| Top-up retry | Saved ₹5,000. Home showed one outgoing transfer, ₹1,20,000 in Savings and ₹55,000 in QA Annual. The total stayed at ₹1,75,000. |
| Lock during Record → Deposit | Locked while the FD form was open. The form disappeared and “Unlock to manage fixed deposits” appeared. Transfer showed the same message. Both screens hid balances and source choices. |
| Locked expense | Saved ₹50 for Groceries using GPay. Record showed the confirmation and cleared the amount. After unlock, Savings showed ₹1,19,950. |
| Record → Deposit → Fixed Deposit | Created QA Custom with ₹10,000 from outside funds, 7% for 24 months and payouts to Savings every five months. Home showed ₹10,000 in QA Custom and ₹1,84,950 total. |

The schedule checks covered selection and funding. The browser session ended before any scheduled payout became due.

## Automated checks

- The focused suite initially failed to resolve the missing form. After implementation, all four funding tests passed.
- The production build passed with `npm run build`.
- The first `npm test` run passed 293 of 295 tests. The Manage account workflow and PIN setup tests timed out at five seconds. Both passed on the full rerun with `npm test -- --maxWorkers=2`. All 295 tests passed across 22 files.

## Independent review

The reviewer checked the working tree against Task 7 and the funding design. The review confirmed the lock checks and the test for a single linked movement. The initial review identified three issues.

- **Important.** An archived or deleted interest destination blocks further funding. The form needs to accept a replacement for future deposits while preserving earlier payout history.
- **Important.** The existing-deposit checkbox only appears for a new scheme. Importing a historical deposit under an existing scheme can credit interest already counted in Savings.
- **Minor.** The rate parser rejects equivalent inputs such as `.5` and `7.000`.

## Follow-up verification

The independent reviewer confirmed all three fixes and found no regressions. The production build passed. All 300 tests passed across 22 files with `npm test -- --maxWorkers=2 --reporter=dot`.

- **Destination replacement.** Regression tests verified that funding updates the scheme and new deposit together. Earlier payouts kept their recipient and the backup validated. The ledger rejected replacing an active destination or choosing a deleted account.
- **Rate entry.** The browser saved a ₹1,000 FD with `.5` and displayed 0.5% when reselected. Tests verified 50 and 700 basis points for `.5` and `7.000`.
- **Historical deposit.** In Record, selected QA Custom and entered a ₹5,000 deposit dated 1 June 2026 with ₹100 retained interest. Marked interest as already included. QA Savings stayed at ₹1,19,950. QA Custom rose from ₹10,000 to ₹15,100, with one retained interest entry.

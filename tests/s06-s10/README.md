# S06–S10 tests

Automated tests for subsystems S06–S10. Each file covers one subsystem against the real API and a real PostgreSQL database: normal cases, exact edge cases, errors, money, duplicates, races and timers.

| File | Subsystem | Tests |
| --- | --- | --- |
| `s06-order-editing.test.js` | S06 Order editing and food cancellation | 75 |
| `s07-delivery-requests-bidding.test.js` | S07 Delivery requests, bidding and assignment | 75 |
| `s08-delivery-tracking-cancellation.test.js` | S08 Delivery tracking, cancellation and problems | 57 |
| `s09-qr-handoffs.test.js` | S09 Pickup and delivery QR handoffs, no-shows | 51 |
| `s10-wallet-earnings-withdrawals.test.js` | S10 Wallet, earnings and withdrawals | 42 |

Test names start with their ClickUp task ID (for example `BE-37 · edit refused with exactly 2 order(s) ahead`), so each task can be matched to its tests.

## Run

1. Install PostgreSQL (for example Postgres.app) and run `npm ci`.
2. In `.env`, set `TEST_DATABASE_URL` to a database URL you don't mind being wiped, for example:
   `TEST_DATABASE_URL=postgres://you@127.0.0.1:5432/otlobauc_test`
   Each file creates and drops its own database next to it (`otlobauc_test_s06` … `otlobauc_test_s10`), so the account needs permission to create databases.
3. Run:

```bash
npm run test:mine
```

The 5 files run in parallel on 3 workers. Each test prints a line as it finishes (✅ or ❌, its subsystem and duration). A table per subsystem follows at the end, and any failures are listed with their file and line.

## How the tests work

- `helpers.js` gives every file a fresh database, a real HTTP server and test users.
- **Movable clock:** time rules (3 h, 2 h, 10 min, 5 min, 24 h, 7 days, 30 days, 48 h) are tested by moving time forward, without waiting.
- **Switchable payments:** the simulated provider can approve, decline or leave payments pending; pending payments are completed with signed callbacks, like the real provider.
- **Races:** simultaneous actions (double clicks, two people acting at once) are repeated 20 times each.

## What these tests cannot prove

- The real Stripe card page and real bank or InstaPay transfers (they're simulated).
- Real phone cameras reading QR codes and real GPS accuracy (tests send the code text and exact coordinates).
- People's honesty in no-show disputes (only flagged by patterns) and an admin's judgment (tests check that the money moves correctly).
- The screens (S15 frontend integration has its own tests).

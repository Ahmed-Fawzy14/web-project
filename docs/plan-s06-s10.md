# Plan: S06–S10

Owner: me. S01–S05 are done in `main`. S11–S15 belong to a teammate.
Status: **implemented**. API list: [backend-s06-s10.md](backend-s06-s10.md). Run the tests with `npm run test:mine`.

## Global rules

- **Test folder:** `tests/s06-s10/`, exactly one file per subsystem, named so the subsystem is obvious:
  - `s06-order-editing.test.js`
  - `s07-delivery-requests-bidding.test.js`
  - `s08-delivery-tracking-cancellation.test.js`
  - `s09-qr-handoffs.test.js`
  - `s10-wallet-earnings-withdrawals.test.js`
  - `README.md`: what each file tests and how to run them.
- **The folder is committed and pushed to GitHub** with the code, so the team can see and run the tests.
- **Strict testing, no shortcuts.** Every file must cover:
  - **Normal cases:** every feature working the expected way.
  - **Edge cases:** exact boundaries (e.g. 2 vs 3 ahead, 2h59 vs 3h, 49 vs 50 EGP), empty, zero, maximum, first and last.
  - **Error cases:** bad input, wrong person (401/403), missing records (404), wrong state (409).
  - **Money cases:** exact piastres, nothing charged twice, nothing lost, balances never negative.
  - **Duplicate and race cases:** double clicks, simultaneous actions (each repeated 20×).
  - **Time cases:** every expiry and timer, using a controllable clock.
  - **Every ClickUp task** (BE-xx) has at least one test named with its task ID, e.g. `BE-37: refuses edit with exactly 2 orders ahead`.
  - The test lists under each subsystem below are the **minimum**. Any case found while building is added.
- Tests hit the real API and a throwaway PostgreSQL database (`TEST_DATABASE_URL`).
- A subsystem counts as done only when its file passes 100%.
- One command runs them all and shows ✅/❌ per test, grouped by subsystem: `npm run test:mine`.
- New tables go in new migrations (`server/migrations/009-…`). Existing migrations are never edited.
- Money is stored as whole piastres (integers).
- **Notifications:** S06–S10 only *request* a notification (who + what message). S11–S15 deliver them. Tests check the right request was made. The message format must be agreed with the teammate.
- **Admin:** I build only the admin *actions* my subsystems need (resolve a dispute → move money, approve or reject a withdrawal → BE-80). The admin dashboard APIs and staff action audit are S12's (BE-100, BE-101). No admin screens.
- **Payments:** two separate payments, never back-and-forth. Food is paid at checkout. The delivery fee is paid once, after the customer confirms a courier (S07 decision 1). If delivery fails, only the delivery fee is refunded; the food stays paid.
- **Not mine (teammate subsystems):** ratings and the reliability score → S11 (BE-82–86) · admin dashboard → S12 · live push updates and notification delivery → S14 · frontend integration and cross-role journey tests → S15 (BE-104–107). My part exposes the data they need: completed deliveries and courier cancellations (for S11), events and messages (for S14), and the API (for S15).
- **Location privacy:** GPS data is deleted automatically after 30 days, or when its dispute closes if that's later. Couriers see a "location shared while delivering" notice.

---

## S06: Edit or cancel an order ✅ agreed

**What it is:** a customer changes or cancels a paid order while it waits in the queue.

**When it's allowed:** the status is `queued` **and** more than 2 orders are ahead (FR-05, T07/AC-02).
The gap exists because the kitchen starts getting ready for the next 1–2 orders before pressing "start", so late changes would waste food.

| Action | Result |
|---|---|
| Price goes up | Pay the difference first, then the edit is applied |
| Price goes down | Edit applied, difference refunded |
| Cancel | Full refund, the order leaves the queue |
| Any action | Same queue position and order number |

**Decisions**

| # | Question | Choice |
|---|---|---|
| 1 | Price goes up | **A:** the edit stays pending until it's paid. Unpaid or declined → the order is unchanged |
| 2 | Where refunds go | **A:** back to the original card. Updated by S10: the customer chooses card or wallet each time |
| 3 | A kept item's price changed | **A:** kept items keep their paid price. New or changed items use today's price |

**ClickUp tasks:** BE-37 rule · BE-38 validate edits · BE-39 price up · BE-40 price down / cancel · BE-41 keep position · BE-42 races

**Tests (`s06-order-editing.test.js`)**
1. When it's allowed: 3 ahead ✅. 2, 1 or 0 ahead ❌. Preparing, ready, collected or cancelled ❌. Drops from 3 ahead to 2 → ❌. Walk-ins ahead count.
2. Who can do it: not logged in 401. Another customer's order, staff or courier 403. Missing order 404.
3. Bad input: empty edit, quantity 0, negative, >10 or decimal. Item from another outlet, unknown or sold out. Invalid option. A no-change edit means no money moves.
4. Money: exact difference charged or refunded. Same total → none. Declined or abandoned payment → unchanged. Cancel after edits refunds the full current amount. Exact piastres.
5. Duplicates and timing: double save or double cancel → once. A second edit while one is pending → refused. Edit vs "start cooking" ×20 → one clean winner. The order reaches 2 ahead during payment → refund, edit not applied.
6. Queue: same position and number. Estimates update for this order and the ones behind. Cancel moves the ones behind up. Staff queue shows the new items.
7. Delivery: cancelling with a courier assigned → refused (handled in S08).

**Can't be 100% tested:** the real Stripe card page (simulated in tests), races (stress-tested, not proven), and the screens (server only).

---

## S07: Delivery requests, bidding and assignment ✅ agreed

**What it is:** a customer asks for delivery on campus, couriers accept the fee or counteroffer, and one courier is picked.

| Step | Who | What |
|---|---|---|
| 1 | Customer | Building, floor, room, map pin and notes, plus a fee offer (the app suggests 10 + 1.5 EGP per walking minute) |
| 2 | Couriers | Accept the fee or counteroffer |
| 3 | Customer | Sees offers with reliability → accepts one, declines others, or raises the fee |
| 4 | System | Customer pays → one courier assigned → all other offers closed |

**Rules:** real campus buildings only (the 8 on the simplified map in `src/data/campus.js`) · only for orders that aren't cancelled or collected · one active request per order · a courier can't deliver their own order · one active job per courier · one offer per courier per job (a new one replaces the old) · the customer can only raise the fee, and only before assignment · the reliability shown on offers comes from S11.

**Decisions**

| # | Question | Choice |
|---|---|---|
| 1 | When the fee is paid | Paid when the customer accepts a courier. The courier is assigned only after payment succeeds, and failed payment means nobody is assigned. The app holds the money, and the courier is paid after the QR confirms delivery (S09 → S10). Refunded if the courier fails |
| 2 | Fee limits | Min 10 EGP, max 500 EGP (for the customer fee and courier offers) |
| 3 | Expiry | A request with no courier auto-closes after 3 hours, together with its offers. The customer is notified. Accepting an old offer checks the courier is still free |
| 4 | Reliability | **Moved to S11 (teammate).** S07 only exposes each courier's completed-delivery and cancellation counts. Suggestion passed to S11: show "34 deliveries · ★ 4.7" or "New courier", with 1–5 stars once per delivery |

**Tests (`s07-delivery-requests-bidding.test.js`)**
1. Request: valid ✅. Unknown building, missing room, fee <10, >500 or not a number ❌. Cancelled or collected order ❌. Second active request ❌. Re-request after a cancelled delivery ✅.
2. Who: not logged in 401. Someone else's order 403. Unapproved courier 403. Courier on their own order ❌.
3. Offers: accept the fee ✅. Counteroffer equal to the fee, 0, negative or >500 ❌. A second offer replaces the first. A courier with an active job ❌.
4. Picking: closed, declined or expired offer ❌. That courier now busy ❌. Payment declined → no assignment, offers still open. After assignment all other offers are closed.
5. Fee changes: raise ✅. Lower or equal ❌. After assignment ❌. Above 500 ❌.
6. Expiry: 3 hours with no courier → closed, offers closed, customer notified. 2h59 still open (tested with a controllable clock).
7. Courier counts exposed for S11: completed deliveries and cancellations are correct and update exactly once.
8. Races (×20): 2 couriers accept at once → exactly one. Customer accepts 2 offers at once → one. Order cancelled while a courier accepts → one clean outcome.
9. Money: exact piastres. Double click → charged once.

**Can't be 100% tested:** real campus distances (the map is simplified) and how offers look on screen.

---

## S08: Delivery tracking and cancellation ✅ agreed

**What it is:** follows a delivery from assignment to the end, and handles cancellations and problems.

**Stages:** `assigned` → `picked_up` (QR at the outlet, S09) → `delivered` (QR at the customer, S09). Side exits: `cancelled_by_customer` · `cancelled_by_courier` · `problem_reported`.

**Tracking:** stage with times · live courier location (stored and readable by API; pushed live by S14) · call button. Phone numbers are visible only to that customer and courier, only during an active delivery.

| Who | When | Result |
|---|---|---|
| Customer cancels delivery only | Before pickup | Food stays for self-pickup. Courier paid in full |
| Customer cancels the whole order | Before pickup, and only if the S06 rule allows | Food refunded. Courier paid in full |
| Courier cancels | Before pickup | Not paid. Recorded on profile. Customer's fee refunded. Customer chooses: repost / pick up myself / cancel |
| Anyone | After pickup | No cancel → "Report a problem" |

**Every cancellation:** records actor, reason (required), stage and time (BE-73) · invalidates old offers and QR codes (BE-71) · moves held money exactly once.

**Decisions**

| # | Question | Choice |
|---|---|---|
| 1 | Customer cancels after assignment | Allowed before pickup, but the courier is always paid their full share (they may already be walking). The customer sees a clear warning with the amount before confirming |
| 2 | Courier cancels | No money penalty. The cancellation is recorded and its count passed to S11 for the profile. 3 cancellations in 7 days → blocked from new jobs for 24 h (mine) |
| 3 | Problem after pickup | "Report a problem" for customer or courier → held money frozen → admin decides (refund customer / pay courier / split). Auto-flagged if not delivered 2 h after pickup. No automatic refunds |
| 4 | Live location | Courier's phone GPS every ~15 s, only while the delivery is active, only the assigned courier sends it, only that customer sees it. Permission denied → stages only |

**Tests (`s08-delivery-tracking-cancellation.test.js`)**
1. Stage order: no skipping or reversing (delivered before pickup ❌, any change after delivered ❌).
2. Who: only that customer and courier see tracking. Other couriers or customers 403. Phone hidden before assignment and after the end.
3. Customer cancel: delivery only ✅. Whole order blocked by the S06 rule ❌. After pickup ❌. Courier paid the full share. Double cancel → money moves once. Confirm without the warning step ❌.
4. Courier cancel: before pickup ✅. After pickup ❌. Not their job ❌. Fee refunded to the customer. Count increments. Third cancellation in 7 days → 24 h block → new offers ❌ → allowed again after 24 h (controllable clock). Cancellations older than 7 days don't count.
5. Records: actor, reason, stage and time saved. Missing reason ❌. Old QR codes and offers rejected after a cancel. Repost works and gets fresh codes.
6. Problems: report after pickup ✅ · before pickup ❌ (use cancel) · money frozen · admin refund / pay / split moves exact amounts once · non-admin decides ❌ · auto-flag at 2 h, not at 1h59.
7. Races (×20): courier cancel vs pickup scan → one outcome. Customer and courier cancel together → one outcome, money once.
8. Location: only the assigned courier sends · only while active · rejected after delivered or cancelled · only that customer reads it · invalid coordinates ❌.

**Can't be 100% tested:** real GPS accuracy · real phone calls · an admin's judgment (tests only check that the money moves correctly).

---

## S09: Pickup and delivery QR handoffs ✅ agreed

**What it is:** QR codes prove that food changed hands.

| Handoff | Shows code | Scans | Result |
|---|---|---|---|
| Self-pickup | Customer | Restaurant staff | Order `collected` |
| Courier pickup | Courier | Restaurant staff | Delivery `picked_up` |
| Drop-off | Customer | Courier | Delivery `delivered` → courier paid (S10) |

**Rules:** random, unguessable codes (not like the frontend's `CP-2022-1`) · one use only · valid only for their order, stage and person · food must be Ready before a pickup scan · cancel or courier change kills old codes (S08) · scan and result saved together or not at all.

**ClickUp tasks:** BE-62 secure codes · BE-63 self-pickup · BE-64 courier pickup · BE-65 delivery confirmation · BE-66 stage and person checks · BE-67 use once, saved safely

**Decisions**

| # | Question | Choice |
|---|---|---|
| 1 | Camera fails | QR is the main method. A short typed code (e.g. `7K4-Q2M`) is shown as backup, with the same checks |
| 2 | Expiry and storage | Pickup codes expire 3 h after Ready. Delivery codes expire 2 h after pickup. Stored hashed. Erased after use or expiry; only the handoff record (who, what, when) is kept. Food not collected within 3 h → order `not_collected`, no refund, removed from the queue |
| 3 | Customer can't be found | See the flow below |

**Drop-off no-show flow (decision 3)** — only the courier's GPS is required:
1. Courier taps **Arrived**. Their GPS must be inside the destination area. The time is recorded.
2. Customer is notified, the courier can call, and a 10-min timer starts. The courier must stay in the area the whole time; leaving resets the timer.
3. Customer comes → QR → done.
4. After 10 min the courier taps **No-show**, which only works while still inside the area.
5. The customer is asked first: "Your courier says you're not here. Are you?"
   - **I'm here** + one-time location inside the area → miscommunication → both see each other's pin for 5 more min → still no QR → money frozen, admin decides.
   - **Not here**, no answer within 5 min, or location outside the area → no-show confirmed: courier paid, customer not refunded, food left at the building's front desk, customer told where.
6. Customers agree to this rule when requesting delivery. Couriers or customers with many disputed no-shows are flagged for admin review.

**Tests (`s09-qr-handoffs.test.js`)**
1. Valid scans: all 3 handoffs move to the right stage.
2. Wrong code: random text, another order's code, delivery code at the outlet, pickup code at drop-off → ❌.
3. Wrong person: another outlet's staff, another courier, a customer scanning their own code → ❌.
4. Wrong time: not Ready, delivery before pickup, after cancel, courier code with no courier → ❌.
5. Reuse: second scan ❌. Two scans at once (×20) → exactly one.
6. Dead codes: after a courier cancel or delivery cancel → old codes ❌. New courier → new codes work.
7. Expiry: pickup code at 2h59 after Ready ✅, at 3h ❌. Delivery code at 2h after pickup ❌. Uncollected at 3h → `not_collected`, no refund, gone from the queue (controllable clock).
8. Security: thousands of codes with no duplicates · the database holds only hashes · only the owner can view their code · repeated wrong tries → rate-limited.
9. Typed fallback: same results and the same rejections as QR.
10. No-show: Arrived outside the area ❌ · No-show before 10 min ❌ · courier left the area → timer reset · No-show outside the area ❌ · customer "Not here" / silent 5 min / far location → courier paid once, no refund · customer "I'm here" inside the area → +5 min → frozen → admin · customer lies (far location) → confirmed no-show · flag after repeated disputes.
11. Races (×20): scan vs cancel → one outcome. No-show vs late QR scan → one outcome.

**Can't be 100% tested:** real cameras reading the QR, real GPS accuracy (tests send exact coordinates), people's honesty (only flagged by patterns).

---

## S10: Wallet, earnings and withdrawals ✅ agreed

**What it is:** every user has an in-app wallet. For couriers it's what the app owes them. For customers it's refund credit.

**Money in:** a courier finishes a delivery or a no-show is confirmed → paid · a customer cancels after the courier was assigned → courier paid · a customer chooses "refund to wallet" → credit.
**Money out:** a customer pays for food or delivery with the wallet · a courier withdraws to real money.

**How real money moves:** customers pay by card → the money lands in the app's account (Stripe) → the courier's wallet records what the app owes them → on withdrawal the admin transfers it from the app's account.

**Rules:**
- The ledger is a list of every money movement and is never edited or deleted. Balance = sum of the list (BE-74).
- Whole piastres only. The courier's and the app's shares always add up to exactly the fee (BE-75).
- Each delivery pays the courier exactly once (BE-76).
- Frozen (disputed) money shows as "pending" and can't be spent or withdrawn.
- A balance never goes below 0, even with simultaneous payments.
- Wallet payments at checkout use an atomic debit from this ledger (needed by S04). There's no second balance.

**Decisions**

| # | Question | Choice |
|---|---|---|
| 1 | App commission | Courier 95%, app 5% |
| 2 | Customer top-up | No. The wallet only fills from earnings and refunds |
| 3 | Refund destination | The customer chooses each time: card (a few days) or wallet (instant). Wallet refund credit can only be spent, never withdrawn |
| 4 | Withdrawals | Couriers only, and only from earnings. Minimum 50 EGP, anytime. The amount is locked at once → the admin sends it by InstaPay or cash → marks it Paid within 48 h, or rejects it → the amount returns once |

**Tests (`s10-wallet-earnings-withdrawals.test.js`)**
1. Balance: equals the sum of the lines · never negative · 95/5 split adds up exactly (e.g. 25.50 EGP) · no rounding loss.
2. Earnings: delivered / no-show / customer cancel → paid once · courier cancel → nothing · disputed → pending until the admin decides · duplicate trigger → still once.
3. Wallet payment: enough ✅ · not enough ❌, nothing charged · two payments at once with money for one (×20) → exactly one.
4. Refunds: to wallet → instantly spendable · to card → not in the wallet · refund credit can't be withdrawn.
5. Withdrawals: under 50 ❌ · more than available ❌ · frozen money ❌ · customer ❌ · two requests at once → no overdraw · paid → stays deducted · rejected → returned once · approving twice → once.
6. Who: only the owner sees a wallet · only admins approve or reject.
7. Ledger safety: no API can edit or delete lines · every line points to a real order, withdrawal or admin decision.

**Can't be 100% tested:** real bank or InstaPay transfers (the admin marks them by hand).

---

## Final: one test command

- Command: `npm run test:mine`
- Runs all 5 files in `tests/s06-s10/` against a fresh throwaway database (`TEST_DATABASE_URL`, e.g. `otlobauc_test`), with migrations and seed run first.
- Output: every test listed live with ✅/❌, grouped by subsystem, then a summary (passed / failed / time per subsystem).
- Uses a controllable clock for the time rules (3 h, 2 h, 10 min, 7 days, 24 h).
- Race tests repeat 20× each.
- The existing S01–S05 tests (`npm run test:api`) must still pass.

## Build order (when told "implement the plan")

1. Test database + `npm run test:mine` runner.
2. S10 ledger first (S06–S09 all move money through it).
3. S06 → S07 → S08 → S09, each with its tests passing before the next.
4. Run everything: `npm run test:mine` and `npm run test:api`.
5. Hand off to S15 (frontend integration) with the API list.

# S11–S15 integration and release checks

These features extend the existing Express/PostgreSQL services. Apply all migrations, including 011-s11-s15-hardening.sql, before using the new API. Set DATABASE_URL and PAYMENT_WEBHOOK_SECRET, then run npm ci, npm run db:migrate, npm run db:seed, and npm run api. Set VITE_USE_BACKEND=true for the frontend. For separate origins, set VITE_API_ORIGIN and APP_ORIGIN. The local demo still runs when API mode is unset.

## S11 · Ratings and courier reliability

- POST /api/deliveries/:id/rating lets the delivery customer rate a completed job once, 1–5. An identical retry succeeds; changed or early ratings fail. The delivery row is locked for the check and insert.
- GET /api/couriers/:id/reliability returns a safe bid summary: completed and rated counts, attempt count, completion and pickup rates, verified exception counts, score, and formula version. Fewer than five delivered jobs display New courier. Private event history is available only to the courier or an admin at GET /api/couriers/:id/reliability/history.
- Admins can record an evidence-backed missed pickup at POST /api/admin/deliveries/:id/missed-pickup, then exempt a verified cancellation or missed pickup with a reason at POST /api/admin/deliveries/:id/reliability-exception. Both decisions are audited.
- The provisional-v1 formula uses 50% average rating, 35% completion rate, and 15% pickup rate. Unrated history gets a neutral 3/5 for calculation. The group has not approved a final formula, threshold, time window, or exception policy. RELIABILITY_POLICY in server/reliability.js centralizes the current values.

## S12 · Support and admin operations

- POST /api/support/cases accepts a bounded transcript, optional owned order or delivery, and an optional idempotency key. Identical retries return the original case. GET /api/support/cases and GET /api/support/cases/:id are owner scoped; admins can also read them. POST /api/support/cases/:id/messages adds follow-up with a required retry key. Cases retain summary, assignment, update time, and resolution.
- POST /api/support/answer uses an optional AI policy adapter. Set both SUPPORT_AI_API_KEY and SUPPORT_AI_MODEL to enable it. The adapter sends only the question and minimal owned-order context, times out after eight seconds, and requests no provider storage. It explicitly reports unavailability and offers human support when no provider is configured or the provider fails.
- Admins can assign or resolve cases at /api/admin/support/cases/:id/assign and /resolve. Refunds call the existing payment refund service and its limits; identical resolution retries are safe.
- GET /api/admin/overview gives counts. GET /api/admin/records/:kind?status=&limit=&offset= gives bounded records for users, verification, orders, deliveries, payments, withdrawals, and cases, omitting identity files and payment secrets. Existing domain routes own decisions. Successful and denied sensitive admin writes are audited with actor, role, target, time, reason/outcome, and safe before/after details where applicable.
- Input transcripts are capped at 50 messages of 1,000 characters each and follow-up at 100 total messages. Retention and attachment policy need a group decision; automated deletion and attachment upload are not enabled.

## S13 · Voice and action assistant

- POST /api/assistant/interpret processes bounded English, Egyptian Arabic, and mixed typed or browser-transcribed text. Low-confidence speech asks for a repeat or typed input. The browser adapter sends only transcripts to the app; it stores no audio. Recognition support and accuracy depend on the browser.
- POST /api/assistant/proposals supports cart_build, status, place_order, edit_order, delivery_request, offer_accept, and cancel_order. Read-only intents return information. Changes create user-bound, five-minute proposals with quoted terms. GET /api/assistant/proposals/:id reads a user's proposal; POST .../:id/discard removes a pending proposal.
- POST .../:id/confirm locks the proposal, rechecks ownership, state, price, and offer terms, and returns a command for the ordinary order or delivery API. The frontend requests explicit confirmation before sending it. Repeated confirmation returns the same command; domain routes still enforce payment, authorization, and duplicate rules. Ambiguous requests lead to clarification or the normal screen. No voice/NLU provider has been selected; interpretation is currently deterministic.

## S14 · Live updates and notifications

- A recipient/event key uniqueness rule prevents duplicate notifications after retries. GET /api/notifications?limit=100&before= returns a newest-first page, next cursor, and unread count. POST /api/notifications/read marks one owned notification or all owned notifications read, idempotently.
- GET /api/events sends authenticated server-sent refresh events for committed notification, queue, withdrawal, and authorized courier-location changes. Every poll rechecks the session and current roles. The frontend reconnects and uses a five-second fallback refresh.
- Ready, offer, assignment, pickup, delivered, cancellation, rating, verification, and support events create scoped notifications. Location is queried only during active delivery tracking. Browser push and a retention period need a group decision.

## S15 · Frontend and release verification

The customer, restaurant, courier, wallet, support, and admin screens use the shared backend workspace. The assistant uses backend proposals for ordering and cancellation. Bids show the public reliability sample and score. Paid bid acceptance uses the existing payment route, QR codes are restricted to authorized users, and human support shows success only after case creation succeeds.

Run npm run test:s11-s15 and build both frontend modes (npm run build, then VITE_USE_BACKEND=true npm run build). The API smoke test uses an isolated PostgreSQL-compatible database and checks migration, role denials, support retry/follow-up/assignment/refund, admin overview, notification paging/read ownership, live refresh, bid/payment assignment, QR access, proposal confirmation, and one-time rating. Also run the existing S06–S10 real PostgreSQL race suite (npm run test:mine) with TEST_DATABASE_URL pointing to a disposable PostgreSQL instance.

For release evidence, manually verify customer → restaurant → courier → wallet, self pickup, cancellation, failed payment, admin support, reconnect, session expiry, and microphone permission in API mode. The smoke test cannot prove real card settlement, bank transfer, browser speech accuracy, or production load. Record those results before claiming release readiness.

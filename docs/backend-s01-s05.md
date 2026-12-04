# Milestone 2 backend scope

The React application keeps its routes, layout, and styling. In backend mode it reads authorized server data and sends commands to Express. PostgreSQL stores accounts, catalog, checkout results, and the restaurant queue.

| Slice | Blocks on | Acceptance |
| --- | --- | --- |
| S01 Platform | | Clean database boots, migrations repeat safely, requests have traceable errors |
| S02 Accounts | S01 | Customer and courier approvals are separate, staff and customer data are scoped |
| S03 Catalog | S01, S02 | Staff manage their own menu, validated purchases retain price and preparation snapshots |
| S05 Queue | S03 | Walk-ins and paid orders share FIFO order, Ready advances the queue, estimates reflect remaining work |
| S04 Checkout | S02, S03, S05 | Retries and callbacks lead to one order, with recovery from interrupted checkout |

The acceptance seams are the HTTP API against PostgreSQL and the existing browser flows. The initial estimate uses each saved item and option preparation time multiplied by quantity, with remaining preparation floored at zero. External integrations depend on provider configuration and on the wallet, handoff, editing, and notifications subsystems named in ClickUp.

## Start locally

Install Node.js 24 and PostgreSQL. Copy `.env.example` to `.env`, update the database URL and set a randomly generated webhook secret. Use a fresh database for the fictional demo.

```powershell
npm ci
npm run db:migrate
npm run db:seed
npm run api
```

In another terminal run `npm run dev`. Open the Vite URL and sign in with a seeded account from the README. API mode uses real login. Demo switches only appear in the standalone browser mode. When using a different Vite origin, change `APP_ORIGIN`. For a non-default API port, set `API_TARGET` in the Vite process environment.

Use a local SMTP capture service or a configured `SMTP_URL` and `SMTP_FROM` to deliver verification and recovery links. Without SMTP, the local database outbox holds messages until expiry. The outbox and database backups contain sensitive data. Restrict access, protect backups with encryption, and keep test mail and uploads fictional. Browser traffic never receives the outbox or token hashes. Sessions use an opaque HttpOnly cookie, expire in eight hours, and are revoked on logout or password recovery. Verification and recovery links expire in 30 minutes and can be used once.

## API contracts

The root is `/api`. Errors use `{"error":{"code":"FORBIDDEN","message":"You do not have access to this action."}}`. Invalid input returns 400, unauthorized sign-in returns 401, forbidden actions return 403, missing records return 404, invalid state transitions return 409, and a declined checkout returns 402. Each response carries an `X-Request-Id`.

| Method and path | Who | Input and success |
| --- | --- | --- |
| GET `/health` | Public | 200 with `{"status":"ready"}` after migrations |
| GET `/workspace` | Public / signed in | 200 with catalog and, when signed in, the caller's scoped account, orders and payment history |
| POST `/auth/register` | Public | Multipart name, email, phone, affiliation, password, confirm, optional noAucEmail and courier flags, and idFile. 201 with user and session cookie |
| POST `/auth/login` | Public | JSON email and password. 200 with user and session cookie |
| POST `/auth/logout` | Session | 200 and the session cookie cleared |
| POST `/auth/verify/request`, `/auth/recover/request` | Public | JSON email. 202, with generic response |
| POST `/auth/verify`, `/auth/recover` | Link token | JSON token and, for recovery, password. 200 |
| PATCH `/account` | Session | JSON name and phone. 200 |
| POST `/applications/:kind` | Eligible account | Multipart idFile, with studentConfirmed for courier. 201 |
| GET `/admin/applications/:accountId/:kind/:applicationId/document` | Admin | 200 with the exact submission as a private attachment |
| POST `/admin/applications/:accountId/:kind/review` | Admin | JSON applicationId, decision and rejection reason when required. 200 |
| GET `/outlets`, `/outlets/:id/menu` | Public | 200 with outlet details and available menu data |
| POST `/outlets/:id/menu` | Assigned staff | JSON name, price, prepMinutes, category and optional availability/options. 201 with item |
| PATCH `/outlets/:id/menu/:itemId` | Assigned staff | JSON fields to update. 200 with item |
| DELETE `/outlets/:id/menu/:itemId` | Assigned staff | 204 after archival |
| POST `/orders` | Approved customer | JSON outletId, lines, paymentMethod, idempotencyKey. 201 with order and payment, or 202 with pending payment |
| GET `/orders/:id` | Owner / assigned staff | 200 with order, status, sequence and current estimate |
| GET `/checkouts`, `/checkouts/:id`, `/checkouts/:id/refunds` | Owner | 200 with recent checkouts, one checkout, or refund status |
| POST `/payments/webhook` | Provider adapter | Raw signed JSON id, checkoutId, outcome and amount in piastres. 204 |
| POST `/admin/checkouts/:id/refunds` | Admin | JSON amountPiastres and idempotencyKey. 200 with provider refund state |
| GET `/admin/reconciliation` | Admin | 200 with pending, duplicate-event and inconsistent internal records |
| POST `/outlets/:id/walk-ins` | Assigned staff | JSON lines. 201 with orderId |
| GET `/outlets/:id/queue`, `/outlets/:id/queue/metrics` | Assigned staff | 200 with queue or 30-day preparation measurements |
| POST `/outlets/:id/queue/:orderId/ready`, `/outlets/:id/queue/:orderId/collected` | Assigned staff | 200 after a valid transition. Collection here is for walk-ins |

Example checkout request for a seeded outlet

```json
{"outletId":"outlet-a","lines":[{"itemId":"latte","qty":2,"choices":{"size":"large"}}],"paymentMethod":"card","idempotencyKey":"sample-order-001"}
```

A paid response contains an `order` with `id`, `status`, `seq`, `lines`, `ordersAhead` and `estimateMinutes`, and a `payment` with `id`, `state` and `amount`. For the example, the server calculates EGP 190. Unavailable items or invalid options return `400 INVALID_ORDER` or `400 INVALID_OPTIONS`.

## Persistence and ownership

- Accounts have unique normalized emails. Role and outlet memberships are separate relations. Verification decisions bind to an immutable application ID and store reviewer, timestamp, and reason. Document downloads require admin access.
- Menu identifiers are scoped to outlets. Each order stores its sequenced item and option snapshots. Menu archival cannot alter these snapshots.
- Outlets own sequence allocation. A unique outlet/sequence pair and partial unique preparing-order index enforce the two key queue invariants. The Ready transition advances preparation and publishes a queue event in the same transaction.
- Checkouts enforce account-scoped idempotency and allow one pending payment per account. One paid checkout points to one order. Callback event IDs are unique and financial writes use integer piastres. Refund reservations cannot exceed the paid amount. A leased worker can replay provider confirmation and refund attempts.

## Deployment and recovery

The integrated production build can run behind an HTTPS reverse proxy as one service. Supply the actual public origin as `APP_ORIGIN`, configure `TRUST_PROXY_HOPS` only for the known proxy chain, enable `NODE_ENV=production`, and run migrations as a release step. Configure the host to alert on readiness failures and on repeated `payment_recovery_failed`, `refund_recovery_failed`, `account_mail_failed`, or `database_pool_error` events. Managed backups, alert routing, and retention must be configured on the selected host.

```powershell
$env:VITE_USE_BACKEND = 'true'
npm run build
npm run db:migrate
$env:SERVE_FRONTEND = 'true'
npm run api
```

Back up with `pg_dump -Fc -f otlobauc.dump` using the database connection through the PostgreSQL environment. Restore with `pg_restore --exit-on-error -d otlobauc_restore otlobauc.dump` into an empty database. Compare order, checkout, and account counts with the source. Verify an existing order through the API using the restored database before switching traffic. Restrict the archive, destination, and restore logs.

## Stripe Sandbox

The simulator remains the default. To use Stripe-hosted Checkout, select a sandbox in the Stripe Dashboard and add these values to your local `.env`.

```dotenv
PAYMENT_PROVIDER=stripe_sandbox
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
```

Use a Sandbox secret key from the Stripe Dashboard. For local development, run the Stripe CLI in the same sandbox and copy the signing secret printed by this listener into `STRIPE_WEBHOOK_SECRET`.

```powershell
stripe login
stripe listen --events checkout.session.completed,checkout.session.expired --forward-to localhost:3001/api/payments/stripe/webhook
```

For a deployed test service, register the HTTPS webhook endpoint in the sandbox and use that endpoint's signing secret. Set `APP_ORIGIN` to the frontend origin so Stripe can return customers to the right checkout page. Run `npm run db:migrate` and restart the API. Hosted Checkout needs no publishable key in the React app.

Place a card order and use Stripe's `4242 4242 4242 4242` approval card or `4000 0000 0000 0002` decline card with a future date and any three-digit CVC. The order joins the queue only when Stripe confirms payment. Stripe displays declines on its hosted page. Returning to OtlobAUC lets the customer resume or cancel an open payment session. Apple Pay and wallet checkout are unavailable in this Sandbox flow.

## Checks and remaining integration

- Set `TEST_DATABASE_URL` to a disposable database and run `npm run test:api`. This verifies persistence across server restart, ownership, catalog CRUD, concurrent FIFO transitions, authenticated signed callbacks, and approval gating.
- With a freshly seeded local API and Vite running, run `npm run test:backend-browser`. The test mutates the disposable database and checks a 375 px customer checkout against a separate 1440 px restaurant session. Run the standalone browser regressions with `VITE_USE_BACKEND` disabled and place screenshots outside the submitted evidence via `E2E_SCREENSHOT_DIR`.
- The simulator accepts paid, failed and pending outcomes. Stripe is supported in Sandbox only. Production card and Apple Pay payments and full provider reconciliation remain separate work. The S10 ledger adapter must supply atomic debits for wallet payments. No second wallet balance is maintained.
- The backend publishes queue events and exposes current estimates through periodic reads. S06 order edits and cancellations, S09 pickup validation, S14 notification delivery, and delivery metrics that depend on S07 remain integration work. Maps, AI and voice are still the Milestone 1 browser simulations. The advanced feature's final evidence remains separate from these subsystem checks.

Local verification used Node.js 24.19.0, PostgreSQL 17 in a disposable Docker database, and Chromium. The 24 original demo tests passed. In the integrated browser check the mobile customer reloaded the paid order, and a desktop staff account marked the current order Ready. The customer view showed the updated position. A database backup restored to a separate database and the restored API returned order `ord-2022` at sequence 303 with its saved EGP 110 total.

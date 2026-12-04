# Backend S06–S10 API

Hand-off list for S15 (frontend integration), S11 (ratings and reliability) and S14 (notifications). All routes are under `/api` and use the existing error envelope. **S06–S10 money is in whole piastres** (`…Piastres` fields). Existing order views still show EGP.

Decisions behind these rules: [plan-s06-s10.md](plan-s06-s10.md). Tests: [tests/s06-s10](../tests/s06-s10/README.md).

## S06 Order editing and food cancellation

| Method and path | Who | Notes |
| --- | --- | --- |
| GET `/orders/:id/edit-rule` | Owner | `{ allowed, reason }`. Allowed only while queued with more than 2 orders ahead |
| POST `/orders/:id/edit` | Owner | `lines`, `idempotencyKey`, `paymentMethod` (when the price goes up), `refundDestination` (`original` or `wallet`). 200 applied, 202 waiting for payment, 402 declined, 409 locked |
| POST `/orders/:id/cancel` | Owner | `refundDestination`. Refunds the full current amount |

## S07 Delivery requests and bidding

| Method and path | Who | Notes |
| --- | --- | --- |
| GET `/campus/buildings` | Anyone | The 8 campus buildings |
| POST `/orders/:id/delivery` | Owner | `buildingId`, `floor`, `room`, `notes?`, `pin?{x,y}`, `feePiastres` (1000–50000) |
| GET `/orders/:id/delivery` | Owner | Latest delivery and pending offers, with each courier's counts |
| PATCH `/deliveries/:id/fee` | Owner | Raise only, before assignment |
| GET `/courier/jobs` | Courier | Open jobs, excluding the courier's own orders |
| POST `/deliveries/:id/accept` | Courier | Offer at the current fee |
| POST `/deliveries/:id/counteroffers` | Courier | `amountPiastres`, different from the fee |
| POST `/deliveries/:id/offers/:offerId/decline` | Owner | |
| POST `/deliveries/:id/offers/:offerId/accept` | Owner | `paymentMethod`, `idempotencyKey`. Pays the fee, then assigns. 200, 202 pending, 402 declined |
| GET `/couriers/:id/stats` | Signed in | `completedDeliveries`, `cancellations`, `blockedUntil` (for S11) |

## S08 Tracking, cancellation and problems

| Method and path | Who | Notes |
| --- | --- | --- |
| GET `/deliveries/:id` | Customer or courier | Stage, times and `contact` (phone only while active) |
| POST `/deliveries/:id/location` | Assigned courier | `lat`, `lng` |
| GET `/deliveries/:id/location` | Customer (courier's pin), courier (customer's pin while meeting) | |
| POST `/deliveries/:id/cancel` | Owner | `scope` (`delivery` or `order`), `reason`, `confirmFee: true` after assignment, `refundDestination` |
| POST `/deliveries/:id/courier-cancel` | Assigned courier | `reason`. 3 in 7 days → 24 h block |
| POST `/deliveries/:id/problem` | Customer or courier | After pickup. Freezes money |
| GET `/admin/deliveries/problems` | Admin | |
| POST `/admin/deliveries/:id/resolve` | Admin | `outcome`: `refund_customer`, `pay_courier` or `split` |

## S09 QR handoffs and no-shows

| Method and path | Who | Notes |
| --- | --- | --- |
| GET `/orders/:id/pickup-code` | Owner | Self-pickup code: `{ code, shortCode }` |
| GET `/deliveries/:id/pickup-code` | Assigned courier | Courier pickup code |
| GET `/deliveries/:id/dropoff-code` | Owner | Code the courier scans at drop-off |
| POST `/outlets/:id/handoffs/scan` | Outlet staff | `code` (QR or typed short code) |
| POST `/deliveries/:id/dropoff` | Assigned courier | `code` |
| POST `/deliveries/:id/arrived` | Assigned courier | `lat`, `lng` inside the destination area |
| POST `/deliveries/:id/no-show` | Assigned courier | After 10 minutes in the area |
| POST `/deliveries/:id/no-show/respond` | Owner | `present`, plus `lat` and `lng` when present |
| GET `/admin/delivery-flags` | Admin | People with 3+ disputed no-shows in 30 days |

## S10 Wallet

| Method and path | Who | Notes |
| --- | --- | --- |
| GET `/wallet` | Signed in | `balance { totalPiastres, withdrawablePiastres, creditPiastres, pendingPiastres }` and `entries` |
| POST `/wallet/withdrawals` | Courier | `amountPiastres` (≥ 5000), `idempotencyKey` |
| GET `/wallet/withdrawals` | Courier | |
| GET `/admin/withdrawals?state=` | Admin | Includes `overdue` after 48 h |
| POST `/admin/withdrawals/:id/paid` | Admin | `reference` |
| POST `/admin/withdrawals/:id/reject` | Admin | `reason`. Returns the amount |

`paymentMethod: "wallet"` now works at checkout (S04), for edits and for delivery fees.

## For S14 (notifications)

S06–S10 write requests to the `notification_requests` table (`recipient_id`, `kind`, `message`, `order_id`, `delivery_id`, `created_at`). S14 delivers them.

## Maintenance

The server runs `runDeliveryMaintenance` every 30 seconds. It expires requests, flags late deliveries, confirms no-shows, marks uncollected orders and deletes location data older than 30 days.

## Map note

The campus map in `src/data/campus.js` is schematic. `server/campus-geo.js` places it on a ~900 m square around AUC New Cairo so GPS can be compared with destinations (75 m area). Replace it with surveyed building coordinates before real use.

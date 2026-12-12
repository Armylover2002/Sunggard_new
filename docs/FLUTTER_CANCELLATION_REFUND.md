# Cancellation after rider acceptance: Flutter integration

Base URL: `https://couriergo.online/api`. All calls need the usual `Authorization: Bearer <token>`.
Responses use the standard envelope: `{ success, error, message, result }`.

## Rules

| Booking state | Customer can cancel? | Charge |
|---|---|---|
| `REQUESTED`, `SEARCHING` (no rider) | Yes | None, full refund (unchanged) |
| `ACCEPTED`, `RIDER_ASSIGNED` (includes a job in the rider's waiting list) | Yes, if admin enabled it | "After accept" % |
| `PICKUP_REACHED` | Yes, if admin enabled it | "After arrival" % |
| `PICKED_UP`, `OUT_FOR_DELIVERY`, `DELIVERED`, `CANCELLED` | No | |

- Only prepaid bookings (`WALLET`, `UPI`, `CARD`). **COD can be cancelled after acceptance only if the admin turns it on, and it is free: the preview returns `"percent": 0, "refundTo": "NONE"`. Show "no charge" and send `{ "acceptedChargePercent": 0 }`.**
- Wallet payments are refunded to the wallet. Online payments are refunded through Razorpay to the original method; the app does not call Razorpay for refunds.
- Percentages are set by the admin. Never hard-code or calculate them in the app; show the numbers from the preview.

## Customer app

### 1. Preview (moves no money)

`GET /parcel/cancel-preview/:parcelId`

Rider accepted, cancel allowed:

```json
{ "allowed": true, "stage": "AFTER_ARRIVAL", "percent": 25,
  "paidAmount": 200, "chargeAmount": 50, "refundAmount": 150,
  "refundTo": "WALLET" }
```

- `stage`: `AFTER_ACCEPT` or `AFTER_ARRIVAL`
- `refundTo`: `WALLET` or `ORIGINAL`

Not allowed: `{ "allowed": false, "reason": "..." }`. Hide the cancel button.

Before a rider accepts: `{ "allowed": true, "percent": 0, "chargeAmount": 0 }`.

Call it when the tracking screen opens and again on every status change, because the percentage changes when the rider reaches the pickup.

### 2. Confirm and cancel

Show a confirmation with paid, charge, and refund. Then:

`POST /parcel/cancel/:parcelId`

```json
{ "acceptedChargePercent": 25 }
```

Send exactly the `percent` that was shown. Before acceptance no body is needed (unchanged).

**200**: `result` is the cancelled parcel, plus:

```json
{ "status": "CANCELLED",
  "cancellation": { "stage": "AFTER_ARRIVAL", "percent": 25, "paidAmount": 200,
                    "chargeAmount": 50, "refundAmount": 150, "at": "2026-12-08T10:00:00.000Z" },
  "refund": { "attempted": true, "ok": true, "amountRupees": 150 } }
```

| `result.refund` | Message to show |
|---|---|
| `ok: true` | Refund of ₹`amountRupees` started (wallet: added to wallet) |
| `attempted: true, ok: false` | Cancelled. The refund will be processed by our team |
| `attempted: false, reason: "NOTHING_TO_REFUND"` | Cancelled. No refund is due |

**409**:

- `result.code == "CANCELLATION_CONFIRM_REQUIRED"`: the percentage changed or was not sent. Show the new `result.quote` and ask again.
- Any other 409: show `message` and reload the booking.

### 3. Showing a cancelled booking

If `parcel.cancellation?.at` exists, show paid, charge (with percent), and refund. It is returned by `/parcel/track/:id` and `/parcel/history`.
For online partial refunds `paymentStatus` stays `PAID`; wallet refunds show `REFUNDED`. Use the `cancellation` object, not `paymentStatus`, for the amounts.

## Rider app

When the customer cancels an accepted job:

- Socket event `parcel:status:update` with `{ parcelId, status: "CANCELLED", parcel }`
- Push notification with `data.status = "CANCELLED"` and `data.parcelId` (English text)

On either one: close the active job screen, overlay, and navigation for that `parcelId`, show "Customer cancelled this courier", and refresh assigned jobs. Waiting-list jobs are not started automatically.

`PUT /parcel/rider/status` can now return **409** if the booking was cancelled at the same moment. Refresh the job instead of retrying.

## Test checklist

1. Admin: Courier settings, enable cancellation, set 10% and 25%.
2. Wallet booking, rider accepts, cancel: 90% returns to the wallet.
3. Online booking, rider reaches pickup, cancel: 75% refund.
4. Preview at accepted, rider reaches pickup, then confirm: 409, new amount shown.
5. COD booking after acceptance: no cancel button.
6. Rider app removes the job when the customer cancels.

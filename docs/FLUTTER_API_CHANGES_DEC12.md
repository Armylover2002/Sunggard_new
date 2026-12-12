# API changes, 12 December: Flutter apps

Base URL: `https://couriergo.online/api`. Existing builds keep working; only item 2 can affect them.

## 1. History is paginated (optional) and much smaller

`GET /parcel/history`

- Without `page`: same plain array as before (latest 200).
- With `page` (and optional `limit`, default 20, max 50):

```json
{ "parcels": [], "pagination": { "page": 1, "limit": 20, "total": 42, "totalPages": 3, "hasMore": true } }
```

`pickupProofImage` and `deliveryProofImage` are **no longer in list responses** (history, rider assigned list, admin list). Get them from `GET /parcel/track/:id`.

## 2. `paymentMethod: "CARD"` is rejected (400)

It never charged anyone. For card or UPI send `"UPI"`: the Razorpay sheet offers both.

## 3. New error responses to show the user

| Call | Status | Meaning |
|---|---|---|
| Send OTP (customer, rider) | 423 | Too many wrong codes; resending no longer unlocks |
| `PUT /parcel/rider/status` with pickup OTP | 429 | 10 attempts in 15 minutes used up |
| `POST /delivery/request-withdrawal` | 409 | The previous request is still being processed |

## 4. Proof photos

Upload with `POST /media/upload` first and send the returned `https://` URL. Uploads are limited to 15 MB per file.

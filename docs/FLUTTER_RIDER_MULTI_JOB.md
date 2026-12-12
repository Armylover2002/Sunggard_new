# Running several couriers at once: Flutter rider app

Base URL: `https://couriergo.online/api`. Rider token in `Authorization: Bearer <token>`.
Responses: `{ success, error, message, result }`.

## Rule

| Running now | Rider taps Start on | Result |
|---|---|---|
| Nothing | Normal or express | Starts |
| One or more **normal** | Normal | Starts (no limit) |
| One or more **normal** | Express | Starts; the normal ones move back to the waiting list |
| An **express** | Anything | Refused |

`parcel.deliverySpeed` is `"normal"` or `"express"` (treat missing as normal).

- **Running** = `isQueued != true` and `status` in `ACCEPTED`, `RIDER_ASSIGNED`, `PICKUP_REACHED`, `PICKED_UP`, `OUT_FOR_DELIVERY`.
- **Waiting** = `isQueued == true`.
- Accepting is unchanged: the first job starts immediately, later accepted jobs go to the waiting list and the rider taps Start.
- **Offers keep coming while an express job is running.** The rider can accept normal or express offers; they wait in the waiting list and cannot be started until the express is delivered. The app must not hide or block offers just because the rider has a running job (it must only disable Start).

**App change needed** (`up_next_page.dart`, `_canStart`): block only while an express job is running.

```dart
bool _canStart(ParcelTask job) => !_expressRunning;
```

After starting an express job, reload `GET /parcel/rider/assigned`: the paused jobs come back with `isQueued: true` and status `ACCEPTED`. Start them again after the express is delivered. The server can also refuse with 409 if a parcel is already picked up.

## API

### List jobs

`GET /parcel/rider/assigned`

The list can contain **several running jobs**. Do not take only the first one. Ignore `DELIVERED` and `CANCELLED`.

### Start a waiting job

`POST /parcel/rider/start/:parcelId` (no body)

- **200**: job is running; the customer can now track the rider.
- **409** with `result.code == "ACTIVE_JOB_IN_PROGRESS"`: refused by the express rule. Show `message` and reload the list.
- Other **409**: the job can no longer be started. Show `message` and reload.

### Update status

`PUT /parcel/rider/status` is unchanged and applies to the one `parcelId` sent.

## Screens

1. **Home:** one card per running job (not a single "active task"). Show an Express / Normal badge.
2. **Waiting list:** Start is enabled when the rule above allows it. Disable it otherwise and show why. The server enforces the rule either way.
3. **Task screen:** when more than one job is running, show a switcher (booking id, pickup name). Switching changes the map route, pickup details and actions.
4. **Per-job state:** keep OTP input, pickup photo and map route keyed by `parcelId`. Clear or swap them on switch, so one job's OTP or photo is never sent for another.
5. **Location updates:** unchanged. The rider's one live location serves every running job's customer.
6. **Events:** `parcel:status:update` and push notifications carry `parcelId`; apply them to that job only. A cancelled job must close only its own screen.

## Test checklist

1. Accept three normal jobs, start all three, switch between them.
2. With normal jobs running, Start on an express job is enabled; after it, the normal jobs are in the waiting list.
3. Start an express job with nothing running; Start on every other job is disabled.
4. Deliver the express job; Start is enabled again.
5. Enter an OTP on job A, switch to job B: the field is empty.
6. Each started customer sees the rider moving; waiting customers do not.

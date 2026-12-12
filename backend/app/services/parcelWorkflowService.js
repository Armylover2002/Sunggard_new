import mongoose from "mongoose";
import Parcel from "../models/parcel.js";
import ParcelConfig from "../models/parcelConfig.js";
import Delivery from "../models/delivery.js";
import { distanceMeters } from "../utils/geoUtils.js";
import { getParcelRidersNearPickupSortedByDistance } from "./deliveryNearbyService.js";
import { getActiveZoneById, isPointInZoneId, zoneIdsCoveringPickup } from "./deliveryZoneService.js";
import {
  emitParcelBroadcast,
  retractParcelBroadcast,
  retractParcelOfferForRider,
  emitToDelivery,
  emitToCustomer,
  emitToAdmins,
  emitToSeller,
  emitOpenBookingsChanged,
} from "./orderSocketEmitter.js";
import { findNearestParcelSellerNearPickup, getApprovedParcelSeller } from "./sellerNearbyService.js";
import { emitNotificationEvent } from "../modules/notifications/notification.emitter.js";
import { NOTIFICATION_EVENTS } from "../modules/notifications/notification.constants.js";
import { getRedisClient } from "../config/redis.js";
import {
  getMaxQueuedJobs,
  ACTIVE_PARCEL,
  getRiderJobLoad,
  getRiderJobLoads,
  riderCapacity,
  markDeliveryPartnerBusy,
} from "./deliveryBusyService.js";
import { PAUSABLE_STATUSES, startBlockReason } from "../utils/parcelStartRule.js";
import { recordParcelEvent, PARCEL_EVENT_ACTOR } from "./parcelEventService.js";
import { assertRiderCanTakeJobs } from "./porter/riderCashLimitService.js";

async function assertRiderWithinPickupRadius(deliveryOid, parcelId) {
  const [rider, parcel, settings] = await Promise.all([
    Delivery.findById(deliveryOid).select("location zoneIds").lean(),
    Parcel.findById(parcelId).select("pickupAddress zoneId").lean(),
    ParcelConfig.getSearchSettings(),
  ]);

  const pickupLat = Number(parcel?.pickupAddress?.lat);
  const pickupLng = Number(parcel?.pickupAddress?.lng);
  const coords = rider?.location?.coordinates;

  if (
    !parcel ||
    !Array.isArray(coords) ||
    coords.length < 2 ||
    !Number.isFinite(pickupLat) ||
    !Number.isFinite(pickupLng)
  ) {
    const err = new Error("Pickup or rider location is unavailable");
    err.statusCode = 400;
    throw err;
  }

  const [lng, lat] = coords;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    const err = new Error("Rider location is unavailable");
    err.statusCode = 400;
    throw err;
  }

  /**
   * Checked on the claim as well as on the broadcast/feed — a rider holding
   * an id from an earlier round, or one who has since ridden out of their
   * zone, could otherwise still take a job the push never should have let
   * them see. An assigned rider is judged against their assignment, not
   * their GPS; an unassigned one (legacy, or none configured) falls back to
   * physically standing in the job's zone.
   */
  if (parcel.zoneId) {
    const assignedZoneIds = (rider.zoneIds || []).map(String);
    const covering = assignedZoneIds.length
      ? await zoneIdsCoveringPickup(parcel.zoneId, pickupLat, pickupLng)
      : null;
    const inZone = assignedZoneIds.length
      ? assignedZoneIds.some((id) => covering.has(id))
      : await isPointInZoneId(parcel.zoneId, lat, lng);

    if (!inZone) {
      const err = new Error(
        assignedZoneIds.length
          ? "This delivery is outside the zone you are assigned to."
          : "This delivery is reserved for riders inside its delivery zone.",
      );
      err.statusCode = 403;
      throw err;
    }
  }

  const radiusKm = settings.deliveryRadiusKm;
  if (distanceMeters(pickupLat, pickupLng, lat, lng) > radiusKm * 1000) {
    const err = new Error(
      `You must be within ${radiusKm} km of the pickup location to accept this courier`,
    );
    err.statusCode = 403;
    throw err;
  }
}

/**
 * How long one rider holds an offer before it moves to the next-nearest —
 * the sequential dispatch flow offers riders one at a time within the
 * admin's configured radius (nearest first), never all of them at once.
 * Deliberately its own env var rather than reusing the old
 * PARCEL_SEARCH_TIMEOUT_MS/PARCEL_SEARCH_MAX_ATTEMPTS pair (a broadcast-to-
 * everyone round timeout): a deployment that had tuned those for "how long
 * before retrying the whole radius" would get a very different, much longer
 * total search time if that same number were silently reinterpreted as
 * "how long before the next rider" and multiplied by however many riders
 * are in range.
 */
const PARCEL_SEQUENTIAL_OFFER_TIMEOUT_MS = () =>
  parseInt(process.env.PARCEL_SEQUENTIAL_OFFER_TIMEOUT_MS || "30000", 10);

/** How soon to look again when every otherwise-eligible rider already has a
 *  live offer open on a different parcel. Short on purpose: those offers
 *  resolve (accept/reject/timeout) within one PARCEL_SEQUENTIAL_OFFER_TIMEOUT_MS
 *  window, so there's no reason to wait nearly that long to check again. */
const PARCEL_ALL_RIDERS_BUSY_RETRY_MS = () =>
  parseInt(process.env.PARCEL_ALL_RIDERS_BUSY_RETRY_MS || "5000", 10);

/** How long a booking keeps looking when no rider is in range at all, before it
 *  falls back to manual assignment. A rider who comes online, moves into range
 *  or finishes a job in this window gets the offer. 0 = fall back immediately. */
const PARCEL_NO_RIDER_GRACE_MS = () =>
  parseInt(process.env.PARCEL_NO_RIDER_GRACE_MS || "120000", 10);

/** Ask again for this parcel in PARCEL_NO_RIDER_RETRY_MS; survives a restart via searchExpiresAt. */
const PARCEL_NO_RIDER_RETRY_MS = () =>
  parseInt(process.env.PARCEL_NO_RIDER_RETRY_MS || "15000", 10);

function money(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Rider payout = distance from where the rider stood when they accepted the
 * job to the pickup point, at the admin's configured per-km rate.
 *
 * Deliberately not a share of the fare: the fare is now a flat delivery
 * charge with no distance component (see utils/parcelFare.js), and what the
 * rider actually did — the pickup leg — has nothing to do with what the
 * courier drop is priced at. `riderAcceptLocation` is a one-time GPS snapshot
 * taken in riderAcceptParcel; a parcel that never accepted (still SEARCHING,
 * or a legacy row from before this field existed) has none, and this
 * degrades to 0 rather than throwing — a rider preview or a report should
 * never crash because one field is missing.
 */
/**
 * Same as computeRiderParcelEarnings, but returns the numbers that made up
 * the amount — the distance covered and the rate applied — not just the
 * total. This is what the rider app and the admin's per-parcel breakdown
 * both read, so "why did I earn ₹20" always has a literal answer: 4 km × ₹5.
 */
export function computeRiderParcelEarningBreakdown(parcel, settingsOrRate = {}) {
  const riderPerKmRate =
    typeof settingsOrRate === "number"
      ? Math.max(0, settingsOrRate)
      : Math.max(0, Number(settingsOrRate?.riderPerKmRate) || 0);

  const accept = parcel?.riderAcceptLocation;
  const pickup = parcel?.pickupAddress;
  const acceptLat = Number(accept?.lat);
  const acceptLng = Number(accept?.lng);
  const pickupLat = Number(pickup?.lat);
  const pickupLng = Number(pickup?.lng);

  if (
    !Number.isFinite(acceptLat) ||
    !Number.isFinite(acceptLng) ||
    !Number.isFinite(pickupLat) ||
    !Number.isFinite(pickupLng)
  ) {
    return { earning: 0, distanceKm: 0, ratePerKm: riderPerKmRate };
  }

  // Full precision for the money math; only the *displayed* km is rounded,
  // so "4.37 km × ₹5" on screen still adds up to the exact ₹ figure charged.
  const rawDistanceKm = distanceMeters(acceptLat, acceptLng, pickupLat, pickupLng) / 1000;
  return {
    earning: money(rawDistanceKm * riderPerKmRate),
    distanceKm: Math.round(rawDistanceKm * 100) / 100,
    ratePerKm: riderPerKmRate,
  };
}

export function computeRiderParcelEarnings(parcel, settingsOrRate = {}) {
  return computeRiderParcelEarningBreakdown(parcel, settingsOrRate).earning;
}

const timeoutTimers = new Map();

function toDeliveryObjectId(deliveryId) {
  if (!deliveryId) return null;
  const id = String(deliveryId);
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  return new mongoose.Types.ObjectId(id);
}

export function parcelBroadcastPayloadFromDoc(parcel, extra = {}, settings = {}) {
  const pickup = parcel.pickupAddress?.fullAddress || "Pickup location";
  const drop = parcel.dropAddress?.fullAddress || "Drop location";
  const fare = Number(parcel.fare) || 0;
  // What the customer is actually charged (coupon taken off) — the number a
  // rider should see on an offer.
  const total = Number(parcel.payableFare) || fare;
  // No riderAcceptLocation yet at broadcast time — the rider has not
  // accepted, so the real payout distance is unknown until they do. The
  // preview earning is 0 here by construction (see computeRiderParcelEarnings).
  const earnings = computeRiderParcelEarnings(parcel, settings);
  const paymentMethod = String(parcel.paymentMethod || "COD").toUpperCase();
  const isCod = paymentMethod === "COD";
  const collectAmount = isCod
    ? Math.max(
        0,
        Number(parcel.codSettlement?.collectAmount) || Number(parcel.fare) || 0,
      )
    : 0;
  return {
    parcelId: parcel._id?.toString?.() || String(parcel._id),
    // Short code shown to riders, same format as the history list (PCL-XXXXXX).
    displayId: `PCL-${String(parcel._id).slice(-6).toUpperCase()}`,
    status: parcel.status,
    preview: {
      pickup,
      drop,
      fare,
      total,
      earnings,
      riderPerKmRate: settings.riderPerKmRate,
      weight: parcel.weight,
      distance: parcel.distance,
      deliverySpeed: parcel.deliverySpeed === "express" ? "express" : "normal",
      paymentMethod,
      collectAmount,
      type: "PARCEL",
      parcelType: parcel.parcelType || "outstation",
      courierCompanyId: parcel.courierCompanyId || null,
    },
    searchExpiresAt: parcel.searchExpiresAt,
    ...extra,
  };
}

function clearParcelSearchTimeout(parcelId) {
  const id = String(parcelId);
  const timer = timeoutTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    timeoutTimers.delete(id);
  }
}

function scheduleParcelSearchTimeout(parcelId) {
  clearParcelSearchTimeout(parcelId);
  const delay = PARCEL_SEQUENTIAL_OFFER_TIMEOUT_MS();
  const timer = setTimeout(() => {
    processParcelSearchTimeout(parcelId).catch((err) => {
      console.warn("[parcelWorkflow] timeout failed", parcelId, err.message);
    });
  }, delay);
  timeoutTimers.set(String(parcelId), timer);
}

/**
 * No one left to offer within the configured radius (or the ones left can't
 * take the job right now) — hands off to manual admin assignment. The only
 * place this parcel falls out of the sequential offer loop short of someone
 * accepting.
 */
async function fallBackToManualAssignment(parcelId, customerId) {
  await retractParcelBroadcast(String(parcelId), null);

  await Parcel.findOneAndUpdate(
    { _id: parcelId, status: "SEARCHING" },
    {
      $set: { status: "REQUESTED", searchFallbackAt: new Date() },
      $unset: { searchExpiresAt: 1, searchMeta: 1 },
    },
  );
  clearParcelSearchTimeout(parcelId);

  await recordParcelEvent({
    parcelId,
    status: "REQUESTED",
    previousStatus: "SEARCHING",
    actor: PARCEL_EVENT_ACTOR.SYSTEM,
    note: "No delivery partner accepted — needs manual assignment",
  });

  emitToAdmins("parcel:status:update", {
    _id: String(parcelId),
    status: "REQUESTED",
  });

  emitToCustomer(customerId, {
    event: "parcel:status:update",
    payload: {
      parcelId: String(parcelId),
      status: "REQUESTED",
      message: "No rider accepted in time. Admin will assign a rider shortly.",
    },
  });
}

/**
 * The sequential dispatch step: offer this parcel to exactly one rider — the
 * nearest one inside the admin's configured radius who hasn't already been
 * tried (rejected or timed out) for it — rather than everyone in range at
 * once. Called on the parcel's first search, and again every time the
 * currently-offered rider rejects or times out.
 *
 * Re-queries nearest-first each time instead of freezing an order up front,
 * so a rider going online/offline or moving in the meantime is reflected on
 * the very next pick, not just the first one.
 */
export async function offerParcelToNextRider(parcelId) {
  const parcel = await Parcel.findById(parcelId);
  if (!parcel || parcel.status !== "SEARCHING" || parcel.deliveryPartnerId) return;

  const lat = Number(parcel.pickupAddress?.lat);
  const lng = Number(parcel.pickupAddress?.lng);
  const settings = await ParcelConfig.getSearchSettings();
  const radiusKm = settings.deliveryRadiusKm;
  // Null for a parcel with no zone (unzoned install, or booked before zones
  // existed) — the lookup below then keeps the old, unzoned reach.
  const zone = await getActiveZoneById(parcel.zoneId);

  // Only an explicit reject (skippedBy) takes a rider out of the round for
  // good. A rider who just let the clock run out (offerTimeoutBy) stays in
  // it — their request moved to their pending list, not off the table — so
  // with a small pool everyone gets cycled back to in turn instead of the
  // search running out of candidates and falling back to manual assignment
  // the moment each rider has been tried once.
  const queueEnabled = getMaxQueuedJobs() > 0;
  let sorted = await getParcelRidersNearPickupSortedByDistance(lat, lng, radiusKm, {
    zone,
    excludeIds: parcel.skippedBy || [],
    includeBusy: queueEnabled,
  });

  // Riders already on a job can take this one into their waiting list, but
  // only while it has room — and a free rider nearby is always offered
  // first, so the waiting list never slows a booking down when someone is
  // free to take it right now.
  if (queueEnabled) {
    const busyIds = sorted.filter((r) => r.busy).map((r) => r.id);
    const loads = busyIds.length ? await getRiderJobLoads(busyIds) : new Map();
    sorted = sorted
      .filter((r) => riderCapacity(loads.get(r.id)).canTake)
      .sort((a, b) => Number(a.busy) - Number(b.busy) || a.distanceM - b.distanceM);
  }

  // Cash-gate up front, not just inside emitParcelBroadcast: skipping a
  // rider who can't take the job right now at pick time means the next
  // nearest one gets offered immediately, instead of burning a full
  // PARCEL_SEQUENTIAL_OFFER_TIMEOUT_MS window on someone who was never
  // going to be able to accept.
  const { filterRidersWithCashHeadroom } = await import(
    "./porter/riderCashLimitService.js"
  );
  const eligibleIds = new Set(
    await filterRidersWithCashHeadroom(sorted.map((r) => r.id)),
  );

  if (!eligibleIds.size) {
    // Nobody in range right now is not the same as nobody will ever be: give
    // the search a short window to find someone before handing it to an admin.
    const waitingSince = parcel.searchMeta?.noRiderSince
      ? new Date(parcel.searchMeta.noRiderSince)
      : new Date();
    if (Date.now() - waitingSince.getTime() < PARCEL_NO_RIDER_GRACE_MS()) {
      const retryAt = new Date(Date.now() + PARCEL_NO_RIDER_RETRY_MS());
      await Parcel.updateOne(
        { _id: parcelId, status: "SEARCHING" },
        {
          $set: {
            searchExpiresAt: retryAt,
            "searchMeta.noRiderSince": waitingSince,
            "searchMeta.offeredTo": null,
            "searchMeta.offeredAt": null,
          },
        },
      );
      clearParcelSearchTimeout(parcelId);
      const timer = setTimeout(() => {
        offerParcelToNextRider(parcelId).catch((err) =>
          console.warn("[parcelWorkflow] retry with no rider in range failed", parcelId, err.message),
        );
      }, PARCEL_NO_RIDER_RETRY_MS());
      timeoutTimers.set(String(parcelId), timer);
      return;
    }
    console.warn(
      `[parcelWorkflow] no eligible rider for parcel ${parcelId}: ` +
        `${sorted.length} in radius/zone, 0 after cash gate ` +
        `(zone=${parcel.zoneId || "none"}, skipped=${(parcel.skippedBy || []).length})`,
    );
    await fallBackToManualAssignment(parcelId, parcel.customerId);
    return;
  }

  // A rider mid-way through another parcel's 30s response window is not
  // offered this one too — the app has one slot for an incoming offer, and a
  // second unrelated "NEW ORDER" arriving on top of the first (before its
  // clock runs out) is how the first offer's data got stomped. Each
  // SEARCHING parcel holds at most one live, unexpired offer at a time via
  // searchMeta.offeredTo/searchExpiresAt (see the write below) — a rider
  // shows up here only while they have one open elsewhere right now.
  const busyWithOtherOfferIds = new Set(
    (
      await Parcel.distinct("searchMeta.offeredTo", {
        _id: { $ne: parcel._id },
        status: "SEARCHING",
        "searchMeta.offeredTo": { $exists: true, $ne: null },
        searchExpiresAt: { $gt: new Date() },
      })
    ).map(String),
  );

  if (busyWithOtherOfferIds.size) {
    for (const id of eligibleIds) {
      if (busyWithOtherOfferIds.has(id)) eligibleIds.delete(id);
    }
  }

  if (!eligibleIds.size) {
    // Not "nobody wants this job" — everyone who could take it already has a
    // live offer open elsewhere right now. That resolves on its own (accept,
    // reject or timeout) within one PARCEL_SEQUENTIAL_OFFER_TIMEOUT_MS
    // window, so ask again shortly instead of handing this off to manual
    // assignment.
    //
    // searchExpiresAt is written here (offeredTo cleared, offerSequence/
    // offerIndex/attempt left exactly as they were — this isn't a new offer
    // round, just "come back soon") purely so the wait survives a restart:
    // sweepExpiredParcelOffers/parcelOfferSweepJob already recovers any
    // parcel whose searchExpiresAt has passed by calling
    // processParcelSearchTimeout, which — finding offeredTo empty — goes
    // straight to offerParcelToNextRider, the exact same call the in-memory
    // timer below makes. Without this write, a redeploy mid-wait drops the
    // in-memory timer with nothing left watching this parcel, and it can
    // stay stuck in SEARCHING forever.
    const retryAt = new Date(Date.now() + PARCEL_ALL_RIDERS_BUSY_RETRY_MS());
    await Parcel.updateOne(
      { _id: parcelId, status: "SEARCHING" },
      {
        $set: {
          searchExpiresAt: retryAt,
          "searchMeta.offeredTo": null,
          "searchMeta.offeredAt": null,
        },
      },
    );

    clearParcelSearchTimeout(parcelId);
    const retryTimer = setTimeout(() => {
      offerParcelToNextRider(parcelId).catch((err) =>
        console.warn(
          "[parcelWorkflow] retry after all-riders-busy failed",
          parcelId,
          err.message,
        ),
      );
    }, PARCEL_ALL_RIDERS_BUSY_RETRY_MS());
    timeoutTimers.set(String(parcelId), retryTimer);
    return;
  }

  const eligible = sorted.filter((r) => eligibleIds.has(r.id));

  const nextAttempt = (parcel.searchMeta?.attempt || 0) + 1;

  // Walk a fixed, ordered list one rider at a time; once everyone on it has
  // had a turn, draw a fresh list from who's eligible right now and start
  // over — this is what makes the round genuinely never run out: A, B, C,
  // then back to A, B, C, for as long as the parcel keeps searching. The
  // list is snapshotted per cycle rather than re-derived each round from a
  // live nearest-first query, because two riders tied on distance can
  // legitimately swap order between queries (GPS jitter) — re-deriving
  // "whoever comes after whoever held it last" from a reordered list can
  // silently skip someone or repeat someone, which is exactly the bug this
  // replaces.
  let sequence = (parcel.searchMeta?.offerSequence || []).map(String);
  let index = parcel.searchMeta?.offerIndex ?? -1;

  // `eligibleIds` (already narrowed above by cash headroom and by excluding
  // riders busy with another live offer) holds exactly the same string ids
  // `eligible` does, so it also serves as the membership check here.
  const startFreshCycle = () => {
    sequence = eligible.map((r) => String(r.id));
    index = 0;
  };

  if (!sequence.length) {
    startFreshCycle();
  } else {
    index += 1;
    // Walk forward from here, skipping anyone who fell out of eligibility
    // mid-cycle (went offline, hit their cash limit) rather than offering
    // someone who can't actually take the job. Bounded by sequence.length,
    // so this always terminates; if it walks off the end without finding
    // anyone still eligible — including the ordinary case of having simply
    // finished the cycle — a fresh one starts, which `eligible.length > 0`
    // (checked above) guarantees always has someone on it.
    while (index < sequence.length && !eligibleIds.has(sequence[index])) {
      index += 1;
    }
    if (index >= sequence.length) {
      startFreshCycle();
    }
  }

  const nextId = sequence[index];
  const next = eligible.find((r) => String(r.id) === nextId);

  const now = new Date();
  const searchExpiresAt = new Date(now.getTime() + PARCEL_SEQUENTIAL_OFFER_TIMEOUT_MS());

  // Optimistic-concurrency guard: this function can be entered twice for the
  // same parcel at nearly the same moment (the in-memory offer timer firing
  // right as a sweep/reject/online-trigger also calls it) — without this,
  // both calls would read the same "nobody holds it" state, independently
  // pick a next rider, and both successfully write + emit, which is exactly
  // how two different riders have ended up with a live offer for one parcel
  // at once. Matching on the attempt counter we just read makes only the
  // first writer's update succeed; the second gets null back and bails out
  // below instead of emitting too.
  const attemptFilter =
    parcel.searchMeta?.attempt == null ? { $exists: false } : parcel.searchMeta.attempt;

  const updated = await Parcel.findOneAndUpdate(
    {
      _id: parcelId,
      status: "SEARCHING",
      deliveryPartnerId: null,
      "searchMeta.attempt": attemptFilter,
    },
    {
      $set: {
        searchExpiresAt,
        searchMeta: {
          radiusKm,
          attempt: nextAttempt,
          lastBroadcastAt: now,
          offeredTo: next.id,
          offeredAt: now,
          offerSequence: sequence,
          offerIndex: index,
        },
      },
    },
    { new: true },
  );

  if (!updated) return;

  await emitParcelBroadcast(
    lat,
    lng,
    radiusKm,
    parcelBroadcastPayloadFromDoc(updated, {}, settings),
    { zone, riderIds: [next.id] },
  );

  emitToAdmins("parcel:status:update", updated);
  scheduleParcelSearchTimeout(parcelId);
}

/**
 * Attach nearest parcel-hub seller for visibility / seller panel.
 * Does NOT mark the parcel ACCEPTED — delivery riders still need SEARCHING broadcast.
 */
export async function tryAutoAssignParcelToSeller(parcelDoc) {
  const lat = Number(parcelDoc.pickupAddress?.lat);
  const lng = Number(parcelDoc.pickupAddress?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const seller = await findNearestParcelSellerNearPickup(lat, lng);
  if (!seller?._id) return null;

  const updated = await Parcel.findOneAndUpdate(
    {
      _id: parcelDoc._id,
      sellerId: null,
      status: { $in: ["REQUESTED", "SEARCHING"] },
    },
    {
      $set: {
        sellerId: seller._id,
      },
    },
    { new: true },
  );

  if (!updated) return null;

  emitToSeller(String(seller._id), {
    event: "parcel:auto-assigned",
    payload: {
      parcelId: String(updated._id),
      parcel: updated,
    },
  });

  emitToAdmins("parcel:status:update", updated);

  return updated;
}

export async function fetchParcelsForSeller(sellerId) {
  const seller = await getApprovedParcelSeller(sellerId);
  if (!seller) return [];

  const coords = seller.location?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) {
    return Parcel.find({ sellerId })
      .populate("customerId", "name phone email")
      .populate("deliveryPartnerId", "name phone")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
  }

  const [sellerLng, sellerLat] = coords;
  const radiusKm = Math.min(Math.max(Number(seller.serviceRadius) || 5, 1), 100);
  const radiusM = radiusKm * 1000;

  const [assigned, nearbyOpen] = await Promise.all([
    Parcel.find({ sellerId })
      .populate("customerId", "name phone email")
      .populate("deliveryPartnerId", "name phone")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
    Parcel.find({
      sellerId: null,
      status: { $in: ["REQUESTED", "SEARCHING"] },
    })
      .populate("customerId", "name phone email")
      .populate("deliveryPartnerId", "name phone")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
  ]);

  const assignedIds = new Set(assigned.map((p) => String(p._id)));
  const nearby = nearbyOpen.filter((parcel) => {
    const pickupLat = Number(parcel.pickupAddress?.lat);
    const pickupLng = Number(parcel.pickupAddress?.lng);
    if (!Number.isFinite(pickupLat) || !Number.isFinite(pickupLng)) return false;
    return distanceMeters(pickupLat, pickupLng, sellerLat, sellerLng) <= radiusM;
  });

  const merged = [...assigned];
  for (const parcel of nearby) {
    if (!assignedIds.has(String(parcel._id))) {
      merged.push(parcel);
    }
  }

  return merged.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
}

/** A booking whose pickup is still in the future waits for its time. */
export function isHeldForScheduledPickup(parcelDoc, now = new Date()) {
  const at = parcelDoc?.scheduledPickupAt ? new Date(parcelDoc.scheduledPickupAt) : null;
  return Boolean(at && !Number.isNaN(at.getTime()) && at.getTime() > now.getTime());
}

/**
 * Releases scheduled bookings whose pickup time has arrived. Runs every
 * minute from the scheduler; each release goes through startParcelBroadcast.
 */
export async function dispatchDueScheduledParcels(now = new Date()) {
  const due = await Parcel.find({
    awaitingScheduledDispatch: true,
    status: "REQUESTED",
    deliveryPartnerId: null,
    scheduledPickupAt: { $lte: now },
  })
    .limit(200)
    .lean();

  let released = 0;
  for (const parcel of due) {
    try {
      // Claim first so two scheduler processes cannot release the same booking.
      const claimed = await Parcel.updateOne(
        { _id: parcel._id, awaitingScheduledDispatch: true },
        { $set: { awaitingScheduledDispatch: false } },
      );
      if (!claimed.modifiedCount) continue;
      await startParcelBroadcast(parcel);
      released += 1;
    } catch (err) {
      console.warn("[scheduledDispatch] release failed", String(parcel._id), err?.message);
    }
  }
  return { released };
}

export async function startParcelBroadcast(parcelDoc) {
  // Not yet time: keep the paid booking on REQUESTED and let the scheduled sweep release it.
  if (isHeldForScheduledPickup(parcelDoc)) {
    await Parcel.updateOne(
      { _id: parcelDoc._id, status: "REQUESTED" },
      { $set: { awaitingScheduledDispatch: true } },
    );
    return parcelDoc;
  }

  // Only local parcels attach to nearby seller hubs. Outstation parcels
  // already have their drop destination (the customer-selected courier
  // company) set at creation time — see createParcel in parcelController.js —
  // and NEVER emit to seller app.
  if (parcelDoc.parcelType === "local") {
    await tryAutoAssignParcelToSeller(parcelDoc);
  }

  const parcelId = parcelDoc._id?.toString?.() || String(parcelDoc._id);

  const updated = await Parcel.findOneAndUpdate(
    { _id: parcelDoc._id, status: "REQUESTED", deliveryPartnerId: null },
    { $set: { status: "SEARCHING" } },
    { new: true },
  );

  if (!updated) return null;

  await recordParcelEvent({
    parcelId: updated._id,
    status: "SEARCHING",
    previousStatus: "REQUESTED",
    actor: PARCEL_EVENT_ACTOR.SYSTEM,
    note: "Looking for a delivery partner",
  });

  emitToAdmins("parcel:status:update", updated);

  emitToCustomer(updated.customerId, {
    event: "parcel:status:update",
    payload: {
      parcelId,
      status: "SEARCHING",
      parcel: updated,
    },
  });

  emitOpenBookingsChanged(parcelId, "added");

  // Offers the nearest rider in radius; falls back to manual assignment
  // itself if there's nobody to offer it to at all.
  await offerParcelToNextRider(parcelId);

  return updated;
}

/**
 * The currently-offered rider didn't respond in time — same path an
 * explicit reject takes (see parcelRejectAtomic): mark them skipped, dismiss
 * their now-stale offer, and move to the next-nearest rider.
 */
export async function processParcelSearchTimeout(parcelId) {
  const now = new Date();
  const parcel = await Parcel.findById(parcelId);
  if (!parcel || parcel.status !== "SEARCHING" || parcel.deliveryPartnerId) return;

  if (parcel.searchExpiresAt && parcel.searchExpiresAt > now) {
    return;
  }

  const offeredTo = parcel.searchMeta?.offeredTo;
  if (offeredTo) {
    await Parcel.updateOne(
      { _id: parcelId, status: "SEARCHING" },
      {
        $addToSet: { offerTimeoutBy: offeredTo },
        $set: {
          "searchMeta.offeredTo": null,
          "searchMeta.offeredAt": null,
          // offerSequence/offerIndex are left untouched — they're what
          // offerParcelToNextRider reads next to know whose turn is next.
        },
      },
    );
    // A timeout is not a rejection: the rider's row stays so the request sits
    // in their pending list and they can still accept it later. Only the live
    // popup is dismissed here.
    const settings = await ParcelConfig.getSearchSettings();
    emitToDelivery(offeredTo, {
      event: "parcel:pending",
      payload: {
        ...parcelBroadcastPayloadFromDoc(parcel, {}, settings),
        searchExpiresAt: null,
        at: now.toISOString(),
      },
    });
  }

  await offerParcelToNextRider(parcelId);
}

/**
 * Safety net for processParcelSearchTimeout, run on a short interval by
 * jobs/parcelOfferSweepJob.js. The normal path is scheduleParcelSearchTimeout's
 * in-memory setTimeout, which only exists in the process that set it — an
 * API restart or redeploy wipes every pending timer with it, and nothing
 * else was ever watching for the parcel's searchExpiresAt passing. The
 * parcel stays SEARCHING forever, visible only to whoever it was last
 * offered to, never moving on to the next rider.
 *
 * Finds every parcel whose offer window has already passed and reuses
 * processParcelSearchTimeout for each — the exact same path the timer would
 * have taken, so this is a recovery mechanism, not a second code path with
 * its own rules. Safe to run alongside a live in-memory timer too:
 * processParcelSearchTimeout always re-reads the parcel and bails out if
 * searchExpiresAt has already moved into the future (set by whichever of
 * the two got there first), so double-processing is a harmless no-op.
 */
export async function sweepExpiredParcelOffers() {
  const now = new Date();
  const expired = await Parcel.find({
    status: "SEARCHING",
    deliveryPartnerId: null,
    searchExpiresAt: { $ne: null, $lte: now },
  })
    .select("_id")
    .limit(100)
    .lean();

  let processed = 0;
  for (const { _id: parcelId } of expired) {
    try {
      await processParcelSearchTimeout(parcelId);
      processed += 1;
    } catch (err) {
      console.warn("[parcelWorkflow] sweep failed for", parcelId, err.message);
    }
  }
  return { found: expired.length, processed };
}

/**
 * A rider has just come online. Any booking that fell back to manual
 * assignment only because no rider was available is put back into the
 * offer loop, so this rider (or the nearest eligible one) is offered it.
 * Bookings the admin already assigned, or cancelled, are not touched.
 */
export async function offerOpenParcelsToRider(deliveryId) {
  const riderOid = toDeliveryObjectId(deliveryId);
  if (!riderOid) return;

  // A fallen-back booking stays reopenable for a day (configurable) rather
  // than 2 h, and more than 10 at a time, so it isn't stranded for good.
  const windowHours = Number(process.env.PARCEL_REOPEN_WINDOW_HOURS) || 24;
  const reopenLimit = Number(process.env.PARCEL_REOPEN_LIMIT) || 50;
  const since = new Date(Date.now() - windowHours * 60 * 60 * 1000);
  const open = await Parcel.find({
    status: "REQUESTED",
    deliveryPartnerId: null,
    searchFallbackAt: { $gte: since },
    awaitingScheduledDispatch: { $ne: true },
  })
    .sort({ createdAt: 1 })
    .limit(reopenLimit)
    .select("_id")
    .lean();

  for (const { _id: parcelId } of open) {
    const reopened = await Parcel.findOneAndUpdate(
      { _id: parcelId, status: "REQUESTED", deliveryPartnerId: null },
      { $set: { status: "SEARCHING" }, $unset: { searchFallbackAt: 1 } },
      { new: true },
    );
    if (!reopened) continue;

    await recordParcelEvent({
      parcelId,
      status: "SEARCHING",
      previousStatus: "REQUESTED",
      actor: PARCEL_EVENT_ACTOR.SYSTEM,
      note: "A rider came online — offer reopened",
    });
    await offerParcelToNextRider(parcelId).catch((err) =>
      console.warn("[parcelWorkflow] reopen offer failed", parcelId, err.message),
    );
  }

  // Bookings still searching were snapshotted into an offer sequence when the
  // search started (or when the last cycle began), so a rider who was offline
  // then — or only just logged in — is not on it and never gets a turn until
  // the whole cycle finishes. Add them to the end of every live sequence.
  // They are still checked for radius, zone and cash limit when their turn
  // comes (offerParcelToNextRider skips anyone no longer eligible), so this
  // cannot hand a rider a booking they are not allowed to take.
  const searching = await Parcel.find({
    status: "SEARCHING",
    deliveryPartnerId: null,
    awaitingScheduledDispatch: { $ne: true },
    skippedBy: { $ne: riderOid },
    "searchMeta.attempt": { $gt: 0 },
    "searchMeta.offerSequence.0": { $exists: true },
    "searchMeta.offerSequence": { $ne: riderOid },
  })
    .sort({ createdAt: 1 })
    .limit(reopenLimit)
    .select("_id searchMeta.offeredTo")
    .lean();

  for (const parcel of searching) {
    const added = await Parcel.updateOne(
      {
        _id: parcel._id,
        status: "SEARCHING",
        deliveryPartnerId: null,
        "searchMeta.offerSequence": { $ne: riderOid },
      },
      { $push: { "searchMeta.offerSequence": riderOid } },
    );
    if (!added.modifiedCount) continue;

    // Nobody is holding the offer right now (e.g. the last rider timed out
    // and the next turn has not fired yet): move it along immediately.
    if (!parcel.searchMeta?.offeredTo) {
      await offerParcelToNextRider(parcel._id).catch((err) =>
        console.warn("[parcelWorkflow] offer after rider online failed", String(parcel._id), err.message),
      );
    }
  }
}

export async function fetchAvailableParcelsForRider(deliveryId) {
  const deliveryOid = toDeliveryObjectId(deliveryId);
  if (!deliveryOid) return [];

  const rider = await Delivery.findById(deliveryOid)
    .select("location isParcelService isVerified isOnline zoneIds")
    .lean();

  if (
    !rider?.isParcelService ||
    !rider.isVerified ||
    !rider.isOnline
  ) {
    return [];
  }

  if (!riderCapacity(await getRiderJobLoad(deliveryOid)).canTake) {
    return [];
  }

  /**
   * A rider at their COD cash limit is offered nothing — outstation included.
   *
   * The limit is a property of the rider, not of the product: the whole point
   * is to cap how much of the platform's money one person is carrying, and a
   * cap that only applied to local jobs would be trivially worked around by
   * taking outstation ones instead.
   */
  const cashGate = await assertRiderCanTakeJobs(deliveryOid);
  if (!cashGate.allowed) return [];

  const coords = rider.location?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return [];

  const [lng, lat] = coords;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];

  const now = new Date();
  const settings = await ParcelConfig.getSearchSettings();
  // "searchMeta.offeredTo": this rider — the sequential flow offers one
  // rider at a time (nearest first, see offerParcelToNextRider); without
  // this filter, a rider further down the queue could open the "available
  // jobs" tab and accept a parcel out of turn, before the system ever
  // offered it to them. Showing it here only once it's genuinely their turn
  // keeps the pull feed and the push offer in agreement.
  const parcels = await Parcel.find({
    status: "SEARCHING",
    deliveryPartnerId: null,
    skippedBy: { $ne: deliveryOid },
    // The live offer, plus requests this rider let time out and kept pending.
    $or: [
      { "searchMeta.offeredTo": deliveryOid, searchExpiresAt: { $gt: now } },
      { offerTimeoutBy: deliveryOid },
    ],
  })
    .sort({ createdAt: -1 })
    .limit(30)
    .lean();

  const assignedZoneIds = (rider.zoneIds || []).map(String);

  const filtered = [];
  for (const parcel of parcels) {
    const pickupLat = Number(parcel.pickupAddress?.lat);
    const pickupLng = Number(parcel.pickupAddress?.lng);
    if (!Number.isFinite(pickupLat) || !Number.isFinite(pickupLng)) continue;

    const radiusKm = settings.deliveryRadiusKm;
    if (distanceMeters(pickupLat, pickupLng, lat, lng) > radiusKm * 1000) continue;

    // Same zone rule the broadcast and the claim both enforce (see
    // offerParcelToNextRider / assertRiderWithinPickupRadius above) —
    // otherwise the pull feed would hand a rider a job the push would never
    // have sent them, and the claim would then refuse.
    if (parcel.zoneId) {
      // Overlapping zones: the parcel is filed under the smallest one, so a
      // rider assigned to an enclosing zone must still match.
      const covering = assignedZoneIds.length
        ? await zoneIdsCoveringPickup(parcel.zoneId, pickupLat, pickupLng)
        : null;
      const inZone = assignedZoneIds.length
        ? assignedZoneIds.some((id) => covering.has(id))
        : await isPointInZoneId(parcel.zoneId, lat, lng);
      if (!inZone) continue;
    }

    filtered.push(parcel);
  }

  return filtered;
}

/**
 * Who may claim the parcel, by how the rider reached it:
 *  - "offer": the sequential push (the rider holding the live offer, or one
 *    whose offer timed out and kept it pending) — the original flow.
 *  - "open": the open-bookings list, where any eligible rider in range may
 *    claim any booking still looking for a rider, first come first served.
 */
function claimableFilter(mode, deliveryOid, now) {
  if (mode === "open") {
    return {
      $or: [
        { status: "SEARCHING" },
        // Fell back to manual assignment because nobody took it in time.
        {
          status: "REQUESTED",
          searchFallbackAt: { $ne: null },
          awaitingScheduledDispatch: { $ne: true },
        },
      ],
    };
  }
  return {
    status: "SEARCHING",
    // Sequential dispatch offers one rider at a time (nearest first, see
    // offerParcelToNextRider). The rider holding the live offer may claim it,
    // and so may a rider whose earlier offer timed out — that request sits
    // in their pending list until someone accepts it. Anyone else is refused.
    $or: [
      { "searchMeta.offeredTo": deliveryOid, searchExpiresAt: { $gt: now } },
      { offerTimeoutBy: deliveryOid },
    ],
  };
}

export async function parcelAcceptAtomic(deliveryId, parcelId, idempotencyKey, { mode = "offer" } = {}) {
  const deliveryOid = toDeliveryObjectId(deliveryId);
  if (!deliveryOid) {
    const err = new Error("Invalid delivery account");
    err.statusCode = 400;
    throw err;
  }

  const partner = await Delivery.findById(deliveryOid)
    .select("isVerified isParcelService name phone")
    .lean();

  if (!partner?.isVerified) {
    const err = new Error("Your account is pending admin approval.");
    err.statusCode = 403;
    throw err;
  }

  if (!partner.isParcelService) {
    const err = new Error("Courier delivery service is not enabled on your account.");
    err.statusCode = 403;
    throw err;
  }

  // A rider already holding a job takes this one into their waiting list,
  // as long as that list has room.
  const capacity = riderCapacity(await getRiderJobLoad(deliveryOid));
  if (!capacity.canTake) {
    const err = new Error(capacity.reason);
    err.statusCode = 409;
    err.code = "RIDER_QUEUE_FULL";
    throw err;
  }
  const willQueue = capacity.willQueue;

  /**
   * Checked on the claim as well as on the feed. The feed is a view; this is
   * the decision, and a rider holding an id from an earlier poll — or one who
   * crossed the limit on another job in between — would otherwise walk
   * straight past a gate the list had already applied.
   *
   * Ordered AFTER the busy check on purpose. A rider who is both mid-job and
   * over their limit needs to hear "finish your current job" — that is the
   * thing they can act on right now, and it is true regardless of their cash
   * balance. Leading with the cash message would send them off to make a
   * deposit that would not have unblocked them anyway.
   */
  const cashGate = await assertRiderCanTakeJobs(deliveryOid);
  if (!cashGate.allowed) {
    const err = new Error(cashGate.message);
    err.statusCode = 403;
    err.code = "CASH_LIMIT_REACHED";
    err.cashStatus = cashGate.status;
    throw err;
  }

  await assertRiderWithinPickupRadius(deliveryOid, parcelId);

  if (idempotencyKey) {
    try {
      const redis = getRedisClient();
      if (redis) {
        const cacheKey = `idem:parcel_accept:${parcelId}:${deliveryOid}:${idempotencyKey}`;
        const hit = await redis.get(cacheKey);
        if (hit) {
          const parcel = await Parcel.findById(parcelId)
            .populate("customerId", "name phone")
            .populate("sellerId", "name shopName phone address location")
            .populate("courierCompanyId", "name phone")
            .lean();
          return { parcel, duplicate: true };
        }
      }
    } catch {
      /* optional */
    }
  }

  const now = new Date();
  // Snapshot of where the rider physically stood when they accepted — this
  // is what their payout gets computed against (see computeRiderParcelEarnings),
  // not their live location later on.
  const acceptCoords = (
    await Delivery.findById(deliveryOid).select("location").lean()
  )?.location?.coordinates;
  const riderAcceptLocation =
    Array.isArray(acceptCoords) && acceptCoords.length >= 2
      ? { lat: Number(acceptCoords[1]), lng: Number(acceptCoords[0]) }
      : null;

  const before = await Parcel.findById(parcelId).select("status").lean();

  const updated = await Parcel.findOneAndUpdate(
    {
      _id: parcelId,
      deliveryPartnerId: null,
      skippedBy: { $nin: [deliveryOid] },
      ...claimableFilter(mode, deliveryOid, now),
    },
    {
      $set: {
        deliveryPartnerId: deliveryOid,
        status: "ACCEPTED",
        acceptedAt: now,
        isQueued: willQueue,
        queuedAt: willQueue ? now : null,
        ...(riderAcceptLocation ? { riderAcceptLocation } : {}),
      },
      $unset: { searchExpiresAt: 1, searchMeta: 1, searchFallbackAt: 1 },
    },
    { new: true },
  )
    .populate("customerId", "name phone")
    .populate("deliveryPartnerId", "name phone vehicleType vehicleNumber profileImage location")
    .populate("sellerId", "name shopName phone address location")
    .populate("courierCompanyId", "name phone");

  if (!updated) {
    const existing = await Parcel.findById(parcelId).lean();
    if (!existing) {
      const err = new Error("Courier not found");
      err.statusCode = 404;
      throw err;
    }
    let msg = "Courier already assigned or not available";
    if (mode === "open" && existing.deliveryPartnerId) {
      msg = "Another rider already accepted this booking.";
    } else if (mode === "open") {
      msg = "This booking is no longer open.";
    } else if (existing.searchExpiresAt && new Date(existing.searchExpiresAt) <= now) {
      msg = "Accept window has expired. Wait for the next courier request.";
    } else if (existing.deliveryPartnerId) {
      msg = "Another rider already accepted this courier.";
    } else if (
      (existing.skippedBy || []).some(
        (id) => id.toString() === deliveryOid.toString(),
      )
    ) {
      msg = "You rejected this courier earlier.";
    } else if (existing.status !== "SEARCHING") {
      msg = "This courier is no longer open for acceptance.";
    } else if (
      existing.searchMeta?.offeredTo &&
      String(existing.searchMeta.offeredTo) !== String(deliveryOid)
    ) {
      msg = "This courier is currently offered to another rider.";
    }
    const err = new Error(msg);
    err.statusCode = 409;
    throw err;
  }

  // Flipped immediately after the atomic claim succeeds, before anything else
  // async runs — closes the window where a concurrent broadcast query for a
  // *different* parcel could still read this rider as free.
  await markDeliveryPartnerBusy(deliveryOid);
  clearParcelSearchTimeout(parcelId);
  await retractParcelBroadcast(String(parcelId), deliveryOid);

  // Off every other rider's open-bookings list straight away.
  emitOpenBookingsChanged(String(parcelId), "removed");

  await recordParcelEvent({
    parcelId: updated._id,
    status: "ACCEPTED",
    previousStatus: before?.status || "SEARCHING",
    actor: PARCEL_EVENT_ACTOR.DELIVERY,
    actorId: deliveryOid,
    note: willQueue
      ? "Rider accepted — waiting until they finish their current delivery"
      : mode === "open"
        ? "Rider accepted from open bookings"
        : "Rider accepted the delivery",
  });

  emitToAdmins("parcel:status:update", updated);

  emitToDelivery(deliveryOid, {
    event: "parcel:assigned",
    payload: updated,
  });

  emitToCustomer(updated.customerId?._id || updated.customerId, {
    event: "parcel:status:update",
    payload: {
      parcelId: String(parcelId),
      status: "ACCEPTED",
      isQueued: willQueue,
      parcel: hideQueuedRiderLocation(updated),
    },
  });

  emitNotificationEvent(NOTIFICATION_EVENTS.PARCEL_ASSIGNED, {
    deliveryId: deliveryOid,
    parcelId: String(parcelId),
    bodyKey: "rider_accepted_pickup",
    bodyVars: { address: updated.pickupAddress?.fullAddress || "pickup location" },
  });

  emitNotificationEvent(NOTIFICATION_EVENTS.PARCEL_STATUS_UPDATE, {
    userId: updated.customerId?._id || updated.customerId,
    customerId: updated.customerId?._id || updated.customerId,
    parcelId: String(parcelId),
    bodyKey: willQueue ? "status_accepted_queued" : "status_accepted",
  });

  if (idempotencyKey) {
    try {
      const redis = getRedisClient();
      if (redis) {
        await redis.set(
          `idem:parcel_accept:${parcelId}:${deliveryOid}:${idempotencyKey}`,
          "1",
          "EX",
          86400,
        );
      }
    } catch {
      /* optional */
    }
  }

  return { parcel: updated, duplicate: false };
}

/**
 * A queued job's rider is out working someone else's delivery, so their
 * live position is not this customer's business yet — and showing it would
 * read as "the rider is coming" when they are not. Returns a plain copy with
 * the rider's location removed while the job is queued.
 */
export function hideQueuedRiderLocation(parcel) {
  if (!parcel) return parcel;
  const plain = typeof parcel.toObject === "function" ? parcel.toObject() : { ...parcel };
  if (plain.isQueued && plain.deliveryPartnerId && typeof plain.deliveryPartnerId === "object") {
    plain.deliveryPartnerId = { ...plain.deliveryPartnerId };
    delete plain.deliveryPartnerId.location;
  }
  return plain;
}

/** The rider's deliveries that are running now (not waiting), except `excludeId`. */
export function findRunningJobs(deliveryOid, excludeId) {
  return Parcel.find({
    deliveryPartnerId: deliveryOid,
    status: { $in: ACTIVE_PARCEL },
    isQueued: { $ne: true },
    _id: { $ne: excludeId },
  })
    .select("deliverySpeed status")
    .lean();
}

/**
 * An express courier has started: send the rider's other, not yet picked up,
 * couriers back to the waiting list. They return to ACCEPTED because the rider
 * is leaving, so "rider on the way / arrived" would no longer be true.
 */
async function pauseRunningJobs(deliveryOid, jobs, now) {
  for (const job of jobs) {
    const paused = await Parcel.findOneAndUpdate(
      { _id: job._id, deliveryPartnerId: deliveryOid, isQueued: { $ne: true }, status: { $in: PAUSABLE_STATUSES } },
      { $set: { isQueued: true, queuedAt: now, status: "ACCEPTED" } },
      { new: true },
    ).select("-otp").lean();
    if (!paused) continue;
    await recordParcelEvent({
      parcelId: paused._id,
      status: "ACCEPTED",
      previousStatus: job.status,
      actor: PARCEL_EVENT_ACTOR.DELIVERY,
      actorId: deliveryOid,
      note: "Rider paused this delivery for an express courier",
    });
    emitToAdmins("parcel:status:update", paused);
    emitToCustomer(paused.customerId, {
      event: "parcel:status:update",
      payload: { parcelId: String(paused._id), status: paused.status, isQueued: true, parcel: paused },
    });
  }
}

/**
 * Rider taps Start on a job from their waiting list. Several normal couriers
 * may run together; an express one runs alone (see utils/parcelStartRule.js).
 * The customer's tracking only begins once their job is started.
 */
export async function startQueuedParcel(deliveryId, parcelId) {
  const deliveryOid = toDeliveryObjectId(deliveryId);
  if (!deliveryOid) {
    const err = new Error("Invalid delivery account");
    err.statusCode = 400;
    throw err;
  }

  const parcel = await Parcel.findById(parcelId)
    .select("deliveryPartnerId status isQueued deliverySpeed")
    .lean();
  if (!parcel || String(parcel.deliveryPartnerId) !== String(deliveryOid)) {
    const err = new Error("Courier not found");
    err.statusCode = 404;
    throw err;
  }
  if (!parcel.isQueued) {
    const current = await Parcel.findById(parcelId).select("-otp").lean();
    return { parcel: current, alreadyStarted: true };
  }

  const refuse = (reason) => {
    const err = new Error(reason);
    err.statusCode = 409;
    err.code = "ACTIVE_JOB_IN_PROGRESS";
    return err;
  };
  const blockedBy = startBlockReason(await findRunningJobs(deliveryOid, parcelId), parcel);
  if (blockedBy) throw refuse(blockedBy);

  // Payout distance is measured from where the rider actually sets off,
  // not from wherever they happened to be when they queued it.
  const coords = (await Delivery.findById(deliveryOid).select("location").lean())?.location
    ?.coordinates;
  const startLocation =
    Array.isArray(coords) && coords.length >= 2
      ? { lat: Number(coords[1]), lng: Number(coords[0]) }
      : null;

  const now = new Date();
  const updated = await Parcel.findOneAndUpdate(
    { _id: parcelId, deliveryPartnerId: deliveryOid, isQueued: true, status: "ACCEPTED" },
    {
      $set: {
        isQueued: false,
        riderStartedAt: now,
        ...(startLocation ? { riderAcceptLocation: startLocation } : {}),
      },
    },
    { new: true },
  )
    .populate("customerId", "name phone")
    .populate("deliveryPartnerId", "name phone vehicleType vehicleNumber profileImage location")
    .populate("sellerId", "name shopName phone address location")
    .populate("courierCompanyId", "name phone");

  if (!updated) {
    const err = new Error("This courier can no longer be started.");
    err.statusCode = 409;
    throw err;
  }

  // Two Starts tapped at once can both pass the check above; look again now
  // that this one is running, and put it back if the express rule is broken.
  const others = await findRunningJobs(deliveryOid, parcelId);
  const clash = startBlockReason(others, parcel);
  if (clash) {
    await Parcel.updateOne({ _id: parcelId }, { $set: { isQueued: true } });
    throw refuse(clash);
  }
  if (parcel.deliverySpeed === "express") await pauseRunningJobs(deliveryOid, others, now);

  await markDeliveryPartnerBusy(deliveryOid);

  await recordParcelEvent({
    parcelId: updated._id,
    status: "ACCEPTED",
    previousStatus: "ACCEPTED",
    actor: PARCEL_EVENT_ACTOR.DELIVERY,
    actorId: deliveryOid,
    note: "Rider started this delivery",
  });

  const plain = updated.toObject();
  delete plain.otp;

  emitToAdmins("parcel:status:update", plain);
  emitToCustomer(updated.customerId?._id || updated.customerId, {
    event: "parcel:status:update",
    payload: {
      parcelId: String(parcelId),
      status: updated.status,
      isQueued: false,
      parcel: plain,
    },
  });
  emitNotificationEvent(NOTIFICATION_EVENTS.PARCEL_STATUS_UPDATE, {
    userId: updated.customerId?._id || updated.customerId,
    customerId: updated.customerId?._id || updated.customerId,
    parcelId: String(parcelId),
    bodyKey: "status_rider_assigned",
  });

  return { parcel: plain, alreadyStarted: false };
}

/**
 * Every booking still looking for a rider that this rider could take: in
 * their radius and zone, not one they rejected. Unlike the sequential feed
 * (fetchAvailableParcelsForRider) this is not limited to the rider's own
 * turn — it is the full list, and any rider in it may claim a booking
 * (parcelAcceptAtomic with mode "open"); the first claim wins and the
 * booking drops off everyone else's list.
 */
export async function fetchOpenBookingsForRider(deliveryId) {
  const empty = (blockedReason) => ({
    bookings: [],
    canAccept: false,
    willQueue: false,
    blockedReason,
  });

  const deliveryOid = toDeliveryObjectId(deliveryId);
  if (!deliveryOid) return empty("Invalid delivery account");

  const rider = await Delivery.findById(deliveryOid)
    .select("location isParcelService isVerified isOnline zoneIds")
    .lean();

  if (!rider?.isVerified) return empty("Your account is pending admin approval.");
  if (!rider.isParcelService) {
    return empty("Courier delivery service is not enabled on your account.");
  }
  if (!rider.isOnline) return empty("Go online to see open bookings.");

  const coords = rider.location?.coordinates;
  const lng = Number(Array.isArray(coords) ? coords[0] : NaN);
  const lat = Number(Array.isArray(coords) ? coords[1] : NaN);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    (Math.abs(lat) < 1e-5 && Math.abs(lng) < 1e-5)
  ) {
    return empty("Turn on location so we can show bookings near you.");
  }

  const capacity = riderCapacity(await getRiderJobLoad(deliveryOid));
  const cashGate = await assertRiderCanTakeJobs(deliveryOid);

  const settings = await ParcelConfig.getSearchSettings();
  const radiusKm = settings.deliveryRadiusKm;

  const parcels = await Parcel.find({
    deliveryPartnerId: null,
    skippedBy: { $ne: deliveryOid },
    ...claimableFilter("open", deliveryOid, new Date()),
  })
    .select("-otp")
    .populate("courierCompanyId", "name")
    .sort({ createdAt: 1 })
    .limit(200)
    .lean();

  const assignedZoneIds = (rider.zoneIds || []).map(String);
  const bookings = [];
  for (const parcel of parcels) {
    const pickupLat = Number(parcel.pickupAddress?.lat);
    const pickupLng = Number(parcel.pickupAddress?.lng);
    if (!Number.isFinite(pickupLat) || !Number.isFinite(pickupLng)) continue;

    const distanceM = distanceMeters(pickupLat, pickupLng, lat, lng);
    if (distanceM > radiusKm * 1000) continue;

    // Same zone rule as the offer, the feed and the accept gate.
    if (parcel.zoneId) {
      const covering = assignedZoneIds.length
        ? await zoneIdsCoveringPickup(parcel.zoneId, pickupLat, pickupLng)
        : null;
      const inZone = assignedZoneIds.length
        ? assignedZoneIds.some((id) => covering.has(id))
        : await isPointInZoneId(parcel.zoneId, lat, lng);
      if (!inZone) continue;
    }

    bookings.push({
      ...parcel,
      distanceToPickupKm: Math.round((distanceM / 1000) * 100) / 100,
      riderPerKmRate: settings.riderPerKmRate,
      // What the rider would earn if they accepted from where they stand now.
      estimatedEarning: computeRiderParcelEarnings(
        { ...parcel, riderAcceptLocation: { lat, lng } },
        settings,
      ),
      offeredToMe: String(parcel.searchMeta?.offeredTo || "") === String(deliveryOid),
    });
  }

  bookings.sort((a, b) => a.distanceToPickupKm - b.distanceToPickupKm);

  let blockedReason = null;
  if (!capacity.canTake) blockedReason = capacity.reason;
  else if (!cashGate.allowed) blockedReason = cashGate.message;

  return {
    bookings,
    canAccept: !blockedReason,
    willQueue: capacity.willQueue,
    blockedReason,
  };
}

export async function parcelRejectAtomic(deliveryId, parcelId, { timeout = false } = {}) {
  const deliveryOid = toDeliveryObjectId(deliveryId);
  if (!deliveryOid) {
    const err = new Error("Invalid delivery account");
    err.statusCode = 400;
    throw err;
  }

  const updated = await Parcel.findOneAndUpdate(
    { _id: parcelId, status: "SEARCHING" },
    {
      // A timeout is not a rejection: it goes to its own list so history stays accurate.
      $addToSet: timeout ? { offerTimeoutBy: deliveryOid } : { skippedBy: deliveryOid },
    },
  );
  // Release the live offer only if it is this rider's; a reject must never
  // clear an offer another rider is looking at.
  if (updated && String(updated.searchMeta?.offeredTo || "") === String(deliveryOid)) {
    await Parcel.updateOne(
      { _id: parcelId, status: "SEARCHING", "searchMeta.offeredTo": deliveryOid },
      { $set: { "searchMeta.offeredTo": null, "searchMeta.offeredAt": null } },
    );
  }

  // Only advance if this rider was actually the one currently holding the
  // offer — a reject on a parcel already moved on (or already accepted by
  // someone else) is a no-op, not a reason to re-trigger dispatch.
  if (updated && String(updated.searchMeta?.offeredTo || "") === String(deliveryOid)) {
    clearParcelSearchTimeout(parcelId);
    // Only this rider's row goes — other riders may still have it pending.
    await retractParcelOfferForRider(String(parcelId), deliveryOid);
    await offerParcelToNextRider(parcelId).catch((err) => {
      console.warn("[parcelWorkflow] offer-next after reject failed", parcelId, err.message);
    });
  }

  return { ok: true };
}

export function cancelParcelSearch(parcelId) {
  clearParcelSearchTimeout(parcelId);
}

export function cancelAllParcelSearchTimers() {
  for (const timer of timeoutTimers.values()) {
    clearTimeout(timer);
  }
  timeoutTimers.clear();
}

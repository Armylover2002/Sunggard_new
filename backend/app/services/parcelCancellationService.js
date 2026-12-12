import Parcel from "../models/parcel.js";
import ParcelConfig from "../models/parcelConfig.js";
import PorterPayment from "../models/porterPayment.js";
import {
  PORTER_BOOKING_KIND,
  PORTER_PAID_STATUSES,
  PORTER_PAYMENT_PURPOSE,
  PORTER_PAYMENT_SOURCE,
} from "../constants/porterPayment.js";
import { refundBookingPayment } from "./porter/porterPaymentService.js";
import { recordParcelEvent, PARCEL_EVENT_ACTOR } from "./parcelEventService.js";
import { syncDeliveryPartnerBusyFlag } from "./deliveryBusyService.js";
import { emitToAdmins, emitToCustomer, emitToDelivery } from "./orderSocketEmitter.js";
import { emitNotificationEvent } from "../modules/notifications/notification.emitter.js";
import { NOTIFICATION_EVENTS } from "../modules/notifications/notification.constants.js";
import logger from "./logger.js";

/**
 * Customer cancellation AFTER a rider has accepted: a percentage set by the
 * admin is kept, the rest goes back the way it was paid (wallet to wallet,
 * online through the gateway). Cancelling before acceptance stays free and is
 * handled by the controller as before.
 */

export const CANCELLATION_STAGE = {
  AFTER_ACCEPT: "AFTER_ACCEPT",
  AFTER_ARRIVAL: "AFTER_ARRIVAL",
};

const STAGE_BY_STATUS = {
  ACCEPTED: CANCELLATION_STAGE.AFTER_ACCEPT,
  RIDER_ASSIGNED: CANCELLATION_STAGE.AFTER_ACCEPT,
  PICKUP_REACHED: CANCELLATION_STAGE.AFTER_ARRIVAL,
};

const toRupees = (paise) => Math.round(paise) / 100;
const toPaise = (rupees) => Math.round((Number(rupees) || 0) * 100);

/**
 * Money split in paise, so charge + refund + already-credited always equals
 * what was paid. `creditedPaise` is a late-pickup refund already sent to the
 * wallet: it must not be paid out a second time.
 */
export function splitCancellationAmount(paidPaise, percent, creditedPaise = 0) {
  const pct = Math.min(100, Math.max(0, Number(percent) || 0));
  const available = Math.max(0, paidPaise - creditedPaise);
  const chargePaise = Math.min(available, Math.round((paidPaise * pct) / 100));
  return { chargePaise, refundPaise: available - chargePaise };
}

const blocked = (reason) => ({ allowed: false, reason });

/** What cancelling this accepted booking would cost, or why it is not allowed. */
export async function quoteCancellation(parcel) {
  const stage = STAGE_BY_STATUS[parcel?.status];
  if (!stage || !parcel.deliveryPartnerId) {
    return blocked("This courier can no longer be cancelled");
  }

  const config = await ParcelConfig.getOrCreate();
  const rules = config.cancellation || {};
  if (!rules.enabled) {
    return blocked("Courier cannot be cancelled after a delivery partner has accepted the request");
  }

  const method = String(parcel.paymentMethod || "").toUpperCase();
  if (method === "COD") {
    // Nothing has been paid, so there is nothing to keep: free, if the admin allows it.
    // A COD booking already paid at the doorstep needs a person to handle the money.
    if (!rules.allowCod || parcel.paymentStatus === "PAID") {
      return blocked("Cash on delivery couriers cannot be cancelled after a delivery partner has accepted");
    }
    return { allowed: true, stage, percent: 0, paidAmount: 0, chargeAmount: 0, refundAmount: 0, refundTo: "NONE" };
  }
  if (parcel.paymentStatus !== "PAID") {
    return blocked("Payment for this courier is not complete yet. Please contact support.");
  }

  let paidPaise = 0;
  if (method === "WALLET") {
    paidPaise = toPaise(parcel.walletPayment?.amount);
  } else {
    const payment = await PorterPayment.findOne({
      bookingKind: PORTER_BOOKING_KIND.PARCEL,
      bookingId: parcel._id,
      purpose: PORTER_PAYMENT_PURPOSE.BOOKING,
      status: { $in: PORTER_PAID_STATUSES },
    }).sort({ capturedAt: -1 });
    paidPaise = payment ? payment.amount - (payment.refundedAmount || 0) : 0;
  }
  if (!(paidPaise > 0)) {
    return blocked("We could not find the payment for this courier. Please contact support.");
  }

  const percent = Number(
    stage === CANCELLATION_STAGE.AFTER_ARRIVAL ? rules.afterArrivalPercent : rules.afterAcceptPercent,
  ) || 0;
  const { chargePaise, refundPaise } = splitCancellationAmount(paidPaise, percent);

  return {
    allowed: true,
    stage,
    percent,
    paidAmount: toRupees(paidPaise),
    chargeAmount: toRupees(chargePaise),
    refundAmount: toRupees(refundPaise),
    refundTo: method === "WALLET" ? "WALLET" : "ORIGINAL",
  };
}

// shortcut: English-only text, add notification.i18n keys when it must be translated.
const notify = (userId, role, title, body, parcelId) => {
  try {
    emitNotificationEvent(NOTIFICATION_EVENTS.PARCEL_STATUS_UPDATE, {
      userId,
      customerId: role === "customer" ? userId : undefined,
      deliveryId: role === "delivery" ? userId : undefined,
      parcelId,
      status: "CANCELLED",
      body,
      data: { title, parcelId, role, status: "CANCELLED" },
    });
  } catch (err) {
    logger.error("parcel_cancel_notify_failed", { parcelId: String(parcelId), message: err?.message });
  }
};

/**
 * Cancel an accepted booking. The customer must send back the percentage they
 * were shown (`acceptedChargePercent`), so money is never kept without their
 * confirmation — including when the rider arrives between preview and tap.
 */
export async function cancelAcceptedParcel({ parcel, customerId, acceptedChargePercent }) {
  const quote = await quoteCancellation(parcel);
  if (!quote.allowed) return { status: 409, message: quote.reason };

  const confirmed =
    acceptedChargePercent !== undefined &&
    acceptedChargePercent !== null &&
    Number(acceptedChargePercent) === quote.percent;
  if (!confirmed) {
    return {
      status: 409,
      message:
        quote.refundTo === "NONE"
          ? "Please confirm to cancel."
          : `Cancelling now keeps ₹${quote.chargeAmount} (${quote.percent}%). Please confirm to cancel.`,
      result: { code: "CANCELLATION_CONFIRM_REQUIRED", quote },
    };
  }

  const at = new Date();
  const set = {
    status: "CANCELLED",
    isQueued: false,
    searchExpiresAt: null,
    cancellation: {
      stage: quote.stage,
      percent: quote.percent,
      paidAmount: quote.paidAmount,
      chargeAmount: quote.chargeAmount,
      refundAmount: quote.refundAmount,
      at,
    },
  };

  // Guarded on the exact status that was quoted, so a rider moving the job on
  // at the same moment wins or loses cleanly.
  const updated = await Parcel.findOneAndUpdate(
    { _id: parcel._id, customerId, status: parcel.status, deliveryPartnerId: parcel.deliveryPartnerId },
    { $set: set },
    { new: true },
  );
  if (!updated) {
    return { status: 409, message: "The courier status just changed. Please check and try again." };
  }

  const reason = `Cancelled by the customer — ₹${quote.chargeAmount} (${quote.percent}%) cancellation charge`;
  await recordParcelEvent({
    parcelId: updated._id,
    status: "CANCELLED",
    previousStatus: parcel.status,
    actor: PARCEL_EVENT_ACTOR.CUSTOMER,
    actorId: customerId,
    note: reason,
  });

  const refund = await refundBookingPayment({
    kind: PORTER_BOOKING_KIND.PARCEL,
    bookingId: updated._id,
    reason,
    source: PORTER_PAYMENT_SOURCE.SYSTEM,
    amountPaise: toPaise(quote.refundAmount),
  }).catch((err) => {
    logger.error("parcel_cancel_refund_threw", { parcelId: String(updated._id), message: err?.message });
    return { attempted: true, ok: false, error: err?.message || "Refund failed" };
  });

  const finalParcel = refund?.booking || updated;
  const riderId = parcel.deliveryPartnerId;
  const payload = { parcelId: String(updated._id), status: "CANCELLED", parcel: finalParcel };

  emitToAdmins("parcel:status:update", finalParcel);
  emitToCustomer(updated.customerId, { event: "parcel:status:update", payload });
  const riderPayload = finalParcel.toObject ? finalParcel.toObject() : { ...finalParcel };
  delete riderPayload.otp;
  emitToDelivery(riderId, { event: "parcel:status:update", payload: { ...payload, parcel: riderPayload } });
  await syncDeliveryPartnerBusyFlag(riderId).catch(() => {});

  notify(riderId, "delivery", "Courier cancelled", "The customer cancelled this courier. You do not need to go to the pickup.", updated._id);
  notify(
    updated.customerId,
    "customer",
    "Courier cancelled",
    quote.refundTo === "NONE"
      ? "Your courier was cancelled. There is nothing to pay."
      : `₹${quote.chargeAmount} cancellation charge was kept. Refund: ₹${quote.refundAmount}.`,
    updated._id,
  );

  const result = finalParcel.toObject ? finalParcel.toObject() : { ...finalParcel };
  result.refund = refund;
  return { status: 200, message: "Courier cancelled", result };
}

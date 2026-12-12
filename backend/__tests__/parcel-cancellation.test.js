import { jest } from "@jest/globals";

const config = jest.fn();
const findPayment = jest.fn();
const findOneAndUpdate = jest.fn();
const refund = jest.fn();

jest.unstable_mockModule("../app/models/parcel.js", () => ({ default: { findOneAndUpdate } }));
jest.unstable_mockModule("../app/models/parcelConfig.js", () => ({ default: { getOrCreate: config } }));
jest.unstable_mockModule("../app/models/porterPayment.js", () => ({ default: { findOne: findPayment } }));
jest.unstable_mockModule("../app/services/porter/porterPaymentService.js", () => ({ refundBookingPayment: refund }));
jest.unstable_mockModule("../app/services/parcelEventService.js", () => ({
  recordParcelEvent: jest.fn(),
  PARCEL_EVENT_ACTOR: { CUSTOMER: "CUSTOMER" },
}));
jest.unstable_mockModule("../app/services/deliveryBusyService.js", () => ({
  syncDeliveryPartnerBusyFlag: jest.fn(async () => false),
}));
jest.unstable_mockModule("../app/services/orderSocketEmitter.js", () => ({
  emitToAdmins: jest.fn(),
  emitToCustomer: jest.fn(),
  emitToDelivery: jest.fn(),
}));
jest.unstable_mockModule("../app/modules/notifications/notification.emitter.js", () => ({
  emitNotificationEvent: jest.fn(),
}));

const { splitCancellationAmount, quoteCancellation, cancelAcceptedParcel } = await import(
  "../app/services/parcelCancellationService.js"
);

const parcel = (over = {}) => ({
  _id: "p1",
  status: "ACCEPTED",
  deliveryPartnerId: "r1",
  paymentMethod: "WALLET",
  paymentStatus: "PAID",
  walletPayment: { amount: 99.99 },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  config.mockResolvedValue({ cancellation: { enabled: true, afterAcceptPercent: 10, afterArrivalPercent: 25 } });
  findOneAndUpdate.mockImplementation(async (_f, u) => ({ _id: "p1", customerId: "c1", ...u.$set }));
  refund.mockResolvedValue({ attempted: true, ok: true });
});

describe("cancellation money split", () => {
  it("charge + refund always equals what was paid", () => {
    for (const [paid, pct] of [[9999, 10], [101, 33], [1, 50], [50000, 100], [50000, 0]]) {
      const { chargePaise, refundPaise } = splitCancellationAmount(paid, pct);
      expect(chargePaise + refundPaise).toBe(paid);
    }
  });

  it("never refunds more than is available, even with an amount already credited", () => {
    expect(splitCancellationAmount(10000, 20, 3000)).toEqual({ chargePaise: 2000, refundPaise: 5000 });
    expect(splitCancellationAmount(10000, 20, 10000)).toEqual({ chargePaise: 0, refundPaise: 0 });
  });
});

describe("cancellation rules", () => {
  it("uses the arrival percentage once the rider reaches pickup", async () => {
    const quote = await quoteCancellation(parcel({ status: "PICKUP_REACHED" }));
    expect(quote).toMatchObject({ percent: 25, chargeAmount: 25, refundAmount: 74.99 });
  });

  it("takes the online amount from the captured payment", async () => {
    findPayment.mockReturnValue({ sort: async () => ({ amount: 20000, refundedAmount: 0 }) });
    const quote = await quoteCancellation(parcel({ paymentMethod: "UPI" }));
    expect(quote).toMatchObject({ paidAmount: 200, chargeAmount: 20, refundAmount: 180, refundTo: "ORIGINAL" });
  });

  it("stays blocked when off, for COD, and after pickup", async () => {
    expect((await quoteCancellation(parcel({ paymentMethod: "COD" }))).allowed).toBe(false);
    expect((await quoteCancellation(parcel({ status: "PICKED_UP" }))).allowed).toBe(false);
    config.mockResolvedValue({});
    expect((await quoteCancellation(parcel())).allowed).toBe(false);
  });

  it("lets COD cancel free only when the admin allows it and nothing was paid", async () => {
    config.mockResolvedValue({ cancellation: { enabled: true, allowCod: true, afterAcceptPercent: 10 } });
    const cod = { paymentMethod: "COD", paymentStatus: "PENDING" };
    expect(await quoteCancellation(parcel(cod))).toMatchObject({ allowed: true, percent: 0, refundAmount: 0 });
    expect((await quoteCancellation(parcel({ ...cod, paymentStatus: "PAID" }))).allowed).toBe(false);
    const out = await cancelAcceptedParcel({ parcel: parcel(cod), customerId: "c1", acceptedChargePercent: 0 });
    expect(out.status).toBe(200);
    expect(refund).toHaveBeenCalledWith(expect.objectContaining({ amountPaise: 0 }));
  });

  it("keeps no money until the customer confirms the percentage shown", async () => {
    for (const sent of [undefined, 25]) {
      const out = await cancelAcceptedParcel({ parcel: parcel(), customerId: "c1", acceptedChargePercent: sent });
      expect(out.status).toBe(409);
    }
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
  });

  it("refunds only the part left after the charge", async () => {
    const out = await cancelAcceptedParcel({ parcel: parcel(), customerId: "c1", acceptedChargePercent: 10 });
    expect(out.status).toBe(200);
    expect(refund).toHaveBeenCalledWith(expect.objectContaining({ amountPaise: 8999 }));
  });

  it("moves no money if the rider changed the status first", async () => {
    findOneAndUpdate.mockResolvedValue(null);
    const out = await cancelAcceptedParcel({ parcel: parcel(), customerId: "c1", acceptedChargePercent: 10 });
    expect(out.status).toBe(409);
    expect(refund).not.toHaveBeenCalled();
  });
});

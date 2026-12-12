import { jest } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const { creditWallet, debitWallet, getOrCreateWallet } = await import("../app/services/finance/walletService.js");

jest.setTimeout(120000);
let server;
beforeAll(async () => {
  server = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(server.getUri("wallet"));
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

it("parallel debits cannot spend the same money twice, and no credit is lost", async () => {
  const base = { ownerType: "CUSTOMER", ownerId: new mongoose.Types.ObjectId(), syncUserWalletBalance: false };
  await creditWallet({ ...base, amount: 100 });
  const debits = await Promise.allSettled(Array.from({ length: 5 }, () => debitWallet({ ...base, amount: 100 })));
  expect(debits.filter((d) => d.status === "fulfilled")).toHaveLength(1);
  await Promise.all(Array.from({ length: 5 }, () => creditWallet({ ...base, amount: 10 })));
  expect((await getOrCreateWallet(base.ownerType, base.ownerId)).availableBalance).toBe(50);
});

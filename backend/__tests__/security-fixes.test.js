import { jest } from "@jest/globals";
import { handleResponse } from "../app/utils/helper.js";
import { getClientIp } from "../app/middleware/rateLimiter.js";

const res = () => {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
};

describe("request hardening", () => {
  it("uses nginx's X-Real-IP, not the caller's X-Forwarded-For", () => {
    const req = { headers: { "x-real-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" }, ip: "10.0.0.1" };
    expect(getClientIp(req)).toBe("1.2.3.4");
    expect(getClientIp({ headers: { "x-forwarded-for": "9.9.9.9" }, ip: "10.0.0.1" })).toBe("10.0.0.1");
  });

  it("answers a malformed id with 400, not 500", () => {
    const r = res();
    handleResponse(r, 500, 'Cast to ObjectId failed for value "abc"');
    expect(r.status).toHaveBeenCalledWith(400);
  });
});

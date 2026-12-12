import crypto from "crypto";
import jwt from "jsonwebtoken";
import OtpSession from "./otp.model.js";
import Seller from "../../models/seller.js";
import Customer from "../../models/customer.js";
import Delivery from "../../models/delivery.js";
import logger from "../../services/logger.js";
import { sendMsg91Otp } from "../../services/msg91Service.js";
import {
  generateOTP,
  getOtpLength,
  normalizeMobile,
} from "../../utils/smsHelpers.js";
import { useRealSMS } from "../../utils/otp.js";

// Admins sign in with email + password only; never through this public endpoint.
const SUPPORTED_USER_TYPES = ["Seller", "Customer", "Delivery"];
const SUPPORTED_PURPOSES = ["LOGIN", "SIGNUP", "PASSWORD_RESET"];
const USER_TYPE_CONFIG = {
  Seller: { model: Seller, tokenRole: "seller" },
  Customer: { model: Customer, tokenRole: "customer" },
  Delivery: { model: Delivery, tokenRole: "delivery" },
};

function otpHashSecret() {
  return process.env.OTP_HASH_SECRET || process.env.JWT_SECRET || "unsafe-dev-secret";
}

function hashOtp(mobile, otp, userType, purpose) {
  return crypto
    .createHmac("sha256", otpHashSecret())
    .update(`${mobile}:${userType}:${purpose}:${otp}`)
    .digest("hex");
}

function safeCompare(left, right) {
  const leftBuffer = Buffer.from(String(left || ""), "hex");
  const rightBuffer = Buffer.from(String(right || ""), "hex");
  if (leftBuffer.length === 0 || leftBuffer.length !== rightBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

/** Mock mode is simply "real SMS is off". See utils/otp.js for the switch. */
async function isMockOtpEnabled() {
  return !(await useRealSMS());
}

function getExpiryMinutes() {
  const parsed = parseInt(process.env.OTP_EXPIRY_MINUTES || "5", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

function getMaxAttempts() {
  const parsed = parseInt(process.env.OTP_MAX_FAILED_ATTEMPTS || "5", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

function assertSupportedEnums({ userType, purpose }) {
  if (!SUPPORTED_USER_TYPES.includes(userType)) {
    const error = new Error("Unsupported userType");
    error.statusCode = 400;
    throw error;
  }
  if (!SUPPORTED_PURPOSES.includes(purpose)) {
    const error = new Error("Unsupported purpose");
    error.statusCode = 400;
    throw error;
  }
}

function assertValidMobile(mobile) {
  const normalized = normalizeMobile(mobile);
  if (!/^\d{10}$/.test(normalized)) {
    const error = new Error("A valid 10-digit Indian mobile number is required");
    error.statusCode = 400;
    throw error;
  }
  return normalized;
}

function getPhoneCandidates(mobile) {
  const normalized = assertValidMobile(mobile);
  return [...new Set([normalized, `91${normalized}`, `+91${normalized}`])];
}

async function findAccountByUserType(userType, mobile) {
  const config = USER_TYPE_CONFIG[userType];
  const phoneCandidates = getPhoneCandidates(mobile);
  return config.model.findOne({ phone: { $in: phoneCandidates } });
}

function assertPurposeEligibility({ purpose, account, userType }) {
  if (purpose === "LOGIN" || purpose === "PASSWORD_RESET") {
    if (!account) {
      const error = new Error(`${userType} account not found`);
      error.statusCode = 404;
      throw error;
    }
  }

  if (purpose === "SIGNUP" && account) {
    const error = new Error(`${userType} account already exists`);
    error.statusCode = 409;
    throw error;
  }
}

async function sendSmsViaMsg91({ mobile, otp }) {
  return sendMsg91Otp({ phone: mobile, otp });
}

function buildToken(account, userType) {
  const config = USER_TYPE_CONFIG[userType];
  return jwt.sign(
    { id: account._id, role: config.tokenRole, sv: account.sessionVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "7d" },
  );
}

function sanitizeAccount(account) {
  if (!account) {
    return null;
  }
  const obj = typeof account.toObject === "function" ? account.toObject() : { ...account };
  delete obj.password;
  delete obj.__v;
  delete obj.otp;
  delete obj.otpHash;
  delete obj.otpExpiry;
  delete obj.otpExpiresAt;
  return obj;
}

async function markAccountVerified(account, userType) {
  if (!account) {
    return null;
  }

  account.lastLogin = new Date();

  // For riders and sellers `isVerified` means "approved by admin"; proving the
  // phone must not grant it.
  if (userType === "Customer" && "isVerified" in account) {
    account.isVerified = true;
  }
  if (userType === "Seller" && "phoneVerified" in account) {
    account.phoneVerified = true;
  }

  await account.save();
  return account;
}

export async function sendSmsOtp({ mobile, userType, purpose, ipAddress = "unknown" }) {
  assertSupportedEnums({ userType, purpose });

  const normalizedMobile = assertValidMobile(mobile);
  const account = await findAccountByUserType(userType, normalizedMobile);
  assertPurposeEligibility({ purpose, account, userType });

  const otp = generateOTP(getOtpLength());
  const expiresAt = new Date(Date.now() + getExpiryMinutes() * 60 * 1000);

  await OtpSession.deleteMany({ mobile: normalizedMobile, userType, purpose });

  const otpHash = hashOtp(normalizedMobile, otp, userType, purpose);
  const mockEnabled = await isMockOtpEnabled();
  const smsResult = mockEnabled
    ? { provider: "mock", providerCode: "MOCK" }
    : await sendSmsViaMsg91({ mobile: normalizedMobile, otp });

  await OtpSession.create({
    mobile: normalizedMobile,
    userType,
    purpose,
    otpHash,
    expiresAt,
    maxAttempts: getMaxAttempts(),
  });

  logger.info("OTP session created", {
    module: "sms-otp",
    userType,
    purpose,
    mobile: normalizedMobile,
    ipAddress,
    provider: smsResult.provider,
  });

  const response = {
    sent: true,
    mobile: normalizedMobile,
    userType,
    purpose,
    expiresInSeconds: getExpiryMinutes() * 60,
    provider: smsResult.provider,
  };

  if (mockEnabled && process.env.NODE_ENV !== "production") {
    response.mockOtp = otp;
  }

  return response;
}

export async function verifySmsOtp({ mobile, otp, userType, purpose, ipAddress = "unknown" }) {
  assertSupportedEnums({ userType, purpose });

  const normalizedMobile = assertValidMobile(mobile);
  const code = String(otp || "").trim();
  const otpPattern = new RegExp(`^\\d{${getOtpLength()}}$`);
  if (!otpPattern.test(code)) {
    const error = new Error(`OTP must be exactly ${getOtpLength()} digits`);
    error.statusCode = 400;
    throw error;
  }

  const session = await OtpSession.findOne({
    mobile: normalizedMobile,
    userType,
    purpose,
  }).select("+otpHash +expiresAt");

  if (!session) {
    const error = new Error("Invalid or expired OTP");
    error.statusCode = 400;
    throw error;
  }

  const now = new Date();
  if (!session.expiresAt || session.expiresAt <= now) {
    await OtpSession.deleteOne({ _id: session._id });
    const error = new Error("OTP has expired");
    error.statusCode = 400;
    throw error;
  }

  if ((session.attempts || 0) >= (session.maxAttempts || getMaxAttempts())) {
    await OtpSession.deleteOne({ _id: session._id });
    const error = new Error("Maximum OTP verification attempts exceeded");
    error.statusCode = 429;
    throw error;
  }

  const incomingHash = hashOtp(normalizedMobile, code, userType, purpose);
  if (!safeCompare(session.otpHash, incomingHash)) {
    const nextAttempts = (session.attempts || 0) + 1;
    if (nextAttempts >= (session.maxAttempts || getMaxAttempts())) {
      await OtpSession.deleteOne({ _id: session._id });
      const error = new Error("Maximum OTP verification attempts exceeded");
      error.statusCode = 429;
      throw error;
    }

    session.attempts = nextAttempts;
    session.lastAttemptAt = now;
    await session.save();

    const error = new Error("Invalid OTP");
    error.statusCode = 400;
    error.attemptsRemaining = (session.maxAttempts || getMaxAttempts()) - nextAttempts;
    throw error;
  }

  session.isVerified = true;
  session.lastAttemptAt = now;
  await session.save();
  await OtpSession.deleteOne({ _id: session._id });

  const account = await findAccountByUserType(userType, normalizedMobile);
  let token = null;
  let sanitizedAccount = null;

  if (account && (purpose === "LOGIN" || purpose === "PASSWORD_RESET")) {
    if (account.isActive === false || account.applicationStatus === "draft") {
      const error = new Error("This account cannot sign in. Please contact support.");
      error.statusCode = 403;
      throw error;
    }
    const verifiedAccount = await markAccountVerified(account, userType);
    // Same single-session rule as the app login: older devices are signed out.
    if (userType === "Customer" || userType === "Delivery") {
      const { bumpOwnSession } = await import("../../services/sessionService.js");
      const { model, tokenRole } = USER_TYPE_CONFIG[userType];
      verifiedAccount.sessionVersion = await bumpOwnSession(model, verifiedAccount._id, tokenRole);
    }
    token = buildToken(verifiedAccount, userType);
    sanitizedAccount = sanitizeAccount(verifiedAccount);
  }

  logger.info("OTP verified", {
    module: "sms-otp",
    userType,
    purpose,
    mobile: normalizedMobile,
    ipAddress,
  });

  return {
    verified: true,
    mobile: normalizedMobile,
    userType,
    purpose,
    token,
    account: sanitizedAccount,
  };
}

export const __testables = {
  assertValidMobile,
  getPhoneCandidates,
  hashOtp,
  isMockOtpEnabled,
  sanitizeAccount,
};

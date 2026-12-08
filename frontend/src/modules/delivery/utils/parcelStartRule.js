// Mirrors backend/app/utils/parcelStartRule.js; the server is what enforces it.
const isExpress = (job) => String(job?.deliverySpeed || "normal").toLowerCase() === "express";

export function startBlockReason(activeJobs = [], target) {
  if (!activeJobs.length) return null;
  if (activeJobs.some(isExpress)) return "Deliver your express courier before starting another one.";
  if (isExpress(target)) return "An express courier can only be started when no other delivery is running.";
  return null;
}

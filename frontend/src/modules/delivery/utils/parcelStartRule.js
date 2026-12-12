// Mirrors backend/app/utils/parcelStartRule.js; the server is what enforces it.
const isExpress = (job) => String(job?.deliverySpeed || "normal").toLowerCase() === "express";

/** Not picked up yet, so it can go back to the waiting list. */
export const PAUSABLE_STATUSES = ["ACCEPTED", "RIDER_ASSIGNED", "PICKUP_REACHED"];

/** Why `target` cannot be started next to `activeJobs`, or null if it can. */
export function startBlockReason(activeJobs = [], target) {
  if (!activeJobs.length) return null;
  if (activeJobs.some(isExpress)) return "Deliver your express courier before starting another one.";
  // Starting an express pauses the others; a parcel already in hand cannot wait.
  if (isExpress(target) && activeJobs.some((job) => !PAUSABLE_STATUSES.includes(job.status))) {
    return "Deliver the parcel you are carrying before starting an express courier.";
  }
  return null;
}

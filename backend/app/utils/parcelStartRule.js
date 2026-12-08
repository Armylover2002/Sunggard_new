/**
 * Which started deliveries a rider may run together.
 * Normal couriers: as many as the rider likes. Express: always alone, so
 * nothing starts beside a running express and an express cannot start while
 * anything else is running.
 */
const isExpress = (job) => String(job?.deliverySpeed || "normal").toLowerCase() === "express";

/** Why `target` cannot be started next to `activeJobs`, or null if it can. */
export function startBlockReason(activeJobs = [], target) {
  if (!activeJobs.length) return null;
  if (activeJobs.some(isExpress)) return "Deliver your express courier before starting another one.";
  if (isExpress(target)) return "An express courier can only be started when no other delivery is running.";
  return null;
}

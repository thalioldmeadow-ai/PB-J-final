import type { NextFunction, Request, Response } from "express";

import { adminActor } from "./adminAuth";
import { clientIp } from "./clientIp";

/**
 * Fixed-window limit for administrator mutations.
 *
 * Keyed by the authenticated administrator, so one operator's burst cannot lock
 * out anyone else, and reads are never limited. The default is deliberately
 * generous (60 mutations a minute, far above real dashboard use); a test sets
 * ADMIN_MUTATION_LIMIT to exercise the refusal. Kept in memory on purpose: this
 * app runs as one process, and a shared store would be infrastructure without a
 * benefit here.
 */
const WINDOW_MS = 60_000;

const limitFromEnv = (): number => {
  const raw = Number(process.env.ADMIN_MUTATION_LIMIT);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  // Suites drive many deliberate mutations in a few seconds.
  return process.env.NODE_ENV === "test" ? 100_000 : 60;
};

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export const adminMutationLimit = (): number => limitFromEnv();

export const adminMutationLimiter = (req: Request, res: Response, next: NextFunction): void => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    next();
    return;
  }
  const actor = adminActor(req);
  const key = actor?.actorId || clientIp(req);
  const now = Date.now();
  const bucket = buckets.get(key);
  const limit = limitFromEnv();

  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
    next();
    return;
  }
  if (bucket.count >= limit) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader("Retry-After", String(retryAfter));
    res.status(429).json({
      error: `Too many administrator changes. Try again in ${retryAfter} seconds.`,
      code: "too_many_admin_changes",
    });
    return;
  }
  bucket.count += 1;
  next();
};

/** Test seam: clear the counters without restarting the process. */
export const resetAdminRateLimit = (): void => {
  buckets.clear();
};

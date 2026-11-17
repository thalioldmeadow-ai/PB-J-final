import type { NextFunction, Request, Response } from "express";
import { clientIp } from "./clientIp";

const MAX_TRACKED_KEYS = 5_000;

/**
 * Simple fixed-window limiter for a single instance. The key is the validated
 * client identity from clientIp.ts, which depends on the proxy trust configured
 * in proxyTrust.ts and never trusts a raw X-Forwarded-For prefix.
 */
export const createRateLimiter = (limit: number, windowMs: number) => {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const id = clientIp(req);
    const entry = hits.get(id);

    if (!entry || entry.resetAt <= now) {
      hits.set(id, { count: 1, resetAt: now + windowMs });
      if (hits.size > MAX_TRACKED_KEYS) hits.clear();
      return next();
    }

    entry.count += 1;
    if (entry.count > limit) {
      res.setHeader("Retry-After", Math.ceil((entry.resetAt - now) / 1000).toString());
      res.setHeader("Cache-Control", "no-store");
      return res.status(429).type("text/plain").send("Too many requests, slow down.");
    }
    return next();
  };
};

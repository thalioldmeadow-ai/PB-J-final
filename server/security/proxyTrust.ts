import type { Express } from "express";

/**
 * Expected Render path: client → Cloudflare → Render edge/load balancer → app.
 * Render appends to X-Forwarded-For, and the chain length is not a stable
 * contract, so this numeric setting is a fallback for requests without a
 * trusted client-IP header — not proof of the original client. The primary
 * identity on the Cloudflare path is CF-Connecting-IP (see clientIp.ts).
 *
 * 0 means "no proxy, never trust X-Forwarded-For". Other topologies set their
 * own verified hop count. A numeric Express trust setting is deliberate: `true`
 * would trust any number of forged entries. With N hops, Express ignores
 * everything to the left of the Nth address from the right, so a client-supplied
 * prefix cannot change req.ip.
 */
export const MAX_TRUST_PROXY_HOPS = 5;

export const resolveTrustProxyHops = (
  raw: string | undefined = process.env.TRUST_PROXY_HOPS,
): number => {
  const value = (raw ?? "").trim();
  if (!value) return 0;
  if (!/^\d+$/.test(value)) return 0;
  const hops = Number(value);
  return Number.isInteger(hops) && hops >= 0 && hops <= MAX_TRUST_PROXY_HOPS ? hops : 0;
};

/** Configure before any middleware that reads req.ip (rate limiters, auth). */
export const configureProxyTrust = (
  app: Pick<Express, "set">,
  hops: number = resolveTrustProxyHops(),
): number => {
  app.set("trust proxy", hops === 0 ? false : hops);
  return hops;
};

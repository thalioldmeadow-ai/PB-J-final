import { isIP } from "node:net";
import type { Request } from "express";

/**
 * Render traffic path: client → Cloudflare → Render edge/load balancer → app.
 *
 * Render does not strip a client-supplied X-Forwarded-For; it appends to it, and
 * the number of appended addresses is not a stable contract. A fixed hop count
 * can therefore land on a proxy address (grouping all users) or on a forged
 * value. Cloudflare overwrites CF-Connecting-IP with the address that connected
 * to it, so that single header is the narrow, spoof-resistant source of truth
 * when the service is reachable only through Render.
 *
 * The header is used only when TRUSTED_CLIENT_IP_HEADER is explicitly set to
 * "cf-connecting-ip". Otherwise req.ip is used, which honours the numeric
 * trust-proxy setting (0 by default: the socket address).
 */
export const trustedClientIpHeader = (
  raw: string | undefined = process.env.TRUSTED_CLIENT_IP_HEADER,
): "cf-connecting-ip" | "" => {
  return (raw || "").trim().toLowerCase() === "cf-connecting-ip" ? "cf-connecting-ip" : "";
};

export const clientIp = (req: Request): string => {
  const header = trustedClientIpHeader();
  if (header) {
    const value = (req.get(header) || "").trim();
    if (value && isIP(value)) return value;
  }
  return req.ip || req.socket.remoteAddress || "unknown";
};

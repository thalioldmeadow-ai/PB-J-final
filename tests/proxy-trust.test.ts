/**
 * Proxy-trust and rate-limit regression tests.
 *
 * Run with: npm run proxy:test
 */

import type { AddressInfo } from "node:net";
import express from "express";
import { configureProxyTrust, resolveTrustProxyHops } from "../server/security/proxyTrust";
import { createRateLimiter } from "../server/security/rateLimit";
import { clientIp, trustedClientIpHeader } from "../server/security/clientIp";

// Render sends Cloudflare's overwritten client-IP header.
process.env.TRUSTED_CLIENT_IP_HEADER = "cf-connecting-ip";

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass += 1;
    console.log(`  ok  ${name}`);
  } else {
    fail += 1;
    console.error(`FAIL  ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  }
};

const listen = async (app: express.Express): Promise<{ base: string; close: () => Promise<void> }> => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const ipApp = (hops: number) => {
  const app = express();
  configureProxyTrust(app, hops);
  app.get("/ip", (req, res) => res.json({ ip: req.ip, client: clientIp(req) }));
  return app;
};

const getIp = async (base: string, forwarded?: string): Promise<string> => {
  const headers: Record<string, string> = {};
  if (forwarded !== undefined) headers["X-Forwarded-For"] = forwarded;
  const response = await fetch(`${base}/ip`, { headers });
  return ((await response.json()) as { ip: string }).ip;
};

// ---------------------------------------------------------------- parsing
check("unset TRUST_PROXY_HOPS means no proxy", resolveTrustProxyHops(undefined) === 0);
check("empty TRUST_PROXY_HOPS means no proxy", resolveTrustProxyHops("  ") === 0);
check("1 hop is accepted", resolveTrustProxyHops("1") === 1);
check("0 hops is accepted", resolveTrustProxyHops("0") === 0);
check("garbage falls back to no proxy", resolveTrustProxyHops("true") === 0);
check("negative falls back to no proxy", resolveTrustProxyHops("-1") === 0);
check("more than 5 hops falls back to no proxy", resolveTrustProxyHops("6") === 0);

// ------------------------------------------------------- direct requests
{
  const server = await listen(ipApp(0));
  check("direct request uses the socket address", (await getIp(server.base)) === "127.0.0.1");
  check(
    "with zero trust, a forged X-Forwarded-For is ignored",
    (await getIp(server.base, "203.0.113.9")) === "127.0.0.1",
  );
  check(
    "with zero trust, two different forged headers are the same client",
    (await getIp(server.base, "203.0.113.9")) === (await getIp(server.base, "198.51.100.4")),
  );
  await server.close();
}

// ------------------------------------------------------- one proxy hop
{
  const server = await listen(ipApp(1));
  check(
    "one trusted hop uses the address appended by the proxy",
    (await getIp(server.base, "198.51.100.7")) === "198.51.100.7",
  );
  check(
    "a forged left-hand prefix cannot change the client address",
    (await getIp(server.base, "203.0.113.9, 198.51.100.7")) === "198.51.100.7",
  );
  check(
    "two different forged prefixes for the same real client stay identical",
    (await getIp(server.base, "203.0.113.9, 198.51.100.7")) ===
      (await getIp(server.base, "192.0.2.44, 198.51.100.7")),
  );
  check("without the header, the socket address is used", (await getIp(server.base)) === "127.0.0.1");
  await server.close();
}

// ------------------------------------------------ limiter behind one proxy
{
  const app = express();
  configureProxyTrust(app, 1);
  app.use(createRateLimiter(2, 60_000));
  app.get("/limited", (_req, res) => res.json({ ok: true }));
  const server = await listen(app);
  const call = (forwarded: string) =>
    fetch(`${server.base}/limited`, { headers: { "X-Forwarded-For": forwarded } });

  const firstA = await call("198.51.100.7");
  const secondA = await call("198.51.100.7");
  const thirdA = await call("198.51.100.7");
  check("a client gets its own rate-limit budget", firstA.status === 200 && secondA.status === 200);
  check("the same client is limited after the window allowance", thirdA.status === 429);

  const firstB = await call("203.0.113.20");
  check("a different real client is not grouped with the first", firstB.status === 200);

  const fourthA = await call("192.0.2.99, 198.51.100.7");
  check("changing a forged prefix does not reset the client's limit", fourthA.status === 429);

  await server.close();
}

// ------------------------------------------- Cloudflare client-IP header
check(
  "the trusted header defaults to none unless explicitly enabled",
  trustedClientIpHeader("") === "" && trustedClientIpHeader("x-real-ip") === "",
);
check("the Cloudflare header is accepted explicitly", trustedClientIpHeader("CF-Connecting-IP") === "cf-connecting-ip");

{
  const app = express();
  configureProxyTrust(app, 1);
  app.get("/client", (req, res) => res.json({ ip: req.ip, client: clientIp(req) }));
  const server = await listen(app);
  const call = async (headers: Record<string, string>) => {
    const response = await fetch(`${server.base}/client`, { headers });
    return (await response.json()) as { ip: string; client: string };
  };

  const throughEdge = await call({
    "X-Forwarded-For": "1.2.3.4, 10.0.0.5",
    "CF-Connecting-IP": "198.51.100.7",
  });
  check("Cloudflare's client IP wins over X-Forwarded-For", throughEdge.client === "198.51.100.7", throughEdge);

  const forgedPrefix = await call({
    "X-Forwarded-For": "203.0.113.99, 10.0.0.5",
    "CF-Connecting-IP": "198.51.100.7",
  });
  check("a forged X-Forwarded-For prefix cannot change the client", forgedPrefix.client === "198.51.100.7", forgedPrefix);

  const invalid = await call({ "X-Forwarded-For": "198.51.100.9", "CF-Connecting-IP": "not-an-ip" });
  check("an invalid client-IP header is ignored", invalid.client === "198.51.100.9", invalid);

  await server.close();
}

{
  const app = express();
  configureProxyTrust(app, 1);
  app.use(createRateLimiter(2, 60_000));
  app.get("/limited", (_req, res) => res.json({ ok: true }));
  const server = await listen(app);
  const call = (client: string, xff: string) =>
    fetch(`${server.base}/limited`, {
      headers: { "CF-Connecting-IP": client, "X-Forwarded-For": xff },
    });

  check("client A gets its own budget through the edge", (await call("198.51.100.7", "1.2.3.4, 10.0.0.5")).status === 200);
  check("client A's second request is allowed", (await call("198.51.100.7", "5.6.7.8, 10.0.0.5")).status === 200);
  check("client A is limited after the allowance", (await call("198.51.100.7", "9.9.9.9, 10.0.0.5")).status === 429);
  check("client B is not grouped with A", (await call("203.0.113.20", "1.2.3.4, 10.0.0.5")).status === 200);

  await server.close();
}

{
  const server = await listen(ipApp(1));
  check(
    "invalid client-IP headers fall back to the proxy-derived address",
    (await getIp(server.base, "198.51.100.7")) === "198.51.100.7",
  );
  await server.close();
}

// -------------------------------- unexpected extra proxy configuration
{
  const server = await listen(ipApp(2));
  check(
    "two trusted hops read the second address from the right",
    (await getIp(server.base, "203.0.113.9, 198.51.100.7")) === "203.0.113.9",
  );
  await server.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

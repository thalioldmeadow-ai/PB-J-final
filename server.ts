import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import aiRouter from "./server/ai/routes";
import { DATA_DIR, prepareDataDir } from "./server/dataDir";
import { isProductionRuntime, loadLocalEnv } from "./server/env";
import { livenessReport, readinessReport, type HealthChecks } from "./server/health";
import { productionConfigErrors } from "./server/productionConfig";
import { configureProxyTrust } from "./server/security/proxyTrust";
import { createRateLimiter } from "./server/security/rateLimit";
import adminRouter from "./server/ai/admin";
import billingRouter from "./server/billing/routes";
import authRouter from "./server/auth";
import syncRouter from "./server/sync";

// Production is explicit NODE_ENV=production or the bundled dist/server.cjs.
// The shared helper keeps this decision identical to the data-dir resolver.
const isProduction = isProductionRuntime();

// A development server reads .env; a production process uses only the host's
// environment unless ALLOW_LOCAL_ENV_FILE=true explicitly opts into a local
// smoke test. That stops a stray development file from supplying production
// credentials. Supabase server values never reach the browser either way.
loadLocalEnv();

// Directory of this entry file: `dist` when bundled, the project root under
// tsx. Used only to locate the built frontend in production.
const serverDir =
  typeof __dirname !== "undefined" ? __dirname : path.dirname(fileURLToPath(import.meta.url));

// Fail closed on every production-only requirement, in one place: Supabase
// authentication (never the legacy JSON account store), an absolute persistent
// DATA_DIR, mandatory admin MFA, and a valid public origin. Development skips
// all of these so local work needs no production settings. No secret value is
// ever printed.
const configErrors = productionConfigErrors({ isProduction });
if (configErrors.length > 0) {
  console.error(`Refusing to start:\n- ${configErrors.join("\n- ")}`);
  process.exit(1);
}

const dataDirCheck = prepareDataDir();
if (!dataDirCheck.ok) {
  console.error(
    `Refusing to start: DATA_DIR at ${dataDirCheck.dir} is not a writable directory (${dataDirCheck.error}). ` +
      "Mount the persistent disk or fix its permissions; no temporary fallback is used.",
  );
  process.exit(1);
}
if (dataDirCheck.created) console.log(`Created data directory at ${DATA_DIR}`);

/**
 * The app serves a same-origin API and built files. The headers below lock the
 * browser surface down so the page cannot be framed, cannot load code from
 * anywhere but its own origin, and cannot leak the referring URL. Vite's dev
 * server needs inline styles and a websocket for hot reload, so the development
 * policy is looser by exactly those allowances.
 */
// The administrator dashboard signs in against Supabase Auth from the browser,
// so that one project origin must be reachable by fetch. It is derived from the
// server-side URL rather than a wildcard, and omitted when Supabase is unset.
const supabaseConnectSource = (() => {
  try {
    const raw = (process.env.SUPABASE_URL || "").trim();
    return raw ? ` ${new URL(raw).origin}` : "";
  } catch {
    return "";
  }
})();

const contentSecurityPolicy = isProduction
  ? [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      // RevenueCat Web Billing delegates card entry to Stripe. Keep the
      // allow-list narrow to those two services; no other third-party code runs.
      "script-src 'self' https://js.stripe.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https://*.stripe.com https://sdk.revenuecat-static.com",
      "media-src 'self' blob:",
      "font-src 'self' https://sdk.revenuecat-static.com",
      `connect-src 'self' https://api.revenuecat.com https://e.revenue.cat https://*.stripe.com${supabaseConnectSource}`,
      "frame-src 'self' https://*.stripe.com",
      "worker-src 'self' blob:",
    ].join("; ")
  : [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      // Vite needs inline/eval in development; Stripe still needs its SDK and frames.
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://js.stripe.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https://*.stripe.com https://sdk.revenuecat-static.com",
      "media-src 'self' blob:",
      "font-src 'self' data: https://sdk.revenuecat-static.com",
      `connect-src 'self' ws: wss: https://api.revenuecat.com https://e.revenue.cat https://*.stripe.com${supabaseConnectSource}`,
      "frame-src 'self' https://*.stripe.com",
      "worker-src 'self' blob:",
    ].join("; ");

const securityHeaders: Record<string, string> = {
  "Content-Security-Policy": contentSecurityPolicy,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  // The app records with the microphone for dictation, nothing else.
  // RevenueCat Web Billing can use the browser Payment Request / wallet flow.
  "Permissions-Policy": "camera=(), geolocation=(), payment=(self), usb=(), microphone=(self)",
  "X-DNS-Prefetch-Control": "off",
};

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  // Must run before the rate limiter or any route that reads req.ip. On Render
  // the path is client → Cloudflare → Render edge/load balancer → app; the hop
  // count is a fallback, not proof, and CF-Connecting-IP is preferred when
  // present. With 0, X-Forwarded-For is ignored entirely.
  const proxyHops = configureProxyTrust(app);
  if (isProduction && proxyHops === 0) {
    console.warn(
      "TRUST_PROXY_HOPS is 0: behind a proxy every client shares the proxy address for rate limiting. Set TRUST_PROXY_HOPS=1 on Render.",
    );
  }

  app.disable("x-powered-by");
  app.use((req, res, next) => {
    Object.entries(securityHeaders).forEach(([name, value]) => res.setHeader(name, value));
    // Only over HTTPS: a browser that receives this over plain HTTP would pin
    // the host and make a later HTTP-only development run unreachable.
    const forwardedProto = req.get("x-forwarded-proto")?.split(",")[0]?.trim();
    if (isProduction && (req.secure || forwardedProto === "https")) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    // In dev, Vite rewrites module URLs whenever it re-optimises dependencies.
    // A revalidated 304 would hand the browser an old module graph, so nothing
    // from the dev server is cached at all.
    if (!isProduction) res.setHeader("Cache-Control", "no-store");
    next();
  });

  // Same-origin only: a page on another site cannot drive this server, and no
  // CORS headers are ever sent, so browsers refuse cross-origin reads by default.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const allowed = new Set([
        `http://${req.headers.host}`,
        `https://${req.headers.host}`,
      ]);
      if (!allowed.has(origin)) {
        return res.status(403).type("text/plain").send("Cross-origin requests are not allowed.");
      }
    }
    next();
  });

  app.use(createRateLimiter(600, 60_000));

  // Liveness/readiness for the host and uptime monitor. It reports booleans
  // only: never a key, token, URL or user value. A degraded body still returns
  // 200 so a transient Supabase outage does not trigger a restart loop; point
  // the monitor at `status` instead.
  let reachability = { checkedAt: 0, reachable: false };
  const supabaseReachable = async (): Promise<boolean> => {
    if (Date.now() - reachability.checkedAt < 10_000) return reachability.reachable;
    const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const key = (process.env.SUPABASE_ANON_KEY || "").trim();
    if (!url || !key) return false;
    try {
      const response = await fetch(`${url}/auth/v1/settings`, {
        headers: { apikey: key },
        signal: AbortSignal.timeout(2_500),
      });
      reachability = { checkedAt: Date.now(), reachable: response.ok };
    } catch {
      reachability = { checkedAt: Date.now(), reachable: false };
    }
    return reachability.reachable;
  };

  const collectChecks = async (): Promise<HealthChecks> => ({
    authConfigured:
      (process.env.SUPABASE_AUTH_ENABLED || "").toLowerCase() === "true" &&
      Boolean((process.env.SUPABASE_URL || "").trim()) &&
      Boolean((process.env.SUPABASE_ANON_KEY || "").trim()) &&
      Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim()),
    supabaseReachable: await supabaseReachable(),
    storageWritable: prepareDataDir(DATA_DIR, { probe: false }).ok,
    dataDirConfigured: Boolean((process.env.DATA_DIR || "").trim()),
  });

  // Liveness: always 200 while the process is up. Render's health check uses
  // this so a transient Supabase outage cannot cause an uncontrolled restart
  // loop. Alert externally when `status` is not "ok".
  app.get("/api/health", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const checks = await collectChecks();
    res.json(livenessReport(checks, Math.round(process.uptime())));
  });

  // Readiness: 503 while a dependency is unavailable. For uptime monitors and
  // load balancers, not for the platform restart policy. No paths or URLs.
  app.get("/api/ready", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const report = readinessReport(await collectChecks());
    res.status(report.status === "ready" ? 200 : 503).json(report);
  });

  // Account registration and login. These routes set an HttpOnly session
  // cookie; every AI and billing route derives its user id from that session.
  app.use("/api/auth", express.json({ limit: "32kb" }), authRouter);

  // Encrypted personal-data sync. Records arrive as AES-GCM envelopes only;
  // ownership comes from the signed-in session and RLS, never from the body.
  app.use("/api/sync", express.json({ limit: "2mb" }), syncRouter);

  // Operator routes are mounted first so the AI router's catch-all cannot
  // swallow them. They have their own token check and never expose a key.
  app.use("/api/ai/admin", express.json({ limit: "32kb" }), adminRouter);

  // RevenueCat calls the webhook; its own shared secret is checked inside the
  // router. The same router carries wallet-authenticated sync/link routes.
  app.use("/api/billing", express.json({ limit: "128kb" }), billingRouter);

  // The assistant and billing are the only writable surfaces. Its body is capped, every field
  // is validated in the router, and the origin check above still applies. The
  // larger cap leaves room for a few compressed photo previews.
  app.use("/api/ai", express.json({ limit: "3mb" }), aiRouter);

  // Body-parser failures happen before the router's own handler, so they are
  // caught here: a malformed request gets JSON, never Express's HTML stack trace.
  app.use((error: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    const status = error?.status === 413 ? 413 : 400;
    return res.status(status).json({
      error: status === 413 ? "That message is too long." : "The request could not be read.",
      code: status === 413 ? "payload_too_large" : "bad_json",
    });
  });

  // Everything else stays read-only.
  app.use((req, res, next) => {
    const isAiWrite = req.method === "POST" && req.path.startsWith("/api/ai/");
    const isBillingWrite = req.method === "POST" && req.path.startsWith("/api/billing/");
    const isAuthWrite =
      (req.method === "POST" || req.method === "PATCH") && req.path.startsWith("/api/auth/");
    if (req.method !== "GET" && req.method !== "HEAD" && !isAiWrite && !isBillingWrite && !isAuthWrite) {
      res.setHeader("Allow", "GET, HEAD");
      return res.status(405).type("text/plain").send("Method not allowed.");
    }
    next();
  });

  // Never hand out source maps, dotfiles or server bundles. Vite keeps its dev
  // cache in node_modules/.vite, so that directory is the one dot segment that
  // has to stay reachable while developing.
  app.use((req, res, next) => {
    const segments = req.path.split("/").filter(Boolean);
    const hasDotFile = segments.some((part) => part.startsWith(".") && part !== ".vite");
    const looksPrivate = /\.(map|env|pem|key|crt)$/i.test(req.path) || hasDotFile;
    if (looksPrivate || req.path === "/server.cjs") {
      return res.status(404).type("text/plain").send("Not found.");
    }
    next();
  });

  // Vite middleware for development vs static asset serving for production
  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = serverDir.endsWith("dist") ? serverDir : path.join(serverDir, "dist");

    app.use(express.static(distPath, {
      index: false,
      dotfiles: "deny",
      etag: true,
      maxAge: "1h",
      setHeaders: (res) => res.setHeader("X-Content-Type-Options", "nosniff"),
    }));
    app.get("*", (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();

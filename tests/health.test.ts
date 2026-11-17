/**
 * Liveness/readiness report tests. These are pure: no Supabase call, no server.
 *
 * Run with: npm run health:test
 */

import { livenessReport, readinessReport, type HealthChecks } from "../server/health";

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

const healthy: HealthChecks = {
  authConfigured: true,
  supabaseReachable: true,
  storageWritable: true,
  dataDirConfigured: true,
};

const live = livenessReport(healthy, 12);
check("healthy liveness is ok", live.status === "ok");
check("liveness carries uptime, not paths", live.uptimeSeconds === 12);
check(
  "liveness reports booleans only",
  Object.values(live.checks).every((value) => typeof value === "boolean"),
);

const degraded = livenessReport({ ...healthy, supabaseReachable: false }, 3);
check("degraded liveness stays a report, not a 503", degraded.status === "degraded");
check("degraded liveness names the failed dependency", degraded.checks.supabaseReachable === false);

const ready = readinessReport(healthy);
check("healthy readiness is ready", ready.status === "ready");
check("readiness omits the data-dir configuration flag", !("dataDirConfigured" in ready.checks));

const notReady = readinessReport({ ...healthy, storageWritable: false });
check("unwritable storage is not ready", notReady.status === "not_ready");
check("readiness names the failed dependency", notReady.checks.storageWritable === false);

const serialised = JSON.stringify([live, degraded, ready, notReady]);
for (const secretish of ["/var/data", "supabase.co", "service-role", "anon-key"]) {
  check(`reports never include ${secretish}`, !serialised.includes(secretish));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

/**
 * Sync service key-installation guard.
 *
 * `PersonalSyncService` is browser orchestration code, so these checks drive the
 * private install path with synthetic key handles instead of a browser. The
 * property is a security invariant: a secret that only unlocks an older key
 * version must never be installed, because the service would then report
 * "locked" while still holding a usable DEK and would encrypt new edits under
 * an obsolete version.
 *
 * Run with: npm run sync:service:test
 */

import { PersonalSyncService } from "../src/sync/service";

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

const wrap = (keyVersion: number) => ({
  method: "recovery" as const,
  keyVersion,
  wrapped: { v: 1 as const, alg: "A256GCM" as const, iv: "AAAAAAAAAAAAAAAA", ct: "AAAAAAAAAAAAAAAAAAAAAA" },
});

/** The service only stores these handles here; no Web Crypto call is made. */
const syntheticKey = (label: string) => ({ label }) as unknown as CryptoKey;

const stale = new PersonalSyncService() as any;
stale.wraps = [wrap(1), wrap(2)];
const staleRejection = (() => {
  try {
    stale.installKeys(new Map([[1, syntheticKey("v1")]]));
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : "non-error thrown";
  }
})();

check("a pre-rotation secret is refused after rotation", /only unlocks key version 1/.test(staleRejection), staleRejection);
check("a refused unlock installs no data key", stale.dataKey === null);
check("a refused unlock retains no key versions", stale.dataKeys.size === 0);
check("a refused unlock leaves the service locked", stale.getStatus() === "locked");
check("a refused unlock does not report itself unlocked", stale.isUnlocked() === false);

// A newer secret must still install everything it unlocked.
const key1 = syntheticKey("v1");
const key2 = syntheticKey("v2");
const current = new PersonalSyncService() as any;
current.wraps = [wrap(1), wrap(2)];
current.installKeys(
  new Map([
    [1, key1],
    [2, key2],
  ]),
);
check("the newest version unlocks and reports ready", current.getStatus() === "ready");
check("the newest data key is the active one", current.dataKey === key2 && current.keyVersion === 2);
check("every unlocked version is retained for old records", current.dataKeys.size === 2);

// A failed attempt on an already-unlocked device must not demote it or swap keys.
let demoted = false;
try {
  current.installKeys(new Map([[1, syntheticKey("stale")]]));
} catch {
  demoted = true;
}
check("a stale attempt after a successful unlock is still refused", demoted);
check("the refused attempt keeps the newest key installed", current.dataKey === key2 && current.keyVersion === 2);
check("the refused attempt keeps the service ready", current.getStatus() === "ready");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

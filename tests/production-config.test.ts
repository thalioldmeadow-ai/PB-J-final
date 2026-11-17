/**
 * Fail-closed production configuration tests.
 *
 * Run with: npm run config:test
 */

import { productionConfigErrors } from "../server/productionConfig";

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

const valid = (): NodeJS.ProcessEnv => ({
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_ANON_KEY: "anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
  SUPABASE_AUTH_ENABLED: "true",
  DATA_DIR: "/var/data",
  ADMIN_MFA_REQUIRED: "true",
  APP_ORIGIN: "https://app.example.com",
  TRUST_PROXY_HOPS: "1",
});

const errorsFor = (overrides: Record<string, string | undefined> = {}): string[] => {
  const env: NodeJS.ProcessEnv = { ...valid(), ...overrides };
  for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete env[key];
  return productionConfigErrors({ isProduction: true, env });
};

check("production accepts a complete configuration", errorsFor().length === 0, errorsFor());
check(
  "development needs no production settings",
  productionConfigErrors({ isProduction: false, env: {} }).length === 0,
);

// MFA guard
check(
  "missing ADMIN_MFA_REQUIRED refuses production",
  errorsFor({ ADMIN_MFA_REQUIRED: undefined }).some((e) => e.includes("ADMIN_MFA_REQUIRED")),
);
check(
  "ADMIN_MFA_REQUIRED=false refuses production",
  errorsFor({ ADMIN_MFA_REQUIRED: "false" }).some((e) => e.includes("ADMIN_MFA_REQUIRED")),
);
check(
  "ADMIN_MFA_REQUIRED=TRUE is accepted case-insensitively",
  errorsFor({ ADMIN_MFA_REQUIRED: "TRUE" }).length === 0,
);
check(
  "ADMIN_MFA_REQUIRED=true is accepted",
  errorsFor({ ADMIN_MFA_REQUIRED: "true" }).length === 0,
);

// Supabase fail-closed
check(
  "missing service-role key refuses production",
  errorsFor({ SUPABASE_SERVICE_ROLE_KEY: undefined }).some((e) => e.includes("SUPABASE_SERVICE_ROLE_KEY")),
);
check(
  "disabled Supabase auth refuses production",
  errorsFor({ SUPABASE_AUTH_ENABLED: "false" }).some((e) => e.includes("SUPABASE_AUTH_ENABLED")),
);

// DATA_DIR
check(
  "missing DATA_DIR refuses production",
  errorsFor({ DATA_DIR: undefined }).some((e) => e.includes("DATA_DIR")),
);
check(
  "relative DATA_DIR refuses production",
  errorsFor({ DATA_DIR: "data" }).some((e) => e.includes("absolute")),
);

// APP_ORIGIN
check(
  "missing APP_ORIGIN refuses production",
  errorsFor({ APP_ORIGIN: undefined }).some((e) => e.includes("APP_ORIGIN")),
);
check(
  "APP_ORIGIN with a path is rejected",
  errorsFor({ APP_ORIGIN: "https://app.example.com/login" }).some((e) => e.includes("APP_ORIGIN")),
);
check(
  "APP_ORIGIN with a query is rejected",
  errorsFor({ APP_ORIGIN: "https://app.example.com?x=1" }).some((e) => e.includes("APP_ORIGIN")),
);
check(
  "plain HTTP on a public host is rejected",
  errorsFor({ APP_ORIGIN: "http://app.example.com" }).some((e) => e.includes("APP_ORIGIN")),
);
check(
  "plain HTTP loopback is allowed for a local smoke test",
  errorsFor({ APP_ORIGIN: "http://127.0.0.1:3100" }).length === 0,
);
check(
  "HTTPS origin without a trailing slash is accepted",
  errorsFor({ APP_ORIGIN: "https://app.example.com" }).length === 0,
);
check(
  "a trailing slash is accepted by the URL parser",
  errorsFor({ APP_ORIGIN: "https://app.example.com/" }).length === 0,
);

// Proxy hops
check(
  "a non-numeric TRUST_PROXY_HOPS is rejected",
  errorsFor({ TRUST_PROXY_HOPS: "true" }).some((e) => e.includes("TRUST_PROXY_HOPS")),
);
check(
  "more than five hops is rejected",
  errorsFor({ TRUST_PROXY_HOPS: "6" }).some((e) => e.includes("TRUST_PROXY_HOPS")),
);
check("zero hops is allowed when no client-IP header is trusted", errorsFor({ TRUST_PROXY_HOPS: "0" }).length === 0);
check(
  "only the Cloudflare client-IP header is accepted",
  errorsFor({ TRUSTED_CLIENT_IP_HEADER: "cf-connecting-ip" }).length === 0 &&
    errorsFor({ TRUSTED_CLIENT_IP_HEADER: "x-real-ip" }).some((e) => e.includes("TRUSTED_CLIENT_IP_HEADER")),
);
check(
  "the Cloudflare header with zero hops refuses production",
  errorsFor({ TRUST_PROXY_HOPS: "0", TRUSTED_CLIENT_IP_HEADER: "cf-connecting-ip" }).some((e) =>
    e.includes("TRUST_PROXY_HOPS"),
  ),
);
check(
  "the Cloudflare header without a hop count refuses production",
  errorsFor({ TRUST_PROXY_HOPS: undefined, TRUSTED_CLIENT_IP_HEADER: "cf-connecting-ip" }).some((e) =>
    e.includes("TRUST_PROXY_HOPS"),
  ),
);
check(
  "the Cloudflare header with a positive hop count is accepted",
  errorsFor({ TRUST_PROXY_HOPS: "2", TRUSTED_CLIENT_IP_HEADER: "cf-connecting-ip" }).length === 0,
);

// No secret values in errors
const secret = "service-role-secret-value";
const withSecret = errorsFor({ SUPABASE_SERVICE_ROLE_KEY: secret, ADMIN_MFA_REQUIRED: "false" });
check(
  "configuration errors never include a secret value",
  !withSecret.join(" ").includes(secret),
  withSecret,
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

import path from "path";

export interface ProductionConfigOptions {
  isProduction: boolean;
  env?: NodeJS.ProcessEnv;
}

const present = (env: NodeJS.ProcessEnv, name: string): boolean =>
  Boolean((env[name] || "").trim());

const originIsValid = (raw: string): boolean => {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.pathname !== "/" && url.pathname !== "") return false;
    if (url.protocol === "https:") return true;
    // A local production smoke test may use loopback over HTTP. Anything else
    // must be HTTPS so cookies, links and HSTS behave correctly.
    return (
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    );
  } catch {
    return false;
  }
};

/**
 * Fail-closed production configuration. Returns human-readable errors without
 * ever including a secret value. Development returns no errors, so local work
 * does not need production-only settings.
 */
export const productionConfigErrors = ({
  isProduction,
  env = process.env,
}: ProductionConfigOptions): string[] => {
  if (!isProduction) return [];

  const errors: string[] = [];

  const missingSupabase = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"].filter(
    (name) => !present(env, name),
  );
  if (missingSupabase.length > 0) {
    errors.push(`production requires Supabase values: ${missingSupabase.join(", ")}`);
  }
  if ((env.SUPABASE_AUTH_ENABLED || "").toLowerCase() !== "true") {
    errors.push("production requires SUPABASE_AUTH_ENABLED=true (legacy JSON accounts must not activate)");
  }

  const dataDir = (env.DATA_DIR || "").trim();
  if (!dataDir) {
    errors.push("production requires DATA_DIR (the mounted persistent disk, for example /var/data)");
  } else if (!path.isAbsolute(dataDir)) {
    errors.push("DATA_DIR must be an absolute path");
  }

  if ((env.ADMIN_MFA_REQUIRED || "").toLowerCase() !== "true") {
    errors.push("production requires ADMIN_MFA_REQUIRED=true (administrator MFA may not be optional)");
  }

  const appOrigin = (env.APP_ORIGIN || "").trim();
  if (!appOrigin) {
    errors.push("production requires APP_ORIGIN (for example https://app.example.com)");
  } else if (!originIsValid(appOrigin)) {
    errors.push(
      "APP_ORIGIN must be an https origin with no path, query, credentials or fragment (http is allowed only for loopback smoke tests)",
    );
  }

  const rawHops = (env.TRUST_PROXY_HOPS || "").trim();
  if (rawHops && !/^\d+$/.test(rawHops)) {
    errors.push("TRUST_PROXY_HOPS must be an integer between 0 and 5");
  } else if (rawHops && Number(rawHops) > 5) {
    errors.push("TRUST_PROXY_HOPS must be an integer between 0 and 5");
  }

  const clientHeader = (env.TRUSTED_CLIENT_IP_HEADER || "").trim().toLowerCase();
  if (clientHeader && clientHeader !== "cf-connecting-ip") {
    errors.push("TRUSTED_CLIENT_IP_HEADER may only be cf-connecting-ip (or unset)");
  }
  // A trusted header is only meaningful behind at least one trusted proxy hop.
  // With zero hops, any direct client could set the header and pick its own IP.
  if (clientHeader === "cf-connecting-ip" && Number(rawHops || "0") < 1) {
    errors.push("TRUSTED_CLIENT_IP_HEADER requires TRUST_PROXY_HOPS of at least 1");
  }

  return errors;
};

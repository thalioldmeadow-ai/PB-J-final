export interface HealthChecks {
  authConfigured: boolean;
  supabaseReachable: boolean;
  storageWritable: boolean;
  dataDirConfigured: boolean;
}

/**
 * Liveness: the process is up. Always HTTP 200, even when degraded, so a
 * transient Supabase outage cannot trigger a restart loop. Alert on `status`.
 */
export const livenessReport = (checks: HealthChecks, uptimeSeconds: number) => ({
  status: checks.authConfigured && checks.supabaseReachable && checks.storageWritable
    ? ("ok" as const)
    : ("degraded" as const),
  service: "plan-believe-journal",
  uptimeSeconds,
  checks,
});

/**
 * Readiness: can this instance serve authenticated traffic right now? Returns
 * HTTP 503 when a dependency is unavailable. No paths, URLs or secrets.
 */
export const readinessReport = (checks: HealthChecks) => {
  const ready = checks.authConfigured && checks.supabaseReachable && checks.storageWritable;
  return {
    status: ready ? ("ready" as const) : ("not_ready" as const),
    service: "plan-believe-journal",
    checks: {
      authConfigured: checks.authConfigured,
      supabaseReachable: checks.supabaseReachable,
      storageWritable: checks.storageWritable,
    },
  };
};

/**
 * Supabase-backed AI credit ledger adapter.
 *
 * A Supabase-authenticated account owns `public.wallets`, `public.credit_requests`
 * and `public.credit_transactions`. Those rows are the source of truth: credits
 * are reserved, settled and refunded through the transactional RPCs, and the
 * balance shown to the app is read back from Postgres.
 *
 * The legacy JSON ledger in `credits.ts` stays for accounts created before the
 * migration; nothing here reads or writes it.
 */

import { getSupabaseAdminClient } from "../supabaseClient";
import {
  CREDIT_ACTION_KEYS,
  CREDIT_PLAN_IDS,
  CreditError,
  type CreditActionKey,
  type CreditHistoryRow,
  type CreditPlanId,
  type CreditSummary,
  type SubscriptionEntitlements,
  type SubscriptionStatus,
} from "./credits";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REQUEST_RE = /^[A-Za-z0-9_-]{8,80}$/;

const STATUSES: SubscriptionStatus[] = ["active", "past_due", "canceled", "expired", "refunded"];

/** True when this id belongs to a Supabase Auth account. */
export const isSupabaseCreditUser = (userId: string): boolean => UUID_RE.test(userId);

const num = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const isFuture = (value: unknown): boolean => {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) && parsed > Date.now();
};

const iso = (value: unknown, fallback = new Date().toISOString()): string => {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
};

const normalStatus = (value: unknown): SubscriptionStatus =>
  STATUSES.includes(value as SubscriptionStatus) ? (value as SubscriptionStatus) : "active";

const unavailable = () =>
  new CreditError("Your credit balance could not be loaded. Try again shortly.", 503, "credits_unavailable");

interface PlanSettings {
  label: string;
  creditsPerPeriod: number;
  periodDays: number;
  requestsPerDay: number;
  tokensPerDay: number;
  memoryLimit: number;
  historyLimit: number;
  historyCharLimit: number;
  maxAttachments: number;
  advancedFeatures: boolean;
}

const planSettings = (row: Record<string, unknown> | undefined): PlanSettings | null => {
  if (!row) return null;
  return {
    label: String(row.label || "Free"),
    creditsPerPeriod: num(row.credits_per_period),
    periodDays: Math.max(1, num(row.period_days)),
    requestsPerDay: num(row.requests_per_day),
    tokensPerDay: num(row.tokens_per_day),
    memoryLimit: num(row.memory_limit),
    historyLimit: num(row.history_limit),
    historyCharLimit: num(row.history_char_limit),
    maxAttachments: num(row.max_attachments),
    advancedFeatures: row.advanced_features === true,
  };
};

const periodLabel = (days: number): string => (days === 1 ? "day" : `${days} days`);

const benefitsForPlan = (id: CreditPlanId, plan: PlanSettings): string[] => {
  const benefits = [
    `${plan.creditsPerPeriod.toLocaleString()} credits per ${periodLabel(plan.periodDays)}`,
    id === "plus" ? "Higher AI usage limits" : "Standard AI access",
    id === "plus" ? "Extended AI memory" : "Basic AI memory",
    "Access to all ordinary app features",
  ];
  if (plan.advancedFeatures) benefits.push("Advanced AI features, including file attachments");
  return benefits;
};

interface WalletRow {
  plan?: unknown;
  balance?: unknown;
  allocated?: unknown;
  period_credits_used?: unknown;
  period_start?: unknown;
  period_end?: unknown;
  subscription_status?: unknown;
  subscription_started_at?: unknown;
  renewal_at?: unknown;
  expires_at?: unknown;
  cancel_at_period_end?: unknown;
  grace_period_ends_at?: unknown;
  management_url?: unknown;
  payment_provider_ref?: unknown;
}

const planIsActive = (planId: CreditPlanId, status: SubscriptionStatus, wallet: WalletRow): boolean => {
  if (planId === "free") return true;
  const periodOpen = isFuture(wallet.expires_at);
  const graceOpen = isFuture(wallet.grace_period_ends_at);
  if (status === "active") return periodOpen;
  if (status === "past_due") return periodOpen || graceOpen;
  if (status === "canceled") return wallet.cancel_at_period_end === true && (periodOpen || graceOpen);
  return false;
};

const entitlementsFor = (
  planId: CreditPlanId,
  active: boolean,
  status: SubscriptionStatus,
  plans: Record<CreditPlanId, PlanSettings>,
): SubscriptionEntitlements => {
  const tier: CreditPlanId = active ? planId : "free";
  const plan = plans[tier];
  return {
    tier,
    status: !active && status === "active" ? "expired" : status,
    active,
    advancedFeatures: active && plan.advancedFeatures,
    requestsPerDay: plan.requestsPerDay,
    tokensPerDay: plan.tokensPerDay,
    memoryLimit: plan.memoryLimit,
    historyLimit: plan.historyLimit,
    historyCharLimit: plan.historyCharLimit,
    maxAttachments: plan.maxAttachments,
  };
};

const readLedger = async (userId: string) => {
  if (!isSupabaseCreditUser(userId)) {
    throw new CreditError("AI credits are not set up for this account.", 401, "credit_auth_required");
  }
  const db = getSupabaseAdminClient();
  const [walletResult, subscriptionResult, plansResult, actionsResult] = await Promise.all([
    db.from("wallets").select("*").eq("user_id", userId).maybeSingle(),
    db.from("subscriptions").select("*").eq("user_id", userId).maybeSingle(),
    db.from("credit_plans").select("*"),
    db.from("credit_actions").select("*"),
  ]);

  if (walletResult.error || plansResult.error || actionsResult.error) throw unavailable();
  if (!walletResult.data) {
    throw new CreditError("AI credits are not set up for this account.", 404, "credit_not_found");
  }

  const plans: Record<CreditPlanId, PlanSettings> = {
    free: planSettings((plansResult.data || []).find((row: any) => row.id === "free")) || {
      label: "Free",
      creditsPerPeriod: 100,
      periodDays: 1,
      requestsPerDay: 20,
      tokensPerDay: 60_000,
      memoryLimit: 6,
      historyLimit: 8,
      historyCharLimit: 4_000,
      maxAttachments: 0,
      advancedFeatures: false,
    },
    plus: planSettings((plansResult.data || []).find((row: any) => row.id === "plus")) || {
      label: "Plus",
      creditsPerPeriod: 1_000,
      periodDays: 30,
      requestsPerDay: 120,
      tokensPerDay: 300_000,
      memoryLimit: 30,
      historyLimit: 24,
      historyCharLimit: 16_000,
      maxAttachments: 4,
      advancedFeatures: true,
    },
  };

  const actionRows = (actionsResult.data || []) as any[];
  const actions = CREDIT_ACTION_KEYS.map((key) => {
    const row = actionRows.find((entry) => entry.key === key);
    return {
      key,
      label: String(row?.label || key),
      description: String(row?.description || ""),
      cost: num(row?.cost),
    };
  });

  return {
    wallet: walletResult.data as WalletRow,
    subscription: (subscriptionResult.data || null) as Record<string, unknown> | null,
    plans,
    actions,
  };
};

const buildSummary = (
  userId: string,
  ledger: Awaited<ReturnType<typeof readLedger>>,
): CreditSummary => {
  const { wallet, subscription, plans, actions } = ledger;
  const planId: CreditPlanId = wallet.plan === "plus" ? "plus" : "free";
  const walletStatus = normalStatus(wallet.subscription_status);
  const subscriptionStatus = subscription?.status ? normalStatus(subscription.status) : walletStatus;
  const active = planIsActive(planId, subscriptionStatus, wallet);
  const entitlements = entitlementsFor(planId, active, subscriptionStatus, plans);
  const plan = plans[planId];
  const periodStart = iso(wallet.period_start);
  const periodEnd = iso(wallet.period_end);

  return {
    plan: { id: planId, label: plan.label },
    subscription: {
      tier: planId,
      label: plan.label,
      status: !active && subscriptionStatus === "active" ? "expired" : subscriptionStatus,
      startedAt: iso(wallet.subscription_started_at, periodStart),
      renewalAt: iso(wallet.renewal_at, periodEnd),
      expiresAt: iso(wallet.expires_at, periodEnd),
      cancelAtPeriodEnd: wallet.cancel_at_period_end === true,
      inGracePeriod: subscriptionStatus === "past_due" && isFuture(wallet.grace_period_ends_at),
      managementUrl:
        typeof wallet.management_url === "string" && wallet.management_url.trim()
          ? wallet.management_url.trim()
          : undefined,
      providerRef:
        typeof wallet.payment_provider_ref === "string" && wallet.payment_provider_ref.trim()
          ? wallet.payment_provider_ref.trim()
          : undefined,
    },
    entitlements,
    benefits: benefitsForPlan(planId, plan),
    plans: CREDIT_PLAN_IDS.map((id) => ({
      id,
      label: plans[id].label,
      creditsPerPeriod: plans[id].creditsPerPeriod,
      periodDays: plans[id].periodDays,
      benefits: benefitsForPlan(id, plans[id]),
    })),
    balance: num(wallet.balance),
    total: num(wallet.allocated),
    periodCreditsUsed: num(wallet.period_credits_used),
    periodStart,
    periodEnd,
    resetAt: periodEnd,
    actions,
  };
};

/** Balance, plan and entitlements straight from Postgres. */
export const supabaseCreditSummary = async (userId: string): Promise<CreditSummary> =>
  buildSummary(userId, await readLedger(userId));

export const supabaseSubscriptionEntitlements = async (
  userId: string,
): Promise<SubscriptionEntitlements> => (await supabaseCreditSummary(userId)).entitlements;

/**
 * Reserve credits before a provider call. The RPC locks the wallet in one
 * transaction, so two simultaneous requests cannot spend the same balance.
 */
export const reserveSupabaseCredits = async (input: {
  userId: string;
  action: CreditActionKey;
  requestId: string;
}): Promise<{ summary: CreditSummary; action: CreditActionKey; credits: number; requestId: string }> => {
  if (!isSupabaseCreditUser(input.userId)) {
    throw new CreditError("AI credits are not set up for this account.", 401, "credit_auth_required");
  }
  if (!REQUEST_RE.test(input.requestId)) {
    throw new CreditError("A valid request id is required.", 400, "bad_request_id");
  }

  const { data, error } = await getSupabaseAdminClient().rpc("reserve_credits", {
    p_user_id: input.userId,
    p_request_id: input.requestId,
    p_action: input.action,
  });
  if (error) throw rpcError(error);

  const row = (Array.isArray(data) ? data[0] : data) as any;
  if (row?.duplicate === true) {
    if (String(row.status) === "pending") {
      throw new CreditError("This AI request is already being processed.", 409, "request_in_progress");
    }
    throw new CreditError(
      "This AI request was already processed. No credits were taken again.",
      409,
      "duplicate_request",
    );
  }

  return {
    summary: await supabaseCreditSummary(input.userId),
    action: input.action,
    credits: num(row?.credits),
    requestId: input.requestId,
  };
};

export const settleSupabaseCredits = async (input: {
  userId: string;
  requestId: string;
}): Promise<CreditSummary> => {
  const { error } = await getSupabaseAdminClient().rpc("settle_credits", {
    p_user_id: input.userId,
    p_request_id: input.requestId,
  });
  if (error) throw rpcError(error);
  return supabaseCreditSummary(input.userId);
};

export const refundSupabaseCredits = async (input: {
  userId: string;
  requestId: string;
}): Promise<CreditSummary> => {
  const { error } = await getSupabaseAdminClient().rpc("refund_credits", {
    p_user_id: input.userId,
    p_request_id: input.requestId,
  });
  if (error) throw rpcError(error);
  return supabaseCreditSummary(input.userId);
};

/** Recent credit requests for the signed-in account. */
export const supabaseCreditHistory = async (
  userId: string,
  limit = 30,
): Promise<CreditHistoryRow[]> => {
  if (!isSupabaseCreditUser(userId)) {
    throw new CreditError("AI credits are not set up for this account.", 401, "credit_auth_required");
  }
  const db = getSupabaseAdminClient();
  const { data, error } = await db
    .from("credit_requests")
    .select("request_id,action,credits,status,created_at,completed_at,plan")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(limit, 500)));
  if (error) throw unavailable();

  const actions = await db.from("credit_actions").select("key,label");
  const labels = new Map<string, string>(
    (actions.data || []).map((row: any) => [String(row.key), String(row.label)]),
  );

  return (data || []).map((row: any) => {
    const action = CREDIT_ACTION_KEYS.includes(row.action) ? (row.action as CreditActionKey) : "simple_message";
    return {
      id: String(row.request_id),
      userId,
      action,
      actionLabel: labels.get(String(row.action)) || String(row.action),
      credits: num(row.credits),
      createdAt: iso(row.created_at),
      completedAt: row.completed_at ? iso(row.completed_at) : undefined,
      // `uncertain` still needs an administrator decision, so it stays open.
      status:
        row.status === "succeeded" || row.status === "failed"
          ? (row.status as "succeeded" | "failed")
          : "pending",
      requestId: String(row.request_id),
      plan: row.plan === "plus" ? "plus" : "free",
      userShortId: userId.slice(0, 10),
    };
  });
};

const rpcError = (error: { message?: string }): CreditError => {
  const message = String(error?.message || "");
  if (message.includes("insufficient_credits")) {
    return new CreditError("You do not have enough credits for this action.", 402, "insufficient_credits");
  }
  if (message.includes("request_not_found")) {
    return new CreditError("That AI request could not be found.", 404, "request_not_found");
  }
  if (message.includes("request_failed")) {
    return new CreditError("That AI request has already failed.", 409, "request_failed");
  }
  if (message.includes("request_already_settled")) {
    return new CreditError("A completed request cannot be refunded.", 409, "request_already_settled");
  }
  if (message.includes("request_outcome_uncertain")) {
    return new CreditError(
      "That AI request is awaiting an administrator decision.",
      409,
      "request_outcome_uncertain",
    );
  }
  if (message.includes("bad_request_id")) {
    return new CreditError("A valid request id is required.", 400, "bad_request_id");
  }
  if (message.includes("unknown_credit_action")) {
    return new CreditError("That AI action is not configured.", 400, "unknown_credit_action");
  }
  if (message.includes("profile_not_found") || message.includes("wallet_not_found")) {
    return new CreditError("AI credits are not set up for this account.", 404, "credit_not_found");
  }
  return new CreditError("Your credits could not be updated. Try again shortly.", 503, "credits_unavailable");
};

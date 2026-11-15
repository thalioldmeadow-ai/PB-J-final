/**
 * Supabase Auth client for the administrator dashboard.
 *
 * This is the same Supabase project and the same accounts the rest of the
 * product uses; it does not create a second identity system. Only the anon key
 * is used in the browser (it is public by design). The service-role key never
 * reaches the client: the server verifies every request independently.
 */
import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";

const url = (import.meta.env.VITE_SUPABASE_URL || "").trim().replace(/\/+$/, "");
const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || "").trim();

let client: SupabaseClient | null = null;

export const adminAuthConfigured = (): boolean => Boolean(url && anonKey);

export const adminSupabase = (): SupabaseClient => {
  if (!adminAuthConfigured()) {
    throw new Error("Supabase administrator sign-in is not configured in this build.");
  }
  if (!client) {
    client = createClient(url, anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storageKey: "pbj.admin.supabase.session",
      },
    });
  }
  return client;
};

export const currentAdminSession = async (): Promise<Session | null> => {
  if (!adminAuthConfigured()) return null;
  const { data } = await adminSupabase().auth.getSession();
  return data.session ?? null;
};

export const signInAdmin = async (email: string, password: string): Promise<Session> => {
  const { data, error } = await adminSupabase().auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password,
  });
  if (error || !data.session) {
    throw new Error(error?.message || "Sign-in failed.");
  }
  return data.session;
};

export const signOutAdmin = async (): Promise<void> => {
  if (!adminAuthConfigured()) return;
  await adminSupabase().auth.signOut();
};

export interface AdminMfaFactor {
  id: string;
  friendlyName: string | null;
  status: string;
}

/** Current and achievable assurance level for the stored session. */
export const adminAssurance = async (): Promise<{ current: string | null; next: string | null }> => {
  if (!adminAuthConfigured()) return { current: null, next: null };
  const { data } = await adminSupabase().auth.mfa.getAuthenticatorAssuranceLevel();
  return { current: data?.currentLevel ?? null, next: data?.nextLevel ?? null };
};

export const listAdminFactors = async (): Promise<AdminMfaFactor[]> => {
  if (!adminAuthConfigured()) return [];
  const { data, error } = await adminSupabase().auth.mfa.listFactors();
  if (error) throw new Error(error.message);
  return (data?.all ?? [])
    .filter((factor) => factor.factor_type === "totp")
    .map((factor) => ({
      id: factor.id,
      friendlyName: factor.friendly_name ?? null,
      status: factor.status,
    }));
};

/** Start TOTP enrollment; the returned secret is shown once, in this browser. */
export const enrollAdminTotp = async (): Promise<{
  factorId: string;
  qrCode: string;
  secret: string;
}> => {
  const { data, error } = await adminSupabase().auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "PB&J administrator",
  });
  if (error || !data?.id || !data.totp) {
    throw new Error(error?.message || "Enrollment could not be started.");
  }
  return { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret };
};

export const challengeAdminTotp = async (factorId: string): Promise<string> => {
  const { data, error } = await adminSupabase().auth.mfa.challenge({ factorId });
  if (error || !data?.id) throw new Error(error?.message || "The code could not be requested.");
  return data.id;
};

/** Verify a 6-digit code. On success the stored session becomes AAL2. */
export const verifyAdminTotp = async (
  factorId: string,
  challengeId: string,
  code: string,
): Promise<void> => {
  const { error } = await adminSupabase().auth.mfa.verify({ factorId, challengeId, code });
  if (error) throw new Error(error.message);
};

/** Remove an unverified enrollment the user abandoned, so retries stay clean. */
export const unenrollAdminTotp = async (factorId: string): Promise<void> => {
  await adminSupabase().auth.mfa.unenroll({ factorId });
};

/** Fires on sign-in, sign-out and token refresh; expired sessions arrive as null. */
export const onAdminSessionChange = (handler: (session: Session | null) => void): (() => void) => {
  if (!adminAuthConfigured()) return () => {};
  const { data } = adminSupabase().auth.onAuthStateChange((_event, session) => handler(session));
  return () => data.subscription.unsubscribe();
};

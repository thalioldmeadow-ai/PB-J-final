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

/** Fires on sign-in, sign-out and token refresh; expired sessions arrive as null. */
export const onAdminSessionChange = (handler: (session: Session | null) => void): (() => void) => {
  if (!adminAuthConfigured()) return () => {};
  const { data } = adminSupabase().auth.onAuthStateChange((_event, session) => handler(session));
  return () => data.subscription.unsubscribe();
};

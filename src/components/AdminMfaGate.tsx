import React, { useCallback, useEffect, useState } from 'react';
import {
  challengeAdminTotp,
  enrollAdminTotp,
  listAdminFactors,
  unenrollAdminTotp,
  verifyAdminTotp,
  type AdminMfaFactor,
} from '../lib/adminSupabase';

type Mode = 'loading' | 'enroll' | 'challenge' | 'error';

interface AdminMfaGateProps {
  /** Reason the dashboard stopped: 'mfa_required' or 'mfa_enrollment_required'. */
  reason: string;
  onVerified: () => Promise<void>;
  onCancel: () => void;
}

/**
 * Authenticator-app second factor for the administrator dashboard.
 *
 * The code is verified against Supabase Auth in this browser; the server then
 * checks the AAL2 claim on every admin request, so a session that skips this
 * panel simply gets 403 from the API.
 */
export const AdminMfaGate: React.FC<AdminMfaGateProps> = ({ reason, onVerified, onCancel }) => {
  const [mode, setMode] = useState<Mode>('loading');
  const [factors, setFactors] = useState<AdminMfaFactor[]>([]);
  const [factorId, setFactorId] = useState<string>('');
  const [challengeId, setChallengeId] = useState<string>('');
  const [qrCode, setQrCode] = useState<string>('');
  const [secret, setSecret] = useState<string>('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<'scan' | 'verify'>('scan');

  const beginChallenge = useCallback(async (id: string) => {
    const challenge = await challengeAdminTotp(id);
    setFactorId(id);
    setChallengeId(challenge);
    setMode('challenge');
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await listAdminFactors();
        if (cancelled) return;
        setFactors(list);
        const verified = list.find((factor) => factor.status === 'verified');
        if (verified) {
          await beginChallenge(verified.id);
          return;
        }
        // A pending (unverified) factor cannot be verified without its original
        // secret, so start clean rather than leaving a dead enrollment behind.
        for (const factor of list.filter((entry) => entry.status !== 'verified')) {
          await unenrollAdminTotp(factor.id).catch(() => undefined);
        }
        if (!cancelled) setMode('enroll');
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Two-factor authentication could not be loaded.');
          setMode('error');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [beginChallenge]);

  const startEnrollment = async () => {
    setBusy(true);
    setError(null);
    try {
      const enrollment = await enrollAdminTotp();
      setFactorId(enrollment.factorId);
      setQrCode(enrollment.qrCode);
      setSecret(enrollment.secret);
      setStep('verify');
      setChallengeId(await challengeAdminTotp(enrollment.factorId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Enrollment could not be started.');
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!factorId) return;
    setBusy(true);
    setError(null);
    try {
      const activeChallenge = challengeId || (await challengeAdminTotp(factorId));
      await verifyAdminTotp(factorId, activeChallenge, code.trim());
      setCode('');
      await onVerified();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That code could not be verified.');
      // A challenge is single-use; request a fresh one for the next attempt.
      try {
        setChallengeId(await challengeAdminTotp(factorId));
      } catch {
        setChallengeId('');
      }
    } finally {
      setBusy(false);
    }
  };

  const restartChallenge = async () => {
    setBusy(true);
    setError(null);
    try {
      await beginChallenge(factorId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'A new code could not be requested.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-4 rounded-2xl bg-card border border-border shadow-sm space-y-3">
      <h2 className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
        Two-factor authentication
      </h2>

      {mode === 'loading' && (
        <p className="text-[11px] text-muted-foreground">Checking this account's authenticator…</p>
      )}

      {mode === 'error' && (
        <>
          <p className="text-[11px] leading-relaxed text-rose-600">{error}</p>
          <button
            type="button"
            onClick={() => void onVerified()}
            className="w-full py-2.5 rounded-xl border border-border text-[10px] font-black uppercase tracking-widest"
          >
            Try again
          </button>
        </>
      )}

      {mode === 'enroll' && step === 'scan' && (
        <>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {reason === 'mfa_enrollment_required'
              ? 'This dashboard now requires an authenticator app. '
              : 'Protect this dashboard with an authenticator app. '}
            You will enter a 6-digit code from it on each new sign-in.
          </p>
          <button
            type="button"
            onClick={() => void startEnrollment()}
            disabled={busy}
            className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-[10px] font-black uppercase tracking-widest disabled:opacity-40"
          >
            {busy ? 'Starting…' : 'Set up authenticator'}
          </button>
        </>
      )}

      {mode === 'enroll' && step === 'verify' && (
        <>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Scan this code with your authenticator app, then enter the 6-digit code it shows. This
            secret is displayed once and is never stored by the app.
          </p>
          {qrCode && (
            <img
              src={qrCode}
              alt="Authenticator QR code"
              className="mx-auto h-40 w-40 rounded-xl bg-white p-2"
            />
          )}
          <p className="text-[10px] leading-relaxed text-muted-foreground break-all">
            Manual entry key: <span className="font-mono">{secret}</span>
          </p>
        </>
      )}

      {mode === 'challenge' && (
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          Enter the current 6-digit code from your authenticator app to unlock the dashboard.
        </p>
      )}

      {(mode === 'challenge' || (mode === 'enroll' && step === 'verify')) && (
        <form onSubmit={submit} className="space-y-3">
          <input
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            aria-label="Authenticator code"
            placeholder="000000"
            className="w-full px-3 py-2.5 rounded-xl bg-background border border-border text-center text-lg tracking-[0.4em]"
          />
          <button
            type="submit"
            disabled={busy || code.length !== 6}
            className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-[10px] font-black uppercase tracking-widest disabled:opacity-40"
          >
            {busy ? 'Verifying…' : 'Verify and unlock'}
          </button>
          {mode === 'challenge' && (
            <button
              type="button"
              onClick={() => void restartChallenge()}
              disabled={busy}
              className="w-full py-2 rounded-xl border border-border text-[10px] font-bold uppercase tracking-widest text-muted-foreground"
            >
              New code
            </button>
          )}
        </form>
      )}

      {error && mode !== 'error' && (
        <p className="text-[10px] leading-relaxed text-rose-600">{error}</p>
      )}

      {factors.length > 0 && mode === 'challenge' && (
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          Lost the authenticator? An operator with database access must remove the factor with the
          documented recovery command; there is no shared recovery password.
        </p>
      )}

      <button
        type="button"
        onClick={onCancel}
        className="w-full py-2 text-[10px] font-bold uppercase tracking-widest text-muted-foreground"
      >
        Sign out instead
      </button>
    </div>
  );
};

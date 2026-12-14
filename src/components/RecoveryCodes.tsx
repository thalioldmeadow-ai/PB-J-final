import React, { useEffect, useState } from 'react';
import { Download, ShieldCheck } from './icons';
import {
  RecoveryCodeStatus,
  serverGenerateRecoveryCodes,
  serverRecoveryCodeStatus,
} from '../lib/serverAuth';

/**
 * Shows a freshly made set of recovery codes, once. The person copies or
 * downloads them and confirms they saved them before moving on.
 */
export const RecoveryCodeList: React.FC<{
  codes: string[];
  email?: string;
  onDone: () => void;
  doneLabel?: string;
}> = ({ codes, email, onDone, doneLabel = 'I saved my codes' }) => {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = [
    'Plan Believe Journal: account recovery codes',
    email ? `Account: ${email}` : '',
    `Made: ${new Date().toISOString().slice(0, 10)}`,
    '',
    'Each code resets your account password once, without email.',
    'They do not unlock your journal, which keeps its own password.',
    '',
    ...codes,
    '',
  ]
    .filter((line, index) => line !== '' || index > 2)
    .join('\n');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'pbj-recovery-codes.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };

  return (
    <div className="space-y-3">
      <ol className="grid grid-cols-2 gap-1.5 rounded-xl border border-amber-950/10 bg-background p-3 font-mono text-[11px] text-foreground">
        {codes.map((code) => (
          <li key={code} className="tracking-wider select-all">
            {code}
          </li>
        ))}
      </ol>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => void copy()}
          className="flex-1 rounded-lg bg-secondary px-3 py-2 text-[10px] font-black uppercase tracking-wider text-foreground"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button
          type="button"
          onClick={download}
          className="flex-1 rounded-lg bg-secondary px-3 py-2 text-[10px] font-black uppercase tracking-wider text-foreground flex items-center justify-center gap-1"
        >
          <Download className="w-3 h-3" /> Download
        </button>
      </div>
      <p className="text-[10px] leading-relaxed text-muted-foreground">
        Keep them somewhere safe outside this app, like a password manager or printed paper. Each
        code works once. They reset your account password; they do not unlock your journal.
      </p>
      <label className="flex items-start gap-2 text-[10px] leading-relaxed text-muted-foreground cursor-pointer">
        <input
          type="checkbox"
          checked={saved}
          onChange={(event) => setSaved(event.target.checked)}
          className="mt-0.5 w-3.5 h-3.5 accent-primary"
        />
        <span>I saved these codes somewhere I can find them.</span>
      </label>
      <button
        type="button"
        disabled={!saved}
        onClick={onDone}
        className="w-full rounded-xl bg-primary py-3 text-[10px] font-black uppercase tracking-widest text-primary-foreground disabled:opacity-40"
      >
        {doneLabel}
      </button>
    </div>
  );
};

/** Settings card: how many codes are left, and making a new set. */
export const RecoveryCodesPanel: React.FC<{ email?: string }> = ({ email }) => {
  const [status, setStatus] = useState<RecoveryCodeStatus | null>(null);
  const [password, setPassword] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    try {
      setStatus(await serverRecoveryCodeStatus());
    } catch {
      setStatus(null);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  if (!status?.enabled) return null;

  const generate = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setCodes(await serverGenerateRecoveryCodes(password));
      setPassword('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Recovery codes could not be created.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t border-border pt-3 space-y-2">
      <h3 className="text-[10px] font-black uppercase tracking-widest text-muted-foreground flex items-center gap-1">
        <ShieldCheck className="w-3 h-3" /> Recovery codes
      </h3>
      {codes ? (
        <RecoveryCodeList
          codes={codes}
          email={email}
          doneLabel="Done"
          onDone={() => {
            setCodes(null);
            void refresh();
          }}
        />
      ) : (
        <>
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            {status.total === 0
              ? 'Recovery codes let you reset your account password without email. You have none yet.'
              : `${status.remaining} of ${status.total} codes left. Making a new set cancels the old one.`}
          </p>
          {status.total > 0 && status.remaining <= 2 && (
            <p className="text-[10px] font-bold text-amber-700">
              You are running low. Make a new set and save it.
            </p>
          )}
          <form onSubmit={generate} className="space-y-2">
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              placeholder="Current password"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground outline-none focus:border-primary"
            />
            <button
              type="submit"
              disabled={busy || !password}
              className="rounded-lg bg-primary px-3 py-2 text-[10px] font-black uppercase tracking-wider text-primary-foreground disabled:opacity-40"
            >
              {busy ? 'Making codes…' : status.total === 0 ? 'Make recovery codes' : 'Make a new set'}
            </button>
          </form>
          {error && <p className="text-[10px] text-rose-600">{error}</p>}
        </>
      )}
    </div>
  );
};

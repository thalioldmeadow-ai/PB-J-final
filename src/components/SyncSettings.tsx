import React, { useEffect, useState } from 'react';
import { RefreshCw, Shield, ShieldCheck } from '../components/icons';
import { storage } from '../lib/storage';
import { personalSync, type SyncLifecycle } from '../sync/service';

const labels: Record<SyncLifecycle, string> = {
  unavailable: 'Encrypted sync is unavailable for this sign-in method. It requires a Supabase-backed account.',
  setup_required: 'No encryption key exists for this account yet.',
  locked: 'Encrypted cache is locked on this device.',
  ready: 'Encrypted and up to date.',
  syncing: 'Encrypting and syncing…',
  offline: 'Offline: changes are queued on this device.',
  pending: 'Changes are encrypted and waiting to upload.',
  conflict: 'Two devices changed the same record. Open the app on each device before choosing a version.',
  error: 'Sync needs attention. Your local data is unchanged.',
};

const SyncSettings: React.FC = () => {
  const [status, setStatus] = useState<SyncLifecycle>(personalSync.getStatus());
  const [busy, setBusy] = useState<string | null>(null);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [recoveryInput, setRecoveryInput] = useState('');
  const [rotationKey, setRotationKey] = useState('');
  const [conflicts, setConflicts] = useState<Array<{ id: string; collection: string; recordId: string }>>([]);
  const [passphrase, setPassphrase] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => personalSync.subscribe(setStatus), []);

  useEffect(() => {
    if (status !== 'conflict') {
      setConflicts([]);
      return;
    }
    void personalSync.getConflicts().then(setConflicts).catch(() => setConflicts([]));
  }, [status]);

  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'That did not work.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="space-y-4" id="sync">
      <div className="flex items-center gap-2">
        <ShieldCheck className="w-5 h-5 text-primary" />
        <h2 className="text-lg font-semibold tracking-tight">Encrypted sync</h2>
      </div>

      <div className="p-4 rounded-2xl bg-card border border-border space-y-3">
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          Your entries stay encrypted on this device before anything is uploaded. A separate random
          key protects the synced copy; your sign-in password cannot decrypt it, and the server only
          stores ciphertext. Keep the recovery key somewhere safe: losing every enrolled device and
          the recovery key means the synced copy cannot be restored.
        </p>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-muted/30 px-3 py-2">
          <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Status</span>
          <span className="text-[10px] font-bold text-foreground text-right">{labels[status]}</span>
        </div>

        {status === 'setup_required' && !recoveryKey && (
          <button
            onClick={() =>
              void run('setup', async () => {
                const key = await personalSync.setup();
                setRecoveryKey(key);
              })
            }
            disabled={busy !== null}
            className="rounded-lg bg-primary px-3 py-2 text-[10px] font-black uppercase tracking-wider text-primary-foreground disabled:opacity-40"
          >
            {busy === 'setup' ? 'Creating key…' : 'Enable encrypted sync'}
          </button>
        )}

        {recoveryKey && (
          <div className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3">
            <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
              Save this recovery key now — it is shown once
            </p>
            <code className="block break-all rounded-lg bg-white p-2 text-[11px] text-foreground">{recoveryKey}</code>
            <p className="text-[10px] text-amber-800">
              Anyone with this key can decrypt your synced entries. Store it offline, not in this
              browser.
            </p>
            <button
              onClick={() => setRecoveryKey(null)}
              className="rounded-lg border border-amber-300 px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-amber-900"
            >
              I saved it
            </button>
          </div>
        )}

        {status === 'locked' && (
          <div className="space-y-2">
            <label className="block text-[10px] font-bold uppercase tracking-wider text-muted-foreground" htmlFor="sync-recovery">
              Recovery key
            </label>
            <input
              id="sync-recovery"
              value={recoveryInput}
              onChange={(event) => setRecoveryInput(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none focus:border-primary"
              placeholder="PBJ1-…"
            />
            <button
              onClick={() =>
                void run('unlock', async () => {
                  await personalSync.unlockWithRecoveryKey(recoveryInput.trim());
                  setRecoveryInput('');
                  setNotice('Encrypted sync unlocked on this device.');
                })
              }
              disabled={busy !== null || !recoveryInput.trim()}
              className="rounded-lg bg-primary px-3 py-2 text-[10px] font-black uppercase tracking-wider text-primary-foreground disabled:opacity-40"
            >
              {busy === 'unlock' ? 'Unlocking…' : 'Unlock with recovery key'}
            </button>

            <details className="pt-1">
              <summary className="cursor-pointer text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                Use an encryption passphrase instead
              </summary>
              <div className="mt-2 space-y-2">
                <input
                  type="password"
                  value={passphrase}
                  onChange={(event) => setPassphrase(event.target.value)}
                  autoComplete="current-password"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none focus:border-primary"
                  placeholder="Encryption passphrase"
                />
                <button
                  onClick={() =>
                    void run('passphrase', async () => {
                      await personalSync.unlockWithPassphrase(passphrase);
                      setPassphrase('');
                      setNotice('Encrypted sync unlocked on this device.');
                    })
                  }
                  disabled={busy !== null || passphrase.length < 12}
                  className="rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-wider disabled:opacity-40"
                >
                  {busy === 'passphrase' ? 'Unlocking…' : 'Unlock with passphrase'}
                </button>
              </div>
            </details>
          </div>
        )}

        {status !== 'setup_required' && status !== 'unavailable' && (
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => void run('sync', async () => {
                await personalSync.syncNow();
                setNotice('Sync finished.');
              })}
              disabled={busy !== null || status === 'locked'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-wider disabled:opacity-40"
            >
              <RefreshCw className="h-3.5 w-3.5" /> {busy === 'sync' ? 'Syncing…' : 'Sync now'}
            </button>
            <button
              onClick={() => void run('migrate', async () => {
                const report = await personalSync.migrateLocalData(storage.allCollections());
                setNotice(
                  report.completed
                    ? `Encrypted ${report.verified} existing records.`
                    : `Encrypted ${report.verified} of ${report.discovered} records. Some are still pending.`,
                );
                if (report.errors.length > 0) setError(report.errors[0].error);
              })}
              disabled={busy !== null || status === 'locked'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-wider disabled:opacity-40"
            >
              <Shield className="h-3.5 w-3.5" /> {busy === 'migrate' ? 'Encrypting…' : 'Encrypt existing data'}
            </button>
          </div>
        )}

        {status === 'conflict' && conflicts.length > 0 && (
          <div className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3">
            <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
              {conflicts.length} record{conflicts.length === 1 ? '' : 's'} changed on two devices
            </p>
            {conflicts.map((conflict) => (
              <div key={conflict.id} className="space-y-1 rounded-lg border border-amber-200 bg-white p-2">
                <p className="break-all text-[10px] text-foreground">
                  {conflict.collection} · {conflict.recordId}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={() => void run(`keep-${conflict.id}`, async () => {
                      await personalSync.resolveConflict(conflict.id, 'local');
                      setNotice('Kept this device’s version and uploaded it.');
                    })}
                    disabled={busy !== null}
                    className="rounded-lg bg-amber-700 px-2 py-1.5 text-[9px] font-bold uppercase tracking-wider text-white disabled:opacity-40"
                  >
                    Keep this device
                  </button>
                  <button
                    onClick={() => void run(`use-${conflict.id}`, async () => {
                      await personalSync.resolveConflict(conflict.id, 'remote');
                      setNotice('Using the version already synced.');
                    })}
                    disabled={busy !== null}
                    className="rounded-lg border border-amber-300 px-2 py-1.5 text-[9px] font-bold uppercase tracking-wider text-amber-900 disabled:opacity-40"
                  >
                    Use synced version
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {status === 'ready' && (
          <details className="pt-1">
            <summary className="cursor-pointer text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
              Rotate encryption key
            </summary>
            <div className="mt-2 space-y-2">
              <p className="text-[10px] leading-relaxed text-muted-foreground">
                Creates a new random data key and re-encrypts every known record. The recovery key is
                required. Old key versions stay available, so an interrupted rotation can be resumed;
                this does not revoke a device that already holds the old key.
              </p>
              <input
                type="password"
                value={rotationKey}
                onChange={(event) => setRotationKey(event.target.value)}
                autoComplete="off"
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none focus:border-primary"
                placeholder="Recovery key"
              />
              <button
                onClick={() => void run('rotate', async () => {
                  const report = await personalSync.rotateDataKey(rotationKey.trim());
                  setRotationKey('');
                  setNotice(
                    report.completed
                      ? `Rotated to key version ${report.targetKeyVersion}; ${report.converted} records re-encrypted.`
                      : `Rotation is incomplete: ${report.remaining ?? '?'} records remain and will resume next time.`,
                  );
                  if (report.failures.length > 0) setError(report.failures[0].error);
                })}
                disabled={busy !== null || rotationKey.trim().length === 0}
                className="rounded-lg border border-border px-3 py-2 text-[10px] font-bold uppercase tracking-wider disabled:opacity-40"
              >
                {busy === 'rotate' ? 'Rotating…' : 'Rotate key'}
              </button>
            </div>
          </details>
        )}

        {notice && <p className="text-[10px] text-emerald-700">{notice}</p>}
        {error && <p className="text-[10px] text-rose-600">{error}</p>}
      </div>
    </section>
  );
};

export default SyncSettings;

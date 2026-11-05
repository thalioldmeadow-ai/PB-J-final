# Browser vault recovery

## What the backup contains

The Gate A private archive contains `browser-local-storage.json`, exported from
`http://127.0.0.1:3100` on 5 November 2026. It contains:

- `serene.accounts.v1` — the local account id, salt, password check and PBKDF2 iteration
  count. It does **not** contain the password.
- Two `serene.vault.v1.<account-id>.*` collections — `serene_ai_conversations` and
  `serene_mood_entries` — as existing AES-GCM ciphertext, plus one `__adopted` marker.
- Non-vault app settings and migration markers.

The export contains no `sessionStorage`, so no administrator token is included.

## Safe verification procedure

This procedure reads the backup copy only. It does not import, overwrite, modify or delete
the live vault or the backup, and it writes nothing to disk.

1. Use the extracted backup copy at:

   ```text
   /Users/188961/Downloads/PBJ-Gate-A-Restore/20261105T052703Z/private/browser-local-storage.json
   ```

2. Run the verifier from the project root. It prompts on this terminal with echo disabled:

   ```bash
   node scripts/verify-vault-backup.mjs \
     "/Users/188961/Downloads/PBJ-Gate-A-Restore/20261105T052703Z/private/browser-local-storage.json"
   ```

3. Type the password at the prompt. It stays in process memory, derives the AES-GCM key
   with PBKDF2, and is discarded when the process exits. It is never taken from the command
   line, an environment variable, a file or the shell history.

4. The verifier prints only the account index, PBKDF2 iteration count, collection names,
   record/object counts, id-integrity counts and character lengths. It never prints emails,
   note text, record bodies or the password.

5. A successful run ends with `VAULT_VERIFY_OK`. A wrong password prints
   `ACCOUNT 0: password rejected` and exits 1 without changing anything.

6. Piped stdin remains supported for automation only; the interactive prompt is preferred
   because the shell then never holds the value.

**Current status:** decrypt-verified with the real vault password on 5 November 2026 at 07:42 UTC. The prompt accepted the password at 600,000 PBKDF2 iterations and decrypted two collections: `serene_ai_conversations` (1 record) and `serene_mood_entries` (1 record), each a well-formed array of objects with a unique id and zero malformed records. One `__adopted` marker was skipped. Result: `VAULT_VERIFY_OK`, report PASS.

The export contains **no journal collection**, so journal entries are not covered by this backup. If entries existed in that browser profile, they were not exported. The password is not stored by the script, the report or the backup.

## Restoring the vault into a browser

The backup is origin-bound. The source origin was exactly:

```text
http://127.0.0.1:3100
```

To restore:

1. Export any newer browser data first; do not overwrite a newer vault with this older
   point-in-time copy.
2. Open the restored app at the same origin.
3. In DevTools → Application → Local Storage, import the keys from
   `browser-local-storage.json`, or use the Console:

   ```js
   const backup = /* parsed contents of browser-local-storage.json */;
   for (const [key, value] of Object.entries(backup.keys)) {
     localStorage.setItem(key, value);
   }
   location.reload();
   ```

4. Sign in with the original account password. The password is not in the backup.
5. Run the offline verifier above before or after import; it does not modify either copy.

Using `http://localhost:3100` instead of `http://127.0.0.1:3100` creates a different
localStorage origin and will not see the restored keys.

## Exporting a different browser profile or device

The backup covers only the browser profile used for the Gate A rehearsal. A vault in another
browser is a separate origin profile and must be exported separately.

On the device/browser that holds the vault, open the app at the exact origin used there,
open DevTools Console, and run this read-only export:

```js
(() => {
  const keys = Object.keys(localStorage).filter(
    (key) => key.startsWith("serene") || key.startsWith("journal_dump_")
  );
  const payload = {
    schema: "pbj-browser-localstorage-backup/v1",
    origin: location.origin,
    exportedAt: new Date().toISOString(),
    note: "App-owned localStorage; encrypted vault values are unchanged ciphertext.",
    keys: Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)]))
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `pbj-vault-${location.hostname}-${Date.now()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  return { origin: payload.origin, keys: keys.length };
})();
```

Save that file in the encrypted private archive or another encrypted location. Do not paste
the exported ciphertext into chat. The original password is still required to decrypt it.

# Encryption and key management (Stage 8.5)

## Primitives

- AES-256-GCM from the browser's Web Crypto API.
- A fresh random 96-bit nonce for every encryption; a nonce is never reused with the same key.
- A 128-bit authentication tag, appended to the ciphertext by Web Crypto.
- Record format v1: `{ "v": 1, "alg": "A256GCM", "iv": "<base64url>", "ct": "<base64url>" }`.
- AAD for a record:
  `pbj-record-v1|<userId>|<collection>|<recordId>|k<keyVersion>`.
  Moving a ciphertext to another user, collection, record id or key version makes decryption fail.
- Key-wrap AAD:
  `pbj-keywrap-v1|<recovery|passphrase>|k<keyVersion>`.

`src/sync/crypto.ts` rejects unsupported versions and algorithms, malformed base64url, nonces that
are not 12 bytes, and ciphertext shorter than the 16-byte tag. Authentication failure is reported as
`decryption_failed`, never as partially decrypted data.

## Keys

### Sync data-encryption key (DEK)

- 256 random bits per user, generated with `crypto.getRandomValues`.
- Encrypts sync records only.
- Never written to localStorage, IndexedDB, the server or logs.
- Imported as a non-extractable CryptoKey after setup/unlock; raw export exists only inside key
  wrapping/rewrapping helpers.

The existing local vault key in `src/lib/account.ts` is **not reused** for sync. It is derived from
the login password, is exported into `sessionStorage` by the older local flow, and would make a
password reset or account recovery able to decrypt synced content. Stage 8.5 deliberately keeps the
two keys separate.

### Recovery key

- Format: `PBJ1-<43 base64url characters>-<8 hex checksum>`.
- 32 random bytes plus a SHA-256 checksum over the body.
- Shown once when sync is enabled; stored only by the user.
- Wraps the DEK with AES-256-GCM under AAD `recovery`.
- A mistyped key fails the checksum before any decryption is attempted.
- The server stores only the wrapped envelope. It never sees the recovery key.

### Optional encryption passphrase

- Explicit opt-in, separate from the account password.
- PBKDF2-SHA256, 600,000 iterations, random 16-byte salt.
- Wraps the same DEK with AAD `passphrase`.
- KDF metadata (salt and iteration count) is public; the passphrase is not stored.
- A passphrase wrap can be added from an existing keyring by rewrapping the recovery wrap; the raw
  DEK is never exported to application code to do this.
- Status: the service and tests support this, and Settings can unlock with a passphrase, but there is
  no UI action to add one yet. Until that exists, ordinary users have only the recovery-key route.

### Device records and revocation

- `vault_devices` stores a random device id, a short label, key version, last-seen time and
  `revoked_at`. It contains no key, no content and no IP address.
- Every sync request names its device in `x-pbj-device-id`. Pull and push require a live enrolment;
  an unknown device is refused. The keyring read used by a brand-new device is allowed before
  enrolment, but not after revocation.
- Revoking sets `revoked_at` and keeps the row. It is enforced by the app server on every request,
  so a revoked device cannot pull, push or re-enrol, and the client re-registering on unlock cannot
  clear it. The keyring publish only writes label, key version and last-seen time, so an upsert
  cannot blank the revocation.
- Revocation never deletes records, key wraps or other devices, and it does not sign the device out of
  the account.

**What revocation guarantees:** after the server records it, that device id cannot retrieve new
ciphertext, upload queued work or enrol again, even with a valid account session.

**What it cannot guarantee:** the device keeps every ciphertext record and every key it already
downloaded or unwrapped. It can still read them offline, and an unlocked device still holds the DEK
in memory until it locks. A device holding the recovery key or an unwrapped DEK can enrol under a
**new** device id, which the server would treat as a new device. Cutting that off cryptographically
requires replacing the recovery key and re-wrapping under a secret the revoked device does not have;
recovery-key replacement is not implemented. Rotation alone does not revoke: it re-wraps the new DEK
under the same recovery key, so a device that holds that key can still open it.

## Setup, unlock and lock

1. **Setup:** generate a DEK and recovery key; wrap the DEK; publish only the wraps and device record;
   show the recovery key once. Optionally add a passphrase wrap.
2. **Unlock:** fetch the owner's wraps, find the recovery or passphrase wrap, derive/import the KEK,
   unwrap the DEK, and keep it in memory.
3. **Lock/logout:** drop the DEK and keyring from memory. Encrypted cache and queue remain.
4. **Delete account:** server-side cascade removes wraps, devices and records; the client clears the
   IndexedDB cache after the server confirms deletion.

## Rotation

Rotation creates a **new DEK under the same recovery key** and converts records one at a time. It is
implemented and resumable; it is not a same-DEK rewrap.

1. Pull remote records so another device's records are included.
2. Verify the supplied recovery key against the current recovery wrap.
3. If any record is still on an older version, finish converting to the current version instead of
   creating another version.
4. Otherwise create key version `max(versions)+1`, publish its recovery wrap and device row, keep the
   old wraps and old ciphertext, then queue each old-version record under the new version.
5. A failed decrypt/encrypt is reported per record and does not block the rest. Previously converted
   records are skipped on resume.

`src/sync/rotation.ts` is the pure conversion helper and `tests/sync-rotation.test.ts` covers mixed
versions, interruption/resume and encrypt/decrypt failures. Old wraps are intentionally retained;
deleting them is a later cleanup step and requires proof that no records remain on the old version.

Known limits: a real server interruption/concurrent rotation was not tested, and an offline old
device can still write a record under the old version after a rotation. That record stays readable
but needs a later conversion pass. Recovery-key replacement/revocation is not implemented; the
schema stores one recovery wrap per version, so a safe atomic replacement flow is still required.

## Recovery model and approval

Chosen model: **recovery-key-first, optional explicit passphrase**. This is the strongest option that
still allows a new device:

| Option | Recovery | Privacy | Status |
| --- | --- | --- | --- |
| Recovery key mandatory + optional passphrase | User-held key or passphrase | Server cannot decrypt | **Implemented** |
| Device-to-device transfer only | Another enrolled device | Server cannot decrypt | Not implemented; a lost last device means permanent loss |
| Server-held or password-derived key | Password reset works | Server or reset flow can decrypt | Rejected: violates end-to-end encryption |
| No recovery | None | Server cannot decrypt | Rejected: silent permanent data loss |

The owner must approve this model before production because it means losing every enrolled device
**and** the recovery key/passphrase makes the synced copy unrecoverable. Password reset must never be
described as restoring encrypted entries.

## Key-handling rules

- Never log keys, recovery keys, passphrases, plaintext records or unwrapped key bytes.
- Never put the DEK, recovery key or Supabase service key in localStorage, IndexedDB, URLs or git.
- Never use the account password as the sync encryption key.
- Do not send a `user_id` from the browser; the API derives ownership from the session.
- Do not weaken AAD or accept a record without authenticating it.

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

### Device records

- `vault_devices` stores a random device id, a short label, key version and last-seen time.
- It exists to show enrolment and to support future revocation. It contains no key and no IP address.
- Revoking a device currently means deleting its row; because the DEK is shared, real revocation
  requires key rotation plus re-encryption and is not claimed as complete here.

## Setup, unlock and lock

1. **Setup:** generate a DEK and recovery key; wrap the DEK; publish only the wraps and device record;
   show the recovery key once. Optionally add a passphrase wrap.
2. **Unlock:** fetch the owner's wraps, find the recovery or passphrase wrap, derive/import the KEK,
   unwrap the DEK, and keep it in memory.
3. **Lock/logout:** drop the DEK and keyring from memory. Encrypted cache and queue remain.
4. **Delete account:** server-side cascade removes wraps, devices and records; the client clears the
   IndexedDB cache after the server confirms deletion.

## Rotation

Rotation is **not implemented**. Records carry a `keyVersion` so a future job can introduce a new DEK
without changing the record format. A complete rotation must:

1. create the new key version and publish its wraps,
2. re-encrypt every record with the new key and AAD,
3. verify every record,
4. only then delete old wraps.

There is no rotation helper in this stage. Do not create a second key version or delete old wraps
until the re-encryption and verification job exists.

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

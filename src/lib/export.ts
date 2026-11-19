/**
 * Account export document.
 *
 * The export is assembled from three sources so that one download covers what
 * the account actually holds:
 *   - server rows fetched by `GET /api/auth/export` (profile, billing, credits,
 *     usage and ciphertext records),
 *   - the decrypted browser vault (`localData`), which is where journal, tasks,
 *     mood, health, cycle, budget, meal and assistant records really live, and
 *   - decrypted encrypted-sync records (`decryptedPersonalData`).
 *
 * Everything decrypted is readable personal data, so the document says so and
 * the caller must treat the file as sensitive. Secrets never belong here: the
 * server-derived part is scrubbed, and the local account record (salt, password
 * check, session key) is never read.
 */

import { serverExportAccount } from "./serverAuth";
import { storage } from "./storage";
import { personalSync } from "../sync/service";

export interface SyncedRecord {
  collection: string;
  recordId: string;
  value: unknown;
}

export interface ExportPreferences {
  structure: unknown;
  customMoods: unknown;
  customFactors: unknown;
}

export interface ExportInput {
  serverPayload: Record<string, unknown>;
  vault: { unlocked: boolean; collections: Record<string, unknown> | null };
  sync: { unlocked: boolean; records: SyncedRecord[] | null; error: string | null };
  preferences: ExportPreferences;
}

export interface ExportResult {
  text: string;
  complete: boolean;
  warnings: string[];
}

/**
 * Field names that are credentials or key material, never account data. Only
 * the server-derived part of the document is scrubbed: a user's own record may
 * legitimately contain a field called `password` (the personal password list),
 * and that is their data, not a leaked secret.
 */
const SECRET_FIELD_NAMES = new Set(
  [
    "authhash",
    "auth_hash",
    "password",
    "passwordhash",
    "password_hash",
    "salt",
    "check",
    "token",
    "accesstoken",
    "access_token",
    "refreshtoken",
    "refresh_token",
    "session",
    "sessiontoken",
    "dek",
    "datakey",
    "data_key",
    "recoverykey",
    "recovery_key",
    "secret",
    "apikey",
    "api_key",
    "servicerolekey",
    "service_role_key",
  ].map((name) => name.toLowerCase()),
);

const stripServerSecrets = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripServerSecrets);
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_FIELD_NAMES.has(key.toLowerCase())) continue;
    output[key] = stripServerSecrets(entry);
  }
  return output;
};

const VAULT_LOCKED_REASON =
  "The encrypted browser vault is locked on this device, so journal entries, tasks, mood, health, cycle, budget, meal and assistant records are not in this file. Unlock the app and export again to include them.";

export const buildAccountExport = (input: ExportInput): ExportResult => {
  const warnings: string[] = [];
  const document: Record<string, unknown> = {
    ...(stripServerSecrets(input.serverPayload) as Record<string, unknown>),
  };

  const collections = input.vault.unlocked ? input.vault.collections : null;
  if (collections) {
    const counts: Record<string, number> = {};
    for (const [key, value] of Object.entries(collections)) {
      counts[key] = Array.isArray(value) ? value.length : 0;
    }
    document.localData = {
      schema: "pbj-local-data-v1",
      included: true,
      source: "browser-encrypted-vault",
      note: "Decrypted on this device from the encrypted browser vault. This part of the file is plaintext; store it somewhere safe.",
      recordCount: Object.values(counts).reduce((total, count) => total + count, 0),
      counts,
      collections,
    };
  } else {
    document.localData = {
      schema: "pbj-local-data-v1",
      included: false,
      reason: VAULT_LOCKED_REASON,
      counts: null,
      collections: null,
    };
    warnings.push(VAULT_LOCKED_REASON);
  }

  document.preferences = {
    schema: "pbj-preferences-v1",
    source: "browser-preferences",
    note: "Theme, text size, assistant preferences and your custom mood labels. Stored unencrypted by the app because they hold no entries.",
    structure: input.preferences.structure ?? null,
    customMoods: input.preferences.customMoods ?? null,
    customFactors: input.preferences.customFactors ?? null,
  };

  if (input.sync.unlocked && !input.sync.error) {
    const records = input.sync.records ?? [];
    document.decryptedPersonalData = {
      schema: "pbj-synced-records-v1",
      included: true,
      note: "Decrypted on this device after unlocking encrypted sync. This part of the file is plaintext; store it somewhere safe.",
      recordCount: records.length,
      records,
    };
  } else if (input.sync.error) {
    const reason = `Encrypted sync records could not be decrypted: ${input.sync.error}`;
    document.decryptedPersonalData = {
      schema: "pbj-synced-records-v1",
      included: false,
      reason,
      records: null,
    };
    warnings.push(reason);
  } else {
    document.decryptedPersonalData = {
      schema: "pbj-synced-records-v1",
      included: false,
      reason:
        "Encrypted sync is not unlocked on this device. The ciphertext is still present under vaultRecords, but it cannot be read from this file.",
      records: null,
    };
  }

  document.manifest = {
    schema: "pbj-export-manifest-v1",
    complete: warnings.length === 0,
    warnings,
    sections: Object.keys(document),
    note: "complete is false when a personal-data section was deliberately left out of this file.",
  };

  return { text: JSON.stringify(document, null, 2), complete: warnings.length === 0, warnings };
};

const readPreference = (key: string): unknown => {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

export const readBrowserPreferences = (): ExportPreferences => ({
  structure: readPreference("serene-structure-settings"),
  customMoods: readPreference("serene_custom_moods_v1"),
  customFactors: readPreference("serene_custom_factors_v1"),
});

/**
 * The export the app actually offers. It must fail loudly rather than return a
 * partial document that looks complete: a server error aborts, and a decryption
 * failure is reported as an incomplete export instead of being swallowed.
 */
export const collectAccountExport = async (): Promise<ExportResult> => {
  const raw = await serverExportAccount();
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    parsed = value as Record<string, unknown>;
  } catch {
    throw new Error("The server returned an unexpected export document.");
  }

  const vaultUnlocked = storage.isUnlocked;
  const syncUnlocked = personalSync.isUnlocked();
  let syncRecords: SyncedRecord[] | null = null;
  let syncError: string | null = null;
  if (syncUnlocked) {
    try {
      syncRecords = await personalSync.exportDecrypted();
    } catch (error) {
      syncError = error instanceof Error ? error.message : "decryption failed";
    }
  }

  return buildAccountExport({
    serverPayload: parsed,
    vault: {
      unlocked: vaultUnlocked,
      collections: vaultUnlocked ? (storage.allCollections() as Record<string, unknown>) : null,
    },
    sync: { unlocked: syncUnlocked, records: syncRecords, error: syncError },
    preferences: readBrowserPreferences(),
  });
};

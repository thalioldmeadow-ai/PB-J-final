/**
 * Migration of existing browser-local collections into encrypted sync records.
 *
 * Legacy storage keeps one plaintext JSON array per room. Each item with an id
 * becomes its own record; collections without stable ids become one record.
 * Record ids are deterministic, so retrying a migration never duplicates data.
 * The original localStorage copy is intentionally not removed here; the caller
 * keeps it until the uploaded records have been verified.
 */

import type { EncryptedPayload } from "./crypto";

export interface MigrationItem {
  collection: string;
  recordId: string;
  value: unknown;
}

export interface MalformedEntry {
  collection: string;
  reason: string;
}

export interface MigrationPlan {
  items: MigrationItem[];
  malformed: MalformedEntry[];
  skipped: string[];
}

export interface MigrationReport {
  discovered: number;
  encrypted: number;
  uploaded: number;
  verified: number;
  skipped: number;
  malformed: MalformedEntry[];
  errors: Array<{ collection: string; recordId: string; error: string }>;
  completed: boolean;
}

const MAX_RECORD_ID = 180;

const safeId = (value: string): string =>
  value.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, MAX_RECORD_ID) || "record";

/** Plan only; no encryption or network access happens here. */
export const planLegacyMigration = (
  collections: Record<string, unknown>,
  completedRecordIds: ReadonlySet<string> = new Set(),
): MigrationPlan => {
  const items: MigrationItem[] = [];
  const malformed: MalformedEntry[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();

  for (const [collection, value] of Object.entries(collections)) {
    if (!Array.isArray(value)) {
      malformed.push({ collection, reason: "legacy value is not an array" });
      continue;
    }
    if (value.length === 0) continue;

    const hasIds = value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        ((item as { id: string }).id || "").trim().length > 0,
    );

    if (hasIds) {
      for (const item of value) {
        const rawId = (item as { id: string }).id;
        const recordId = safeId(rawId);
        const key = `${collection}:${recordId}`;
        if (seen.has(key)) {
          malformed.push({ collection, reason: `duplicate record id ${recordId}` });
          continue;
        }
        seen.add(key);
        if (completedRecordIds.has(key)) {
          skipped.push(key);
          continue;
        }
        items.push({ collection, recordId, value: item });
      }
    } else {
      const recordId = `${collection}:legacy`;
      const key = `${collection}:${recordId}`;
      if (completedRecordIds.has(key)) {
        skipped.push(key);
        continue;
      }
      items.push({ collection, recordId: safeId(recordId), value });
    }
  }

  return { items, malformed, skipped };
};

export const emptyMigrationReport = (): MigrationReport => ({
  discovered: 0,
  encrypted: 0,
  uploaded: 0,
  verified: 0,
  skipped: 0,
  malformed: [],
  errors: [],
  completed: false,
});

/**
 * Encrypt/upload/verify each planned item. Any upload or verification failure
 * leaves `completed:false`; the caller can retry with the same deterministic
 * ids and the already-uploaded items will not duplicate.
 */
export const runLegacyMigration = async (input: {
  plan: MigrationPlan;
  encrypt: (item: MigrationItem) => Promise<EncryptedPayload>;
  upload: (item: MigrationItem, ciphertext: EncryptedPayload) => Promise<void>;
  verify: (item: MigrationItem) => Promise<boolean>;
}): Promise<MigrationReport> => {
  const report: MigrationReport = {
    ...emptyMigrationReport(),
    discovered: input.plan.items.length + input.plan.skipped.length + input.plan.malformed.length,
    skipped: input.plan.skipped.length,
    malformed: [...input.plan.malformed],
  };

  for (const item of input.plan.items) {
    let ciphertext: EncryptedPayload;
    try {
      ciphertext = await input.encrypt(item);
      report.encrypted += 1;
    } catch (error) {
      report.errors.push({
        collection: item.collection,
        recordId: item.recordId,
        error: error instanceof Error ? error.message : "encryption failed",
      });
      continue;
    }

    try {
      await input.upload(item, ciphertext);
      report.uploaded += 1;
    } catch (error) {
      report.errors.push({
        collection: item.collection,
        recordId: item.recordId,
        error: error instanceof Error ? error.message : "upload failed",
      });
      continue;
    }

    try {
      if (await input.verify(item)) report.verified += 1;
      else {
        report.errors.push({
          collection: item.collection,
          recordId: item.recordId,
          error: "verification failed",
        });
      }
    } catch (error) {
      report.errors.push({
        collection: item.collection,
        recordId: item.recordId,
        error: error instanceof Error ? error.message : "verification failed",
      });
    }
  }

  report.completed =
    report.errors.length === 0 &&
    report.encrypted === report.uploaded &&
    report.uploaded === report.verified;
  return report;
};

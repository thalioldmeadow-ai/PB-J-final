/**
 * Pure re-encryption step for key rotation.
 *
 * Rotation is deliberately record-by-record and resumable: a record is queued
 * under the new key version only after it decrypts and re-encrypts successfully.
 * Old records are never deleted by this function. If the browser closes, the
 * remaining old-version records can be found and converted on the next run.
 */

import type { EncryptedPayload } from "./crypto";

export interface RotationRecord {
  collection: string;
  recordId: string;
  ciphertext: EncryptedPayload;
  keyVersion: number;
  deletedAt: string | null;
}

export interface RotationFailure {
  collection: string;
  recordId: string;
  error: string;
}

export interface RotationReport {
  targetKeyVersion: number;
  converted: number;
  skipped: number;
  failures: RotationFailure[];
  completed: boolean;
  remaining?: number;
}

export const reencryptRecords = async (input: {
  records: ReadonlyArray<RotationRecord>;
  targetKeyVersion: number;
  decrypt: (record: RotationRecord) => Promise<unknown>;
  encrypt: (record: RotationRecord, value: unknown) => Promise<EncryptedPayload>;
  queue: (record: RotationRecord, ciphertext: EncryptedPayload) => Promise<void>;
}): Promise<RotationReport> => {
  const report: RotationReport = {
    targetKeyVersion: input.targetKeyVersion,
    converted: 0,
    skipped: 0,
    failures: [],
    completed: false,
  };

  for (const record of input.records) {
    if (record.keyVersion === input.targetKeyVersion) {
      report.skipped += 1;
      continue;
    }

    let value: unknown;
    try {
      value = await input.decrypt(record);
    } catch (error) {
      report.failures.push({
        collection: record.collection,
        recordId: record.recordId,
        error: error instanceof Error ? `decrypt: ${error.message}` : "decrypt failed",
      });
      continue;
    }

    let ciphertext: EncryptedPayload;
    try {
      ciphertext = await input.encrypt(record, value);
    } catch (error) {
      report.failures.push({
        collection: record.collection,
        recordId: record.recordId,
        error: error instanceof Error ? `encrypt: ${error.message}` : "encrypt failed",
      });
      continue;
    }

    try {
      await input.queue(record, ciphertext);
      report.converted += 1;
    } catch (error) {
      report.failures.push({
        collection: record.collection,
        recordId: record.recordId,
        error: error instanceof Error ? `queue: ${error.message}` : "queue failed",
      });
    }
  }

  report.completed = report.failures.length === 0;
  return report;
};

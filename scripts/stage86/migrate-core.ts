/**
 * Stage 8.6 migration chain runner (core).
 *
 * The deployed chain is executed one file at a time, each in its own
 * transaction, with stop-on-first-error and per-group verification. This module
 * holds the loop so it can be rehearsed against a disposable local cluster
 * without any hosted target. The hosted entry point is
 * `scripts/stage86/apply-migrations.ts`.
 *
 * Design rules:
 *   - a file's changes and its history row are separate steps: apply first,
 *                                                            record second.
 *   - a recorded version is never applied again; an unrecorded version is never
 *     assumed applied.
 *   - a failed group or file stops the chain and leaves the history exactly as
 *     far as the committed work.
 */

export interface MigrationFile {
  version: string;
  name: string;
  file: string;
  sql: string;
}

export interface GroupVerification {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ChainHooks {
  /** Runs before every file. Must throw to abort. */
  beforeEach?: (migration: MigrationFile) => Promise<void>;
  /** Commits the file's transaction. */
  apply: (migration: MigrationFile) => Promise<void>;
  /** Writes the history row for a committed file (must not re-run SQL). */
  record: (migration: MigrationFile) => Promise<void>;
  /** Runs after the last file of a group. */
  verify: (group: string, applied: MigrationFile[]) => Promise<GroupVerification[]>;
  log: (message: string) => void;
}

export const GROUPS: Array<{ label: string }> = [
  { label: "baseline schema, seed, functions, RLS (1-4)" },
  { label: "admin security and credits (5-6)" },
  { label: "phase 6 admin, analytics, credit management (7-9)" },
  { label: "privilege revokes (10-12)" },
  { label: "personal data sync (13)" },
  { label: "privilege hardening (14)" },
];

export const groupForIndex = (index: number): number => {
  if (index <= 3) return 0;
  if (index <= 5) return 1;
  if (index <= 8) return 2;
  if (index <= 11) return 3;
  if (index === 12) return 4;
  return 5;
};

export interface RunResult {
  applied: MigrationFile[];
  skipped: MigrationFile[];
  failed?: { file: string; error: string };
  verifications: GroupVerification[];
}

export class ChainStop extends Error {
  constructor(
    message: string,
    readonly file?: string,
  ) {
    super(message);
    this.name = "ChainStop";
  }
}

/**
 * Apply pending migrations in order. Each file is committed by `hooks.apply`
 * (which owns the transaction) and only then recorded. A failure throws
 * ChainStop after the current file has been rolled back by its own hook.
 */
export const runChain = async (
  files: MigrationFile[],
  recorded: Set<string>,
  hooks: ChainHooks,
): Promise<RunResult> => {
  const pending = files.filter((file) => !recorded.has(file.version));
  const skipped = files.filter((file) => recorded.has(file.version));
  const applied: MigrationFile[] = [];
  const verifications: GroupVerification[] = [];
  let currentGroup = -1;

  if (skipped.length > 0) {
    hooks.log(`Already recorded (will not re-run): ${skipped.map((file) => file.version).join(", ")}`);
  }
  if (pending.length === 0) {
    hooks.log("No pending migrations: every local version is already in the migration history.");
  }

  for (const [index, migration] of files.entries()) {
    const group = groupForIndex(index);
    if (group !== currentGroup && applied.length > 0) {
      verifications.push(...(await hooks.verify(GROUPS[currentGroup].label, applied)));
      const failed = verifications.filter((check) => !check.ok);
      if (failed.length > 0) {
        throw new ChainStop(
          `verification failed for ${GROUPS[currentGroup].label}: ${failed
            .map((check) => check.name)
            .join("; ")}`,
        );
      }
    }
    currentGroup = group;

    if (recorded.has(migration.version)) continue;

    hooks.log(`applying ${migration.file}`);
    await hooks.beforeEach?.(migration);
    try {
      await hooks.apply(migration);
    } catch (error) {
      throw new ChainStop(error instanceof Error ? error.message : String(error), migration.file);
    }
    await hooks.record(migration);
    applied.push(migration);
  }

  if (applied.length > 0) {
    verifications.push(...(await hooks.verify(GROUPS[currentGroup].label, applied)));
    const failed = verifications.filter((check) => !check.ok);
    if (failed.length > 0) {
      throw new ChainStop(
        `verification failed for ${GROUPS[currentGroup].label}: ${failed
          .map((check) => check.name)
          .join("; ")}`,
      );
    }
  }

  return { applied, skipped, verifications };
};

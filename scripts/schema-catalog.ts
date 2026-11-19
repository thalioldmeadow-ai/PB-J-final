/**
 * Public-schema catalog snapshot and comparison.
 *
 * The expectation is not a hand-maintained list: it is the migration chain
 * replayed into an empty embedded PostgreSQL schema. The same snapshot queries
 * then read the hosted database, so a difference means the hosted schema and a
 * clean replay of `supabase/migrations` disagree about columns, keys,
 * constraints, relationships, indexes, triggers, functions or sequences.
 *
 * Privileges and RLS policies are deliberately out of scope; `verify-rls-catalog`
 * owns those.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type Query = <T extends Record<string, unknown> = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<T[]>;

export interface SchemaSnapshot {
  tables: string[];
  columns: Array<{ table: string; column: string; type: string; notNull: boolean; generated: string }>;
  constraints: Array<{ table: string; type: string; definition: string }>;
  indexes: Array<{ table: string; name: string; definition: string }>;
  functions: Array<{ signature: string; bodyHash: string }>;
  triggers: Array<{ table: string; name: string; definition: string }>;
  sequences: string[];
}

export interface SchemaArea {
  area: string;
  ok: boolean;
  expected: number;
  actual: number;
  differences: string[];
}

export interface SchemaComparison {
  ok: boolean;
  areas: SchemaArea[];
}

/**
 * The minimum Supabase-shaped environment the migration chain expects: the
 * `auth` schema, `auth.uid()` and the three API roles. Identity, not data.
 */
export const SCHEMA_BOOTSTRAP = `
  create schema if not exists auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text,
    raw_user_meta_data jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
  );
  create or replace function auth.uid()
  returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  end $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
`;

const normalizeSql = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();

const bodyHash = (value: string): string =>
  crypto.createHash("sha256").update(normalizeSql(value)).digest("hex").slice(0, 16);

export const snapshotPublicSchema = async (query: Query): Promise<SchemaSnapshot> => {
  const tables = (
    await query<{ table_name: string }>(`
      select c.relname as table_name
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p')
       order by c.relname
    `)
  ).map((row) => row.table_name);

  const columns = (
    await query<{ table_name: string; column_name: string; data_type: string; not_null: boolean; generated: string }>(`
      select c.relname as table_name,
             a.attname as column_name,
             format_type(a.atttypid, a.atttypmod) as data_type,
             a.attnotnull as not_null,
             coalesce(a.attgenerated, '') as generated
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid
       where n.nspname = 'public' and c.relkind in ('r', 'p')
         and a.attnum > 0 and not a.attisdropped
       order by c.relname, a.attname
    `)
  ).map((row) => ({
    table: row.table_name,
    column: row.column_name,
    type: row.data_type,
    notNull: row.not_null === true,
    generated: String(row.generated || ""),
  }));

  const constraints = (
    await query<{ table_name: string; constraint_type: string; definition: string }>(`
      select c.relname as table_name,
             con.contype::text as constraint_type,
             pg_get_constraintdef(con.oid) as definition
        from pg_constraint con
        join pg_class c on c.oid = con.conrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and con.contype in ('p', 'u', 'f', 'c')
       order by c.relname, con.contype, 3
    `)
  ).map((row) => ({
    table: row.table_name,
    type: row.constraint_type,
    definition: row.definition,
  }));

  const indexes = (
    await query<{ table_name: string; index_name: string; definition: string }>(`
      select tablename as table_name, indexname as index_name, indexdef as definition
        from pg_indexes
       where schemaname = 'public'
       order by tablename, indexname
    `)
  ).map((row) => ({
    table: row.table_name,
    name: row.index_name,
    definition: row.definition,
  }));

  const functions = (
    await query<{ function_name: string; arguments: string; result_type: string; body: string }>(`
      select p.proname as function_name,
             pg_get_function_identity_arguments(p.oid) as arguments,
             pg_get_function_result(p.oid) as result_type,
             p.prosrc as body
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
       order by p.proname, 2
    `)
  ).map((row) => ({
    signature: `${row.function_name}(${row.arguments}) -> ${row.result_type}`,
    bodyHash: bodyHash(row.body),
  }));

  const triggers = (
    await query<{ table_name: string; trigger_name: string; definition: string }>(`
      select c.relname as table_name, t.tgname as trigger_name, pg_get_triggerdef(t.oid) as definition
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and not t.tgisinternal
       order by c.relname, t.tgname
    `)
  ).map((row) => ({
    table: row.table_name,
    name: row.trigger_name,
    definition: row.definition,
  }));

  const sequences = (
    await query<{ sequence_name: string }>(`
      select c.relname as sequence_name
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'S'
       order by c.relname
    `)
  ).map((row) => row.sequence_name);

  return { tables, columns, constraints, indexes, functions, triggers, sequences };
};

const multisetDiff = (expected: string[], actual: string[]): string[] => {
  const count = (values: string[]) => {
    const counts = new Map<string, number>();
    for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
    return counts;
  };
  const expectedCounts = count(expected);
  const actualCounts = count(actual);
  const differences: string[] = [];
  for (const [value, wanted] of expectedCounts) {
    const found = actualCounts.get(value) || 0;
    if (found < wanted) differences.push(`missing: ${value}${wanted > 1 ? ` (x${wanted - found})` : ""}`);
  }
  for (const [value, found] of actualCounts) {
    const wanted = expectedCounts.get(value) || 0;
    if (found > wanted) differences.push(`unexpected: ${value}${wanted > 0 ? ` (x${found - wanted})` : ""}`);
  }
  return differences.sort();
};

const area = (name: string, expected: string[], actual: string[]): SchemaArea => {
  const differences = multisetDiff(expected, actual);
  return {
    area: name,
    ok: differences.length === 0,
    expected: expected.length,
    actual: actual.length,
    differences,
  };
};

const columnKey = (row: SchemaSnapshot["columns"][number]): string =>
  `${row.table}.${row.column} ${normalizeSql(row.type)}${row.notNull ? " not null" : " null"}${
    row.generated ? ` generated (${row.generated})` : ""
  }`;

const constraintKey = (row: SchemaSnapshot["constraints"][number]): string =>
  `${row.table} ${normalizeSql(row.definition)}`;

export const diffSchema = (expected: SchemaSnapshot, actual: SchemaSnapshot): SchemaComparison => {
  const areas: SchemaArea[] = [
    area("Public tables", expected.tables, actual.tables),
    area("Columns, types and nullability", expected.columns.map(columnKey), actual.columns.map(columnKey)),
    area(
      "Primary, unique and check constraints",
      expected.constraints.filter((row) => row.type !== "f").map(constraintKey),
      actual.constraints.filter((row) => row.type !== "f").map(constraintKey),
    ),
    area(
      "Foreign keys and delete rules",
      expected.constraints.filter((row) => row.type === "f").map(constraintKey),
      actual.constraints.filter((row) => row.type === "f").map(constraintKey),
    ),
    area("Indexes", expected.indexes.map((row) => `${row.table} ${row.definition}`), actual.indexes.map((row) => `${row.table} ${row.definition}`)),
    area(
      "Triggers",
      expected.triggers.map((row) => `${row.table} ${row.definition}`),
      actual.triggers.map((row) => `${row.table} ${row.definition}`),
    ),
    area(
      "Functions and signatures",
      expected.functions.map((row) => row.signature),
      actual.functions.map((row) => row.signature),
    ),
    area("Sequences", expected.sequences, actual.sequences),
  ];

  // A matching signature is not enough: a hosted function body that drifted from
  // the repository would change behaviour while every catalog check above passed.
  const expectedBodies = new Map(expected.functions.map((row) => [row.signature, row.bodyHash]));
  const functionArea = areas.find((entry) => entry.area === "Functions and signatures");
  for (const row of actual.functions) {
    const wanted = expectedBodies.get(row.signature);
    if (wanted && wanted !== row.bodyHash) {
      functionArea?.differences.push(`body changed: ${row.signature} (replay ${wanted}, hosted ${row.bodyHash})`);
    }
  }
  if (functionArea && functionArea.differences.length > 0) {
    functionArea.differences.sort();
    functionArea.ok = false;
  }

  return { ok: areas.every((entry) => entry.ok), areas };
};

export const migrationFiles = (directory = path.join(process.cwd(), "supabase", "migrations")): string[] =>
  fs
    .readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort();

/**
 * Replay the migration chain into a fresh embedded PostgreSQL schema and
 * snapshot it. This is the expectation the hosted database is compared against.
 */
export const replaySchema = async (
  directory = path.join(process.cwd(), "supabase", "migrations"),
): Promise<{ snapshot: SchemaSnapshot; files: string[] }> => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  try {
    const query: Query = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      ((await db.query(sql, params as never[])).rows || []) as T[];
    await db.exec(SCHEMA_BOOTSTRAP);
    const files = migrationFiles(directory);
    for (const name of files) {
      await db.exec(fs.readFileSync(path.join(directory, name), "utf8"));
    }
    return { snapshot: await snapshotPublicSchema(query), files };
  } finally {
    await db.close().catch(() => undefined);
  }
};

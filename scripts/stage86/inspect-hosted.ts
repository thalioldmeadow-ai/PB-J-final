/**
 * Read-only Stage 8.6 hosted database probe.
 *
 * Loads only `.env.stage86-test`, validates the disposable target, requires the
 * exact per-command confirmation, then opens a read-only transaction. It never
 * prints credentials or connection strings and never writes.
 */

import pg from "pg";
import {
  loadStage86Target,
  requireTargetConfirmation,
} from "./target";

const target = loadStage86Target();
requireTargetConfirmation(target);

const connectionString = (process.env.SUPABASE_DB_URL || "").trim();
if (!connectionString) throw new Error("SUPABASE_DB_URL is required");

const client = new pg.Client({
  connectionString,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
  application_name: "pbj-stage86-inspect",
});

const query = async <T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> => (await client.query<T>(sql, params as never[])).rows;

const main = async () => {
  await client.connect();
  await client.query("begin transaction read only");

  try {
    const identity = (
      await query(`
        select current_database() as database,
               current_user as db_user,
               session_user as session_user,
               current_setting('server_version') as server_version,
               current_setting('server_version_num') as server_version_num,
               current_setting('server_encoding') as server_encoding,
               inet_server_addr()::text as server_address,
               inet_server_port() as server_port,
               current_setting('transaction_read_only') as transaction_read_only
      `)
    )[0];

    const schemas = (
      await query(`
        select nspname
          from pg_namespace
         where nspname in ('auth', 'public', 'supabase_migrations')
         order by nspname
      `)
    ).map((row) => row.nspname);

    const relations = (
      await query(`
        select n.nspname as schema_name, c.relname as relation_name,
               c.relkind as relation_kind, c.relrowsecurity as rls_enabled
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
         where (n.nspname = 'public' and c.relname in (
                 'profiles', 'vault_records',
                 'vault_key_wraps', 'vault_devices', 'vault_sync_operations'
               ))
            or (n.nspname = 'supabase_migrations' and c.relname = 'schema_migrations')
         order by n.nspname, c.relname
      `)
    );

    const publicTableCount = (
      await query(`
        select count(*)::int as count
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind in ('r', 'p')
      `)
    )[0].count;

    const authUsersExists = relations.some(
      (row) => row.schema_name === "auth" && row.relation_name === "users",
    );
    const visibleRelationNames = new Set(
      relations.map((row) => `${row.schema_name}.${row.relation_name}`),
    );

    let authUserCount: number | null = null;
    if (visibleRelationNames.has("public.profiles") || schemas.includes("auth")) {
      const authUsers = await query<{ exists: string | null }>(
        "select to_regclass('auth.users')::text as exists",
      );
      if (authUsers[0]?.exists) {
        authUserCount = (
          await query<{ count: number }>("select count(*)::int as count from auth.users")
        )[0].count;
      }
    }

    let profileCount: number | null = null;
    if (visibleRelationNames.has("public.profiles")) {
      profileCount = (
        await query<{ count: number }>("select count(*)::int as count from public.profiles")
      )[0].count;
    }

    let vaultRecordCount: number | null = null;
    if (visibleRelationNames.has("public.vault_records")) {
      vaultRecordCount = (
        await query<{ count: number }>("select count(*)::int as count from public.vault_records")
      )[0].count;
    }

    const migrationTableExists = visibleRelationNames.has(
      "supabase_migrations.schema_migrations",
    );
    let migrationColumns: string[] = [];
    let migrationRows: Array<{ version: string; name: string | null }> = [];
    if (migrationTableExists) {
      migrationColumns = (
        await query<{ column_name: string }>(`
          select column_name
            from information_schema.columns
           where table_schema = 'supabase_migrations'
             and table_name = 'schema_migrations'
           order by ordinal_position
        `)
      ).map((row) => row.column_name);
      migrationRows = await query<{ version: string; name: string | null }>(`
        select version::text, ${migrationColumns.includes("name") ? "name::text" : "null::text"} as name
          from supabase_migrations.schema_migrations
         order by version
      `);
    }

    const syncPolicies = (
      await query(`
        select tablename, policyname, cmd, roles::text[] as roles
          from pg_policies
         where schemaname = 'public'
           and tablename in ('vault_key_wraps', 'vault_devices', 'vault_sync_operations')
         order by tablename, policyname
      `)
    );

    const syncGrants = (
      await query(`
        select table_name, grantee,
               string_agg(distinct privilege_type, ',' order by privilege_type) as privileges
          from information_schema.role_table_grants
         where table_schema = 'public'
           and table_name in ('vault_key_wraps', 'vault_devices', 'vault_sync_operations')
           and grantee in ('anon', 'authenticated')
         group by table_name, grantee
         order by table_name, grantee
      `)
    );

    const syncTables = relations
      .filter((row) => row.schema_name === "public" && String(row.relation_name).startsWith("vault_"))
      .map((row) => row.relation_name);

    console.log(JSON.stringify({
      target: {
        url: target.url,
        ref: target.projectRef,
      },
      identity,
      schemas,
      publicTableCount,
      authUserCount,
      profileCount,
      vaultRecordCount,
      migrationTableExists,
      migrationColumns,
      appliedMigrationVersions: migrationRows,
      syncTables,
      syncPolicies,
      syncGrants,
      readOnly: true,
    }, null, 2));
  } finally {
    await client.query("rollback").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
};

main().catch((error) => {
  console.error(`Hosted inspect failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

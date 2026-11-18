/**
 * Per-group catalog verification for the Stage 8.6 migration chain.
 *
 * Each group asserts the objects and privileges that group is responsible for,
 * so a partially applied chain stops at the boundary instead of continuing to
 * the next group. Queries only read the catalog and are safe in a transaction.
 *
 * The checks are deliberately about *design* facts recorded in the migrations:
 * tables present with RLS, the append-only trigger, the phase 6 RPCs, the
 * revoked TRUNCATE/MAINTAIN, the sync policies, and the full migration-14
 * privilege matrix (functions, default ACLs, sequences, ledger grants).
 *
 * Group boundaries follow ownership: migration 13 cannot remove the ledger's
 * UPDATE/DELETE on a hosted project, because those come from Supabase's platform
 * default table ACL and are revoked by migration 14. So group 13 asserts only
 * what migration 13 owns, and the ledger grant matrix belongs to group 14.
 */

import { GROUPS, type GroupVerification } from "./migrate-core";

export type Query = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

const check = async (query: Query, name: string, sql: string): Promise<GroupVerification> => {
  try {
    const row = (await query<{ ok: boolean; detail: string | null }>(sql))[0];
    return { name, ok: row?.ok === true, detail: row?.detail ? String(row.detail) : undefined };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
};

const count = (query: Query, sql: string, expected: number, label: string): Promise<GroupVerification> =>
  check(
    query,
    label,
    `select coalesce((select ${sql}) = ${expected}, false) as ok, (select ${sql})::text as detail`,
  );

const tablesWithRls = (query: Query, names: string[]): Promise<GroupVerification> =>
  check(
    query,
    `tables exist and have RLS: ${names.join(", ")}`,
    `select coalesce(bool_and(c.relrowsecurity), false) as ok,
            string_agg(c.relname || ':' || c.relrowsecurity::text, ', ' order by c.relname) as detail
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = any (array[${names.map((name) => `'${name}'`).join(",")}])
        and c.relkind = 'r'
     having count(*) = ${names.length}`,
  );

export const verifyGroup = async (query: Query, group: string): Promise<GroupVerification[]> => {
  const index = GROUPS.findIndex((entry) => entry.label === group);
  const results: GroupVerification[] = [];

  if (index === 0) {
    results.push(await tablesWithRls(query, ["profiles", "wallets", "subscriptions", "credit_transactions", "vault_records"]));
    results.push(
      await count(
        query,
        "count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'is_admin'",
        1,
        "is_admin() exists",
      ),
    );
  }

  if (index === 1) {
    results.push(await tablesWithRls(query, ["admin_users", "admin_audit_log"]));
    results.push(
      await count(
        query,
        "count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relname = 'admin_audit_log' and t.tgname = 'admin_audit_log_append_only' and not t.tgisinternal",
        1,
        "admin_audit_log has its append-only trigger",
      ),
    );
    results.push(
      await count(
        query,
        "count(*) from information_schema.columns where table_schema = 'public' and table_name = 'credit_transactions' and column_name = 'balance_before'",
        1,
        "credit_transactions.balance_before exists",
      ),
    );
  }

  if (index === 2) {
    results.push(
      await count(
        query,
        "count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('admin_supabase_overview','admin_ai_analytics','admin_credit_management','admin_credit_adjustment')",
        4,
        "the phase 6 admin RPCs exist",
      ),
    );
  }

  if (index === 3) {
    results.push(
      await count(
        query,
        "count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee = 'authenticated' and privilege_type = 'TRUNCATE'",
        0,
        "authenticated holds no TRUNCATE",
      ),
    );
    results.push(
      await count(
        query,
        "count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon','authenticated') and privilege_type = 'MAINTAIN'",
        0,
        "no MAINTAIN for the API roles",
      ),
    );
  }

  if (index === 4) {
    results.push(await tablesWithRls(query, ["vault_key_wraps", "vault_devices", "vault_sync_operations"]));
    results.push(
      await count(
        query,
        "count(*) from pg_policies where schemaname = 'public' and tablename in ('vault_key_wraps','vault_devices','vault_sync_operations')",
        10,
        "ten sync owner policies",
      ),
    );
    results.push(
      await count(
        query,
        "count(*) from information_schema.role_table_grants where table_schema = 'public' and table_name in ('vault_key_wraps','vault_devices','vault_sync_operations') and grantee = 'anon'",
        0,
        "anon holds nothing on the sync tables",
      ),
    );
  }

  if (index === 5) {
    results.push(
      await count(
        query,
        "count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'EXECUTE')",
        0,
        "no function is anon-executable",
      ),
    );
    results.push(
      await check(
        query,
        "authenticated can execute only is_admin()",
        `select coalesce(bool_and(p.proname = 'is_admin'), true) as ok,
                string_agg(p.proname, ', ' order by p.proname) as detail
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and has_function_privilege('authenticated', p.oid, 'EXECUTE')`,
      ),
    );
    results.push(
      await check(
        query,
        "service_role can execute every public function",
        `select coalesce(bool_and(has_function_privilege('service_role', p.oid, 'EXECUTE')), false) as ok,
                count(*)::text as detail
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'`,
      ),
    );
    results.push(
      await check(
        query,
        "the sync ledger is select + insert for authenticated",
        `select coalesce(
                  (select count(*) from information_schema.role_table_grants
                    where table_schema = 'public' and table_name = 'vault_sync_operations'
                      and grantee = 'authenticated' and privilege_type in ('SELECT','INSERT')) = 2
              and (select count(*) from information_schema.role_table_grants
                    where table_schema = 'public' and table_name = 'vault_sync_operations'
                      and grantee = 'authenticated' and privilege_type not in ('SELECT','INSERT')) = 0,
                false) as ok,
               (select string_agg(privilege_type, ',' order by privilege_type)
                  from information_schema.role_table_grants
                 where table_schema = 'public' and table_name = 'vault_sync_operations'
                   and grantee = 'authenticated') as detail`,
      ),
    );
    results.push(
      await count(
        query,
        "count(*) from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace cross join lateral aclexplode(d.defaclacl) a left join pg_roles r on r.oid = a.grantee where n.nspname = 'public' and d.defaclrole = 'postgres'::regrole and d.defaclobjtype = 'f' and coalesce(r.rolname, 'PUBLIC') in ('anon','authenticated','PUBLIC') and a.privilege_type = 'EXECUTE'",
        0,
        "the postgres function default ACL grants no API role",
      ),
    );
    results.push(
      await count(
        query,
        "count(*) from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace cross join lateral aclexplode(d.defaclacl) a left join pg_roles r on r.oid = a.grantee where n.nspname = 'public' and d.defaclrole = 'postgres'::regrole and d.defaclobjtype = 'r' and (coalesce(r.rolname, 'PUBLIC') = 'anon' or (r.rolname = 'authenticated' and a.privilege_type in ('INSERT','UPDATE','DELETE')))",
        0,
        "the table default ACL gives anon nothing and authenticated no writes",
      ),
    );
    results.push(
      await count(
        query,
        "count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'S' and (has_sequence_privilege('anon', c.oid, 'USAGE') or has_sequence_privilege('authenticated', c.oid, 'USAGE'))",
        0,
        "no API role can use a public sequence",
      ),
    );
  }

  return results;
};

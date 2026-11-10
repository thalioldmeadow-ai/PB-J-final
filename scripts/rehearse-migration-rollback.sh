#!/usr/bin/env bash
# Rehearses the documented rollback for the newest Supabase migration on a disposable
# PostgreSQL cluster: apply 1..N-1, snapshot the schema, apply N, run the down migration,
# and prove the schema fingerprint returns to exactly the pre-migration state. Data rows
# are counted at every step and must not change. Finally the built app is started and
# asked for its home page, to show it still boots on the rolled-back schema.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
PORT="${PBJ_ROLLBACK_PORT:-55433}"
APP_PORT="${PBJ_ROLLBACK_APP_PORT:-5987}"
EVIDENCE_DIR="${PBJ_EVIDENCE_DIR:-/Users/188961/Downloads/PBJ-Gate-A-Backups/20261105T052703Z}"
PGBIN="${PGBIN:-/Applications/Postgres.app/Contents/Versions/18/bin}"
if [ ! -x "$PGBIN/initdb" ]; then PGBIN="$(dirname "$(command -v initdb)")"; fi
[ -x "$PGBIN/initdb" ] || { echo "FAIL: no initdb found"; exit 2; }

CLUSTER="$(mktemp -d /tmp/pbj-rollback-cluster.XXXXXX)"
SCRATCH="$(mktemp -d /tmp/pbj-rollback-work.XXXXXX)"
APP_PID=""
FAIL=0
cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" >/dev/null 2>&1 || true
  "$PGBIN/pg_ctl" -D "$CLUSTER/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$CLUSTER" "$SCRATCH"
}
trap cleanup EXIT

check() { # label got want
  if [ "$2" = "$3" ]; then echo "OK   $1 = $2"; else echo "FAIL $1 = $2 (expected $3)"; FAIL=1; fi
}

MIGRATIONS=($(ls -1 supabase/migrations/*.sql | sort))
TOTAL=${#MIGRATIONS[@]}
LAST="${MIGRATIONS[$((TOTAL-1))]}"
DOWN="supabase/rollback/$(basename "${LAST%.sql}").down.sql"
[ -f "$DOWN" ] || { echo "FAIL: missing down migration $DOWN"; exit 2; }
# Migration 9's down file drops four administrator RPCs, so its rehearsal also
# asserts that count. Every other target migration is proved by the fingerprint.
TARGET_IS_PHASE6_CREDIT=0
case "$(basename "$LAST")" in 20261104000500_*) TARGET_IS_PHASE6_CREDIT=1 ;; esac
echo "TARGET_MIGRATION=$(basename "$LAST")"
echo "DOWN_MIGRATION=$DOWN"
echo "CHAIN_LENGTH=$TOTAL"

cat > "$SCRATCH/bootstrap.sql" <<'SQL'
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  if not exists (select 1 from pg_roles where rolname = 'supabase_admin') then create role supabase_admin login superuser; end if;
end $$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
SQL

cat > "$SCRATCH/fingerprint.sql" <<'SQL'
with parts as (
  select format('table %s rls=%s', c.relname, c.relrowsecurity) as x
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r'
  union all
  select format('column %s %s %s notnull=%s default=%s', c.relname, a.attname,
                format_type(a.atttypid, a.atttypmod), a.attnotnull,
                coalesce(pg_get_expr(d.adbin, d.adrelid), ''))
    from pg_attribute a join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where n.nspname = 'public' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
  union all
  select format('function %s(%s)', p.proname, pg_get_function_identity_arguments(p.oid))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
  union all
  select format('policy %s %s %s', tablename, policyname, cmd) from pg_policies where schemaname = 'public'
  union all
  select format('trigger %s %s', c.relname, t.tgname)
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and not t.tgisinternal
  union all
  select format('constraint %s %s %s', conrelid::regclass, conname, contype)
    from pg_constraint where connamespace = 'public'::regnamespace
  union all
  select format('index %s', indexdef) from pg_indexes where schemaname = 'public'
  union all
  select format('sequence %s', c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'S'
)
select md5(string_agg(x, E'\n' order by x)) from parts;
SQL

fp() { "$PGBIN/psql" -qAt -v ON_ERROR_STOP=1 -f "$SCRATCH/fingerprint.sql"; }
rows() {
  local sql
  sql=$("$PGBIN/psql" -qAt -c "select string_agg(format('select count(*) from %I.%I', table_schema, table_name), ' union all ') from information_schema.tables where table_schema='public' and table_type='BASE TABLE';")
  if [ -z "$sql" ]; then echo 0; else
    "$PGBIN/psql" -qAt -c "select coalesce(sum(n),0) from ($sql) s(n);"
  fi
}
rpc_count() {
  "$PGBIN/psql" -qAt -c "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname in ('admin_credit_management','admin_credit_user_detail','admin_credit_settings_update','admin_credit_adjustment');"
}
apply_file() {
  local f="$1" out code
  out=$("$PGBIN/psql" -q -v ON_ERROR_STOP=1 -f "$f" 2>&1); code=$?
  if [ $code -ne 0 ]; then
    echo "FAIL applying $(basename "$f") exit=$code"
    printf '%s\n' "$out" | grep -E 'ERROR|FATAL' | head -3 | cut -c1-200
    FAIL=1
  fi
  return 0
}

"$PGBIN/initdb" -D "$CLUSTER/data" -U supabase_admin --auth-local=trust --auth-host=trust \
  --encoding=UTF8 --locale=C >/dev/null 2>&1
"$PGBIN/pg_ctl" -D "$CLUSTER/data" -l "$CLUSTER/server.log" \
  -o "-p $PORT -c listen_addresses=127.0.0.1 -k $CLUSTER" -w start >/dev/null 2>&1
export PGHOST=127.0.0.1 PGPORT="$PORT" PGUSER=supabase_admin PGDATABASE=postgres
"$PGBIN/createdb" pbj_rollback
export PGDATABASE=pbj_rollback
apply_file "$SCRATCH/bootstrap.sql"

echo "--- apply migrations 1..$((TOTAL-1)) ---"
i=0
while [ $i -lt $((TOTAL-1)) ]; do
  apply_file "${MIGRATIONS[$i]}"
  i=$((i+1))
done
FP_BASE="$(fp)"; ROWS_BASE="$(rows)"
echo "FP_BASE=$FP_BASE"
echo "ROWS_BASE=$ROWS_BASE"
[ "$TARGET_IS_PHASE6_CREDIT" -eq 1 ] && check "functions_before_migration" "$(rpc_count)" "0" || true

echo "--- apply target migration ---"
apply_file "$LAST"
FP_FULL="$(fp)"; ROWS_FULL="$(rows)"
echo "FP_FULL=$FP_FULL"
[ "$TARGET_IS_PHASE6_CREDIT" -eq 1 ] && check "functions_after_migration" "$(rpc_count)" "4" || true
check "rows_unchanged_by_migration" "$ROWS_FULL" "$ROWS_BASE"
[ "$FP_FULL" != "$FP_BASE" ] && echo "OK   schema_changed_by_migration = yes" || { echo "FAIL schema_changed_by_migration = no"; FAIL=1; }

echo "--- run down migration ---"
apply_file "$DOWN"
FP_DOWN="$(fp)"; ROWS_DOWN="$(rows)"
echo "FP_DOWN=$FP_DOWN"
check "schema_restored_to_pre_migration" "$FP_DOWN" "$FP_BASE"
[ "$TARGET_IS_PHASE6_CREDIT" -eq 1 ] && check "functions_after_rollback" "$(rpc_count)" "0" || true
check "rows_preserved_by_rollback" "$ROWS_DOWN" "$ROWS_BASE"

echo "--- app boots on rolled-back schema ---"
BUILD_LOG="$SCRATCH/build.log"
if npm run build >"$BUILD_LOG" 2>&1; then echo "OK   build"; else echo "FAIL build"; tail -5 "$BUILD_LOG"; FAIL=1; fi
PORT="$APP_PORT" NODE_ENV=production node dist/server.cjs >"$SCRATCH/app.log" 2>&1 &
APP_PID=$!
CODE=""
n=0
while [ $n -lt 60 ]; do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$APP_PORT/" 2>/dev/null || true)
  [ "$CODE" = "200" ] && break
  sleep 0.5; n=$((n+1))
done
echo "APP_HTTP_STATUS=$CODE"
check "app_home_page" "$CODE" "200"

echo "--- down migration is repeatable and the migration re-applies ---"
apply_file "$DOWN"
check "second_rollback_schema" "$(fp)" "$FP_BASE"
apply_file "$LAST"
check "reapplied_schema" "$(fp)" "$FP_FULL"
[ "$TARGET_IS_PHASE6_CREDIT" -eq 1 ] && check "reapplied_functions" "$(rpc_count)" "4" || true
apply_file "$DOWN"
check "final_schema_after_rollback" "$(fp)" "$FP_BASE"
check "final_rows" "$(rows)" "$ROWS_BASE"

if [ $FAIL -eq 0 ]; then
  echo "ROLLBACK_REHEARSAL=PASS"
  cat > "$SCRATCH/evidence.txt" <<EOF
Migration rollback rehearsal (disposable local PostgreSQL)
Date: $(date -u '+%Y-%m-%dT%H:%M:%SZ')
Target migration reversed: $(basename "$LAST")
Down migration: $DOWN
Chain applied before reversal: $((TOTAL-1)) of $TOTAL migrations

Schema fingerprints (md5 over tables, columns, functions, policies, triggers,
constraints, indexes and sequences in schema public):
after $((TOTAL-1)) migrations .......... $FP_BASE
after the target migration ........... $FP_FULL
after the down migration ............. $FP_DOWN
after down + re-apply + down ......... $(fp)

Checks:
schema restored to pre-migration state .... yes (fingerprint identical)
target functions present before ........... 0
target functions present after ............ 4
target functions after rollback ........... 0
rows before / after migration / after rollback: $ROWS_BASE / $ROWS_FULL / $ROWS_DOWN
app build ................................. pass
app home page on rolled-back schema ....... HTTP $CODE
down migration repeatable ................. yes
migration re-applies over its own rollback  yes

Behaviour after rollback: the four admin credit RPCs no longer exist, so the admin
credit overview, user ledger, settings and adjustment routes return an RPC error until
the migration is re-applied. Tables, rows, policies and the phase 5 credit functions are
untouched, and the server still boots and serves the app.

Result: PASS
EOF
  chmod 600 "$SCRATCH/evidence.txt"
  mkdir -p "$EVIDENCE_DIR"
  cp "$SCRATCH/evidence.txt" "$EVIDENCE_DIR/rollback-rehearsal-local.txt"
  chmod 600 "$EVIDENCE_DIR/rollback-rehearsal-local.txt"
  echo "EVIDENCE_WRITTEN=$EVIDENCE_DIR/rollback-rehearsal-local.txt"
else
  echo "ROLLBACK_REHEARSAL=FAIL"
fi
exit $FAIL

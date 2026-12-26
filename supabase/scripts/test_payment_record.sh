#!/usr/bin/env bash
# Tests migration 20261226000000 (customer_payments follows its order, B56) on a
# throwaway Postgres that it creates, starts and removes. Needs a local Postgres
# 15+ (brew install postgresql@17); touches no other database.
#   supabase/scripts/test_payment_record.sh             with the fix: all pass
#   supabase/scripts/test_payment_record.sh --without   before it: shows the bug
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[ -d /opt/homebrew/opt/postgresql@17/bin ] && PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"
fix=true; [ "${1:-}" = "--without" ] && fix=false
dir="$(mktemp -d /tmp/nn-pg.XXXXXX)"
trap 'pg_ctl -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
initdb -D "$dir/data" -U postgres -A trust --no-sync >/dev/null
pg_ctl -D "$dir/data" -o "-k $dir -c listen_addresses='' -c fsync=off" -l "$dir/log" -w start >/dev/null
psql -X -q -h "$dir" -U postgres -d postgres -v with_fix="$fix" -f "$here/test_payment_record.sql"

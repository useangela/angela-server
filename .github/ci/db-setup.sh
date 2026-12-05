#!/usr/bin/env bash
# Bring a bare Postgres to angela's schema: the Supabase stub, every migration
# in order, then the seed. Stops at the first error.
#   usage: .github/ci/db-setup.sh <database_url>
set -euo pipefail
url="$1"
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../.."
psql "$url" -v ON_ERROR_STOP=1 -q -f "$here/supabase-stub.sql"
for f in "$root"/supabase/migrations/*.sql; do
  echo "migrate $(basename "$f")"
  psql "$url" -v ON_ERROR_STOP=1 -q -f "$f"
done
psql "$url" -v ON_ERROR_STOP=1 -q -f "$root/supabase/seed.sql"

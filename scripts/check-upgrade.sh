#!/usr/bin/env bash
# Updates a database of the previous release to this tree, as `harmony update` does, and checks
# the result against a fresh install of this tree.
#
#   1. Builds the previous release with its own self-host/bootstrap.sh, and this tree from empty,
#      side by side.
#   2. Loads rows the previous release accepts that later migrations rewrite
#      (scripts/test-db/upgrade-seed.sql).
#   3. Runs this tree's self-host/bootstrap.sh --migrations-only: every pending migration applies
#      and is recorded. The rows read as scripts/test-db/upgrade-assert.sql states, and the
#      catalog (scripts/test-db/catalog.sql) equals the fresh install's.
#   4. Applies every migration newer than the previous release a second time, one file at a time
#      as bootstrap.sh applies them: each succeeds and leaves no routine the fresh install lacks.
#      Rows and catalog are checked again.
#
# PREV_RELEASE names the release tag; default the highest vX.Y.Z tag not at HEAD. Its commit must
# be present: git fetch --no-tags --depth=1 origin refs/tags/v1.9.9:refs/tags/v1.9.9
#
#   check-upgrade.sh          build, update, assert
#   check-upgrade.sh --keep   leave both containers up
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${SUPABASE_PG_IMAGE:-supabase/postgres:15.8.1.060}"
CONTAINER="${CONTAINER_NAME:-harmony-upgrade}"
FRESH="$CONTAINER-fresh"
KEEP="${KEEP_CONTAINER:-0}"

[ "${1:-}" = "--keep" ] && KEEP=1

log() { printf '\033[36m==>\033[0m %s\n' "$*"; }
err() { printf '\033[31mFAIL\033[0m %s\n' "$*" >&2; }

PREV="${PREV_RELEASE:-}"
if [ -z "$PREV" ]; then
  at_head="$(git -C "$ROOT" tag --points-at HEAD)"
  PREV="$(git -C "$ROOT" tag -l 'v[0-9]*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' |
          grep -vxF -e "${at_head:-^}" | head -1 || true)"
fi
[ -n "$PREV" ] || { err "no release tag; fetch one: git fetch --no-tags --depth=1 origin refs/tags/vX.Y.Z:refs/tags/vX.Y.Z"; exit 1; }
git -C "$ROOT" rev-parse -q --verify "$PREV^{commit}" >/dev/null ||
  { err "$PREV is not present; git fetch --no-tags --depth=1 origin refs/tags/$PREV:refs/tags/$PREV"; exit 1; }

WORK="$(mktemp -d)"
cleanup() {
  if [ "$KEEP" != "1" ]; then
    docker rm -f "$CONTAINER" "$FRESH" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/prev"
git -C "$ROOT" archive "$PREV" db_schema/migrations self-host scripts/test-db | tar -x -C "$WORK/prev"

q() { docker exec -i "$1" psql -h 127.0.0.1 -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -qtA "${@:2}"; }

# A database of tree $2 in container $1 through that tree's bootstrap.sh, as a new install.
build() {
  local name="$1" tree="$2" ok=0
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" -e POSTGRES_PASSWORD=postgres "$IMAGE" >/dev/null
  for _ in $(seq 1 120); do
    if docker exec "$name" psql -h 127.0.0.1 -U supabase_admin -d postgres -tAc 'select 1' >/dev/null 2>&1; then
      ok=$((ok + 1)); [ "$ok" -ge 3 ] && break
    else ok=0; fi
    sleep 2
  done
  [ "$ok" -ge 3 ] || { echo "postgres never stabilised"; return 1; }
  docker cp "$tree/scripts/test-db/supabase-compat.sql" "$name:/compat.sql" >/dev/null
  q "$name" -f /compat.sql >/dev/null
  SUPABASE_DB_CONTAINER="$name" bash "$tree/self-host/bootstrap.sh"
}

log "building $PREV as $CONTAINER and this tree as $FRESH"
build "$CONTAINER" "$WORK/prev" >"$WORK/prev.log" 2>&1 & prev_pid=$!
build "$FRESH" "$ROOT" >"$WORK/fresh.log" 2>&1 & fresh_pid=$!
prev_status=0; wait "$prev_pid" || prev_status=$?
fresh_status=0; wait "$fresh_pid" || fresh_status=$?
grep -qE '^Error:' "$WORK/prev.log" && prev_status=1
grep -qE '^Error:' "$WORK/fresh.log" && fresh_status=1
if [ "$prev_status" -ne 0 ]; then err "$PREV did not install"; tail -25 "$WORK/prev.log" >&2; exit 1; fi
if [ "$fresh_status" -ne 0 ]; then err "this tree did not install"; tail -25 "$WORK/fresh.log" >&2; exit 1; fi

prev_files=$(ls "$WORK/prev/db_schema/migrations"/*.sql | wc -l | tr -d '[:space:]')
head_files=$(ls "$ROOT/db_schema/migrations"/*.sql | wc -l | tr -d '[:space:]')
[ "$(q "$CONTAINER" -c 'SELECT count(*) FROM supabase_migrations.schema_migrations')" = "$prev_files" ] ||
  { err "$PREV recorded fewer than its $prev_files migrations"; exit 1; }
last_prev="$(q "$CONTAINER" -c 'SELECT max(version) FROM supabase_migrations.schema_migrations')"
newer=()
for f in "$ROOT"/db_schema/migrations/*.sql; do
  v="$(basename "$f")"; v="${v:0:14}"
  [[ "$v" > "$last_prev" ]] && newer+=("$(basename "$f")")
done
log "$PREV: $prev_files migrations; this tree: $head_files, ${#newer[@]} newer than $last_prev"

log "loading the previous release's rows"
docker cp "$ROOT/scripts/test-db/upgrade-seed.sql" "$CONTAINER:/upgrade-seed.sql" >/dev/null
q "$CONTAINER" -f /upgrade-seed.sql >/dev/null

log "updating with self-host/bootstrap.sh --migrations-only"
if ! SUPABASE_DB_CONTAINER="$CONTAINER" bash "$ROOT/self-host/bootstrap.sh" --migrations-only >"$WORK/update.log" 2>&1 ||
   grep -qE '^Error:' "$WORK/update.log"; then
  err "the update failed"
  grep -E '^Error:|ERROR|applied' "$WORK/update.log" | tail -8 >&2
  exit 1
fi
recorded="$(q "$CONTAINER" -c 'SELECT count(*) FROM supabase_migrations.schema_migrations')"
[ "$recorded" = "$head_files" ] || { err "ledger holds $recorded of $head_files migrations after the update"; exit 1; }

fail=0
docker cp "$ROOT/scripts/test-db/upgrade-assert.sql" "$CONTAINER:/upgrade-assert.sql" >/dev/null
docker cp "$ROOT/scripts/test-db/catalog.sql" "$CONTAINER:/catalog.sql" >/dev/null
docker cp "$ROOT/scripts/test-db/catalog.sql" "$FRESH:/catalog.sql" >/dev/null

assert_rows() {
  local out
  if ! out="$(q "$CONTAINER" -v phase="$1" -f /upgrade-assert.sql 2>&1)"; then
    err "rows after the $1:"; grep -v '^CONTEXT:' <<<"$out" | sed 's/^psql:[^ ]* ERROR: */  /' >&2; fail=1
  fi
}
compare_catalog() {
  q "$CONTAINER" -f /catalog.sql >"$WORK/upgraded.cat"
  if ! diff "$WORK/fresh.cat" "$WORK/upgraded.cat" >"$WORK/catalog.diff"; then
    err "after the $1 the catalog differs from a fresh install (< fresh, > updated):"
    head -40 "$WORK/catalog.diff" >&2; fail=1
  fi
}

q "$FRESH" -f /catalog.sql >"$WORK/fresh.cat"
assert_rows update
compare_catalog update

log "applying the ${#newer[@]} newer migrations a second time"
routines="SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname IN ('public', 'harmony_private') ORDER BY 1"
q "$FRESH" -c "$routines" | LC_ALL=C sort >"$WORK/fresh.routines"
q "$CONTAINER" -c "UPDATE public.user_presence SET status = 2 WHERE profile_id = '10000000-0000-4000-8000-000000000001'" >/dev/null
docker exec "$CONTAINER" rm -rf /tmp/upgrade-migrations
docker cp "$ROOT/db_schema/migrations" "$CONTAINER:/tmp/upgrade-migrations" >/dev/null
for fname in "${newer[@]}"; do
  if ! docker exec -e PGOPTIONS='-c client_min_messages=warning' "$CONTAINER" \
       psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -f "/tmp/upgrade-migrations/$fname" >"$WORK/replay.out" 2>&1; then
    err "$fname failed on a second run"; grep -E 'ERROR|FATAL' "$WORK/replay.out" | head -5 >&2; fail=1; break
  fi
  q "$CONTAINER" -c "$routines" | LC_ALL=C sort >"$WORK/upgraded.routines"
  stray="$(LC_ALL=C comm -13 "$WORK/fresh.routines" "$WORK/upgraded.routines")"
  if [ -n "$stray" ]; then
    err "$fname run a second time leaves routines a fresh install lacks:"; sed 's/^/  /' <<<"$stray" >&2; fail=1
  fi
done
assert_rows replay
compare_catalog replay

[ "$fail" -eq 0 ] || exit 1
log "$PREV updates to this tree, and the newer migrations apply a second time"

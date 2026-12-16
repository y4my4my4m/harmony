#!/usr/bin/env bash
# Updates a database of a previous release to this tree, as `harmony update` does, and checks
# the result against a fresh install of this tree. Each pass starts from one release tag:
#
#   1. Builds the release with its own self-host/bootstrap.sh; this tree is built once from empty,
#      side by side.
#   2. With a directory scripts/test-db/upgrade-<tag>/, loads its seed.sql: rows the release
#      accepts that later migrations read or rewrite. Each stopped-<version>.sql there runs after
#      that file's first transaction alone, as an update stopped before its second leaves the
#      database. Each at-<version>.sql runs once the update has applied the files up to and
#      including that version. Both fail on an error or a WARNING.
#   3. Runs this tree's self-host/bootstrap.sh --migrations-only: every pending migration applies
#      and is recorded. The rows read as the directory's assert.sql states (phase 'update'), and
#      the catalog (scripts/test-db/catalog.sql) equals the fresh install's.
#   4. Runs the directory's before-replay.sql, then applies every migration newer than the release
#      a second time, one file at a time as bootstrap.sh applies them, while another session holds
#      ACCESS SHARE on realtime.messages, auth.users and storage.objects: each file succeeds
#      within its lock timeout, so a second run takes no lock that waits on them (policy
#      statements under supautils), and leaves no routine the fresh install lacks. Rows (phase
#      'replay') and catalog are checked again.
#
# Passes: every release with a directory scripts/test-db/upgrade-<tag>/, then the highest vX.Y.Z
# tag not at HEAD with no rows. PREV_RELEASE runs one pass from that tag, with its directory when
# there is one. Each tag's commit must be present:
#   git fetch --no-tags --depth=1 origin refs/tags/v1.9.9:refs/tags/v1.9.9
#
#   check-upgrade.sh          build, update, assert
#   check-upgrade.sh --keep   leave the containers up
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${SUPABASE_PG_IMAGE:-supabase/postgres:15.8.1.060}"
CONTAINER="${CONTAINER_NAME:-harmony-upgrade}"
FRESH="$CONTAINER-fresh"
KEEP="${KEEP_CONTAINER:-0}"

[ "${1:-}" = "--keep" ] && KEEP=1

log() { printf '\033[36m==>\033[0m %s\n' "$*"; }
err() { printf '\033[31mFAIL\033[0m %s\n' "$*" >&2; }

tags=()
if [ -n "${PREV_RELEASE:-}" ]; then
  tags=("$PREV_RELEASE")
else
  for d in "$ROOT"/scripts/test-db/upgrade-v*/; do
    [ -d "$d" ] || continue
    d="${d%/}"; tags+=("${d##*/upgrade-}")
  done
  at_head="$(git -C "$ROOT" tag --points-at HEAD)"
  newest="$(git -C "$ROOT" tag -l 'v[0-9]*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' |
            grep -vxF -e "${at_head:-^}" | head -1 || true)"
  if [ -n "$newest" ] && ! printf '%s\n' "${tags[@]}" | grep -qxF -e "$newest"; then
    tags+=("$newest")
  fi
fi
[ "${#tags[@]}" -gt 0 ] || { err "no release tag; fetch one: git fetch --no-tags --depth=1 origin refs/tags/vX.Y.Z:refs/tags/vX.Y.Z"; exit 1; }
for tag in "${tags[@]}"; do
  git -C "$ROOT" rev-parse -q --verify "$tag^{commit}" >/dev/null ||
    { err "$tag is not present; git fetch --no-tags --depth=1 origin refs/tags/$tag:refs/tags/$tag"; exit 1; }
done

WORK="$(mktemp -d)"
cleanup() {
  if [ "$KEEP" != "1" ]; then
    docker rm -f "$FRESH" >/dev/null 2>&1 || true
    for tag in "${tags[@]}"; do docker rm -f "$CONTAINER-$tag" >/dev/null 2>&1 || true; done
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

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

log "building ${tags[*]} and this tree"
pids=()
build "$FRESH" "$ROOT" >"$WORK/fresh.log" 2>&1 & pids+=($!)
for tag in "${tags[@]}"; do
  mkdir -p "$WORK/$tag"
  git -C "$ROOT" archive "$tag" db_schema/migrations self-host scripts/test-db | tar -x -C "$WORK/$tag"
  build "$CONTAINER-$tag" "$WORK/$tag" >"$WORK/$tag.log" 2>&1 & pids+=($!)
done
built=0
for i in "${!pids[@]}"; do wait "${pids[$i]}" || built=1; done
for f in "$WORK"/*.log; do
  if grep -qE '^Error:' "$f"; then built=1; fi
done
if [ "$built" -ne 0 ]; then
  for f in "$WORK"/*.log; do err "${f##*/}:"; tail -15 "$f" >&2; done
  exit 1
fi

head_files=$(ls "$ROOT/db_schema/migrations"/*.sql | wc -l | tr -d '[:space:]')
docker cp "$ROOT/scripts/test-db/catalog.sql" "$FRESH:/catalog.sql" >/dev/null
q "$FRESH" -f /catalog.sql >"$WORK/fresh.cat"
routines="SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname IN ('public', 'harmony_private') ORDER BY 1"
q "$FRESH" -c "$routines" | LC_ALL=C sort >"$WORK/fresh.routines"

# Applies this tree's files up to and including version $2 to container $1 through bootstrap.sh.
update_through() {
  local stage="$WORK/stage-$2" f
  mkdir -p "$stage/db_schema/migrations"
  ln -sfn "$ROOT/self-host" "$stage/self-host"
  for f in "$ROOT"/db_schema/migrations/*.sql; do
    f="${f##*/}"; [[ "${f:0:14}" > "$2" ]] || cp "$ROOT/db_schema/migrations/$f" "$stage/db_schema/migrations/"
  done
  SUPABASE_DB_CONTAINER="$1" bash "$stage/self-host/bootstrap.sh" --migrations-only
}

# The rows of the pass's directory after phase $1; reads tag, c and rows, sets fail.
assert_rows() {
  local out
  [ -n "$rows" ] || return 0
  if ! out="$(q "$c" -v phase="$1" -f /upgrade-rows/assert.sql 2>&1)"; then
    err "$tag: rows after the $1:"; grep -v '^CONTEXT:' <<<"$out" | sed 's/^psql:[^ ]* ERROR: */  /' >&2; fail=1
  fi
}

# The catalog of container c against the fresh install after phase $1; sets fail.
compare_catalog() {
  q "$c" -f /catalog.sql >"$WORK/upgraded.cat"
  if ! diff "$WORK/fresh.cat" "$WORK/upgraded.cat" >"$WORK/catalog.diff"; then
    err "$tag: after the $1 the catalog differs from a fresh install (< fresh, > updated):"
    head -40 "$WORK/catalog.diff" >&2; fail=1
  fi
}

failed=0
# One pass: the release $1 in container $2, updated to this tree.
run_pass() {
  local tag="$1" c="$2" rows="$ROOT/scripts/test-db/upgrade-$1" fail=0 prev_files last_prev newer=() f v at out holder
  prev_files=$(ls "$WORK/$tag/db_schema/migrations"/*.sql | wc -l | tr -d '[:space:]')
  [ "$(q "$c" -c 'SELECT count(*) FROM supabase_migrations.schema_migrations')" = "$prev_files" ] ||
    { err "$tag recorded fewer than its $prev_files migrations"; return 1; }
  last_prev="$(q "$c" -c 'SELECT max(version) FROM supabase_migrations.schema_migrations')"
  for f in "$ROOT"/db_schema/migrations/*.sql; do
    v="$(basename "$f")"
    [[ "${v:0:14}" > "$last_prev" ]] && newer+=("$v")
  done
  [ -d "$rows" ] || rows=""
  log "$tag: $prev_files migrations; this tree: $head_files, ${#newer[@]} newer than $last_prev${rows:+; rows from ${rows#"$ROOT"/}}"

  if [ -n "$rows" ]; then
    docker cp "$rows/." "$c:/upgrade-rows" >/dev/null
    if ! out="$(q "$c" -f /upgrade-rows/seed.sql 2>&1)"; then
      err "$tag: seed.sql:"; printf '%s\n' "$out" | tail -5 >&2; return 1
    fi
    for at in "$rows"/stopped-*.sql; do
      [ -f "$at" ] || continue
      v="${at##*/stopped-}"; v="${v%.sql}"
      log "$tag: stopping within $v"
      if ! out="$(awk '{ print } /^COMMIT;/ { exit }' "$ROOT/db_schema/migrations/$v"_*.sql |
                  docker exec -i -e PGOPTIONS='-c client_min_messages=warning' "$c" \
                    psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q 2>&1)"; then
        err "$tag: the first transaction of $v failed"; tail -5 <<<"$out" >&2; return 1
      fi
      if ! out="$(q "$c" -f "/upgrade-rows/stopped-$v.sql" 2>&1)" || grep -q 'WARNING' <<<"$out"; then
        err "$tag: stopped within $v:"; grep -v '^CONTEXT:' <<<"$out" | sed 's/^psql:[^ ]* //' >&2; fail=1
      fi
    done
    for at in "$rows"/at-*.sql; do
      [ -f "$at" ] || continue
      v="${at##*/at-}"; v="${v%.sql}"
      log "$tag: updating through $v"
      if ! update_through "$c" "$v" >"$WORK/update.log" 2>&1 || grep -qE '^Error:' "$WORK/update.log"; then
        err "$tag: the update through $v failed"; grep -E '^Error:|ERROR|applied' "$WORK/update.log" | tail -8 >&2
        return 1
      fi
      if ! out="$(q "$c" -f "/upgrade-rows/at-$v.sql" 2>&1)" || grep -q 'WARNING' <<<"$out"; then
        err "$tag: rows after $v:"; grep -v '^CONTEXT:' <<<"$out" | sed 's/^psql:[^ ]* //' >&2; fail=1
      fi
    done
  fi

  log "$tag: updating with self-host/bootstrap.sh --migrations-only"
  if ! SUPABASE_DB_CONTAINER="$c" bash "$ROOT/self-host/bootstrap.sh" --migrations-only >"$WORK/update.log" 2>&1 ||
     grep -qE '^Error:' "$WORK/update.log"; then
    err "$tag: the update failed"
    grep -E '^Error:|ERROR|applied' "$WORK/update.log" | tail -8 >&2
    return 1
  fi
  v="$(q "$c" -c 'SELECT count(*) FROM supabase_migrations.schema_migrations')"
  [ "$v" = "$head_files" ] || { err "$tag: ledger holds $v of $head_files migrations after the update"; return 1; }

  docker cp "$ROOT/scripts/test-db/catalog.sql" "$c:/catalog.sql" >/dev/null
  assert_rows update
  compare_catalog update

  log "$tag: applying the ${#newer[@]} newer migrations a second time"
  if [ -n "$rows" ] && [ -f "$rows/before-replay.sql" ]; then
    q "$c" -f /upgrade-rows/before-replay.sql >/dev/null || { err "$tag: before-replay.sql failed"; return 1; }
  fi
  docker exec -d -e PGAPPNAME=check-upgrade-holder "$c" psql -h 127.0.0.1 -U supabase_admin -d postgres -q \
    -c 'BEGIN' -c 'LOCK TABLE realtime.messages, auth.users, storage.objects IN ACCESS SHARE MODE' -c 'SELECT pg_sleep(3600)'
  holder=""
  for _ in $(seq 1 50); do
    holder="$(q "$c" -c "SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a USING (pid)
                         WHERE a.application_name = 'check-upgrade-holder' AND l.granted
                           AND l.relation IN ('realtime.messages'::regclass, 'auth.users'::regclass, 'storage.objects'::regclass)")"
    [ "$holder" = 3 ] && break
    sleep 0.2
  done
  [ "$holder" = 3 ] || { err "$tag: the lock-holding session did not start"; return 1; }
  docker exec "$c" rm -rf /tmp/upgrade-migrations
  docker cp "$ROOT/db_schema/migrations" "$c:/tmp/upgrade-migrations" >/dev/null
  for f in "${newer[@]}"; do
    if ! docker exec -e PGOPTIONS='-c client_min_messages=warning -c lock_timeout=10s' "$c" \
         psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -f "/tmp/upgrade-migrations/$f" >"$WORK/replay.out" 2>&1; then
      err "$tag: $f failed on a second run"; grep -E 'ERROR|FATAL' "$WORK/replay.out" | head -5 >&2
      grep -q 'lock timeout' "$WORK/replay.out" &&
        err "  it waits on a lock of realtime.messages, auth.users or storage.objects on every run: a policy statement or DROP TRIGGER outside a guard"
      fail=1; continue
    fi
    q "$c" -c "$routines" | LC_ALL=C sort >"$WORK/upgraded.routines"
    v="$(LC_ALL=C comm -13 "$WORK/fresh.routines" "$WORK/upgraded.routines")"
    if [ -n "$v" ]; then
      err "$tag: $f run a second time leaves routines a fresh install lacks:"; sed 's/^/  /' <<<"$v" >&2; fail=1
    fi
  done
  q "$c" -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'check-upgrade-holder'" >/dev/null
  assert_rows replay
  compare_catalog replay
  return "$fail"
}

for tag in "${tags[@]}"; do
  run_pass "$tag" "$CONTAINER-$tag" || failed=1
done

[ "$failed" -eq 0 ] || exit 1
log "${tags[*]} update to this tree, and the newer migrations apply a second time"

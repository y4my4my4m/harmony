#!/usr/bin/env bash
# Loads the Harmony schema into the running Supabase Postgres, provisions the
# least-privilege `harmony_listener` role, on a new database names the
# instance, and removes the JWT secret from the database settings (both modes).
#
# Usage:  bash bootstrap.sh [--migrations-only]
#
#   --migrations-only   apply pending migrations and reload PostgREST; leave
#                       the listener role and instance_config alone (update.sh)
#
# SUPABASE_DB_CONTAINER names the Postgres container; default the compose
# service `db` of this directory's stack, else supabase-db.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DB_CONTAINER="${SUPABASE_DB_CONTAINER:-}"
if [[ -z "$DB_CONTAINER" ]]; then
	DB_CONTAINER="$(cd "$SCRIPT_DIR" && docker compose ps -q db 2>/dev/null | head -1 || true)"
	DB_CONTAINER="${DB_CONTAINER:-supabase-db}"
fi
DB_USER="postgres"
DB_NAME="postgres"

c_blue=$'\033[34m'; c_green=$'\033[32m'; c_yellow=$'\033[33m'; c_reset=$'\033[0m'
info() { printf "%s==>%s %s\n" "$c_blue" "$c_reset" "$*"; }
ok()   { printf "%s ✓ %s%s\n" "$c_green" "$*" "$c_reset"; }
warn() { printf "%s ! %s%s\n" "$c_yellow" "$*" "$c_reset" >&2; }
die()  { printf "Error: %s\n" "$*" >&2; exit 1; }

MIGRATIONS_ONLY=false
for arg in "$@"; do
	case "$arg" in
		--migrations-only) MIGRATIONS_ONLY=true ;;
		-h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}"; exit 0 ;;
		*) die "unknown argument: $arg (see --help)" ;;
	esac
done

# Value of KEY in an env file as Docker Compose reads it (compose-go dotenv): the last KEY= line;
# leading blanks skipped; a quoted value is what lies between its quotes; an unquoted one ends
# before " #", with trailing blanks and CR removed. Compose also reads export KEY=, indented and
# KEY = lines, and expands escapes and ${VAR}; this does not. A missing file reads as empty.
val() {
	[[ -f "$1" ]] || return 0
	awk -v k="$2" '
		index($0, k "=") == 1 {
			v = substr($0, length(k) + 2)
			sub(/^[ \t\r\v\f]+/, "", v)
			q = substr(v, 1, 1); quoted = 0
			if (q == "\"" || q == "\047")
				for (i = 2; i <= length(v); i++)
					if (substr(v, i, 1) == q && substr(v, i - 1, 1) != "\\") { v = substr(v, 2, i - 2); quoted = 1; break }
			if (!quoted) {
				if ((i = index(v, " #")) > 0) v = substr(v, 1, i - 1)
				sub(/[ \t\r\v\f]+$/, "", v)
			}
			last = v; seen = 1
		}
		END { if (seen) print last }' "$1"
}
# Origin of public object URLs: the web app's SUPABASE_URL, https://${DB_DOMAIN:-db.$DOMAIN}
# (docker-compose.yml), host lower-cased. Empty without a usable host.
storage_origin_for() {
	local host="${1:-}"
	if [[ -z "$host" && -n "${2:-}" ]]; then host="db.$2"; fi
	host="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')"
	if [[ "$host" =~ ^[a-z0-9.-]+(:[0-9]{1,5})?$ ]]; then printf 'https://%s\n' "$host"; fi
}
PG_PW="$(val "$SCRIPT_DIR/supabase/.env" POSTGRES_PASSWORD)"
LISTENER_PW="$(val "$SCRIPT_DIR/federation.env" __LISTENER_PW)"
DOMAIN="$(val "$SCRIPT_DIR/.env" DOMAIN)"
INSTANCE_NAME="$(val "$SCRIPT_DIR/.env" INSTANCE_NAME)"
# psql runs through `docker exec` over the container's local socket, so
# PGPASSWORD is unused there; steps that consume a missing value are skipped.
[[ -n "$PG_PW" ]] || info "No POSTGRES_PASSWORD found; using the container's local socket"

[[ "$(docker inspect -f '{{.State.Running}}' "$DB_CONTAINER" 2>/dev/null)" == true ]] ||
	die "$DB_CONTAINER is not running. Start the stack first: docker compose up -d"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# The image's entrypoint runs a temporary server on the socket only while it
# initialises a new data directory, then restarts; TCP on localhost answering
# three times in a row is the final server.
info "Waiting for Postgres..."
streak=0
for _ in $(seq 1 90); do
	if docker exec "$DB_CONTAINER" pg_isready -U postgres -h localhost >/dev/null 2>&1; then
		streak=$((streak + 1))
		[[ $streak -ge 3 ]] && break
	else
		streak=0
	fi
	sleep 2
done
[[ $streak -ge 3 ]] || die "Postgres in $DB_CONTAINER did not become ready within 180 s. Check: docker logs $DB_CONTAINER"

# Replacing functions requires ownership or superuser. Objects created through
# the Studio SQL editor are owned by supabase_admin, and `postgres` - not a
# superuser in this image - fails with "must be owner of function ...". pg_hba
# trusts supabase_admin over 127.0.0.1 inside the container.
DB_HOST_ARGS=()
pick_db_role() {
	local not_owned super
	if docker exec -e PGPASSWORD="$PG_PW" "$DB_CONTAINER" \
		psql -U postgres -d "$DB_NAME" -tAc 'SELECT 1' >/dev/null 2>&1; then
		super="$(docker exec -e PGPASSWORD="$PG_PW" "$DB_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
			"SELECT rolsuper FROM pg_roles WHERE rolname = current_user" 2>/dev/null | tr -d '[:space:]')"
		not_owned="$(docker exec -e PGPASSWORD="$PG_PW" "$DB_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
			"SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			  WHERE n.nspname = 'public' AND pg_get_userbyid(p.proowner) <> current_user" 2>/dev/null | tr -d '[:space:]')"
		if [[ "$super" == "t" || "$not_owned" == "0" ]]; then
			DB_USER=postgres; DB_HOST_ARGS=(); return 0
		fi
		info "postgres owns none of ${not_owned:-?} public function(s); trying supabase_admin"
	fi
	if docker exec "$DB_CONTAINER" psql -U supabase_admin -h 127.0.0.1 -d "$DB_NAME" -tAc 'SELECT 1' >/dev/null 2>&1; then
		DB_USER=supabase_admin; DB_HOST_ARGS=(-h 127.0.0.1); return 0
	fi
	return 1
}

# ${arr[@]+...}: an empty array under `set -u` is unbound before bash 4.4.
# NOTICEs (IF NOT EXISTS skips) are noise here; migrations keep theirs.
psql_exec() {
	docker exec -e PGPASSWORD="$PG_PW" -e PGOPTIONS='-c client_min_messages=warning' -i "$DB_CONTAINER" \
		psql -U "$DB_USER" ${DB_HOST_ARGS[@]+"${DB_HOST_ARGS[@]}"} -d "$DB_NAME" -v ON_ERROR_STOP=1 "$@"
}

pick_db_role || die "no role can modify the schema: tried postgres and supabase_admin"
info "Applying as $DB_USER"

# Realtime and storage-api build their schemas through their own migrations, after Postgres
# answers. Realtime runs them when its tenant is first used, which its compose health check
# does: realtime.messages, realtime.send, then MessagesPartitioning replaces the table with a
# partitioned one. The supabase/postgres image ships storage.buckets without the columns
# storage-api adds at start (public, file_size_limit, allowed_mime_types), which the migrations
# write. GoTrue creates auth.sessions and auth.mfa_factors, which carry the security-notice
# triggers. Blocks guarded on these objects skip without them and are still recorded as applied,
# and the bucket inserts fail, so the chain waits for the three services' objects.
SCHEMA_WAIT=300
schema_missing() {
	psql_exec -tA <<'SQL' 2>/dev/null | tr -d '\n'
SELECT concat_ws(', ',
	CASE WHEN to_regclass('realtime.messages') IS NULL THEN 'realtime.messages'
	     WHEN (SELECT relkind FROM pg_class WHERE oid = to_regclass('realtime.messages')) <> 'p'
	     THEN 'partitioned realtime.messages' END,
	CASE WHEN to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL THEN 'realtime.send' END,
	CASE WHEN NOT EXISTS (SELECT 1 FROM pg_attribute
	                       WHERE attrelid = to_regclass('storage.buckets')
	                         AND attname = 'allowed_mime_types' AND NOT attisdropped)
	     THEN 'storage.buckets.allowed_mime_types' END,
	CASE WHEN to_regclass('auth.sessions') IS NULL THEN 'auth.sessions' END,
	CASE WHEN to_regclass('auth.mfa_factors') IS NULL THEN 'auth.mfa_factors' END);
SQL
}

# Realtime service of the Postgres container's compose project; none for a database outside
# compose (scripts/check-fresh-install.sh).
RT_CONTAINER=""
db_project="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$DB_CONTAINER" 2>/dev/null || true)"
if [[ -n "$db_project" ]]; then
	RT_CONTAINER="$(docker ps -a --format '{{.Names}}' --filter "label=com.docker.compose.project=$db_project" \
		--filter label=com.docker.compose.service=realtime 2>/dev/null | head -1 || true)"
fi
# State/health of RT_CONTAINER: running/healthy, running/starting, running (no health check), exited/...
rt_state() {
	docker inspect -f '{{.State.Status}}{{if .State.Health}}/{{.State.Health.Status}}{{end}}' "$RT_CONTAINER" 2>/dev/null || echo gone
}

deadline=$((SECONDS + SCHEMA_WAIT))
missing="$(schema_missing)" || missing="?"
if [[ -n "$missing" ]]; then
	info "Waiting for the Realtime and Storage schemas (up to $SCHEMA_WAIT s)..."
	if [[ -n "$RT_CONTAINER" ]]; then
		state="$(rt_state)"
		until [[ "$state" == running/healthy || "$state" == running ]]; do
			(( SECONDS < deadline )) ||
				die "Realtime ($RT_CONTAINER) is $state after $SCHEMA_WAIT s; its schema appears once its health check passes. Check: docker logs $RT_CONTAINER"
			sleep 2
			state="$(rt_state)"
		done
		missing="$(schema_missing)" || missing="?"
	fi
	while [[ -n "$missing" ]]; do
		(( SECONDS < deadline )) ||
			die "still missing after $SCHEMA_WAIT s: ${missing}. Realtime creates realtime.* once its health check passes, storage-api adds the bucket columns when it starts; check: docker compose ps realtime storage, docker compose logs realtime storage"
		sleep 2
		missing="$(schema_missing)" || missing="?"
	done
fi

# --- migrations --------------------------------------------------------------
# The migration chain builds an empty database: 20260101000000_baseline.sql
# creates every table and the files after it are deltas. An empty instance and
# an existing one take the same path, the ledger deciding what runs.
#
# Each migration runs once, in version order, recorded in
# supabase_migrations.schema_migrations - the ledger the Supabase CLI reads, so
# `supabase migration list --db-url ...` and `supabase db push` continue from an
# instance installed this way.
info "Applying migrations..."
docker exec "$DB_CONTAINER" rm -rf /tmp/db_schema 2>/dev/null || true
docker cp "$REPO_DIR/db_schema" "$DB_CONTAINER:/tmp/db_schema" >/dev/null

# The auth service calls public.before_user_created_hook (supabase-overrides.yml), and any recreate
# of it takes the checkout's settings, also after a migration failed. Without the function every
# sign-up answers 500 (measured). This one allows every account until 20261109100001 replaces it.
psql_exec -q >/dev/null <<'SQL' || warn "could not check public.before_user_created_hook; sign-ups need it"
DO $$
BEGIN
    IF to_regprocedure('public.before_user_created_hook(jsonb)') IS NULL THEN
        CREATE FUNCTION public.before_user_created_hook(event jsonb) RETURNS jsonb
            LANGUAGE sql AS $f$ SELECT '{}'::jsonb $f$;
        REVOKE ALL ON FUNCTION public.before_user_created_hook(jsonb) FROM PUBLIC, anon, authenticated;
        GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
        GRANT EXECUTE ON FUNCTION public.before_user_created_hook(jsonb) TO supabase_auth_admin;
    END IF;
END $$;
SQL

psql_exec -q >/dev/null <<'SQL'
CREATE SCHEMA IF NOT EXISTS supabase_migrations;
CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (
	version text PRIMARY KEY,
	name text,
	statements text[]
);
SQL

# sqlstate_of FILE: the SQLSTATE of the first error in psql output written with VERBOSITY=verbose
# ("psql:FILE:LINE: ERROR:  40P01: deadlock detected"); empty without one.
sqlstate_of() {
	awk 'match($0, /ERROR:  [0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z]: /) { print substr($0, RSTART + 8, 5); exit }' "$1"
}

# migrate_file FNAME: runs one migration file, output in TMP_DIR/mig_out. Under live traffic a
# migration can lose a deadlock (40P01) or wait past its lock_timeout (55P03); such a file runs
# again from its start, MIGRATION_TRIES times in all, after 2, 4, 8 and 16 s. A failed try rolls
# back its open transaction; each migration from 20261203100001 on is one transaction or safe to
# repeat. Any other error returns at once.
MIGRATION_TRIES=5
migrate_file() {
	local try=1 state what
	while :; do
		if docker exec -e PGPASSWORD="$PG_PW" "$DB_CONTAINER" \
			psql -U "$DB_USER" ${DB_HOST_ARGS[@]+"${DB_HOST_ARGS[@]}"} -d "$DB_NAME" -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -q \
			-f "/tmp/db_schema/migrations/$1" >"$TMP_DIR/mig_out" 2>&1
		then
			return 0
		fi
		state="$(sqlstate_of "$TMP_DIR/mig_out")"
		case "$state" in 40P01) what=deadlock ;; 55P03) what="lock timeout" ;; *) return 1 ;; esac
		(( try < MIGRATION_TRIES )) || return 1
		printf '  %s: %s (%s); try %d of %d in %d s\n' "$1" "$what" "$state" $((try + 1)) "$MIGRATION_TRIES" $((2 ** try))
		sleep $((2 ** try))
		try=$((try + 1))
	done
}

applied="$(psql_exec -tAc 'SELECT version FROM supabase_migrations.schema_migrations')"
pending=0
failed=0
for f in "$REPO_DIR"/db_schema/migrations/*.sql; do
	fname="$(basename "$f")"
	version="${fname:0:14}"
	name="${fname:15}"; name="${name%.sql}"
	grep -qxF "$version" <<<"$applied" && continue
	pending=$((pending + 1))
	if migrate_file "$fname"; then
		psql_exec -q -v version="$version" -v name="$name" >/dev/null <<'SQL'
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES (:'version', :'name') ON CONFLICT (version) DO NOTHING;
SQL
		printf '  applied %s\n' "$fname"
	else
		failed=1
		printf 'Error: %s failed. It was not recorded; later migrations were skipped.\n' "$fname" >&2
		grep -E 'ERROR|FATAL' "$TMP_DIR/mig_out" | head -5 >&2 || true
		break
	fi
done
docker exec "$DB_CONTAINER" rm -rf /tmp/db_schema 2>/dev/null || true
[[ $failed -eq 0 ]] || die "migration failed - database is at the last migration that succeeded; the failed one may be partly applied, and running it again completes it"
if [[ $pending -eq 0 ]]; then ok "Migrations up to date"; else ok "Applied $pending migration(s)"; fi

# --- scheduled jobs ------------------------------------------------------------
# pg_cron connects to each job's recorded port. A restore from an install whose Postgres listened
# on another port keeps that port, and every job fails (20261205100001_cron_local_port.sql).
# supabase_admin over 127.0.0.1 reaches every job.
if moved="$(docker exec -e PGOPTIONS='-c client_min_messages=warning' "$DB_CONTAINER" \
	psql -U supabase_admin -h 127.0.0.1 -d "$DB_NAME" -tAc 'SELECT public.cron_local_port_repair()' 2>/dev/null)"; then
	[[ "$moved" == 0 ]] || ok "Scheduled jobs: $moved moved to this database's port"
else
	info "Scheduled jobs not checked; harmony doctor reports jobs that fail"
fi

# --- upload ceiling ------------------------------------------------------------
# instance_config.upload_ceiling_bytes follows FILE_SIZE_LIMIT in supabase/.env,
# the largest object storage accepts (supabase-overrides.yml).
ceiling="$(val "$SCRIPT_DIR/supabase/.env" FILE_SIZE_LIMIT)"
ceiling="${ceiling:-52428800}"
if [[ ! "$ceiling" =~ ^[0-9]{1,15}$ ]]; then
	info "FILE_SIZE_LIMIT in supabase/.env is not a number of bytes; upload ceiling left as it is"
elif psql_exec -q -v bytes="$ceiling" >/dev/null 2>&1 <<'SQL'
INSERT INTO public.instance_config (config_key, config_value, description)
VALUES ('upload_ceiling_bytes', to_jsonb(:'bytes'::bigint), 'storage-api FILE_SIZE_LIMIT, bytes; set by the instance operator')
ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value, updated_at = now()
 WHERE instance_config.config_value IS DISTINCT FROM EXCLUDED.config_value;
SQL
then
	ok "Upload ceiling: $ceiling bytes"
else
	info "Upload ceiling not written to public.instance_config; harmony config --upload-ceiling $ceiling writes it"
fi

# --- storage origin ------------------------------------------------------------
# instance_config.storage_origin follows the origin clients build public object URLs from;
# create_sticker, create_my_emoji and create_instance_emoji refuse a URL under any other.
storage_origin="$(storage_origin_for "$(val "$SCRIPT_DIR/.env" DB_DOMAIN)" "$DOMAIN")"
if [[ -z "$storage_origin" ]]; then
	info "No usable DB_DOMAIN or DOMAIN in .env; storage origin left as it is"
elif psql_exec -q -v origin="$storage_origin" >/dev/null 2>&1 <<'SQL'
INSERT INTO public.instance_config (config_key, config_value, description)
VALUES ('storage_origin', to_jsonb(:'origin'::text), 'Public origin of storage, as clients build object URLs (https://db.example.com). Sticker and emoji upload URLs must start with it; empty accepts any http(s) origin.')
ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value, updated_at = now()
 WHERE instance_config.config_value IS DISTINCT FROM EXCLUDED.config_value;
SQL
then
	ok "Storage origin: $storage_origin"
else
	info "Storage origin not written to public.instance_config; bash bootstrap.sh --migrations-only writes it"
fi

if ! $MIGRATIONS_ONLY; then
	# --- least-privilege listener role -----------------------------------------
	if [[ -z "$LISTENER_PW" ]]; then
		info "No listener password in federation.env; leaving harmony_listener untouched"
	else
		info "Provisioning harmony_listener role..."
		psql_exec -q -v pw="$LISTENER_PW" -v db="$DB_NAME" >/dev/null <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'harmony_listener') THEN
    CREATE ROLE harmony_listener WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;
ALTER ROLE harmony_listener WITH PASSWORD :'pw';
GRANT CONNECT ON DATABASE :"db" TO harmony_listener;
SQL
		ok "Listener role ready"
	fi

	# --- instance name and domain ----------------------------------------------
	# Written only while the domain is still the seed 'localhost', i.e. on a new
	# database; afterwards the admin panel owns both. Name first: its condition
	# reads the domain row the second statement changes.
	if [[ -n "$DOMAIN" ]]; then
		result="$(psql_exec -qtA -v domain="$DOMAIN" -v name="${INSTANCE_NAME:-$DOMAIN}" <<'SQL'
BEGIN;
UPDATE public.instance_config
   SET config_value = to_jsonb(:'name'::text), updated_at = now()
 WHERE config_key = 'instance_name'
   AND EXISTS (SELECT 1 FROM public.instance_config
                WHERE config_key = 'domain' AND config_value = '"localhost"'::jsonb);
UPDATE public.instance_config
   SET config_value = to_jsonb(:'domain'::text), updated_at = now()
 WHERE config_key = 'domain' AND config_value = '"localhost"'::jsonb;
COMMIT;
SELECT config_value #>> '{}' FROM public.instance_config WHERE config_key = 'domain';
SQL
)" || die "could not set the instance name and domain in public.instance_config"
		current="$(printf '%s\n' "$result" | tail -1)"
		if [[ "$current" == "$DOMAIN" ]]; then
			ok "Instance domain: $current"
		elif [[ "$current" == localhost ]]; then
			die "instance_config domain is still 'localhost' after the update; $DB_USER cannot write public.instance_config"
		else
			info "instance_config domain is '$current' (set in the admin panel); .env has '$DOMAIN', left as is"
		fi
	fi
fi

# --- app.settings.jwt_* ------------------------------------------------------
# Upstream's db init (supabase/volumes/db/jwt.sql) stores the JWT secret and
# expiry as database defaults, which every session, anon included, reads with
# current_setting(). GoTrue, PostgREST, Realtime and Storage take the secret
# from their environment; no function reads these settings. Kept when one does.
# Sessions already open keep their value until they reconnect.
jwt_readers="$(psql_exec -tA -c "SELECT string_agg(DISTINCT n.nspname || '.' || p.proname, ', ')
	FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
	WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
	  AND p.prosrc LIKE '%app.settings.jwt_%'")" || jwt_readers="?"
jwt_set="$(psql_exec -tA -c "SELECT count(*) FROM pg_db_role_setting s
	JOIN pg_database d ON d.oid = s.setdatabase
	WHERE d.datname = current_database() AND s.setrole = 0
	  AND EXISTS (SELECT 1 FROM unnest(s.setconfig) c WHERE c LIKE 'app.settings.jwt\_%')")" || jwt_set=0
if [[ "$jwt_set" != 0 ]]; then
	if [[ -n "$jwt_readers" ]]; then
		warn "app.settings.jwt_secret kept: read by $jwt_readers"
	else
		# A superuser set them; only a superuser resets them (postgres is none
		# in this image). pg_hba trusts supabase_admin over 127.0.0.1.
		if docker exec -i -e PGOPTIONS='-c client_min_messages=warning' "$DB_CONTAINER" \
			psql -U supabase_admin -h 127.0.0.1 -d "$DB_NAME" -v ON_ERROR_STOP=1 -q -v db="$DB_NAME" >/dev/null 2>"$TMP_DIR/jwt_err" <<'SQL'
ALTER DATABASE :"db" RESET "app.settings.jwt_secret";
ALTER DATABASE :"db" RESET "app.settings.jwt_exp";
SQL
		then
			ok "Removed the JWT secret from the database defaults (app.settings.jwt_secret)"
		else
			warn "app.settings.jwt_secret not reset ($(head -1 "$TMP_DIR/jwt_err")); as a superuser: ALTER DATABASE $DB_NAME RESET \"app.settings.jwt_secret\""
		fi
	fi
fi

psql_exec -q -c "NOTIFY pgrst, 'reload schema';" >/dev/null ||
	info "PostgREST schema reload not sent; restart supabase-rest if the API serves an old schema"

echo
ok "Bootstrap complete."

# Shared helpers for the self-host scripts (harmony, install.sh, doctor.sh,
# backup.sh, admin.sh). Sourced, never run. Expects bash 4 and `set -euo pipefail`
# in the caller.

SELF_HOST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SELF_HOST_DIR/.." && pwd)"
ENV_FILE="$SELF_HOST_DIR/.env"
SB_ENV="$SELF_HOST_DIR/supabase/.env"
FED_ENV="$SELF_HOST_DIR/federation.env"
BOT_ENV="$SELF_HOST_DIR/bot-gateway.env"
BRIDGE_ENV="$SELF_HOST_DIR/discord-bridge.env"
MATRIX_ENV="$SELF_HOST_DIR/matrix-bridge.env"
BACKUP_DIR="$SELF_HOST_DIR/backups"
COMPOSE_MIN=2.24.4
RELEASES_API="https://api.github.com/repos/y4my4my4m/harmony/releases/latest"

if [[ -t 1 ]]; then
	c_blue=$'\033[34m'; c_green=$'\033[32m'; c_yellow=$'\033[33m'; c_red=$'\033[31m'; c_bold=$'\033[1m'; c_reset=$'\033[0m'
else
	c_blue=""; c_green=""; c_yellow=""; c_red=""; c_bold=""; c_reset=""
fi
info() { printf "%s==>%s %s\n" "$c_blue" "$c_reset" "$*"; }
ok()   { printf "%s ✓ %s%s\n" "$c_green" "$*" "$c_reset"; }
warn() { printf "%s ! %s%s\n" "$c_yellow" "$*" "$c_reset" >&2; }
die()  { printf "%sError:%s %s\n" "$c_red" "$c_reset" "$*" >&2; exit 1; }

# Value of KEY in an env file as Docker Compose reads it (compose-go dotenv): the last KEY= line;
# leading blanks skipped; a quoted value is what lies between its quotes; an unquoted one ends
# before " #", with trailing blanks and CR removed. Compose also reads export KEY=, indented and
# KEY = lines, and expands escapes and ${VAR}; this does not. A missing file reads as empty.
env_get() {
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

# env_set FILE KEY VALUE: replaces the last KEY= line, the one Compose reads, or appends one.
# Earlier KEY= lines stay; Compose ignores them. The file keeps its mode; a new one is created 600.
env_set() {
	local file="$1" key="$2" val="$3" tmp
	[[ -f "$file" ]] || ( umask 077; : > "$file" )
	if grep -q "^$key=" "$file"; then
		[[ "$(env_get "$file" "$key")" == "$val" ]] && return 0
		tmp="$(mktemp "$file.XXXXXX")"
		chmod --reference="$file" "$tmp" 2>/dev/null || chmod 600 "$tmp"
		K="$key" V="$val" awk '
			BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"] }
			NR == FNR { if (index($0, k "=") == 1) last = FNR; next }
			FNR == last { print k "=" v; next }
			{ print }' "$file" "$file" > "$tmp"
		mv "$tmp" "$file"
	else
		[[ ! -s "$file" || -z "$(tail -c 1 "$file")" ]] || echo >> "$file"
		printf '%s=%s\n' "$key" "$val" >> "$file"
	fi
}

lower() { tr '[:upper:]' '[:lower:]'; }
upper() { tr '[:lower:]' '[:upper:]'; }

# reserved_username NAME DOMAIN: guard_local_username's reserved names
# (20261031900001_reserved_usernames.sql, src/utils/usernameRules.ts), and the labels of DOMAIN
# before its last, port dropped.
reserved_username() {
	local name="$1" host labels label
	case "$name" in
		everyone|here|system|harmony|admin|admins|administrator|mod|mods|moderator|moderators|staff|root|discord|google|apple|microsoft|openai|chatgpt|gemini|grok|meta|amazon|android|windows|ios|linux|facebook|instagram|youtube|twitter|tiktok|whatsapp|telegram|reddit|github|paypal|netflix|spotify|samsung|nintendo|playstation|xbox|anthropic|cloudflare|mastodon|bluesky|twitch) return 0 ;;
	esac
	host="$(printf '%s' "${2%%:*}" | lower)"
	[[ -n "$host" ]] || return 1
	IFS=. read -ra labels <<<"$host"
	(( ${#labels[@]} > 1 )) && unset 'labels[-1]'
	for label in "${labels[@]}"; do [[ "$name" == "$label" ]] && return 0; done
	return 1
}
# align_tabs: tab-separated lines as columns two spaces apart (column -t -s TAB; util-linux's
# column is absent from minimal Debian and Ubuntu images).
align_tabs() {
	awk -F'\t' '{ for (i = 1; i <= NF; i++) { cell[NR, i] = $i; if (length($i) > w[i]) w[i] = length($i) } n[NR] = NF }
		END { for (r = 1; r <= NR; r++) { line = ""; for (i = 1; i <= n[r]; i++) line = line (i < n[r] ? sprintf("%-" w[i] "s  ", cell[r, i]) : cell[r, i]); print line } }'
}
truthy() { case "$(printf '%s' "${1:-}" | lower)" in y|yes|true|1|on) return 0 ;; *) return 1 ;; esac; }

# version_ge A B: A >= B for dotted numeric versions.
version_ge() {
	local IFS=. i
	local -a a b
	read -r -a a <<<"$1"
	read -r -a b <<<"$2"
	for i in 0 1 2; do
		(( 10#${a[i]:-0} > 10#${b[i]:-0} )) && return 0
		(( 10#${a[i]:-0} < 10#${b[i]:-0} )) && return 1
	done
	return 0
}

compose_version() { docker compose version --short 2>/dev/null | sed 's/^v//; s/[^0-9.].*//'; }

# stack_image REPO: REPO's image in the Supabase stack in supabase/ (REPO:vX.Y.Z); empty when absent.
stack_image() {
	{ grep -oE "$1:v[0-9]+\.[0-9]+\.[0-9]+" "$SELF_HOST_DIR/supabase/docker-compose.yml" 2>/dev/null || true; } | head -1
}

# shellcheck source=linking.sh
source "$SELF_HOST_DIR/linking.sh"
# shellcheck source=modes.sh
source "$SELF_HOST_DIR/modes.sh"

# --- upload ceiling -----------------------------------------------------------
# FILE_SIZE_LIMIT in supabase/.env: the largest object storage-api accepts, bytes,
# TUS included (supabase-overrides.yml). instance_config.upload_ceiling_bytes
# holds the same number; no upload limit of the admin panel goes above it
# (db_schema/migrations/20261031100001_upload_limits.sql). MB is 1048576 bytes,
# as the admin panel counts.
UPLOAD_CEILING_DEFAULT=52428800
# S3's largest object, 5 TiB.
UPLOAD_CEILING_MAX=5497558138880

# parse_size SIZE: bytes of N, N MB or N GB (also M, G, MiB, GiB; any case);
# status 1 when SIZE does not parse or lies outside 1 MB .. 5 TiB.
parse_size() {
	local v n unit bytes
	v="$(printf '%s' "$1" | tr -d ' ' | lower)"
	[[ "$v" =~ ^([0-9]+)(b|m|mb|mib|g|gb|gib)?$ ]] || return 1
	n="${BASH_REMATCH[1]}"; unit="${BASH_REMATCH[2]}"
	[[ ${#n} -le 13 ]] || return 1
	case "$unit" in
		""|b) bytes=$((10#$n)) ;;
		m|mb|mib) bytes=$((10#$n * 1048576)) ;;
		g|gb|gib) bytes=$((10#$n * 1073741824)) ;;
	esac
	((bytes >= 1048576 && bytes <= UPLOAD_CEILING_MAX)) || return 1
	printf '%s' "$bytes"
}

# human_size BYTES: N GB or N MB when whole, else N bytes.
human_size() {
	if (($1 % 1073741824 == 0)); then printf '%s GB' $(($1 / 1073741824))
	elif (($1 % 1048576 == 0)); then printf '%s MB' $(($1 / 1048576))
	else printf '%s bytes' "$1"; fi
}

upload_ceiling() {
	local v; v="$(env_get "$SB_ENV" FILE_SIZE_LIMIT)"
	printf '%s' "${v:-$UPLOAD_CEILING_DEFAULT}"
}

# docker compose in self-host/, so .env, COMPOSE_FILE and COMPOSE_PROFILES apply.
compose() { ( cd "$SELF_HOST_DIR" && docker compose "$@" ); }

# --- Supabase log collection ----------------------------------------------------
# Logflare (service analytics) and vector, compose profile `logs` (supabase-overrides.yml),
# ENABLE_ANALYTICS in .env. ANALYTICS_RAM, as the questions state it (configure.sh repeats it):
# 0.7 GB idle on a new instance limited to 2 cores, 1.9 GB measured on a production instance.
# shellcheck disable=SC2034
ANALYTICS_RAM="0.7-2 GB"

# profiles_with LIST PROFILE on|off: comma-separated LIST with PROFILE present or absent, the
# others in their order.
profiles_with() {
	local out="" p
	local -a list
	IFS=, read -ra list <<<"$1"
	for p in "${list[@]}"; do
		[[ -n "$p" && "$p" != "$2" ]] && out+="${out:+,}$p"
	done
	[[ "$3" == on ]] && out+="${out:+,}$2"
	printf '%s' "$out"
}

# analytics_unchosen: a configured install whose .env has no ENABLE_ANALYTICS. Releases up to
# 1.9.2 wrote no such key and ran log collection on every install (the upstream stack starts
# it; no profile held it back).
analytics_unchosen() {
	[[ -n "$(env_get "$ENV_FILE" DOMAIN)" ]] && ! grep -q '^ENABLE_ANALYTICS=' "$ENV_FILE"
}

# --- Supabase Studio -------------------------------------------------------------
# studio and meta, compose profile `studio` (supabase-overrides.yml), ENABLE_STUDIO in .env.

# studio_unchosen: a configured install whose .env has no ENABLE_STUDIO. Releases up to 1.9.4 wrote
# no such key and ran Studio on every install.
studio_unchosen() {
	[[ -n "$(env_get "$ENV_FILE" DOMAIN)" ]] && ! grep -q '^ENABLE_STUDIO=' "$ENV_FILE"
}

# studio_default_off: an install that never chose Studio (studio_unchosen before configure.sh) and
# now has it off. Removes the containers.
studio_default_off() {
	if compose --profile studio rm -sf studio meta >/dev/null 2>&1; then
		ok "Supabase Studio is off now: it ran without having been chosen. harmony studio on starts it."
	else
		warn "Supabase Studio is off in .env, but its containers were not removed: harmony studio off"
	fi
}

# --- Instance name ---------------------------------------------------------------
# INSTANCE_NAME in .env, copied into instance_config.instance_name by bootstrap.sh on a new
# database. Other servers show it: NodeInfo metadata.nodeName, the instance actor's name. A new
# instance is offered its domain, the title GoToSocial gives a new instance (CreateInstanceSettings).
# Releases up to 1.9.7 offered Harmony, the software's name, which made every instance that kept
# it indistinguishable. configure.sh applies the same rules.

# trim STRING: without leading and trailing whitespace.
trim() {
	local s="$1"
	s="${s#"${s%%[![:space:]]*}"}"
	printf '%s' "${s%"${s##*[![:space:]]}"}"
}

# is_software_name NAME: status 0 when NAME is Harmony in any case.
is_software_name() { [[ "$(printf '%s' "$1" | lower)" == harmony ]]; }

# instance_name_problem NAME: why NAME cannot be the instance name; empty when it can. Env files
# hold it unquoted: compose expands $, cuts at " #", and reads a leading quote as quoting.
instance_name_problem() {
	if [[ -z "$1" ]]; then
		echo "the instance name is empty"
	elif [[ "$1" == *[\$\#\"\\\`]* || "$1" == \'* || "$1" == *$'\n'* ]]; then
		echo "the instance name cannot contain \$ # \" \\ or a backtick, or start with a quote (the admin panel accepts any name later)"
	fi
}

# instance_name_unchosen: a configured install named Harmony, exactly as earlier releases
# offered it, without INSTANCE_NAME_CHOSEN in .env. configure.sh names it after its domain.
instance_name_unchosen() {
	[[ -n "$(env_get "$ENV_FILE" DOMAIN)" ]] && ! grep -q '^INSTANCE_NAME_CHOSEN=' "$ENV_FILE" 2>/dev/null &&
		[[ "$(env_get "$ENV_FILE" INSTANCE_NAME)" =~ ^(Harmony)?$ ]]
}

# ask_instance_name DOMAIN: sets INSTANCE_NAME. Offered: HARMONY_INSTANCE_NAME, else the
# configured name, else DOMAIN (also for instance_name_unchosen); whitespace alone is no name.
# Enter or a blank answer takes the offer (read trims). Harmony typed over another offer needs a
# confirmation; an offered Harmony is taken with a warning.
ask_instance_name() {
	local domain="$1" offer problem
	offer="$(trim "${HARMONY_INSTANCE_NAME:-}")"
	if [[ -z "$offer" ]]; then
		offer="$(trim "$(env_get "$ENV_FILE" INSTANCE_NAME)")"
		if [[ -z "$offer" ]] || instance_name_unchosen; then offer="$domain"; fi
	fi
	while :; do
		ask INSTANCE_NAME "Instance name, as the app and other servers show it" "$offer"
		INSTANCE_NAME="$(trim "$INSTANCE_NAME")"
		problem="$(instance_name_problem "$INSTANCE_NAME")"
		if [[ -n "$problem" ]]; then
			interactive || die "$problem (HARMONY_INSTANCE_NAME)"
			warn "$problem"
			continue
		fi
		is_software_name "$INSTANCE_NAME" || return 0
		warn "Harmony is the software's name: other servers show every instance named so under the same name."
		if is_software_name "$offer" || ! interactive || ask_yn "Name this instance Harmony anyway?" n; then
			return 0
		fi
	done
}

# instance_name_default_renamed: run after configure.sh where instance_name_unchosen held before
# it. instance_config.instance_name takes the new name of .env while it is still Harmony; a name
# set in the admin panel stays. Prints one line; never stops the caller.
instance_name_default_renamed() {
	local name out
	name="$(env_get "$ENV_FILE" INSTANCE_NAME)"
	[[ -n "$name" && "$name" != Harmony ]] || return 0
	if db_ready && out="$(db_sql -v name="$name" <<'SQL'
UPDATE public.instance_config
   SET config_value = to_jsonb(:'name'::text), updated_at = now()
 WHERE config_key = 'instance_name' AND config_value = '"Harmony"'::jsonb
RETURNING 1;
SQL
)"; then
		[[ "$out" != 1 ]] || ok "Instance name: $name, in place of Harmony, the name earlier releases offered. Admin, Config, Branding changes it."
	else
		warn "The instance is still named Harmony in the database; Admin, Config, Branding names it."
	fi
}

# Bytes of the _supabase database plus the write-ahead log.
analytics_disk_bytes() {
	db_sql -c "SELECT coalesce((SELECT pg_database_size(oid) FROM pg_database WHERE datname = '_supabase'), 0)
		+ coalesce((SELECT sum(size) FROM pg_ls_waldir()), 0)"
}

# analytics_delete_logs: deletes Logflare's data and prints the disk space freed; run with
# analytics and vector removed. In _supabase, the _analytics schema is emptied (Logflare's
# migrations refill it at its next start) and the publication logflare_pub dropped (those
# migrations stop at CREATE PUBLICATION when it exists). Logflare's replication slots,
# cainophile_% (temporary, in _supabase), are dropped after their walsenders are terminated;
# CHECKPOINT then removes the write-ahead log they retained.
analytics_delete_logs() {
	local before after
	before="$(analytics_disk_bytes)" && [[ "$before" =~ ^[0-9]+$ ]] || return 1
	if [[ "$(db_sql -c "SELECT 1 FROM pg_database WHERE datname = '_supabase'")" == 1 ]]; then
		db_sql -d _supabase >/dev/null <<'SQL' || return 1
SET lock_timeout = '10s';
DROP SCHEMA IF EXISTS _analytics CASCADE;
CREATE SCHEMA _analytics AUTHORIZATION supabase_admin;
DROP PUBLICATION IF EXISTS logflare_pub;
SQL
	fi
	db_sql >/dev/null <<'SQL' || return 1
DO $$
DECLARE
	s record;
	tries int := 0;
BEGIN
	PERFORM pg_terminate_backend(active_pid) FROM pg_replication_slots
	 WHERE slot_name LIKE 'cainophile\_%' AND active_pid IS NOT NULL;
	WHILE tries < 20 AND EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name LIKE 'cainophile\_%' AND active) LOOP
		PERFORM pg_sleep(0.5);
		tries := tries + 1;
	END LOOP;
	FOR s IN SELECT slot_name FROM pg_replication_slots WHERE slot_name LIKE 'cainophile\_%' AND NOT active LOOP
		BEGIN
			PERFORM pg_drop_replication_slot(s.slot_name);
		EXCEPTION WHEN object_in_use OR undefined_object THEN
			NULL;
		END;
	END LOOP;
END $$;
CHECKPOINT;
SQL
	after="$(analytics_disk_bytes)" && [[ "$after" =~ ^[0-9]+$ ]] || return 1
	db_sql -c "SELECT pg_size_pretty(greatest($before - $after, 0)::numeric)"
}

# analytics_default_off: an install that never chose log collection (analytics_unchosen before
# configure.sh) and now has it off. Removes analytics and vector and deletes the logs they
# stored, which nothing reads without Logflare. Prints one line; never stops the caller.
analytics_default_off() {
	local freed
	compose --profile logs rm -sf analytics vector >/dev/null 2>&1 ||
		warn "analytics and vector were not removed: harmony analytics off --delete-logs"
	if db_ready && freed="$(analytics_delete_logs)"; then
		ok "Supabase log collection is off now: it ran without having been chosen. Its stored logs are deleted, $freed freed. To turn it back on: harmony analytics on"
	else
		warn "Supabase log collection is off now; its stored logs are still in the database. Delete them once the database runs: harmony analytics off --delete-logs. To turn it back on: harmony analytics on"
	fi
}

# Container id of a running compose service; empty when it is not running.
svc_id() { compose ps -q --status running "$1" 2>/dev/null | head -1; }

# Environment of the running auth service, one VAR=value per line; empty when it is not running.
# The KEY='value' lines of its --config-dir (/etc/harmony-auth/*.env, written from Admin,
# Authentication) come first: GoTrue lets them override the container's environment, and readers
# take the first.
auth_env() {
	local id; id="$(svc_id auth)"
	[[ -n "$id" ]] || return 0
	docker exec "$id" sh -c 'cat /etc/harmony-auth/*.env 2>/dev/null' 2>/dev/null |
		sed -n "s/^\([A-Z0-9_]*\)='\([^']*\)'\$/\1=\2/p" || true
	docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null || true
}

# oauth_enabled [ENV]: the GoTrue OAuth providers that are on, space-separated. ENV (auth_env)
# names them by GOTRUE_EXTERNAL_<ID>_ENABLED; empty ENV falls back to supabase/.env's
# <ID>_ENABLED of the built-in providers.
oauth_enabled() {
	local env="${1-$(auth_env)}" p v out=""
	if [[ -n "$env" ]]; then
		for p in $GOTRUE_OAUTH_PROVIDERS; do
			v="$(printf '%s\n' "$env" | sed -n "s/^GOTRUE_EXTERNAL_$(printf '%s' "$p" | upper)_ENABLED=//p" | head -1)"
			if truthy "$v"; then out+="${out:+ }$p"; fi
		done
	else
		for p in $BUILTIN_OAUTH_PROVIDERS; do
			if truthy "$(env_get "$SB_ENV" "$(printf '%s' "$p" | upper)_ENABLED")"; then out+="${out:+ }$p"; fi
		done
	fi
	printf '%s' "$out"
}

# Postgres container: SUPABASE_DB_CONTAINER, else the compose `db` service.
db_container() {
	if [[ -n "${SUPABASE_DB_CONTAINER:-}" ]]; then printf '%s' "$SUPABASE_DB_CONTAINER"; return; fi
	local id; id="$(svc_id db)"
	printf '%s' "${id:-supabase-db}"
}

# psql as supabase_admin (superuser); pg_hba trusts it over 127.0.0.1 in the
# supabase/postgres image. Unaligned, tuples only.
db_sql() {
	docker exec -i -e PGOPTIONS='-c client_min_messages=warning' "$(db_container)" \
		psql -U supabase_admin -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 -qtAX "$@"
}

db_ready() { docker exec "$(db_container)" pg_isready -U postgres -h localhost >/dev/null 2>&1; }

# Registration. GoTrue's sign-up switch (DISABLE_SIGNUP) refuses every new account, those of
# sign-in providers included. The sign-up hook applies instance_config.registration_policy per
# sign-in method and signup_providers per provider (20261126500001); where the auth service runs
# that hook, the switch stays off.

# The auth service, as compose renders it, calls public.before_user_created_hook.
auth_runs_signup_hook() {
	local cfg
	cfg="$(compose config auth 2>/dev/null)" || return 1
	grep -Eq '^[[:space:]]+GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED: "?true"?$' <<<"$cfg" &&
		grep -Eq '^[[:space:]]+GOTRUE_HOOK_BEFORE_USER_CREATED_URI: "?pg-functions://postgres/public/before_user_created_hook"?$' <<<"$cfg"
}

# The database's sign-up hook applies the registration policy.
hook_applies_registration() {
	[[ "$(db_sql -c "SELECT coalesce((SELECT p.prosrc LIKE '%signup_registration_refusal%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.before_user_created_hook(jsonb)')), false)" 2>/dev/null)" == t ]]
}

registration_by_hook() { auth_runs_signup_hook && hook_applies_registration; }

# registration_policy_store POLICY: instance_config.registration_policy (open, invite, closed).
registration_policy_store() {
	db_sql -c "INSERT INTO public.instance_config (config_key, config_value, description)
		VALUES ('registration_policy', '\"$1\"'::jsonb, 'Who may create an account by email: open, invite or closed (harmony registration)')
		ON CONFLICT (config_key) DO UPDATE SET config_value = excluded.config_value, updated_at = now()" >/dev/null
}

# An install whose switch is on at REGISTRATION invite or closed hands the policy to the hook once
# the hook applies it: the policy is stored, then DISABLE_SIGNUP=false is written for the next
# recreation of the auth service. One at open with the switch on (no admin yet) keeps the switch.
registration_hand_over() {
	local policy
	truthy "$(env_get "$SB_ENV" DISABLE_SIGNUP)" || return 0
	policy="$(env_get "$ENV_FILE" REGISTRATION | lower)"
	case "$policy" in
		invite|invite-only) policy=invite ;;
		closed) ;;
		*) return 0 ;;
	esac
	registration_by_hook || return 0
	if ! registration_policy_store "$policy"; then
		warn "could not store instance_config.registration_policy; sign-up stays off in the auth service"
		return 0
	fi
	env_set "$SB_ENV" DISABLE_SIGNUP false
}

# Lines PROVIDER<TAB>MODE<TAB>DOMAINS of instance_config.signup_providers; empty when unread.
signup_modes() {
	db_sql -c "SELECT e.key || E'\t' || coalesce(lower(e.value ->> 'mode'), '') || E'\t' ||
		coalesce((SELECT string_agg(d, ',') FROM jsonb_array_elements_text(
			CASE WHEN jsonb_typeof(e.value -> 'domains') = 'array' THEN e.value -> 'domains' ELSE '[]'::jsonb END) d), '')
		FROM public.instance_config ic, jsonb_each(ic.config_value) e
		WHERE ic.config_key = 'signup_providers' AND jsonb_typeof(ic.config_value) = 'object'
		  AND jsonb_typeof(e.value) = 'object'
		ORDER BY 1" 2>/dev/null || true
}

# signup_mode_label LINES PROVIDER: who a provider's first sign-in makes an account for.
signup_mode_label() {
	local line mode domains
	line="$(printf '%s\n' "$1" | awk -F '\t' -v p="$2" '$1 == p { print; exit }')"
	mode="$(printf '%s' "$line" | cut -f2)"
	domains="$(printf '%s' "$line" | cut -f3)"
	case "$mode" in
		open) printf 'anyone' ;;
		domains) printf 'at %s' "${domains:-no domain}" ;;
		*) printf 'as registration' ;;
	esac
}

# Runs JavaScript (stdin) with node in the federation-server container, which
# carries SUPABASE_URL (Kong on the compose network) and the Supabase keys.
fed_node() {
	local id; id="$(svc_id federation-server)"
	[[ -n "$id" ]] || die "federation-server is not running; start the stack: docker compose up -d"
	docker exec -i "$id" node --input-type=module -
}

b64() { printf '%s' "$1" | base64 | tr -d '\n'; }

# Interaction: prompts read /dev/tty, so they work under `curl | bash`.
# HARMONY_NONINTERACTIVE=1, or no terminal, answers every prompt with its default.
interactive() {
	[[ "${HARMONY_NONINTERACTIVE:-0}" != 1 ]] && { : < /dev/tty; } 2>/dev/null
}

# ask VAR "question" "default"
ask() {
	local __var="$1" __q="$2" __def="${3:-}" __ans=""
	if interactive; then
		if [[ -n "$__def" ]]; then
			read -rp "$__q [$__def]: " __ans < /dev/tty
		else
			read -rp "$__q: " __ans < /dev/tty
		fi
	fi
	printf -v "$__var" '%s' "${__ans:-$__def}"
}

# ask_yn "question" default(y|n): status 0 for yes.
ask_yn() {
	local __a
	ask __a "$1 (y/n)" "$2"
	truthy "$__a"
}

# ask_secret VAR "question": hidden input; empty when not interactive.
ask_secret() {
	local __var="$1" __ans=""
	if interactive; then
		read -rsp "$2: " __ans < /dev/tty
		echo > /dev/tty
	fi
	printf -v "$__var" '%s' "$__ans"
}

gen_password() { openssl rand -base64 18 | tr -d '\n/+=' | cut -c1-20; }

# A generated secret stays out of the scripts' output (pipes, logs) and off the terminal's normal
# screen and scrollback. With a terminal (interactive, /dev/tty writable) reveal_secret draws it
# on /dev/tty's alternate screen (DEC 1049) until Enter. Without one it goes to SECRET_FILE, a file
# only this user can read, and only the path is printed: self-host/.secret-<date>-<time>-<pid>,
# else $HOME/harmony-secret-XXXXXX when self-host/ is not writable.
SECRET_FILE=""
reveal_on_tty() { interactive && [[ -w /dev/tty ]]; }

# secret_ready: status 0 when reveal_secret has a place for a secret, 1 when it has none. Without
# a terminal it creates SECRET_FILE, empty, now. Run it before the secret takes effect.
secret_ready() {
	reveal_on_tty && return 0
	[[ -n "$SECRET_FILE" && -f "$SECRET_FILE" ]] && return 0
	SECRET_FILE="$SELF_HOST_DIR/.secret-$(date +%Y%m%d-%H%M%S)-$$"
	( umask 077 && set -C && : > "$SECRET_FILE" ) 2>/dev/null && return 0
	SECRET_FILE="$(mktemp "${HOME:-/nonexistent}/harmony-secret-XXXXXX" 2>/dev/null)" && return 0
	SECRET_FILE=""
	return 1
}

# secret_discard: removes SECRET_FILE while it is still empty (the secret never took effect).
secret_discard() {
	if [[ -n "$SECRET_FILE" && -f "$SECRET_FILE" && ! -s "$SECRET_FILE" ]]; then rm -f "$SECRET_FILE"; fi
	SECRET_FILE=""
}

# The Linux console and GNU screen without altscreen ignore 1049 and draw on the normal screen,
# so the screen is cleared before the switch back.
reveal_leave_screen() { printf '\033[H\033[2J\033[?1049l' > /dev/tty; }

# INT or TERM while the secret is on screen: clear it, restore the caller's traps, re-raise.
reveal_interrupted() {
	reveal_leave_screen
	eval "${REVEAL_TRAP_INT:-trap - INT}"
	eval "${REVEAL_TRAP_TERM:-trap - TERM}"
	kill -s "$1" "$$"
	exit $((128 + $(kill -l "$1")))
}

# reveal_secret LABEL VALUE: shows a generated secret once (see SECRET_FILE above).
reveal_secret() {
	local label="$1" value="$2"
	if reveal_on_tty; then
		# Lines typed earlier (an Enter during a long pull) would end the wait at once.
		while read -r -t 0 _ < /dev/tty; do read -r _ < /dev/tty || break; done
		REVEAL_TRAP_INT="$(trap -p INT)"; REVEAL_TRAP_TERM="$(trap -p TERM)"
		trap 'reveal_interrupted INT' INT
		trap 'reveal_interrupted TERM' TERM
		{
			printf '\033[?1049h\033[H\033[2J'
			printf '\n   %s\n\n      %s%s%s\n\n   Store it now. Enter clears it from the screen.' \
				"$label" "$c_bold" "$value" "$c_reset"
		} > /dev/tty
		read -r _ < /dev/tty || true
		reveal_leave_screen
		eval "${REVEAL_TRAP_INT:-trap - INT}"
		eval "${REVEAL_TRAP_TERM:-trap - TERM}"
		ok "$label shown once and cleared from the screen"
	else
		secret_ready || die "nowhere to store the generated secret: no terminal, and neither $SELF_HOST_DIR nor ${HOME:-\$HOME} is writable"
		printf '%s\n' "$value" > "$SECRET_FILE"
		ok "$label written to $SECRET_FILE (readable by $(id -un) only; delete it once stored)"
		SECRET_FILE=""
	fi
}

# Release tag (vX.Y.Z) of the newest published release; empty when unknown.
latest_release() {
	command -v curl >/dev/null || return 0
	{ curl -fsS --max-time 10 -H 'Accept: application/vnd.github+json' "$RELEASES_API" 2>/dev/null || true; } |
		sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p' | head -1
}

# Public IPv4/IPv6 of this host as the internet sees it; empty when unknown.
# HARMONY_PUBLIC_IP overrides the IPv4 lookup.
public_ip4() {
	if [[ -n "${HARMONY_PUBLIC_IP:-}" ]]; then printf '%s' "$HARMONY_PUBLIC_IP"; return; fi
	local u ip
	for u in https://api.ipify.org https://ipv4.icanhazip.com https://ifconfig.me/ip; do
		ip="$(curl -4 -fsS --max-time 6 "$u" 2>/dev/null | tr -d '[:space:]')" || continue
		[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && { printf '%s' "$ip"; return 0; }
	done
	return 0
}
public_ip6() {
	local u ip
	for u in https://api6.ipify.org https://ipv6.icanhazip.com; do
		ip="$(curl -6 -fsS --max-time 6 "$u" 2>/dev/null | tr -d '[:space:]')" || continue
		[[ "$ip" == *:* ]] && { printf '%s' "$ip"; return 0; }
	done
	return 0
}

# Addresses NAME resolves to, one per line: resolve4 the A records, resolve6
# the AAAA records.
resolve4() { { getent ahostsv4 "$1" 2>/dev/null || true; } | awk '{print $1}' | sort -u; }
resolve6() { { getent ahostsv6 "$1" 2>/dev/null || true; } | awk '$1 ~ /:/ && $1 !~ /^::ffff:/ {print $1}' | sort -u; }

# is_private_addr ADDR: an address the internet cannot reach. IPv4: RFC 1918, loopback,
# link-local, CGNAT (100.64/10). IPv6: loopback, unique-local fc00::/7, link-local fe80::/10.
is_private_addr() {
	case "$1" in
		10.*|127.*|169.254.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
		100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;;
		::1|[fF][cCdD]*:*|[fF][eE][89aAbB]*:*) return 0 ;;
	esac
	return 1
}
is_loopback_addr() { case "$1" in 127.*|::1) return 0 ;; esac; return 1; }

# doh_records NAME TYPE: NAME's records of TYPE (A, AAAA or CNAME) from Cloudflare's
# DNS-over-HTTPS resolver (JSON API), one per line, trailing dot removed; empty without curl or
# an answer. Answers of other types (a CNAME before the A records, the SOA of an empty answer)
# are skipped by their numeric type.
doh_records() {
	local num
	case "$2" in A) num=1 ;; AAAA) num=28 ;; CNAME) num=5 ;; *) return 0 ;; esac
	command -v curl >/dev/null || return 0
	{ curl -fsS --max-time 6 -H 'accept: application/dns-json' \
		"https://cloudflare-dns.com/dns-query?name=$1&type=$2" 2>/dev/null || true; } |
		{ grep -o "\"type\": *$num,[^}]*\"data\": *\"[^\"]*\"" || true; } |
		sed 's/.*"\([^"]*\)"$/\1/; s/\.$//'
}

# dns_addrs NAME [doh]: sets DNS4 and DNS6, NAME's IPv4 and IPv6 addresses (space-separated),
# and DNS_LOCAL. Loopback answers come from this host's /etc/hosts (cloud-init writes
# 127.0.1.1 <fqdn>) and hide the public records: they are left out and listed in DNS_LOCAL, and
# when nothing else answers and the second argument is doh, DNS4 and DNS6 come from doh_records.
dns_addrs() {
	local name="$1" addr
	DNS4=""; DNS6=""; DNS_LOCAL=""
	for addr in $(resolve4 "$name") $(resolve6 "$name"); do
		if is_loopback_addr "$addr"; then DNS_LOCAL+="${DNS_LOCAL:+ }$addr"
		elif [[ "$addr" == *:* ]]; then DNS6+="${DNS6:+ }$addr"
		else DNS4+="${DNS4:+ }$addr"
		fi
	done
	if [[ -z "$DNS4$DNS6" && -n "$DNS_LOCAL" && "${2:-}" == doh ]]; then
		DNS4="$(doh_records "$name" A | tr '\n' ' ' | sed 's/ $//')"
		DNS6="$(doh_records "$name" AAAA | tr '\n' ' ' | sed 's/ $//')"
	fi
}

# canonical_name NAME [doh]: where NAME's CNAME chain ends, as the first line of `getent ahosts`
# names it (AI_CANONNAME); NAME itself without a CNAME. When nothing resolves (glibc skips AAAA
# lookups on a host without IPv6: AI_ADDRCONFIG) and the second argument is doh, the first CNAME
# from doh_records. Empty when neither knows NAME.
canonical_name() {
	local cn
	cn="$({ getent ahosts "$1" 2>/dev/null || true; } | awk 'NR == 1 {print $3}')"
	[[ -n "$cn" || "${2:-}" != doh ]] || cn="$(doh_records "$1" CNAME | head -1)"
	printf '%s' "${cn%.}" | lower
}

# tunnel_dns_only NAME [doh]: NAME is a Cloudflare Tunnel record set to DNS only. Such a record
# shows its CNAME, <tunnel id>.cfargotunnel.com, whose only address is AAAA fd10:aec2:5dae::. A
# proxied record answers with Cloudflare's own addresses and hides the target.
tunnel_dns_only() {
	[[ "$(canonical_name "$1" "${2:-}")" == *.cfargotunnel.com ]] && return 0
	[[ " $(resolve6 "$1" | tr '\n' ' ') " == *" fd10:aec2:5dae:: "* ]]
}

# cloudflare_zone NAME: the zone NAME belongs to when Cloudflare hosts it, from the SOA in
# Cloudflare's DNS-over-HTTPS answer (Answer at the apex, Authority below it). Empty when the
# SOA's primary nameserver is not *.ns.cloudflare.com, or nothing answers.
cloudflare_zone() {
	command -v curl >/dev/null || return 0
	{ curl -fsS --max-time 6 -H 'accept: application/dns-json' \
		"https://cloudflare-dns.com/dns-query?name=$1&type=SOA" 2>/dev/null || true; } |
		{ grep -o '"name": *"[^"]*", *"type": *6,[^}]*"data": *"[^" ]*\.ns\.cloudflare\.com\.' || true; } |
		sed 's/^"name": *"\([^"]*\)".*/\1/; s/\.$//' | head -1 | lower
}

# edge_flat NAME: NAME lies two or more labels below its Cloudflare zone, deeper than Universal
# SSL reaches (the zone and *.zone). Sets EDGE_ZONE and EDGE_FLAT, NAME one level below the zone
# (db.chat.example.com -> db-chat.example.com); both empty otherwise. NAME needs no records: the
# SOA of an empty answer names the zone.
edge_flat() {
	local zone rest
	EDGE_ZONE=""; EDGE_FLAT=""
	zone="$(cloudflare_zone "$1")"
	[[ -n "$zone" && "$1" == *."$zone" ]] || return 1
	rest="${1%."$zone"}"
	[[ "$rest" == *.* ]] || return 1
	EDGE_ZONE="$zone"; EDGE_FLAT="${rest//./-}.$zone"
}

# edge_cert_missing NAME: edge_flat NAME, and a TLS handshake with it fails with alert 40
# (handshake failure), Cloudflare's answer for a proxied name no edge certificate covers. Caddy
# without a certificate answers alert 80 instead. Sets EDGE_ZONE and EDGE_FLAT as edge_flat.
edge_cert_missing() {
	local err
	edge_flat "$1" || return 1
	if err="$(curl -sS -o /dev/null --max-time 8 "https://$1/" 2>&1 >/dev/null)" || [[ "$err" != *"handshake failure"* ]]; then
		EDGE_ZONE=""; EDGE_FLAT=""
		return 1
	fi
}

# DNS names the instance serves: DOMAIN, DB_DOMAIN and, with voice, LIVEKIT_DOMAIN.
instance_names() {
	local d db lk
	d="$(env_get "$ENV_FILE" DOMAIN)"; db="$(env_get "$ENV_FILE" DB_DOMAIN)"; lk="$(env_get "$ENV_FILE" LIVEKIT_DOMAIN)"
	printf '%s\n' "$d" "${db:-db.$d}"
	if truthy "$(env_get "$ENV_FILE" ENABLE_VOICE)"; then printf '%s\n' "${lk:-live.$d}"; fi
}

# Cloudflare's edge ranges: cloudflare.com/ips-v4 and ips-v6, the Caddyfile's trusted_proxies.
CLOUDFLARE_V4="173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22"
CLOUDFLARE_V6="2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32"

# prefix32 ADDR: the first 32 bits of an IPv4 address, or of an IPv6 address's first two groups,
# as a number; status 1 for anything else.
prefix32() {
	local -a g
	if [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
		echo $(( (10#${BASH_REMATCH[1]} << 24) | (10#${BASH_REMATCH[2]} << 16) | (10#${BASH_REMATCH[3]} << 8) | 10#${BASH_REMATCH[4]} ))
		return 0
	fi
	[[ "$1" == *:* ]] || return 1
	IFS=: read -r -a g <<<"$1"
	[[ "${g[0]}" =~ ^[0-9a-fA-F]{1,4}$ && "${g[1]:-0}" =~ ^[0-9a-fA-F]{0,4}$ ]] || return 1
	echo $(( (16#${g[0]} << 16) | 16#${g[1]:-0} ))
}

# is_cloudflare_addr ADDR: ADDR lies in one of Cloudflare's edge ranges. Every range is /32 or
# shorter, so the first 32 bits decide for IPv6 too.
is_cloudflare_addr() {
	local ip cidr net bits ranges="$CLOUDFLARE_V4"
	[[ "$1" == *:* ]] && ranges="$CLOUDFLARE_V6"
	ip="$(prefix32 "$1")" || return 1
	for cidr in $ranges; do
		net="$(prefix32 "${cidr%/*}")"; bits="${cidr#*/}"
		(( (ip >> (32 - bits)) == (net >> (32 - bits)) )) && return 0
	done
	return 1
}

# Setup kinds, how people reach the server. public: its own public address, Let's Encrypt
# certificates. tunnel: a Cloudflare Tunnel, Caddy's own CA. lan: this network only, Caddy's own
# CA, which each device trusts. SETUP in .env holds the answer; CADDY_TLS follows it. A reverse
# proxy of one's own in front is no kind: docs/self-host/docker-compose.md.
setup_menu() {
	printf '%s\n' "How will people reach this server?" \
		"   1) Its own public IP: a VPS, or ports 80/443 forwarded at home (Let's Encrypt)" \
		"   2) A Cloudflare Tunnel, no open ports (Caddy's own certificates)" \
		"   3) This network only (LAN; devices trust Caddy's certificate)"
}

# setup_kind ANSWER: public, tunnel or lan for a kind's name or its menu number; empty otherwise.
setup_kind() {
	case "$(printf '%s' "$1" | lower | tr -d '[:space:]')" in
		1|public) echo public ;; 2|tunnel) echo tunnel ;; 3|lan) echo lan ;;
	esac
}

# setup_number KIND: its menu number.
setup_number() { case "$1" in public) echo 1 ;; tunnel) echo 2 ;; lan) echo 3 ;; esac; }

# setup_infer NAME [doh]: the setup kind NAME's DNS and this host suggest. tunnel: a Cloudflare
# Tunnel record set to DNS only, or a tunnel connector on this host (cloudflared_runs) while NAME
# has no records or only Cloudflare's addresses. Every proxied record answers with Cloudflare's
# addresses and hides its target: without a connector here they read as public, a proxy in front
# of this server. lan: private addresses only. public otherwise, also without records.
setup_infer() {
	local addr cf=false private=false other=false
	if tunnel_dns_only "$1" "${2:-}"; then echo tunnel; return 0; fi
	dns_addrs "$1" "${2:-}"
	for addr in $DNS4 $DNS6; do
		if is_cloudflare_addr "$addr"; then cf=true
		elif is_private_addr "$addr"; then private=true
		else other=true
		fi
	done
	if ! $private && ! $other && cloudflared_runs; then echo tunnel
	elif $private && ! $other && ! $cf; then echo lan
	else echo public
	fi
}

# setup_from_tls TLS NAME [doh]: the setup kind of a TLS mode. public for acme, or the contact
# email CADDY_TLS holds for it; for internal, tunnel when setup_infer finds one, else lan.
setup_from_tls() {
	if [[ "$1" != internal ]]; then echo public; return 0; fi
	if [[ "$(setup_infer "$2" "${3:-}")" == tunnel ]]; then echo tunnel; else echo lan; fi
}

# setup_installed NAME [doh]: the configured setup kind: SETUP in .env, else setup_from_tls of
# CADDY_TLS, as for an install configured before SETUP existed. A CADDY_TLS edited by hand that
# contradicts SETUP decides: internal beside public reads as that internal CA, an email beside
# tunnel or lan as public; a certificate and key pair contradicts no kind. docker-compose.yml
# passes internal for an empty or absent CADDY_TLS once .env names a DOMAIN. Empty without either.
setup_installed() {
	local s tls
	s="$(setup_kind "$(env_get "$ENV_FILE" SETUP)")"
	tls="$(env_get "$ENV_FILE" CADDY_TLS)"
	[[ -n "$tls" || -z "$(env_get "$ENV_FILE" DOMAIN)" ]] || tls=internal
	if [[ -n "$s" ]] && ! [[ ( "$s" == public && "$tls" == internal ) || ( "$s" != public && -n "$tls" && "$tls" != internal && "$tls" != *[[:space:]]* ) ]]; then
		echo "$s"; return 0
	fi
	[[ -z "$tls" ]] || setup_from_tls "$tls" "$1" "${2:-}"
}

# setup_offer NAME [doh]: sets SETUP_OFFER, the setup kind the question offers. HARMONY_SETUP;
# else HARMONY_TLS, acme as public and internal as the configured tunnel or lan, else as
# setup_from_tls; else the configured kind (setup_installed); else NAME's DNS (setup_infer).
setup_offer() {
	local stored
	SETUP_OFFER=""
	if [[ -n "${HARMONY_SETUP:-}" ]]; then
		SETUP_OFFER="$(setup_kind "$HARMONY_SETUP")"
		[[ -n "$SETUP_OFFER" ]] || die "HARMONY_SETUP is public, tunnel or lan"
		return 0
	fi
	case "${HARMONY_TLS:-}" in
		acme) SETUP_OFFER=public ;;
		internal)
			stored="$(setup_kind "$(env_get "$ENV_FILE" SETUP)")"
			case "$stored" in
				tunnel|lan) SETUP_OFFER="$stored" ;;
				*) SETUP_OFFER="$(setup_from_tls internal "$1" "${2:-}")" ;;
			esac ;;
		"")
			SETUP_OFFER="$(setup_installed "$1" "${2:-}")"
			[[ -n "$SETUP_OFFER" ]] || SETUP_OFFER="$(setup_infer "$1" "${2:-}")" ;;
		*) die "HARMONY_TLS is acme or internal" ;;
	esac
}

# cloudflared_container: a running Cloudflare Tunnel connector container, as one line: its name,
# its network mode, then its extra hosts (HostConfig.ExtraHosts, NAME:ADDRESS; Docker stores
# --add-host NAME=ADDRESS in that form too). A connector is cloudflared run with its tunnel
# command (tunnel run, tunnel --config FILE run, tunnel run --token TOKEN): its image or command
# names cloudflared and its command holds the word tunnel. proxy-dns (a DNS-over-HTTPS proxy) and
# access are no connectors. Empty without one.
cloudflared_container() {
	local -a ids
	read -r -a ids <<<"$({ docker ps -q 2>/dev/null || true; } | tr '\n' ' ')"
	[[ ${#ids[@]} -gt 0 ]] || return 0
	{ docker inspect -f '{{.Name}} {{.HostConfig.NetworkMode}}{{range .HostConfig.ExtraHosts}} {{.}}{{end}}|{{.Config.Image}} {{.Path}} {{join .Args " "}}' "${ids[@]}" 2>/dev/null || true; } |
		awk '{
			i = index($0, "|"); cmd = " " substr($0, i + 1) " "
			if (cmd ~ /cloudflared/ && cmd ~ /[ \t\n]tunnel[ \t\n]/) { print substr($0, 2, i - 2); exit }
		}'
}

# cloudflared_process [ROOT]: a cloudflared process with the tunnel command runs on this host:
# /proc/PID/comm is cloudflared, and /proc/PID/cmdline holds the word tunnel. ROOT replaces /proc.
cloudflared_process() {
	local comm args
	while IFS= read -r comm; do
		args="$(tr '\0' ' ' 2>/dev/null < "${comm%/comm}/cmdline")" || continue
		[[ " $args " == *[[:space:]]tunnel[[:space:]]* ]] && return 0
	done < <(grep -lsxF cloudflared "${1:-/proc}"/[0-9]*/comm)
	return 1
}

# cloudflared_runs: a Cloudflare Tunnel connector runs on this host, in a container or as a service.
cloudflared_runs() { [[ -n "$(cloudflared_container)" ]] || cloudflared_process; }

# cloudflared_host: the name cloudflared reaches this server's Caddy by. host.docker.internal for
# a cloudflared container on a network of its own; localhost for one on the host network, a
# service on the host, or none found.
cloudflared_host() {
	local -a c
	read -r -a c <<<"$(cloudflared_container)"
	if [[ ${#c[@]} -gt 0 && "${c[1]:-}" != host ]]; then echo host.docker.internal; else echo localhost; fi
}

# cloudflared_unresolved: the name of a cloudflared container on a network of its own without a
# host.docker.internal extra host; status 1 otherwise. Docker Engine on Linux resolves that name
# in a container only through --add-host=host.docker.internal:host-gateway (getent hosts answers
# 172.17.0.1 with it, nothing without it; Docker Engine 29.9.2).
cloudflared_unresolved() {
	local -a c
	read -r -a c <<<"$(cloudflared_container)"
	[[ ${#c[@]} -ge 2 && "${c[1]}" != host && " ${c[*]:2} " != *" host.docker.internal:"* ]] || return 1
	printf '%s' "${c[0]}"
}

# cloudflared_add_host NAME: how cloudflared's container NAME gets host.docker.internal while its
# tunnel keeps running. Docker sets extra hosts at creation only; a second connector of the same
# tunnel takes over before NAME goes.
cloudflared_add_host() {
	printf '%s' "give it the extra host host.docker.internal:host-gateway: in docker compose, extra_hosts: [\"host.docker.internal:host-gateway\"] on its service, then docker compose up -d; started by docker run, start a second connector of the same tunnel with --add-host=host.docker.internal:host-gateway (a token tunnel: cloudflare/cloudflared tunnel run --token <tunnel token>; a credentials-file tunnel: the image, arguments and mounts of $1, docker inspect $1 shows them), and once Cloudflare Zero Trust lists it, docker rm -f $1"
}

# Newest backup directory under backups/; empty when none. Names sort by time.
latest_backup() {
	local m last=""
	for m in "$BACKUP_DIR"/*/manifest; do
		[[ -f "$m" ]] && last="${m%/manifest}"
	done
	printf '%s' "$last"
}

# Deletes complete update backups (TIME-OLD-to-NEW) past the newest HARMONY_KEEP_UPDATE_BACKUPS
# (environment, then .env; default 5, 0 keeps all). OLD-to-OLD, written by a run at an unchanged
# commit, counts apart: only an OLD-to-NEW dump holds the schema a rollback returns to. A failed
# deletion warns; the update has already succeeded.
prune_update_backups() {
	local keep="${HARMONY_KEEP_UPDATE_BACKUPS:-$(env_get "$ENV_FILE" HARMONY_KEEP_UPDATE_BACKUPS)}"
	keep="${keep:-5}"
	if [[ ! "$keep" =~ ^[0-9]+$ ]]; then
		warn "HARMONY_KEEP_UPDATE_BACKUPS is not a number ($keep); no backup deleted"
		return 0
	fi
	keep=$((10#$keep))
	(( keep > 0 )) || return 0
	local re='^[0-9]{8}-[0-9]{6}-([0-9a-f]+)-to-([0-9a-f]+)(-[0-9]+)?$'
	local i dir m changed=0 same=0 freed
	local -a all=() old=()
	for m in "$BACKUP_DIR"/*/manifest; do
		[[ -f "$m" ]] && all+=("${m%/manifest}")
	done
	for (( i = ${#all[@]} - 1; i >= 0; i-- )); do
		dir="${all[i]}"
		[[ "${dir##*/}" =~ $re ]] || continue
		if [[ "${BASH_REMATCH[1]}" == "${BASH_REMATCH[2]}" ]]; then
			same=$((same + 1)); (( same > keep )) && old+=("$dir")
		else
			changed=$((changed + 1)); (( changed > keep )) && old+=("$dir")
		fi
	done
	[[ ${#old[@]} -gt 0 ]] || return 0
	freed="$(du -shc "${old[@]}" 2>/dev/null | tail -1 | cut -f1 || true)"
	if rm -rf -- "${old[@]}"; then
		info "Old update backups deleted: ${#old[@]} ($freed freed). HARMONY_KEEP_UPDATE_BACKUPS in .env sets how many stay."
	else
		warn "Some old update backups in $BACKUP_DIR were not deleted."
	fi
}

# KiB of the newest backup's database dump; 0 when there is none. A dump of the same database
# compresses alike, so it stands for the next one.
last_dump_kb() {
	local f last=""
	for f in "$BACKUP_DIR"/*/database.dump; do [[ -f "$f" ]] && last="$f"; done
	[[ -n "$last" ]] || { echo 0; return; }
	echo $(( $(stat -c %s "$last" 2>/dev/null || wc -c < "$last") / 1024 ))
}

# reclaim_update_backups NEED_KB: when the filesystem of backups/ has less than NEED_KB free,
# deletes complete update backups (TIME-OLD-to-NEW) until their sizes (du -sk) cover the shortfall:
# OLD-to-OLD before OLD-to-NEW, as prune_update_backups ranks them, oldest first within each. The
# newest update backup and every backup of another name stay. Deletes nothing when all it may
# delete would not cover the shortfall, or when HARMONY_KEEP_UPDATE_BACKUPS is 0 or not a number.
reclaim_update_backups() {
	local need="$1" free kb total=0 dir m
	local keep="${HARMONY_KEEP_UPDATE_BACKUPS:-$(env_get "$ENV_FILE" HARMONY_KEEP_UPDATE_BACKUPS)}"
	keep="${keep:-5}"
	[[ "$keep" =~ ^[0-9]+$ ]] && (( 10#$keep > 0 )) || return 0
	free="$(free_kb "$BACKUP_DIR")"
	[[ "$free" =~ ^[0-9]+$ ]] && (( free < need )) || return 0
	local re='^[0-9]{8}-[0-9]{6}-([0-9a-f]+)-to-([0-9a-f]+)(-[0-9]+)?$'
	local -a all=() same=() changed=() picked=()
	for m in "$BACKUP_DIR"/*/manifest; do
		dir="${m%/manifest}"
		[[ -f "$m" && "${dir##*/}" =~ $re ]] && all+=("$dir")
	done
	[[ ${#all[@]} -gt 1 ]] || return 0
	for dir in "${all[@]:0:${#all[@]}-1}"; do
		[[ "${dir##*/}" =~ $re ]] || continue
		if [[ "${BASH_REMATCH[1]}" == "${BASH_REMATCH[2]}" ]]; then same+=("$dir"); else changed+=("$dir"); fi
	done
	for dir in ${same[@]+"${same[@]}"} ${changed[@]+"${changed[@]}"}; do
		(( free + total < need )) || break
		kb="$(du -sk "$dir" 2>/dev/null | awk 'NR == 1 { print $1 }')" || kb=0
		[[ "$kb" =~ ^[0-9]+$ ]] || kb=0
		picked+=("$dir")
		total=$((total + kb))
	done
	(( ${#picked[@]} > 0 && free + total >= need )) || return 0
	if rm -rf -- "${picked[@]}"; then
		info "Old update backups deleted to make room: ${#picked[@]} ($(human_kb "$total")): ${picked[*]##*/}"
	else
		warn "Some old update backups in $BACKUP_DIR were not deleted."
	fi
}

# --- local edits -----------------------------------------------------------------
# self-host/docker-compose.override.yml holds an instance's own Compose settings; git ignores it.
# Compose loads it by itself while COMPOSE_FILE is unset, merged after `include:` is resolved, so
# it changes Supabase's services as well as Harmony's. An edit to a tracked file stops `git
# checkout` of a release that changes the same file.
LOCAL_OVERRIDE="$SELF_HOST_DIR/docker-compose.override.yml"
# Tracked Compose files whose edits move into LOCAL_OVERRIDE, relative to REPO_DIR.
LOCAL_EDIT_COMPOSE=(self-host/supabase-overrides.yml self-host/docker-compose.yml)

# Tracked files that differ from HEAD, staged or not, one per line, relative to REPO_DIR.
tracked_edits() { git -C "$REPO_DIR" diff --name-only HEAD -- 2>/dev/null || true; }

# Digest of the configuration `docker compose config` renders in self-host/ with every profile on,
# the files COMPOSE_FILE names as compose() runs them; status 1 when Compose refuses it.
# Interpolated values, secrets among them, do not leave the pipe.
compose_render() {
	local out
	out="$(cd "$SELF_HOST_DIR" && docker compose --profile '*' config 2>/dev/null | sha256sum
		exit "${PIPESTATUS[0]}")" || return 1
	printf '%s' "${out%% *}"
}

# Block-style YAML, read by the compose_* helpers below: a path of mapping keys names each value;
# a sequence item is named by its text, or by NAME for NAME=value. Values of the first file go to
# P, of the second to E (order, RI: their order and indent), of the third to O. A carriage return
# and trailing blanks do not count, nor do comments and blank lines; a line outside that subset
# sets bad.
# shellcheck disable=SC2016
COMPOSE_YAML_AWK='
function flush() {
	if (cur == "") return
	if (f == 1) P[cur] = txt
	else if (f == 2) { if (!(cur in E)) order[++n] = cur; E[cur] = txt; RI[cur] = rind }
	else O[cur] = txt
	cur = ""
}
function path(   i, p) { p = ""; for (i = 1; i <= sp; i++) p = p (i > 1 ? SUBSEP : "") sk[i]; return p }
# A key with no value and nothing under it is a value of its own.
function settle(ind, seq) {
	if (pend == "") return
	if (ind > pind || (seq && ind == pind)) { pend = ""; return }
	cur = pend; txt = pline; rind = pind; pend = ""; sp--; flush()
}
function parent(p, c, k) { return substr(p, 1, length(p) - length(c[k]) - 1) }
{ sub(/\r$/, ""); sub(/[ \t]+$/, "") }
FNR == 1 { flush(); settle(-1, 0); sp = 0; f++ }
/^[ ]*(#.*)?$/ || /^(---|\.\.\.)/ { next }
{
	match($0, /^ */); ind = RLENGTH; s = substr($0, ind + 1)
	if (cur != "" && ind > rind) { txt = txt "\n" $0; next }
	flush()
	seq = (s ~ /^-( |$)/)
	settle(ind, seq)
	while (sp > 0 && (si[sp] > ind || (!seq && si[sp] == ind))) sp--
	if (seq) {
		id = substr(s, 3)
		if (id ~ /^[A-Za-z_][A-Za-z0-9_]*(=|$)/) sub(/=.*/, "", id)
		cur = path() SUBSEP "[" id "]"; txt = $0; rind = ind
		next
	}
	if (!match(s, /^("[^"]*"|\047[^\047]*\047|[^ #"\047][^:#]*)[ ]*:( |$)/)) { bad = 1; next }
	key = substr(s, 1, RLENGTH); rest = substr(s, RLENGTH + 1)
	sub(/[ ]*:[ ]?$/, "", key); sub(/^[ ]+/, "", rest)
	sk[++sp] = key; si[sp] = ind
	if (rest == "" || rest ~ /^#/ || rest ~ /^&[^ ]+[ ]*(#.*)?$/) { pend = path(); pline = $0; pind = ind; next }
	cur = path(); txt = $0; rind = ind; sp--
}
END { flush(); settle(-1, 0) }
'

# compose_edit_override RELEASE EDITED: a Compose file that, merged over RELEASE, gives EDITED.
# Compose appends sequence items and replaces command, entrypoint and healthcheck test, which come
# out whole. Status 1, nothing printed, when EDITED drops a value (an override drops one only
# through !reset) or has a line outside COMPOSE_YAML_AWK's subset.
compose_edit_override() {
	awk "$COMPOSE_YAML_AWK"'
	END {
		if (bad) exit 1
		for (p in E) {
			k = split(p, c, SUBSEP)
			if (k > 1 && c[k] ~ /^\[/ && c[k - 1] ~ /^(command|entrypoint|test)$/ && (!(p in P) || P[p] != E[p]))
				whole[parent(p, c, k)] = 1
		}
		for (p in P) {
			if (p in E) continue
			k = split(p, c, SUBSEP)
			if (!(c[k] ~ /^\[/ && (parent(p, c, k) in whole))) exit 1
		}
		m = 0
		for (i = 1; i <= n; i++) {
			p = order[i]; k = split(p, c, SUBSEP)
			if ((p in P) && P[p] == E[p] && !(c[k] ~ /^\[/ && (parent(p, c, k) in whole))) continue
			for (j = 1; j < k && j <= m && pr[j] == c[j]; j++) ;
			for (; j < k; j++) { printf "%" (2 * (j - 1)) "s%s:\n", "", c[j]; pr[j] = c[j] }
			m = k - 1
			nl = split(E[p], L, "\n"); sh = 2 * (k - 1) - RI[p]
			for (j = 1; j <= nl; j++) {
				if (sh >= 0) printf "%" sh "s%s\n", "", L[j]
				else print substr(L[j], 1 - sh)
			}
		}
	}' "$1" "$2"
}

# compose_override_overlap OLD NEW OVERRIDE: the values OVERRIDE sets that NEW changes from OLD,
# one dotted path per line (services.storage.environment.REGION). An environment entry is the
# same value as a mapping key or as NAME=value; command, entrypoint and healthcheck test count
# whole. Status 1, nothing printed, when a file has a line outside COMPOSE_YAML_AWK's subset.
compose_override_overlap() {
	awk "$COMPOSE_YAML_AWK"'
	function norm(p,   c, k, i, q) {
		k = split(p, c, SUBSEP)
		if (k > 1 && c[k] ~ /^\[/ && c[k - 1] ~ /^(command|entrypoint|test)$/) k--
		q = ""
		for (i = 1; i <= k; i++) { gsub(/^\[|\]$/, "", c[i]); q = q (i > 1 ? "." : "") c[i] }
		return q
	}
	END {
		if (bad) exit 1
		for (p in P) if (!(p in E) || P[p] != E[p]) C[norm(p)] = 1
		for (p in E) if (!(p in P)) C[norm(p)] = 1
		for (p in O) {
			o = norm(p)
			for (q in C)
				if (q == o || index(q, o ".") == 1 || index(o, q ".") == 1) { hit[o] = 1; break }
		}
		for (o in hit) print o
	}' "$1" "$2" "$3" | sort
	return "${PIPESTATUS[0]}"
}

# Saves the edits to tracked files in backups/local-edits-TIME-XXXX: changes.patch (git apply
# applies it at the commit it names) and each edited file under files/. Prints the directory;
# nothing without edits.
local_edits_save() {
	local dir f
	[[ -n "$(tracked_edits)" ]] || return 0
	mkdir -p "$BACKUP_DIR"
	dir="$(mktemp -d "$BACKUP_DIR/local-edits-$(date -u +%Y%m%d-%H%M%S)-XXXX")" ||
		die "could not create a directory in $BACKUP_DIR"
	{
		printf 'Edits to tracked files at %s\n\n' "$(git -C "$REPO_DIR" rev-parse HEAD)"
		git -C "$REPO_DIR" diff --binary HEAD --
	} > "$dir/changes.patch" || die "could not save the edits to tracked files in $dir"
	while IFS= read -r f; do
		[[ -f "$REPO_DIR/$f" ]] || continue
		mkdir -p "$dir/files/$(dirname "$f")"
		cp -p "$REPO_DIR/$f" "$dir/files/$f"
	done < <(tracked_edits)
	printf '%s' "$dir"
}

# override_env_moves OVERRIDE: the variables OVERRIDE interpolates ($VAR, ${VAR...}; $$ escapes
# a dollar) that only supabase/.env defines, one per line. Compose reads the variables of
# supabase-overrides.yml from supabase/.env (env_file of the include) and those of the override
# from .env, so these move to .env with the edit. Status 1 when one is defined twice there, or is
# named by a file of self-host/ or by the stack's docker-compose.yml: configure.sh and the stack
# own those, and a copy in .env would miss their next change.
override_env_moves() {
	local n c
	while IFS= read -r n; do
		[[ -n "$n" ]] || continue
		! grep -q "^$n=" "$ENV_FILE" 2>/dev/null || continue
		c="$(grep -c "^$n=" "$SB_ENV" 2>/dev/null || true)"
		[[ "${c:-0}" != 0 ]] || continue
		[[ "$c" == 1 ]] || return 1
		! git -C "$REPO_DIR" grep -qw -e "$n" HEAD -- self-host 2>/dev/null || return 1
		! grep -qw -e "$n" "$SELF_HOST_DIR/supabase/docker-compose.yml" 2>/dev/null || return 1
		printf '%s\n' "$n"
	done < <(sed 's/\$\$//g' "$1" | grep -oE '\$\{?[A-Za-z_][A-Za-z0-9_]*' | sed 's/^\$[{]\{0,1\}//' | sort -u)
}

# env_move NAME FROM TO: the NAME= line of FROM appended to TO; FROM keeps a comment in its place
# and its mode.
env_move() {
	local tmp
	[[ ! -s "$3" || -z "$(tail -c 1 "$3")" ]] || echo >> "$3"
	grep -m1 "^$1=" "$2" >> "$3"
	tmp="$(mktemp "$2.XXXXXX")"
	chmod --reference="$2" "$tmp" 2>/dev/null || chmod 600 "$tmp"
	K="$1" awk '
		index($0, ENVIRON["K"] "=") == 1 { print "# " ENVIRON["K"] " is in self-host/.env, where docker-compose.override.yml reads it"; next }
		{ print }' "$2" > "$tmp"
	mv "$tmp" "$2"
}

# local_edit_movable FILE: compose_edit_override expresses the edit of tracked FILE and its
# variables can follow it (override_env_moves). Compose may still render another configuration.
local_edit_movable() {
	local out rc=1
	out="$(mktemp)"
	if compose_edit_override <(git -C "$REPO_DIR" show "HEAD:$1" 2>/dev/null) "$REPO_DIR/$1" > "$out" &&
		{ [[ "$1" != self-host/supabase-overrides.yml ]] || override_env_moves "$out" >/dev/null; }; then
		rc=0
	fi
	rm -f "$out"
	return "$rc"
}

# Moves the edit of a tracked Compose file into docker-compose.override.yml when Compose renders
# with the release's file and the override what it rendered with the edit; an edit that changes
# nothing Compose renders returns the file to the release with no override. Variables of the edit
# that only supabase/.env defines move to .env (override_env_moves); a COMPOSE_FILE of .env gains
# the override. Prints "moved FILE" and "env NAME" for each variable moved, or "unchanged FILE".
# Moves at most one file, and none when the override exists already (its YAML and the new one do
# not concatenate) or when COMPOSE_FILE of the environment leaves the override out. An edit that
# renders otherwise from the override stays in its file. MOVE_FILE names the file while a move is
# unfinished; local_edits_undo_move returns the files to how they were.
MOVE_TMP=""; MOVE_FILE=""
local_edits_to_override() {
	local f before cf n
	local -a names
	[[ ! -e "$LOCAL_OVERRIDE" ]] || return 0
	[[ -z "${COMPOSE_FILE:-}" || ":$COMPOSE_FILE:" == *:docker-compose.override.yml:* ]] || return 0
	before="$(compose_render)" || return 0
	MOVE_TMP="$(mktemp -d)"
	cp -p "$ENV_FILE" "$MOVE_TMP/env"
	[[ ! -f "$SB_ENV" ]] || cp -p "$SB_ENV" "$MOVE_TMP/sb-env"
	for f in "${LOCAL_EDIT_COMPOSE[@]}"; do
		[[ -f "$REPO_DIR/$f" ]] || continue
		! git -C "$REPO_DIR" diff --quiet HEAD -- "$f" 2>/dev/null || continue
		git -C "$REPO_DIR" show "HEAD:$f" > "$MOVE_TMP/release" 2>/dev/null || continue
		compose_edit_override "$MOVE_TMP/release" "$REPO_DIR/$f" > "$MOVE_TMP/override" || continue
		names=()
		if [[ "$f" == self-host/supabase-overrides.yml ]]; then
			override_env_moves "$MOVE_TMP/override" > "$MOVE_TMP/names" || continue
			mapfile -t names < "$MOVE_TMP/names"
		fi
		cp -p "$REPO_DIR/$f" "$MOVE_TMP/edited"
		MOVE_FILE="$f"
		if [[ -s "$MOVE_TMP/override" ]]; then
			( umask 077; cp "$MOVE_TMP/override" "$LOCAL_OVERRIDE" )
			for n in "${names[@]}"; do env_move "$n" "$SB_ENV" "$ENV_FILE"; done
			cf="$(env_get "$ENV_FILE" COMPOSE_FILE)"
			[[ -z "$cf" || ":$cf:" == *:docker-compose.override.yml:* ]] ||
				env_set "$ENV_FILE" COMPOSE_FILE "$cf:docker-compose.override.yml"
		fi
		git -C "$REPO_DIR" checkout -q HEAD -- "$f"
		if [[ "$(compose_render || true)" != "$before" ]]; then
			local_edits_undo_move
		elif [[ -e "$LOCAL_OVERRIDE" ]]; then
			MOVE_FILE=""
			printf 'moved %s\n' "$f"
			[[ ${#names[@]} -eq 0 ]] || printf 'env %s\n' "${names[@]}"
			break
		else
			MOVE_FILE=""
			printf 'unchanged %s\n' "$f"
		fi
	done
	rm -rf "$MOVE_TMP"
	MOVE_TMP=""
}

# Returns the file, .env and supabase/.env of an unfinished move to how they were before it and
# removes the override.
local_edits_undo_move() {
	[[ -n "$MOVE_FILE" ]] || return 0
	cp -p "$MOVE_TMP/edited" "$REPO_DIR/$MOVE_FILE"
	cp -p "$MOVE_TMP/env" "$ENV_FILE"
	[[ ! -f "$MOVE_TMP/sb-env" ]] || cp -p "$MOVE_TMP/sb-env" "$SB_ENV"
	rm -f "$LOCAL_OVERRIDE"
	MOVE_FILE=""
}

# carry_edits GIT_ARGS...: git GIT_ARGS, a checkout or a fast-forward, with the edits to tracked
# files set aside and merged back three-way. When git refuses, or an edit conflicts with the new
# code, the checkout returns to START_HEAD with the edits (carry_restore), and the status is 1;
# CONFLICTS then names the files that did not merge. CARRYING is 1 while the edits are set aside.
# START_HEAD, START_BRANCH and EDITS_DIR are those of the first call when unset.
START_HEAD=""; START_BRANCH=""; EDITS_DIR=""; CONFLICTS=""; CARRYING=""
carry_edits() {
	local g=(git -C "$REPO_DIR") step
	CONFLICTS=""
	if [[ -z "$START_HEAD" ]]; then
		START_HEAD="$("${g[@]}" rev-parse HEAD)"
		START_BRANCH="$("${g[@]}" symbolic-ref -q --short HEAD || true)"
	fi
	if [[ -z "$(tracked_edits)" ]]; then "${g[@]}" "$@"; return; fi
	[[ -n "$EDITS_DIR" ]] || EDITS_DIR="$(local_edits_save)"
	step="$EDITS_DIR/step.patch"
	( umask 077
	  [[ -e "$EDITS_DIR/carried.patch" ]] || "${g[@]}" diff --binary HEAD -- > "$EDITS_DIR/carried.patch"
	  "${g[@]}" diff --binary HEAD -- > "$step" ) || return 1
	CARRYING=1
	"${g[@]}" reset -q --hard
	if "${g[@]}" "$@"; then
		if "${g[@]}" apply --3way --whitespace=nowarn "$step" >/dev/null 2>&1; then
			"${g[@]}" reset -q
			CARRYING=""
			rm -f "$step"
			return 0
		fi
		CONFLICTS="$("${g[@]}" diff --name-only --diff-filter=U | paste -sd ' ')"
		[[ -n "$CONFLICTS" ]] || CONFLICTS="$("${g[@]}" apply --numstat "$step" 2>/dev/null | cut -f3 | paste -sd ' ')"
	fi
	carry_restore
	rm -f "$step"
	return 1
}

# The checkout at START_HEAD, on START_BRANCH when set, with the edits of EDITS_DIR/carried.patch;
# nothing unless CARRYING.
carry_restore() {
	local g=(git -C "$REPO_DIR")
	[[ -n "$CARRYING" ]] || return 0
	if [[ -n "$START_BRANCH" ]]; then
		"${g[@]}" checkout -q -f "$START_BRANCH" && "${g[@]}" reset -q --hard "$START_HEAD"
	else
		"${g[@]}" checkout -q -f --detach "$START_HEAD"
	fi
	"${g[@]}" apply --whitespace=nowarn "$EDITS_DIR/carried.patch" ||
		warn "the edits did not return to the checkout; git -C $REPO_DIR apply $EDITS_DIR/carried.patch puts them back"
	CARRYING=""
}

# Warns of the values docker-compose.override.yml sets that a tracked Compose file changes between
# START_HEAD and HEAD (compose_override_overlap): the override's value stays.
override_changes_warn() {
	local f tmp paths
	[[ -f "$LOCAL_OVERRIDE" && -n "$START_HEAD" ]] || return 0
	tmp="$(mktemp -d)"
	: > "$tmp/paths"
	for f in "${LOCAL_EDIT_COMPOSE[@]}"; do
		! git -C "$REPO_DIR" diff --quiet "$START_HEAD" HEAD -- "$f" 2>/dev/null || continue
		git -C "$REPO_DIR" show "$START_HEAD:$f" > "$tmp/old" 2>/dev/null || continue
		git -C "$REPO_DIR" show "HEAD:$f" > "$tmp/new" 2>/dev/null || continue
		# awk numbers files by their first line, so an empty one shifts the rest.
		[[ -s "$tmp/old" && -s "$tmp/new" ]] || continue
		compose_override_overlap "$tmp/old" "$tmp/new" "$LOCAL_OVERRIDE" >> "$tmp/paths" || true
	done
	paths="$(sort -u "$tmp/paths" | paste -sd ',' | sed 's/,/, /g')"
	rm -rf "$tmp"
	[[ -z "$paths" ]] ||
		warn "this release changes $paths, which self-host/docker-compose.override.yml sets; the override's value stays"
}

# --- disk space ------------------------------------------------------------------
# Free space a backup and an update's image pulls leave, KiB. On a full disk Postgres cannot finish
# crash recovery and stops at start ("could not write to file pg_wal/xlogtemp.N: No space left on
# device"), and Redis leaves an append-only file it cannot load.
# shellcheck disable=SC2034
DISK_RESERVE_KB=1048576

# free_kb PATH: KiB an unprivileged writer may use on PATH's filesystem; empty when unknown, as for
# a path absent from this machine (DockerRootDir of a remote daemon or of Docker Desktop's VM).
# Status 0: with errexit and pipefail, a failed df in an assignment ends the script.
free_kb() { { df -Pk "$1" 2>/dev/null || true; } | awk 'NR == 2 { print $4 }'; }

# mount_of PATH: mount point of PATH's filesystem; empty when unknown. Status 0, as free_kb.
mount_of() { { df -Pk "$1" 2>/dev/null || true; } | awk 'NR == 2 { print $6 }'; }

# human_kb KB: N.N GB from 1 GB, else N MB.
human_kb() { awk -v k="${1:-0}" 'BEGIN { if (k >= 1048576) printf "%.1f GB", k / 1048576; else printf "%d MB", k / 1024 }'; }

# docker_root: Docker's data directory (images, containers and their logs).
docker_root() { docker info -f '{{.DockerRootDir}}' 2>/dev/null || true; }

# --- container logs ----------------------------------------------------------------
# Containers created from docker-compose.yml's x-logging keep at most 20 MB plus four compressed
# rotated files; a log past LOG_TRIM_KB is one written without rotation.
LOG_TRIM_KB=102400

# helper_image: a local image of this stack with a POSIX shell, stat and du, for work on root-owned
# host paths; empty when none.
helper_image() {
	local img
	for img in $(compose ps -a --format '{{.Service}} {{.Image}}' 2>/dev/null | awk '$1 ~ /^(redis|caddy|db)$/ { print $2 }'); do
		docker image inspect "$img" >/dev/null 2>&1 && { printf '%s' "$img"; return 0; }
	done
	return 0
}

# on_host_files SCRIPT DIR FILE...: runs sh -c SCRIPT with FILE... as its arguments, each inside DIR.
# Directly when every FILE is readable and writable by this user; else as root in a helper_image
# container with DIR mounted at /h, the arguments then given relative to /h. label=disable reaches
# DIR under SELinux without relabelling Docker's own files (:z would).
on_host_files() {
	local script="$1" dir="$2" f img direct=true
	shift 2
	for f in "$@"; do [[ -r "$f" && -w "$f" ]] || { direct=false; break; }; done
	if $direct; then
		sh -c "$script" sh "$@"
		return
	fi
	img="$(helper_image)"
	[[ -n "$img" ]] || return 1
	local -a inside=()
	for f in "$@"; do inside+=("/h${f#"$dir"}"); done
	docker run --rm --network none --user 0:0 --security-opt label=disable -v "$dir:/h" --entrypoint sh "$img" -c "$script" sh "${inside[@]}"
}

# container_logs: one line per container of this stack, SERVICE CONTAINER MAX_SIZE BYTES LOG_PATH,
# tab-separated. MAX_SIZE is "none" for a json-file log without rotation and "-" for another
# driver; BYTES is "-" when unread; LOG_PATH is "-" for another driver. The files sit under
# DockerRootDir/containers, root-owned.
container_logs() {
	local ids dir svc name driver max path size row
	local -a rows=() paths=()
	local -A sizes=()
	ids="$(compose ps -aq 2>/dev/null)"
	[[ -n "$ids" ]] || return 0
	# An empty field is possible: '|' separates, which read does not merge as it merges tabs.
	# shellcheck disable=SC2086
	while IFS='|' read -r svc name driver max path; do
		[[ -n "$name" ]] || continue
		if [[ "$driver" == json-file && -n "$path" ]]; then
			paths+=("$path")
		else
			max=-; path=-
		fi
		rows+=("${svc:--}|${name#/}|${max:-none}|$path")
	done < <(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}|{{.Name}}|{{.HostConfig.LogConfig.Type}}|{{index .HostConfig.LogConfig.Config "max-size"}}|{{.LogPath}}' $ids 2>/dev/null)
	dir="$(docker_root)/containers"
	if [[ ${#paths[@]} -gt 0 && "$dir" == /* ]]; then
		while read -r size path; do
			[[ "$size" =~ ^[0-9]+$ ]] && sizes["$dir${path#/h}"]="$size"
		done < <(on_host_files 'for f; do [ -f "$f" ] && echo "$(stat -c %s "$f" 2>/dev/null || wc -c < "$f") $f"; done; true' "$dir" "${paths[@]}" 2>/dev/null |
			awk -v d="$dir" '{ p = $2; if (index(p, d) == 1) p = "/h" substr(p, length(d) + 1); print $1, p }')
	fi
	for row in ${rows[@]+"${rows[@]}"}; do
		IFS='|' read -r svc name max path <<<"$row"
		printf '%s\t%s\t%s\t%s\t%s\n' "$svc" "$name" "$max" "${sizes[$path]:--}" "$path"
	done
}

# trim_container_logs: empties the logs of this stack's containers past LOG_TRIM_KB and prints one
# line naming them and the space freed. Docker appends to an open json-file log (O_APPEND), so a
# truncated file stays valid and frees its space at once; a deleted one would hold it until the
# container stops. Status 1 when a log over the limit could not be emptied.
trim_container_logs() {
	local svc name max bytes path dir total=0
	local -a big=() names=()
	dir="$(docker_root)/containers"
	while IFS=$'\t' read -r svc name max bytes path; do
		[[ "$bytes" =~ ^[0-9]+$ && "$path" == /* ]] || continue
		(( bytes / 1024 > LOG_TRIM_KB )) || continue
		big+=("$path"); names+=("$name $(human_kb $((bytes / 1024)))")
		total=$((total + bytes / 1024))
	done < <(container_logs)
	[[ ${#big[@]} -gt 0 ]] || return 0
	if on_host_files 'for f; do : > "$f"; done' "$dir" "${big[@]}"; then
		ok "Container logs over $(human_kb "$LOG_TRIM_KB") emptied, $(human_kb "$total") freed: ${names[*]}"
	else
		warn "Container logs over $(human_kb "$LOG_TRIM_KB") were not emptied (${names[*]}). As root: truncate -s 0 ${big[*]}"
		return 1
	fi
}

# --- Redis append-only file --------------------------------------------------------
# redis_state: STATE/HEALTH of the redis container (running/healthy, restarting/, exited/, ...);
# empty when there is none.
redis_state() { compose ps -a --format '{{.State}}/{{.Health}}' redis 2>/dev/null | head -1; }

# redis_aof_check: status 0 when the append-only file in the redis-data volume loads or there is
# none, 3 when redis-check-aof finds damage (the damaged file's name on stdout), 1 when the check
# did not run. One-off container of the redis service; read only.
redis_aof_check() {
	local out rc=0
	out="$(compose run --rm --no-deps -T --entrypoint sh redis -c '
		cd /data/appendonlydir 2>/dev/null || exit 0
		set -- *.manifest
		[ -f "$1" ] || exit 0
		out="$(redis-check-aof "$1" 2>&1)" && exit 0
		bad="$(printf "%s\n" "$out" | sed -n "s/^.*AOF \([^ ]*\) is not valid.*/\1/p" | head -1)"
		[ -n "$bad" ] || bad="$(printf "%s\n" "$out" | sed -n "s/^.*Checking RDB file \.\/\([^ ]*\).*/\1/p" | tail -1)"
		echo "${bad:-$1}"
		exit 3' 2>/dev/null)" || rc=$?
	[[ $rc -ne 3 ]] || printf '%s\n' "$out" | tail -1
	return "$rc"
}

# redis_aof_repair: stops redis, copies the append-only file to appendonlydir.damaged-<time> in the
# same volume, truncates the damaged file at its first unreadable command (redis-check-aof --fix;
# the commands after it are lost), starts redis and restarts the services that connected without
# it. A base file --fix cannot mend moves aside whole and Redis starts empty: queued federation
# deliveries, caches and presence are lost, the database keeps everything else. Prints the outcome;
# status 1 when Redis does not run healthy afterwards.
redis_aof_repair() {
	local stamp out svc
	stamp="$(date +%Y%m%d-%H%M%S)"
	compose stop redis >/dev/null 2>&1 || true
	if ! out="$(compose run --rm --no-deps -T --entrypoint sh redis -c '
		s="$1"
		cd /data || exit 1
		[ -d appendonlydir ] || { echo none; exit 0; }
		if ! cp -a appendonlydir "appendonlydir.damaged-$s" 2>/tmp/cp.err; then
			rm -rf "appendonlydir.damaged-$s"
			echo "the copy failed: $(tail -1 /tmp/cp.err)"
			exit 1
		fi
		cd appendonlydir || exit 1
		set -- *.manifest
		echo y | redis-check-aof --fix "$1" >/dev/null 2>&1
		if redis-check-aof "$1" >/dev/null 2>&1; then echo fixed; else cd /data && rm -rf appendonlydir && echo emptied; fi' sh "$stamp" 2>&1)"; then
		compose up -d --no-deps redis >/dev/null 2>&1 || true
		warn "Redis: its append-only file was not repaired, nothing changed: $(printf '%s' "$out" | tail -1). The copy kept first needs as much free space as the file; free space and run harmony repair again."
		return 1
	fi
	compose up -d --no-deps redis >/dev/null 2>&1 || true
	case "$(printf '%s' "$out" | tail -1)" in
		none) ;;
		fixed) ok "Redis: the damaged append-only file is truncated at the damage; the commands after it are dropped. The original: appendonlydir.damaged-$stamp in the redis-data volume." ;;
		emptied) warn "Redis: its append-only file could not be repaired; Redis starts empty (queued federation deliveries, caches and presence are lost). The original: appendonlydir.damaged-$stamp in the redis-data volume." ;;
	esac
	if ! wait_healthy redis 30; then
		warn "Redis is still not healthy: harmony logs redis"
		return 1
	fi
	for svc in federation-server federation-worker livekit; do
		[[ -z "$(svc_id "$svc")" ]] || compose restart "$svc" >/dev/null 2>&1 || true
	done
	return 0
}

# redis_recover: when the redis container restarts, has exited or is unhealthy, checks its
# append-only file and repairs a damaged one (redis_aof_repair). Status 1 when Redis stays down.
redis_recover() {
	local state bad rc=0
	state="$(redis_state)"
	case "$state" in
		""|running/healthy|running/) return 0 ;;
		running/starting) wait_healthy redis 30 && return 0 ;;
		restarting/*|exited/*|dead/*|running/unhealthy) ;;
		*) return 0 ;;
	esac
	bad="$(redis_aof_check)" || rc=$?
	case "$rc" in
		3)
			warn "Redis cannot load its append-only file: $bad is damaged (a write cut short, typically by a full disk). Repairing..."
			redis_aof_repair
			;;
		0)
			if wait_healthy redis 15; then return 0; fi
			warn "Redis is not healthy and its append-only file is intact: harmony logs redis"
			return 1
			;;
		*)
			warn "Redis is not healthy and its append-only file could not be checked: harmony logs redis"
			return 1
			;;
	esac
}

# wait_healthy SERVICE [TRIES]: 0 once the service runs and its health check,
# if any, passes; 2 s per try.
wait_healthy() {
	local svc="$1" tries="${2:-90}" id state _
	for _ in $(seq 1 "$tries"); do
		id="$(svc_id "$svc")"
		if [[ -n "$id" ]]; then
			state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}running{{end}}' "$id" 2>/dev/null || true)"
			[[ "$state" == healthy || "$state" == running ]] && return 0
		fi
		sleep 2
	done
	return 1
}

# Builds Harmony's images when COMPOSE_FILE names the build overlay, else
# pulls every image. An image no registry serves is accepted when it exists
# locally (loaded or built by hand under the same tag).
pull_images() {
	local img missing=()
	if [[ "${COMPOSE_FILE:-$(env_get "$ENV_FILE" COMPOSE_FILE)}" == *docker-compose.build.yml* ]]; then
		info "Pulling upstream images..."
		compose pull --ignore-buildable
		info "Building Harmony images from this checkout..."
		compose build --pull
		return
	fi
	info "Pulling images (Harmony $(env_get "$ENV_FILE" HARMONY_VERSION))..."
	compose pull && return 0
	# One failure interrupts the other pulls; take what the registries have.
	compose pull --ignore-pull-failures >/dev/null 2>&1 || true
	while read -r img; do
		docker image inspect "$img" >/dev/null 2>&1 || missing+=("$img")
	done < <(compose config --images 2>/dev/null | sort -u)
	if [[ ${#missing[@]} -gt 0 ]]; then
		die "cannot pull ${missing[*]}. A release's images appear some minutes after its tag; HARMONY_VERSION selects another tag, HARMONY_BUILD=1 builds Harmony's from this checkout."
	fi
	warn "some pulls failed (above); the local copies of those images are used"
}

#!/usr/bin/env bash
# =============================================================================
# Harmony self-host configurator
# =============================================================================
# Writes .env, federation.env, bot-gateway.env, discord-bridge.env, matrix-bridge.env,
# livekit.yaml and supabase/.env, and provisions the upstream Supabase Docker
# stack into supabase/. install.sh runs it; it neither starts nor touches the
# running stack.
#
# Re-running merges: a key already present keeps its value and a missing key is
# added. Secrets of an existing install are never regenerated. Answers are
# written as given; values derived from the domain are rewritten only when the
# domain changes. URLs naming DB_DOMAIN or LIVEKIT_DOMAIN always follow them.
# A new supabase/.env has sign-up disabled (DISABLE_SIGNUP): `harmony
# registration` applies REGISTRATION once an admin exists.
#
# Usage:
#   bash configure.sh                      interactive
#   bash configure.sh --non-interactive    answers from the variables below
#   bash configure.sh --refresh-supabase   re-fetch supabase/ at SUPABASE_REF;
#                                          keeps answers, never touches data
#
# Answers, as environment variables; each defaults to the configured value:
#   HARMONY_DOMAIN          public domain, e.g. chat.example.com
#   HARMONY_INSTANCE_NAME   name the app and other servers show; default the domain
#                           (also for Harmony left from releases up to 1.9.7)
#   HARMONY_ADMIN_EMAIL     Let's Encrypt contact and Web Push (VAPID) contact
#   HARMONY_SETUP           public | tunnel | lan: how people reach the server (its public IP
#                           and Let's Encrypt, a Cloudflare Tunnel, this network only); sets
#                           CADDY_TLS, except a certificate and key pair. Unanswered, CADDY_TLS
#                           stays as written; an internal CA's SETUP stays unwritten (DNS decides)
#   HARMONY_TLS             acme | internal; acme answers public, internal keeps a configured
#                           tunnel or lan; given alone, it also replaces a certificate and key pair
#   HARMONY_VOICE           y | n   (LiveKit voice/video)
#   HARMONY_BOTS            y | n   (bot gateway; y on a new install)
#   HARMONY_DISCORD         y | n   (Discord bridge hosting; implies bots)
#   HARMONY_MATRIX          y | n   (Matrix bridge hosting; implies bots)
#   HARMONY_ANALYTICS       y | n   (Supabase log collection, Logflare + vector:
#                                   profile logs; default n, also on an install
#                                   configured before this answer existed)
#   HARMONY_STUDIO          y | n   (Supabase Studio + postgres-meta: profile studio;
#                                   default n, also on an install configured before
#                                   this setting existed; no question asks it)
#   HARMONY_REGISTRATION    open | invite | closed
#   HARMONY_SMTP_HOST       SMTP server; set to configure email, unset keeps
#   HARMONY_SMTP_PORT       default 587
#   HARMONY_SMTP_USER, HARMONY_SMTP_PASS
#   HARMONY_SMTP_SENDER     From address, default noreply@DOMAIN
# Not asked:
#   HARMONY_VERSION         image tag; default from the checkout: X.Y.Z at
#                           tag vX.Y.Z, otherwise edge
#   HARMONY_BUILD           1 builds Harmony's images from this checkout
#                           (docker-compose.build.yml), 0 returns to images
#   HARMONY_REGISTRY        where Harmony's images come from, default
#                           ghcr.io/y4my4my4m; a fork's, e.g. ghcr.io/<owner>
#                           (images.yml publishes there with PUBLISH_IMAGES=true)
#   DISCORD_BRIDGE_REGISTRY the same for the Discord bridge image
#   MATRIX_BRIDGE_REGISTRY  the same for the Matrix bridge image
#   HARMONY_HTTP_PORT       [address:]port Caddy publishes for 80 (default 80)
#   HARMONY_HTTPS_PORT      [address:]port Caddy publishes for 443 (default 443)
#   HARMONY_DB_DOMAIN       API name (sign-in, data, uploads, realtime), default
#                           db.DOMAIN
#   HARMONY_LIVEKIT_DOMAIN  LiveKit name, default live.DOMAIN
#   SUPABASE_REF            supabase/supabase commit, tag or branch
#
# Host requirements: Docker with Compose 2.24.4+, git, openssl.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SUPABASE_DIR="$SCRIPT_DIR/supabase"
SUPABASE_REPO="${SUPABASE_REPO:-https://github.com/supabase/supabase}"
# Last upstream commit whose docker/ stack runs supabase/postgres:15.8.1.060, the
# image CI installs the schema on (scripts/check-fresh-install.sh). Its
# successors move to 15.8.1.085 and then to Postgres 17.
SUPABASE_REF_DEFAULT=31b6368049a1d9f5ef409383567b3f9bdaf018e9
SUPABASE_REF="${SUPABASE_REF:-$SUPABASE_REF_DEFAULT}"
COMPOSE_MIN=2.24.4
# Releases supabase-overrides.yml runs at least, in place of the pinned stack's older ones.
# GoTrue: custom OAuth/OIDC providers whose key sets mix algorithms (2.196.0); upstream's
# release on 2026-11-06 (2.197.0, Go library fixes: trivy HIGH 34 -> 12).
# storage-api: GHSA-8rrf-w776-x75g (unauthenticated writes through signed resumable
# uploads, < 1.80.2), GHSA-fgvp-cqg6-q8h2 (RLS bypass through JWT role none, < 1.89.9),
# GHSA-3m3f-pjv4-x2fp (< 1.89.10), GHSA-2p28-q2vx-mw6w (< 1.84.14). 1.90.0 fails a resumed
# TUS write whose request stream dies early.
# Realtime: GHSA-2rcv-vpjw-5g6c (< 2.146.0), GHSA-9vjf-j9f7-j42c (forged frames from any
# broadcaster, <= 2.137.14), GHSA-rcr8-2525-4r7p (< 2.111.2). Harmony's CI runs storage on
# 15.8.1.060; its journeys do not run Realtime.
GOTRUE_MIN=2.197.0
STORAGE_MIN=1.90.0
REALTIME_MIN=2.153.6
# Memory Logflare and vector take, as the log collection question states it (lib.sh ANALYTICS_RAM).
ANALYTICS_RAM="0.7-2 GB"

ENV_FILE="$SCRIPT_DIR/.env"
SB_ENV="$SUPABASE_DIR/.env"
FED_ENV="$SCRIPT_DIR/federation.env"
BOT_ENV="$SCRIPT_DIR/bot-gateway.env"
BRIDGE_ENV="$SCRIPT_DIR/discord-bridge.env"
MATRIX_ENV="$SCRIPT_DIR/matrix-bridge.env"
LIVEKIT_YAML="$SCRIPT_DIR/livekit.yaml"
LIVEKIT_EXAMPLE="$REPO_DIR/webrtc/livekit.yaml.example"
DB_DATA_DIR="$SUPABASE_DIR/volumes/db/data"

c_blue=$'\033[34m'; c_green=$'\033[32m'; c_yellow=$'\033[33m'; c_reset=$'\033[0m'
info() { printf "%s==>%s %s\n" "$c_blue" "$c_reset" "$*"; }
ok()   { printf "%s ✓ %s%s\n" "$c_green" "$*" "$c_reset"; }
warn() { printf "%s ! %s%s\n" "$c_yellow" "$*" "$c_reset" >&2; }
die()  { printf "Error: %s\n" "$*" >&2; exit 1; }

INTERACTIVE=true
REFRESH=false
for arg in "$@"; do
	case "$arg" in
		--non-interactive) INTERACTIVE=false ;;
		--refresh-supabase) REFRESH=true; INTERACTIVE=false ;;
		-h|--help) sed -n '2,45p' "${BASH_SOURCE[0]}"; exit 0 ;;
		*) die "unknown argument: $arg (see --help)" ;;
	esac
done
[[ -t 0 ]] || INTERACTIVE=false

# --- host requirements -------------------------------------------------------
command -v docker  >/dev/null || die "docker is required: https://docs.docker.com/engine/install/"
command -v git     >/dev/null || die "git is required (fetches the Supabase stack): install it with your package manager"
command -v openssl >/dev/null || die "openssl is required (generates secrets): install it with your package manager"
docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is required ('docker compose'); the old docker-compose v1 does not read this stack"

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
compose_version="$(docker compose version --short 2>/dev/null | sed 's/^v//; s/[^0-9.].*//')"
version_ge "${compose_version:-0}" "$COMPOSE_MIN" ||
	die "Docker Compose $COMPOSE_MIN or later is required (found ${compose_version:-unknown}): include with a file list and !reset"

# --- helpers -----------------------------------------------------------------
rand_hex() { openssl rand -hex "$1"; }
rand_b64() { openssl rand -base64 "$1" | tr -d '\n'; }
b64url()   { openssl base64 -e -A | tr '+/' '-_' | tr -d '='; }
# hex_bytes HEX: the bytes HEX spells, NUL included.
hex_bytes() { printf '%b' "$(printf '%s' "$1" | sed 's/../\\x&/g')"; }
b64url_decode() {
	local s
	s="$(tr '_-' '/+')"
	case $(( ${#s} % 4 )) in 2) s="$s==" ;; 3) s="$s=" ;; esac
	printf '%s' "$s" | openssl base64 -d -A
}
lower() { tr '[:upper:]' '[:lower:]'; }
# shellcheck source=linking.sh
source "$SCRIPT_DIR/linking.sh"
# shellcheck source=modes.sh
source "$SCRIPT_DIR/modes.sh"

# HS256 JWT for a Supabase role, valid for 10 years.
sign_jwt() {
	local role="$1" secret="$2" now header payload body sig
	now=$(date +%s)
	header=$(printf '{"alg":"HS256","typ":"JWT"}' | b64url)
	payload=$(printf '{"role":"%s","iss":"supabase","iat":%d,"exp":%d}' "$role" "$now" $((now + 315360000)) | b64url)
	body="$header.$payload"
	sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$secret" -binary | b64url)
	printf '%s.%s' "$body" "$sig"
}

# jwt_valid TOKEN SECRET ROLE: signed with SECRET, carries ROLE, and valid for
# at least another year.
jwt_valid() {
	local token="$1" secret="$2" role="$3" body payload exp
	[[ "$token" == *.*.* ]] || return 1
	body="${token%.*}"
	[[ "$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$secret" -binary | b64url)" == "${token##*.}" ]] || return 1
	payload="$(printf '%s' "${body#*.}" | b64url_decode 2>/dev/null)" || return 1
	[[ "$payload" == *"\"role\":\"$role\""* ]] || return 1
	exp="$(printf '%s' "$payload" | sed -n 's/.*"exp":\([0-9]*\).*/\1/p')"
	[[ -n "$exp" ]] && (( exp > $(date +%s) + 31536000 ))
}

# Web Push VAPID keypair: P-256, base64url, as web-push expects. The SEC1 DER
# private key is 30 77 02 01 01 04 20 <32-byte scalar> ...; the SPKI public key
# ends with the 65-byte uncompressed point.
gen_vapid() {
	local pem priv pub
	pem="$(openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null)" || die "openssl could not generate a P-256 key"
	# Hex of the whole DER, read to its end: a reader that stops early (head -c, od -N) can leave
	# openssl or tail writing into a closed pipe, and SIGPIPE under pipefail ends this script (141).
	priv="$(printf '%s\n' "$pem" | openssl ec -outform DER 2>/dev/null | od -An -tx1 -v | tr -d ' \n')"
	pub="$(printf '%s\n' "$pem" | openssl ec -pubout -outform DER 2>/dev/null | od -An -tx1 -v | tr -d ' \n')"
	[[ "${priv:0:14}" == 30770201010420 && ${#pub} -ge 130 ]] ||
		die "unexpected EC key encoding from $(openssl version); generate VAPID keys with 'npx web-push generate-vapid-keys' and set them in federation.env"
	VAPID_PRIVATE_KEY="$(hex_bytes "${priv:14:64}" | b64url)"
	VAPID_PUBLIC_KEY="$(hex_bytes "${pub: -130}" | b64url)"
	[[ ${#VAPID_PRIVATE_KEY} -eq 43 && ${#VAPID_PUBLIC_KEY} -eq 87 ]] || die "VAPID key generation produced unexpected lengths"
}

# --- env files ---------------------------------------------------------------
# Keys are [A-Z0-9_]; values are written unquoted, one per line.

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
env_has() { [[ -f "$1" ]] && grep -q "^$2=" "$1"; }

# Creates FILE mode 600 when absent.
env_touch() { [[ -f "$1" ]] || ( umask 077; : > "$1" ); }

# env_set FILE KEY VALUE: replaces the last KEY= line, the one Compose reads, or appends one.
# Earlier KEY= lines stay; Compose ignores them.
env_set() {
	local file="$1" key="$2" val="$3" tmp
	env_touch "$file"
	if env_has "$file" "$key"; then
		[[ "$(env_get "$file" "$key")" == "$val" ]] && return 0
		tmp="$(mktemp "$file.XXXXXX")"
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

# Adds KEY only when absent.
env_default() { env_has "$1" "$2" || env_set "$1" "$2" "$3"; }

# Domain-derived: rewritten when the domain changed, otherwise added if absent.
env_domain() { if $DOMAIN_CHANGED; then env_set "$@"; else env_default "$@"; fi; }

env_del() {
	local file="$1" key="$2" tmp
	env_has "$file" "$key" || return 0
	tmp="$(mktemp "$file.XXXXXX")"
	awk -v k="$key" 'index($0, k "=") != 1' "$file" > "$tmp"
	mv "$tmp" "$file"
}

prompt() { # prompt VAR "question" "default"
	local __var="$1" __q="$2" __def="${3:-}" __ans=""
	if $INTERACTIVE; then
		if [[ -n "$__def" ]]; then read -rp "$__q [$__def]: " __ans; else read -rp "$__q: " __ans; fi
	fi
	printf -v "$__var" '%s' "${__ans:-$__def}"
}
yes_no() { case "$(printf '%s' "$1" | lower)" in y|yes|true|1) echo true ;; *) echo false ;; esac; }

# =============================================================================
# Answers
# =============================================================================
OLD_DOMAIN="$(env_get "$ENV_FILE" DOMAIN)"
OLD_TLS="$(env_get "$ENV_FILE" CADDY_TLS)"

ADMIN_EMAIL_DEFAULT="$(env_get "$ENV_FILE" ADMIN_EMAIL)"
[[ -n "$ADMIN_EMAIL_DEFAULT" || "$OLD_TLS" != *@* ]] || ADMIN_EMAIL_DEFAULT="$OLD_TLS"
[[ -n "$ADMIN_EMAIL_DEFAULT" ]] || ADMIN_EMAIL_DEFAULT="$(env_get "$FED_ENV" VAPID_SUBJECT)"

VOICE_DEFAULT="$(env_get "$ENV_FILE" ENABLE_VOICE)"
[[ -n "$VOICE_DEFAULT" ]] || VOICE_DEFAULT="$(env_get "$ENV_FILE" VITE_ENABLE_VOICE)"
BOTS_DEFAULT="$(env_get "$ENV_FILE" ENABLE_BOTS)"
# On for a new install; one configured before ENABLE_BOTS existed keeps what it ran.
if [[ -z "$BOTS_DEFAULT" ]] && [[ -z "$OLD_DOMAIN" || -f "$BOT_ENV" ]]; then BOTS_DEFAULT=true; fi
DISCORD_DEFAULT="$(env_get "$ENV_FILE" ENABLE_DISCORD_BRIDGE)"
MATRIX_DEFAULT="$(env_get "$ENV_FILE" ENABLE_MATRIX_BRIDGE)"
ANALYTICS_DEFAULT="$(env_get "$ENV_FILE" ENABLE_ANALYTICS)"
# Configured without ENABLE_ANALYTICS: log collection runs unasked (lib.sh analytics_unchosen).
ANALYTICS_UNCHOSEN=false
[[ -n "$OLD_DOMAIN" ]] && ! env_has "$ENV_FILE" ENABLE_ANALYTICS && ANALYTICS_UNCHOSEN=true
STUDIO_CHOICE="${HARMONY_STUDIO:-$(env_get "$ENV_FILE" ENABLE_STUDIO)}"
REGISTRATION_DEFAULT="$(env_get "$ENV_FILE" REGISTRATION)"
OLD_SMTP_HOST="$(env_get "$SB_ENV" SMTP_HOST)"
OLD_AUTOCONFIRM="$(env_get "$SB_ENV" ENABLE_EMAIL_AUTOCONFIRM)"

# Setup kind, as lib.sh setup_offer reads it but without DNS: HARMONY_SETUP; else HARMONY_TLS,
# acme as public and internal as a configured tunnel or lan; else SETUP, except where CADDY_TLS
# edited by hand contradicts it: internal beside public keeps the internal CA and leaves SETUP
# unwritten, an email beside tunnel or lan keeps Let's Encrypt as public. The question shows the
# same menu as lib.sh setup_menu.
setup_kind() {
	case "$(printf '%s' "$1" | lower | tr -d '[:space:]')" in
		1|public) echo public ;; 2|tunnel) echo tunnel ;; 3|lan) echo lan ;;
	esac
}
setup_menu() {
	printf '%s\n' "How will people reach this server?" \
		"   1) Its own public IP: a VPS, or ports 80/443 forwarded at home (Let's Encrypt)" \
		"   2) A Cloudflare Tunnel, no open ports (Caddy's own certificates)" \
		"   3) This network only (LAN; devices trust Caddy's certificate)"
}
STORED_SETUP="$(setup_kind "$(env_get "$ENV_FILE" SETUP)")"
# CADDY_TLS as the Caddyfile's tls directive takes it: internal, a contact email (acme), or a
# certificate and key file pair (own). docker-compose.yml passes internal for an empty or absent
# one. A blank one beside SETUP=public, which configure.sh writes beside an email only, reads as
# acme. Empty on a new install.
case "$OLD_TLS" in
	*[[:space:]]*) OLD_TLS_KIND=own ;;
	internal) OLD_TLS_KIND=internal ;;
	"")
		if env_has "$ENV_FILE" CADDY_TLS && [[ "$STORED_SETUP" == public ]]; then OLD_TLS_KIND=acme
		elif [[ -n "$OLD_DOMAIN" ]]; then OLD_TLS_KIND=internal
		else OLD_TLS_KIND=""
		fi ;;
	*) OLD_TLS_KIND=acme ;;
esac
if [[ "$OLD_TLS_KIND" == internal ]]; then TLS_DEFAULT=n; else TLS_DEFAULT=y; fi
case "${HARMONY_TLS:-}" in
	acme) TLS_DEFAULT=y ;; internal) TLS_DEFAULT=n ;; "") ;;
	*) die "HARMONY_TLS must be acme or internal" ;;
esac
SETUP_DEFAULT="$STORED_SETUP"
if [[ -n "${HARMONY_SETUP:-}" ]]; then
	SETUP_DEFAULT="$(setup_kind "$HARMONY_SETUP")"
	[[ -n "$SETUP_DEFAULT" ]] || die "HARMONY_SETUP must be public, tunnel or lan"
elif [[ "${HARMONY_TLS:-}" == acme ]]; then
	SETUP_DEFAULT=public
elif [[ "$TLS_DEFAULT" == n && "$SETUP_DEFAULT" == public ]]; then
	SETUP_DEFAULT=""
elif [[ "$TLS_DEFAULT" == y && "$OLD_TLS_KIND" == acme && ( "$SETUP_DEFAULT" == tunnel || "$SETUP_DEFAULT" == lan ) ]]; then
	SETUP_DEFAULT=public
fi
# Unanswered (non-interactive, no HARMONY_SETUP or HARMONY_TLS), CADDY_TLS stays as written and an
# absent one stays absent; a blank one read as acme takes ADMIN_EMAIL, and one that holds the
# previous ADMIN_EMAIL follows a new one. VAPID_SUBJECT holds the previous one after an edit of
# .env. A certificate and key pair stays under every setup answer: HARMONY_TLS without
# HARMONY_SETUP replaces it.
TLS_KEPT=false
if [[ "$OLD_TLS_KIND" == own ]]; then
	[[ -n "${HARMONY_TLS:-}" && -z "${HARMONY_SETUP:-}" ]] || TLS_KEPT=true
elif [[ -n "$OLD_DOMAIN" && -z "${HARMONY_SETUP:-}${HARMONY_TLS:-}" ]] && ! $INTERACTIVE; then
	OLD_VAPID_SUBJECT="$(env_get "$FED_ENV" VAPID_SUBJECT)"
	[[ "$OLD_TLS_KIND" == acme && ( -z "$OLD_TLS" || "$OLD_TLS" == "$ADMIN_EMAIL_DEFAULT" || "$OLD_TLS" == "${OLD_VAPID_SUBJECT#mailto:}" ) ]] || TLS_KEPT=true
fi

if $REFRESH; then
	[[ -n "$OLD_DOMAIN" ]] || die "--refresh-supabase needs an existing configuration; run configure.sh first"
fi

$INTERACTIVE && { echo; info "Harmony self-host configuration"; echo; }

prompt DOMAIN "Public domain for your instance (e.g. chat.example.com)" "${HARMONY_DOMAIN:-$OLD_DOMAIN}"
DOMAIN="$(printf '%s' "$DOMAIN" | lower)"
DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%/}"
[[ -n "$DOMAIN" ]] || die "a domain is required (HARMONY_DOMAIN)"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
	die "'$DOMAIN' is not a domain name (letters, digits, hyphens, at least one dot)"

DOMAIN_CHANGED=false
[[ -n "$OLD_DOMAIN" && "$OLD_DOMAIN" != "$DOMAIN" ]] && DOMAIN_CHANGED=true
$DOMAIN_CHANGED && warn "domain changes from $OLD_DOMAIN to $DOMAIN: URLs derived from it are rewritten. Federated accounts keep the old domain in their ids; a domain is meant to stay."

# API and LiveKit names: the answer, else the configured name while the domain stays, else
# db.DOMAIN and live.DOMAIN. Cloudflare's Universal SSL covers one level below the zone, so a
# proxied db.chat.example.com has no edge certificate; db-chat.example.com does.
OLD_DB_DOMAIN="$(env_get "$ENV_FILE" DB_DOMAIN)"; OLD_DB_DOMAIN="${OLD_DB_DOMAIN:-${OLD_DOMAIN:+db.$OLD_DOMAIN}}"
OLD_LIVEKIT_DOMAIN="$(env_get "$ENV_FILE" LIVEKIT_DOMAIN)"; OLD_LIVEKIT_DOMAIN="${OLD_LIVEKIT_DOMAIN:-${OLD_DOMAIN:+live.$OLD_DOMAIN}}"
DB_DOMAIN="${HARMONY_DB_DOMAIN:-}"; LIVEKIT_DOMAIN="${HARMONY_LIVEKIT_DOMAIN:-}"
if ! $DOMAIN_CHANGED; then
	DB_DOMAIN="${DB_DOMAIN:-$OLD_DB_DOMAIN}"; LIVEKIT_DOMAIN="${LIVEKIT_DOMAIN:-$OLD_LIVEKIT_DOMAIN}"
fi
DB_DOMAIN="$(printf '%s' "${DB_DOMAIN:-db.$DOMAIN}" | lower)"; DB_DOMAIN="${DB_DOMAIN#https://}"; DB_DOMAIN="${DB_DOMAIN%/}"
LIVEKIT_DOMAIN="$(printf '%s' "${LIVEKIT_DOMAIN:-live.$DOMAIN}" | lower)"; LIVEKIT_DOMAIN="${LIVEKIT_DOMAIN#wss://}"; LIVEKIT_DOMAIN="${LIVEKIT_DOMAIN%/}"
for name in "$DB_DOMAIN" "$LIVEKIT_DOMAIN"; do
	[[ "$name" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
		die "'$name' is not a domain name (HARMONY_DB_DOMAIN / HARMONY_LIVEKIT_DOMAIN)"
done
[[ "$DB_DOMAIN" != "$DOMAIN" && "$LIVEKIT_DOMAIN" != "$DOMAIN" && "$DB_DOMAIN" != "$LIVEKIT_DOMAIN" ]] ||
	die "DOMAIN, DB_DOMAIN and LIVEKIT_DOMAIN must be three different names ($DOMAIN, $DB_DOMAIN, $LIVEKIT_DOMAIN)"
LIVEKIT_CHANGED=$DOMAIN_CHANGED
[[ -n "$OLD_LIVEKIT_DOMAIN" && "$OLD_LIVEKIT_DOMAIN" != "$LIVEKIT_DOMAIN" ]] && LIVEKIT_CHANGED=true
[[ -n "$OLD_DOMAIN" && "$OLD_DB_DOMAIN" != "$DB_DOMAIN" ]] &&
	warn "API name changes from $OLD_DB_DOMAIN to $DB_DOMAIN: OAuth providers need the new callback, https://$DB_DOMAIN/auth/v1/callback"

# Instance name: the rules of lib.sh ask_instance_name. Offered: HARMONY_INSTANCE_NAME, else the
# configured name, else the domain; Harmony left from an earlier release's offer, without
# INSTANCE_NAME_CHOSEN, gives way to the domain. The offer is never blank, and read trims a
# blank answer to it.
trim() { local s="$1"; s="${s#"${s%%[![:space:]]*}"}"; printf '%s' "${s%"${s##*[![:space:]]}"}"; }
is_software_name() { [[ "$(printf '%s' "$1" | lower)" == harmony ]]; }
NAME_OFFER="$(trim "${HARMONY_INSTANCE_NAME:-}")"
if [[ -z "$NAME_OFFER" ]]; then
	NAME_OFFER="$(trim "$(env_get "$ENV_FILE" INSTANCE_NAME)")"
	if [[ -z "$NAME_OFFER" ]] || { [[ "$NAME_OFFER" == Harmony ]] && ! env_has "$ENV_FILE" INSTANCE_NAME_CHOSEN; }; then
		NAME_OFFER="$DOMAIN"
	fi
fi
while :; do
	prompt INSTANCE_NAME "Instance name, as the app and other servers show it" "$NAME_OFFER"
	INSTANCE_NAME="$(trim "$INSTANCE_NAME")"
	is_software_name "$INSTANCE_NAME" || break
	warn "Harmony is the software's name: other servers show every instance named so under the same name."
	is_software_name "$NAME_OFFER" && break
	$INTERACTIVE || break
	prompt NAME_KEEP "Name this instance Harmony anyway? (y/n)" n
	[[ "$(yes_no "$NAME_KEEP")" == true ]] && break
done
# Env files hold the name unquoted: compose expands $, cuts at " #", and reads
# a leading quote as quoting.
[[ "$INSTANCE_NAME" != *[\$\#\"\\\`]* && "$INSTANCE_NAME" != \'* && "$INSTANCE_NAME" != *$'\n'* ]] ||
	die "the instance name cannot contain \$ # \" \\ or a backtick, or start with a quote (the admin panel accepts any name later)"

$INTERACTIVE && { echo; info "The admin email is the Let's Encrypt contact and the contact push services see."; }
prompt ADMIN_EMAIL "Admin email" "${HARMONY_ADMIN_EMAIL:-$ADMIN_EMAIL_DEFAULT}"
ADMIN_EMAIL="${ADMIN_EMAIL#mailto:}"
[[ "$ADMIN_EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || die "an admin email is required (HARMONY_ADMIN_EMAIL)"

SETUP="$SETUP_DEFAULT"
if [[ -n "$SETUP" ]]; then
	[[ "$SETUP" == public ]] && TLS_DEFAULT=y || TLS_DEFAULT=n
fi
if $INTERACTIVE; then
	echo
	setup_menu
	! $TLS_KEPT || info "CADDY_TLS names a certificate and key of your own, which every answer keeps (HARMONY_TLS=acme or internal replaces it)."
	if [[ -z "$SETUP" && "$TLS_DEFAULT" == n ]]; then SETUP=lan; fi
	while :; do
		prompt SETUP_CHOICE "Choice" "$(case "$SETUP" in tunnel) echo 2 ;; lan) echo 3 ;; *) echo 1 ;; esac)"
		SETUP_ANSWER="$(setup_kind "$SETUP_CHOICE")"
		[[ -n "$SETUP_ANSWER" ]] && break
		warn "1, 2 or 3"
	done
	SETUP="$SETUP_ANSWER"
	[[ "$SETUP" == public ]] && TLS_DEFAULT=y || TLS_DEFAULT=n
fi
# Let's Encrypt is public; an internal CA without an answer keeps SETUP unknown.
[[ -n "$SETUP" || "$TLS_DEFAULT" != y ]] || SETUP=public
if [[ "$TLS_DEFAULT" == y ]]; then CADDY_TLS="$ADMIN_EMAIL"; else CADDY_TLS=internal; fi
if $TLS_KEPT; then CADDY_TLS="$OLD_TLS"; fi

prompt VOICE_CHOICE "Enable voice/video (LiveKit; needs $LIVEKIT_DOMAIN in DNS, UDP 7882 and TCP 7881 open)?" "${HARMONY_VOICE:-$( [[ "$(yes_no "${VOICE_DEFAULT:-n}")" == true ]] && echo y || echo n)}"
ENABLE_VOICE="$(yes_no "$VOICE_CHOICE")"
# The bridges run here (none | discord | matrix | both). HARMONY_DISCORD and HARMONY_MATRIX answer;
# HARMONY_BOTS=n without a y to either turns the bridges off with the gateway they run on.
BRIDGES_OFF=false
if [[ -n "${HARMONY_BOTS:-}" && "$(yes_no "$HARMONY_BOTS")" != true &&
	"$(yes_no "${HARMONY_DISCORD:-n}")" != true && "$(yes_no "${HARMONY_MATRIX:-n}")" != true ]]; then
	BRIDGES_OFF=true
fi
bridge_default() { # ANSWER STORED
	if [[ -n "$1" ]]; then yes_no "$1"
	elif $BRIDGES_OFF; then echo false
	else yes_no "${2:-n}"; fi
}
if $INTERACTIVE; then
	echo
	info "A chat bridge run here connects your communities' channels with another chat platform;"
	info "without one they run their own. 'harmony bridges' changes it later."
fi
case "$(bridge_default "${HARMONY_DISCORD:-}" "$DISCORD_DEFAULT") $(bridge_default "${HARMONY_MATRIX:-}" "$MATRIX_DEFAULT")" in
	"true true") BRIDGES_DEFAULT=both ;;
	"true false") BRIDGES_DEFAULT=discord ;;
	"false true") BRIDGES_DEFAULT=matrix ;;
	*) BRIDGES_DEFAULT=none ;;
esac
ENABLE_DISCORD_BRIDGE=false
ENABLE_MATRIX_BRIDGE=false
while :; do
	prompt BRIDGES_CHOICE "Which bridges should this instance run? (none / discord / matrix / both)" "$BRIDGES_DEFAULT"
	case "$(trim "$BRIDGES_CHOICE" | lower)" in
		none) break ;;
		discord) ENABLE_DISCORD_BRIDGE=true; break ;;
		matrix) ENABLE_MATRIX_BRIDGE=true; break ;;
		both) ENABLE_DISCORD_BRIDGE=true; ENABLE_MATRIX_BRIDGE=true; break ;;
	esac
	warn "answer none, discord, matrix or both"
done
if $ENABLE_DISCORD_BRIDGE || $ENABLE_MATRIX_BRIDGE; then
	if [[ -n "${HARMONY_BOTS:-}" && "$(yes_no "${HARMONY_BOTS:-n}")" != true ]]; then
		warn "bridges run on the bot gateway; enabling bots"
	fi
	ENABLE_BOTS=true
else
	prompt BOTS_CHOICE "Enable the bot gateway (bots, and bridges people run themselves)?" "${HARMONY_BOTS:-$( [[ "$(yes_no "${BOTS_DEFAULT:-n}")" == true ]] && echo y || echo n)}"
	ENABLE_BOTS="$(yes_no "$BOTS_CHOICE")"
fi

if $INTERACTIVE; then
	echo
	info "Supabase log collection (Logflare + vector) stores every service's logs in the"
	info "database for Studio's Logs pages. It takes about ${ANALYTICS_RAM} of RAM and grows the"
	info "database; 'harmony logs' works without it. 'harmony analytics on|off' changes it later."
	$ANALYTICS_UNCHOSEN && info "It runs on this instance without having been chosen; n removes it and deletes the logs it stored."
fi
prompt ANALYTICS_CHOICE "Run Supabase log collection (about ${ANALYTICS_RAM} more RAM)?" "${HARMONY_ANALYTICS:-$( [[ "$(yes_no "${ANALYTICS_DEFAULT:-n}")" == true ]] && echo y || echo n)}"
ENABLE_ANALYTICS="$(yes_no "$ANALYTICS_CHOICE")"
ENABLE_STUDIO="$(yes_no "${STUDIO_CHOICE:-n}")"

if $INTERACTIVE; then
	echo
	info "Registration: open = anyone can sign up; invite = you create invite links"
	info "(harmony admin invite EMAIL); closed = no new accounts."
fi
prompt REGISTRATION "Registration (open / invite / closed)" "${HARMONY_REGISTRATION:-${REGISTRATION_DEFAULT:-open}}"
REGISTRATION="$(printf '%s' "$REGISTRATION" | lower)"
case "$REGISTRATION" in
	open|closed) ;;
	invite|invite-only|invite_only|invites) REGISTRATION=invite ;;
	*) die "registration must be open, invite or closed (HARMONY_REGISTRATION)" ;;
esac

# SMTP: answered only when asked for; otherwise supabase/.env keeps its values.
smtp_configured() { [[ -n "$1" && "$1" != supabase-mail ]]; }
SMTP_SET=false
if $INTERACTIVE; then
	echo
	info "Email (SMTP) sends password resets and address confirmations. Without it,"
	info "accounts are usable at sign-up and nobody can reset a forgotten password."
	if smtp_configured "$OLD_SMTP_HOST"; then smtp_default=y; else smtp_default=n; fi
	prompt SMTP_CHOICE "Configure outgoing email (SMTP) now?" "$smtp_default"
	if [[ "$(yes_no "$SMTP_CHOICE")" == true ]]; then
		SMTP_SET=true
		cur_host="$OLD_SMTP_HOST"; smtp_configured "$cur_host" || cur_host=""
		prompt SMTP_HOST "SMTP host (e.g. smtp.mailgun.org)" "${HARMONY_SMTP_HOST:-$cur_host}"
		prompt SMTP_PORT "SMTP port" "${HARMONY_SMTP_PORT:-$(smtp_configured "$OLD_SMTP_HOST" && env_get "$SB_ENV" SMTP_PORT || echo 587)}"
		prompt SMTP_USER "SMTP username" "${HARMONY_SMTP_USER:-$(smtp_configured "$OLD_SMTP_HOST" && env_get "$SB_ENV" SMTP_USER)}"
		read -rsp "SMTP password (empty keeps the current one): " SMTP_PASS; echo
		[[ -n "$SMTP_PASS" ]] || SMTP_PASS="${HARMONY_SMTP_PASS:-$(smtp_configured "$OLD_SMTP_HOST" && env_get "$SB_ENV" SMTP_PASS)}"
		prompt SMTP_SENDER "Sender address (From)" "${HARMONY_SMTP_SENDER:-$(smtp_configured "$OLD_SMTP_HOST" && env_get "$SB_ENV" SMTP_ADMIN_EMAIL || echo "noreply@$DOMAIN")}"
	fi
elif [[ -n "${HARMONY_SMTP_HOST:-}" ]]; then
	SMTP_SET=true
	SMTP_HOST="$HARMONY_SMTP_HOST"
	SMTP_PORT="${HARMONY_SMTP_PORT:-587}"
	SMTP_USER="${HARMONY_SMTP_USER:-}"
	SMTP_PASS="${HARMONY_SMTP_PASS:-}"
	SMTP_SENDER="${HARMONY_SMTP_SENDER:-noreply@$DOMAIN}"
fi
if $SMTP_SET; then
	[[ "$SMTP_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || die "SMTP host '$SMTP_HOST' is not a host name"
	[[ "$SMTP_PORT" =~ ^[0-9]+$ ]] || die "SMTP port '$SMTP_PORT' is not a number"
	[[ "$SMTP_SENDER" =~ ^[^@[:space:]]+@[^@[:space:]]+$ ]] || die "sender '$SMTP_SENDER' is not an email address"
	[[ "$SMTP_USER" != *[[:space:]\'\"\$\#]* ]] || die "the SMTP username cannot contain spaces, quotes, \$ or #"
	[[ "$SMTP_PASS" != *"'"* && "$SMTP_PASS" != *$'\n'* ]] || die "the SMTP password cannot contain a single quote or a newline"
fi

# Image tag: X.Y.Z when the checkout sits on tag vX.Y.Z, otherwise edge.
derive_version() {
	local tag
	if tag="$(git -C "$REPO_DIR" describe --tags --exact-match --match 'v[0-9]*' HEAD 2>/dev/null)"; then
		printf '%s' "${tag#v}"
	elif ! git -C "$REPO_DIR" rev-parse --git-dir >/dev/null 2>&1 && [[ -s "$REPO_DIR/VERSION" ]]; then
		tr -d '[:space:]' < "$REPO_DIR/VERSION"
	else
		printf edge
	fi
}
HARMONY_VERSION="${HARMONY_VERSION:-$(derive_version)}"
HARMONY_VERSION="${HARMONY_VERSION#v}"
[[ "$HARMONY_VERSION" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]] || die "HARMONY_VERSION '$HARMONY_VERSION' is not an image tag"

# Image registries: the configured value stays until set again; the default
# (upstream) is not written to .env. docker-compose.yml holds the same defaults.
DEFAULT_REGISTRY=ghcr.io/y4my4my4m
registry_answer() { # VAR: the answer, else .env, else the default; no trailing /
	local v="${!1:-$(env_get "$ENV_FILE" "$1")}"
	v="${v:-$DEFAULT_REGISTRY}"; v="${v%/}"
	[[ "$v" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]+)?(/[a-z0-9]([a-z0-9._-]*[a-z0-9])?)+$ ]] ||
		die "$1 '$v' is not a registry path such as ghcr.io/owner (lower case)"
	printf '%s' "$v"
}
HARMONY_REGISTRY="$(registry_answer HARMONY_REGISTRY)"
DISCORD_BRIDGE_REGISTRY="$(registry_answer DISCORD_BRIDGE_REGISTRY)"
MATRIX_BRIDGE_REGISTRY="$(registry_answer MATRIX_BRIDGE_REGISTRY)"

HTTP_PORT="${HARMONY_HTTP_PORT:-$(env_get "$ENV_FILE" HARMONY_HTTP_PORT)}"; HTTP_PORT="${HTTP_PORT:-80}"
HTTPS_PORT="${HARMONY_HTTPS_PORT:-$(env_get "$ENV_FILE" HARMONY_HTTPS_PORT)}"; HTTPS_PORT="${HTTPS_PORT:-443}"
for p in "$HTTP_PORT" "$HTTPS_PORT"; do
	[[ "$p" =~ ^(([0-9.]+|\[[0-9a-fA-F:]+\]):)?[0-9]+$ ]] || die "port '$p' is not [address:]port (HARMONY_HTTP_PORT / HARMONY_HTTPS_PORT)"
done

PROFILES=""
$ENABLE_VOICE && PROFILES="voice"
$ENABLE_BOTS && PROFILES="${PROFILES:+$PROFILES,}bots"
$ENABLE_DISCORD_BRIDGE && PROFILES="${PROFILES:+$PROFILES,}discord"
$ENABLE_MATRIX_BRIDGE && PROFILES="${PROFILES:+$PROFILES,}matrix"
$ENABLE_ANALYTICS && PROFILES="${PROFILES:+$PROFILES,}logs"
$ENABLE_STUDIO && PROFILES="${PROFILES:+$PROFILES,}studio"

# =============================================================================
# Supabase stack
# =============================================================================
pg_major() { sed -n 's#.*supabase/postgres:\([0-9][0-9]*\)\..*#\1#p' "$1" | head -1; }

# Fetches docker/ of supabase/supabase at SUPABASE_REF into a staging clone and
# copies its files over supabase/. Nothing is deleted: the database
# (volumes/db/data) and uploads (volumes/storage) live in the same tree.
# docker-compose.yml is copied last, so an interrupted first provisioning
# leaves no compose file and the next run provisions again.
provision_supabase() {
	local stage="$SCRIPT_DIR/.supabase-src" src rev old_major new_major
	rm -rf "$stage"
	mkdir -p "$stage"
	info "Fetching the Supabase Docker stack ($SUPABASE_REF)..."
	git -C "$stage" init -q
	git -C "$stage" remote add origin "$SUPABASE_REPO"
	git -C "$stage" sparse-checkout set docker
	git -C "$stage" fetch -q --depth 1 --filter=blob:none origin "$SUPABASE_REF" ||
		die "could not fetch $SUPABASE_REF from $SUPABASE_REPO (network, or no such commit/tag/branch)"
	git -C "$stage" checkout -q FETCH_HEAD || die "could not check out $SUPABASE_REF"
	rev="$(git -C "$stage" rev-parse HEAD)"
	src="$stage/docker"
	[[ -f "$src/docker-compose.yml" && -f "$src/.env.example" ]] ||
		die "$SUPABASE_REF has no docker/docker-compose.yml and docker/.env.example"

	new_major="$(pg_major "$src/docker-compose.yml")"
	[[ -n "$new_major" ]] || die "no supabase/postgres image in $SUPABASE_REF's docker-compose.yml"
	if [[ -f "$SUPABASE_DIR/docker-compose.yml" && -d "$DB_DATA_DIR" ]]; then
		old_major="$(pg_major "$SUPABASE_DIR/docker-compose.yml")"
		if [[ -n "$old_major" && "$old_major" != "$new_major" ]]; then
			rm -rf "$stage"
			die "$SUPABASE_REF runs Postgres $new_major; the database in supabase/volumes/db/data is Postgres $old_major and would not start. A major upgrade is a dump and restore; supabase/ is unchanged."
		fi
	fi

	mkdir -p "$SUPABASE_DIR"
	# reset.sh deletes volumes/db/data and volumes/storage.
	( cd "$src" && tar -cf - --exclude=./docker-compose.yml --exclude=./reset.sh \
		--exclude=./volumes/db/data --exclude=./volumes/storage . ) |
		( cd "$SUPABASE_DIR" && tar -xf - ) || die "could not copy the Supabase files into supabase/"
	rm -f "$SUPABASE_DIR/reset.sh"
	cp "$src/docker-compose.yml" "$SUPABASE_DIR/docker-compose.yml.tmp"
	mv "$SUPABASE_DIR/docker-compose.yml.tmp" "$SUPABASE_DIR/docker-compose.yml"
	printf '%s\n' "$rev" > "$SUPABASE_DIR/.harmony-supabase-ref"
	rm -rf "$stage"
	ok "Supabase stack at ${rev:0:12} in self-host/supabase (Postgres $new_major)"
}

if [[ ! -f "$SUPABASE_DIR/docker-compose.yml" ]] || $REFRESH; then
	provision_supabase
else
	cur_ref="$(cat "$SUPABASE_DIR/.harmony-supabase-ref" 2>/dev/null || echo unknown)"
	info "Reusing self-host/supabase (${cur_ref:0:12}); --refresh-supabase re-fetches it"
	[[ "$cur_ref" == "$SUPABASE_REF" || "$cur_ref" == unknown ]] ||
		warn "self-host/supabase is at ${cur_ref:0:12}, this release pins ${SUPABASE_REF:0:12}; run configure.sh --refresh-supabase after a backup"
fi

# Under a umask of 077 or 027 git and tar leave the files the containers read private to their
# owner (modes.sh).
if ! public_readable; then
	warn "chmod could not give all $PUBLIC_CHANGED files and directories the containers read o+r; run configure.sh as their owner or root (harmony doctor names the first)"
elif (( PUBLIC_CHANGED )); then
	ok "$PUBLIC_CHANGED files and directories the containers read made readable to them (o+r)"
fi

# =============================================================================
# Secrets
# =============================================================================
SB_ENV_NEW=false
[[ -f "$SB_ENV" ]] || SB_ENV_NEW=true

sb_secret() { $SB_ENV_NEW || env_get "$SB_ENV" "$1"; }
JWT_SECRET="$(sb_secret JWT_SECRET)"
POSTGRES_PASSWORD="$(sb_secret POSTGRES_PASSWORD)"
if [[ -d "$DB_DATA_DIR" && ( -z "$JWT_SECRET" || -z "$POSTGRES_PASSWORD" ) ]]; then
	die "supabase/volumes/db/data holds a database, but supabase/.env has no JWT_SECRET/POSTGRES_PASSWORD. Restore supabase/.env from your backup: new secrets would lock this database out."
fi
JWT_SECRET="${JWT_SECRET:-$(rand_b64 48)}"
POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-$(rand_hex 24)}"

ANON_KEY="$(sb_secret ANON_KEY)"
SERVICE_ROLE_KEY="$(sb_secret SERVICE_ROLE_KEY)"
KEYS_RESIGNED=false
if ! jwt_valid "$ANON_KEY" "$JWT_SECRET" anon; then ANON_KEY="$(sign_jwt anon "$JWT_SECRET")"; KEYS_RESIGNED=true; fi
if ! jwt_valid "$SERVICE_ROLE_KEY" "$JWT_SECRET" service_role; then SERVICE_ROLE_KEY="$(sign_jwt service_role "$JWT_SECRET")"; KEYS_RESIGNED=true; fi
$KEYS_RESIGNED && ! $SB_ENV_NEW && warn "ANON_KEY/SERVICE_ROLE_KEY re-signed (expiring or not signed with JWT_SECRET); 'docker compose up -d' applies them"

REDIS_PASSWORD="$(env_get "$ENV_FILE" REDIS_PASSWORD)"; REDIS_PASSWORD="${REDIS_PASSWORD:-$(rand_hex 24)}"
LISTENER_PASSWORD="$(env_get "$FED_ENV" __LISTENER_PW)"
LISTENER_NEW=false
[[ -n "$LISTENER_PASSWORD" ]] || { LISTENER_PASSWORD="$(rand_hex 24)"; LISTENER_NEW=true; }
INTERNAL_API_SECRET="$(env_get "$FED_ENV" INTERNAL_API_SECRET)"; INTERNAL_API_SECRET="${INTERNAL_API_SECRET:-$(rand_hex 32)}"

# A push subscription is bound to the VAPID public key: the pair never rotates.
VAPID_PUBLIC_KEY="$(env_get "$FED_ENV" VAPID_PUBLIC_KEY)"
VAPID_PRIVATE_KEY="$(env_get "$FED_ENV" VAPID_PRIVATE_KEY)"
VAPID_NEW=false
if [[ -z "$VAPID_PUBLIC_KEY" || -z "$VAPID_PRIVATE_KEY" ]]; then gen_vapid; VAPID_NEW=true; fi

LIVEKIT_API_KEY="$(env_get "$FED_ENV" LIVEKIT_API_KEY)"
LIVEKIT_API_SECRET="$(env_get "$FED_ENV" LIVEKIT_API_SECRET)"
if [[ -z "$LIVEKIT_API_KEY" || -z "$LIVEKIT_API_SECRET" ]]; then
	# LiveKit requires secrets of at least 32 characters.
	LIVEKIT_API_KEY="API$(rand_hex 6)"
	LIVEKIT_API_SECRET="$(rand_hex 32)"
fi

# The gateway refuses a host secret under 32 characters.
BRIDGE_HOST_SECRET="$(env_get "$BRIDGE_ENV" BRIDGE_HOST_SECRET)"
[[ ${#BRIDGE_HOST_SECRET} -ge 32 ]] || BRIDGE_HOST_SECRET="$(rand_hex 32)"
MATRIX_BRIDGE_HOST_SECRET="$(env_get "$MATRIX_ENV" BRIDGE_HOST_SECRET)"
[[ ${#MATRIX_BRIDGE_HOST_SECRET} -ge 32 ]] || MATRIX_BRIDGE_HOST_SECRET="$(rand_hex 32)"

# =============================================================================
# supabase/.env
# =============================================================================
if $SB_ENV_NEW; then
	( umask 077; cp "$SUPABASE_DIR/.env.example" "$SB_ENV" )
	# Upstream ships demo values for these; replace them all.
	env_set "$SB_ENV" JWT_SECRET "$JWT_SECRET"
	env_set "$SB_ENV" ANON_KEY "$ANON_KEY"
	env_set "$SB_ENV" SERVICE_ROLE_KEY "$SERVICE_ROLE_KEY"
	env_set "$SB_ENV" POSTGRES_PASSWORD "$POSTGRES_PASSWORD"
	env_set "$SB_ENV" DASHBOARD_PASSWORD "$(rand_hex 16)"
	env_set "$SB_ENV" SECRET_KEY_BASE "$(rand_b64 48)"
	env_set "$SB_ENV" VAULT_ENC_KEY "$(rand_hex 16)"
	env_set "$SB_ENV" PG_META_CRYPTO_KEY "$(rand_hex 16)"
	env_set "$SB_ENV" LOGFLARE_PUBLIC_ACCESS_TOKEN "$(rand_hex 32)"
	env_set "$SB_ENV" LOGFLARE_PRIVATE_ACCESS_TOKEN "$(rand_hex 32)"
	# Without SMTP, accounts are usable at signup.
	if $SMTP_SET; then env_set "$SB_ENV" ENABLE_EMAIL_AUTOCONFIRM false; else env_set "$SB_ENV" ENABLE_EMAIL_AUTOCONFIRM true; fi
	# Closed until an admin exists; `harmony registration` opens it.
	env_set "$SB_ENV" DISABLE_SIGNUP true
	env_set "$SB_ENV" STUDIO_DEFAULT_PROJECT "$INSTANCE_NAME"
	env_set "$SB_ENV" SITE_URL "https://$DOMAIN"
	env_set "$SB_ENV" API_EXTERNAL_URL "https://$DB_DOMAIN"
	env_set "$SB_ENV" SUPABASE_PUBLIC_URL "https://$DB_DOMAIN"
	env_set "$SB_ENV" ADDITIONAL_REDIRECT_URLS "https://$DOMAIN"
else
	env_set "$SB_ENV" ANON_KEY "$ANON_KEY"
	env_set "$SB_ENV" SERVICE_ROLE_KEY "$SERVICE_ROLE_KEY"
	env_domain "$SB_ENV" SITE_URL "https://$DOMAIN"
	env_set "$SB_ENV" API_EXTERNAL_URL "https://$DB_DOMAIN"
	env_set "$SB_ENV" SUPABASE_PUBLIC_URL "https://$DB_DOMAIN"
	env_domain "$SB_ENV" ADDITIONAL_REDIRECT_URLS "https://$DOMAIN"
	# Keys a newer upstream .env.example introduced, with upstream's defaults.
	added=()
	while IFS= read -r line; do
		key="${line%%=*}"
		env_has "$SB_ENV" "$key" && continue
		[[ ${#added[@]} -eq 0 ]] && printf '\n# Added from upstream .env.example by configure.sh\n' >> "$SB_ENV"
		printf '%s\n' "$line" >> "$SB_ENV"
		added+=("$key")
	done < <(grep -E '^[A-Z0-9_]+=' "$SUPABASE_DIR/.env.example")
	[[ ${#added[@]} -eq 0 ]] || info "supabase/.env: added ${added[*]}"
fi
# GoTrue sends an OAuth redirect_to that is neither on SITE_URL's host nor in this list to
# SITE_URL. The native apps finish a sign-in on their own origin (federation-backend
# src/config/nativeOrigins.ts); each is added once, after the entries present.
NATIVE_REDIRECTS=("tauri://localhost/**" "http://tauri.localhost/**")
redirects="$(env_get "$SB_ENV" ADDITIONAL_REDIRECT_URLS)"
for entry in "${NATIVE_REDIRECTS[@]}"; do
	[[ ",$redirects," == *",$entry,"* ]] || redirects="${redirects:+$redirects,}$entry"
done
env_set "$SB_ENV" ADDITIONAL_REDIRECT_URLS "$redirects"
if $SMTP_SET; then
	env_set "$SB_ENV" SMTP_HOST "$SMTP_HOST"
	env_set "$SB_ENV" SMTP_PORT "$SMTP_PORT"
	env_set "$SB_ENV" SMTP_USER "$SMTP_USER"
	# Single quotes: compose reads the value literally ($, # and spaces).
	if [[ "$SMTP_PASS" =~ ^[A-Za-z0-9._@:+/=-]*$ ]]; then
		env_set "$SB_ENV" SMTP_PASS "$SMTP_PASS"
	else
		env_set "$SB_ENV" SMTP_PASS "'$SMTP_PASS'"
	fi
	env_set "$SB_ENV" SMTP_ADMIN_EMAIL "$SMTP_SENDER"
	env_set "$SB_ENV" SMTP_SENDER_NAME "$INSTANCE_NAME"
	# Addresses are confirmed by email once mail can be sent; only a change of
	# SMTP host flips it, so a hand edit stays.
	smtp_configured "$OLD_SMTP_HOST" || env_set "$SB_ENV" ENABLE_EMAIL_AUTOCONFIRM false
fi
# Under ENABLE_EMAIL_AUTOCONFIRM=true GoTrue counts every address a provider sends as verified
# (models.DetermineAccountLinking), and accounts are made without proving theirs. Each built-in
# provider without a PROVIDER_LINKING_DOMAINS pair gets a domain of its own (linking.sh), also
# on the run that configures SMTP: accounts made before it keep unproven addresses. A pair
# present stays.
if [[ "$(yes_no "$OLD_AUTOCONFIRM")" == true || "$(yes_no "$(env_get "$SB_ENV" ENABLE_EMAIL_AUTOCONFIRM)")" == true ]]; then
	linking="$(env_get "$SB_ENV" PROVIDER_LINKING_DOMAINS)"
	if ! linking_valid "$linking"; then
		warn "supabase/.env: PROVIDER_LINKING_DOMAINS is not comma-separated provider=domain pairs; the auth service does not start with it, and the built-in sign-in providers are not kept apart. Correct it and re-run configure.sh"
	else
		# shellcheck disable=SC2086
		want="$(linking_isolate "$linking" $BUILTIN_OAUTH_PROVIDERS)"
		if [[ "$want" != "$linking" ]]; then
			env_set "$SB_ENV" PROVIDER_LINKING_DOMAINS "$want"
			info "supabase/.env: PROVIDER_LINKING_DOMAINS=$want: a first sign-in through Google, GitHub, Twitch or Discord makes a new account instead of joining the one with its address (harmony auth linking)"
		fi
	fi
fi
# stack_image_for REPO MIN STACK_COMPOSE CURRENT: the REPO image supabase-overrides.yml runs.
# The stack's own REPO image from MIN on, otherwise REPO:vMIN; a CURRENT image at least as
# new stays, so the override never downgrades.
stack_image_for() {
	local repo="$1" min="$2" img cur="$4"
	img="$({ grep -oE "${repo}:v[0-9]+\.[0-9]+\.[0-9]+" "$3" 2>/dev/null || true; } | head -1)"
	[[ -n "$img" ]] && version_ge "${img##*:v}" "$min" || img="$repo:v$min"
	if [[ "$cur" =~ ^${repo}:v([0-9]+\.[0-9]+\.[0-9]+)$ ]] && version_ge "${BASH_REMATCH[1]}" "${img##*:v}"; then
		img="$cur"
	fi
	printf '%s' "$img"
}
for spec in GOTRUE_IMAGE:supabase/gotrue:$GOTRUE_MIN STORAGE_IMAGE:supabase/storage-api:$STORAGE_MIN \
	REALTIME_IMAGE:supabase/realtime:$REALTIME_MIN; do
	IFS=: read -r var repo min <<<"$spec"
	cur_img="$(env_get "$SB_ENV" "$var")"
	new_img="$(stack_image_for "$repo" "$min" "$SUPABASE_DIR/docker-compose.yml" "$cur_img")"
	[[ "$cur_img" == "$new_img" ]] || info "supabase/.env: $var=$new_img"
	env_set "$SB_ENV" "$var" "$new_img"
done
# PostgREST 13 and later refuse a JWT secret under 32 characters. Replacing the secret signs everyone
# out, so an update does not do it: such an instance keeps the 12.2.12 it runs.
if [[ ${#JWT_SECRET} -lt 32 ]]; then
	env_set "$SB_ENV" POSTGREST_IMAGE postgrest/postgrest:v12.2.12
	warn "JWT_SECRET has ${#JWT_SECRET} characters; PostgREST stays on v12.2.12 until it has 32 (harmony doctor)"
else
	env_del "$SB_ENV" POSTGREST_IMAGE
fi
chmod 600 "$SB_ENV"
ok "self-host/supabase/.env"

# =============================================================================
# .env (compose interpolation)
# =============================================================================
[[ -f "$ENV_FILE" ]] || { env_touch "$ENV_FILE"; printf '# Written by configure.sh; re-running it keeps existing values.\n' >> "$ENV_FILE"; }
env_set     "$ENV_FILE" DOMAIN "$DOMAIN"
env_set     "$ENV_FILE" DB_DOMAIN "$DB_DOMAIN"
env_set     "$ENV_FILE" LIVEKIT_DOMAIN "$LIVEKIT_DOMAIN"
env_set     "$ENV_FILE" INSTANCE_NAME "$INSTANCE_NAME"
# Harmony given as the answer, not left from an earlier release's offer (lib.sh instance_name_unchosen).
if [[ "$INSTANCE_NAME" == Harmony ]]; then
	env_set "$ENV_FILE" INSTANCE_NAME_CHOSEN true
else
	env_del "$ENV_FILE" INSTANCE_NAME_CHOSEN
fi
env_set     "$ENV_FILE" ADMIN_EMAIL "$ADMIN_EMAIL"
$TLS_KEPT || env_set "$ENV_FILE" CADDY_TLS "$CADDY_TLS"
if [[ -n "$SETUP" ]]; then env_set "$ENV_FILE" SETUP "$SETUP"; else env_del "$ENV_FILE" SETUP; fi
env_set     "$ENV_FILE" ENABLE_VOICE "$ENABLE_VOICE"
env_set     "$ENV_FILE" ENABLE_BOTS "$ENABLE_BOTS"
env_set     "$ENV_FILE" ENABLE_DISCORD_BRIDGE "$ENABLE_DISCORD_BRIDGE"
env_set     "$ENV_FILE" ENABLE_MATRIX_BRIDGE "$ENABLE_MATRIX_BRIDGE"
env_set     "$ENV_FILE" ENABLE_ANALYTICS "$ENABLE_ANALYTICS"
env_set     "$ENV_FILE" ENABLE_STUDIO "$ENABLE_STUDIO"
env_set     "$ENV_FILE" REGISTRATION "$REGISTRATION"
# Read by docker compose itself: `docker compose up -d` starts these profiles.
env_set     "$ENV_FILE" COMPOSE_PROFILES "$PROFILES"
env_set     "$ENV_FILE" HARMONY_VERSION "$HARMONY_VERSION"
for reg in HARMONY_REGISTRY DISCORD_BRIDGE_REGISTRY MATRIX_BRIDGE_REGISTRY; do
	if [[ "${!reg}" == "$DEFAULT_REGISTRY" ]]; then
		[[ -z "$(env_get "$ENV_FILE" "$reg")" ]] || env_del "$ENV_FILE" "$reg"
	else
		env_set "$ENV_FILE" "$reg" "${!reg}"
	fi
done
# COMPOSE_FILE stops Compose loading docker-compose.override.yml by itself; listed last, the
# instance's override still applies over the build overlay.
BUILD_FILES=docker-compose.yml:docker-compose.build.yml
compose_file="$(env_get "$ENV_FILE" COMPOSE_FILE)"
case "$(printf '%s' "${HARMONY_BUILD:-}" | lower)" in
	1|y|yes|true) compose_file="$BUILD_FILES" ;;
	0|n|no|false) [[ "${compose_file%:docker-compose.override.yml}" != "$BUILD_FILES" ]] || compose_file="" ;;
esac
if [[ "${compose_file%:docker-compose.override.yml}" == "$BUILD_FILES" ]]; then
	compose_file="$BUILD_FILES"
	[[ ! -f "$SCRIPT_DIR/docker-compose.override.yml" ]] || compose_file+=":docker-compose.override.yml"
fi
if [[ -n "$compose_file" ]]; then
	env_set "$ENV_FILE" COMPOSE_FILE "$compose_file"
elif [[ -n "$(env_get "$ENV_FILE" COMPOSE_FILE)" ]]; then
	env_del "$ENV_FILE" COMPOSE_FILE
fi
env_set     "$ENV_FILE" HARMONY_HTTP_PORT "$HTTP_PORT"
env_set     "$ENV_FILE" HARMONY_HTTPS_PORT "$HTTPS_PORT"
# Runtime frontend config: the web container writes /config.json from it.
env_set     "$ENV_FILE" SUPABASE_ANON_KEY "$ANON_KEY"
env_default "$ENV_FILE" REDIS_PASSWORD "$REDIS_PASSWORD"
# Dead keys from earlier configure.sh versions; nothing reads them.
for dead in VITE_SUPABASE_URL VITE_SUPABASE_ANON_KEY VITE_LIVEKIT_URL VITE_ENABLE_FEDERATION VITE_ENABLE_VOICE VITE_ENABLE_E2E_ENCRYPTION VITE_FEDERATION_API_URL; do
	env_del "$ENV_FILE" "$dead"
done
chmod 600 "$ENV_FILE"
ok "self-host/.env"

# =============================================================================
# federation.env
# =============================================================================
[[ -f "$FED_ENV" ]] || { env_touch "$FED_ENV"; printf '# Written by configure.sh; re-running it keeps existing values.\n' >> "$FED_ENV"; }
env_default "$FED_ENV" NODE_ENV production
env_domain  "$FED_ENV" INSTANCE_DOMAIN "$DOMAIN"
env_set     "$FED_ENV" INSTANCE_NAME "$INSTANCE_NAME"
env_domain  "$FED_ENV" API_BASE_URL "https://$DOMAIN"
env_domain  "$FED_ENV" CORS_ORIGIN "https://$DOMAIN"
env_default "$FED_ENV" SUPABASE_URL http://supabase-kong:8000
env_set     "$FED_ENV" PUBLIC_SUPABASE_URL "https://$DB_DOMAIN"
env_set     "$FED_ENV" SUPABASE_ANON_KEY "$ANON_KEY"
env_set     "$FED_ENV" SUPABASE_SERVICE_ROLE_KEY "$SERVICE_ROLE_KEY"
env_default "$FED_ENV" REDIS_URL "redis://:$REDIS_PASSWORD@redis:6379"
env_default "$FED_ENV" USE_BULLMQ_QUEUE true
# harmony_listener: least-privilege LISTEN role; __LISTENER_PW repeats its
# password outside the URL.
env_default "$FED_ENV" FEDERATION_LISTENER_URL "postgresql://harmony_listener:$LISTENER_PASSWORD@supabase-db:5432/postgres"
env_default "$FED_ENV" __LISTENER_PW "$LISTENER_PASSWORD"
# Bearer secret for /link-preview/enrich-message; narrower than the
# service-role key, which the endpoint accepts in its absence.
env_default "$FED_ENV" INTERNAL_API_SECRET "$INTERNAL_API_SECRET"
if $VAPID_NEW; then
	env_set "$FED_ENV" VAPID_PUBLIC_KEY "$VAPID_PUBLIC_KEY"
	env_set "$FED_ENV" VAPID_PRIVATE_KEY "$VAPID_PRIVATE_KEY"
fi
env_set "$FED_ENV" VAPID_SUBJECT "$ADMIN_EMAIL"
# Copy of SMTP_HOST in supabase/.env: the admin panel emails invitations only when GoTrue has
# SMTP (empty or supabase-mail: none).
env_set "$FED_ENV" GOTRUE_SMTP_HOST "$(env_get "$SB_ENV" SMTP_HOST)"
env_default "$FED_ENV" LIVEKIT_API_KEY "$LIVEKIT_API_KEY"
env_default "$FED_ENV" LIVEKIT_API_SECRET "$LIVEKIT_API_SECRET"
if $ENABLE_VOICE; then
	env_default "$FED_ENV" LIVEKIT_URL ws://livekit:7880
	env_set     "$FED_ENV" LIVEKIT_PUBLIC_URL "wss://$LIVEKIT_DOMAIN"
else
	# The backend treats LiveKit as configured when key, secret and URL are set.
	env_del "$FED_ENV" LIVEKIT_URL
	env_del "$FED_ENV" LIVEKIT_PUBLIC_URL
fi
chmod 600 "$FED_ENV"
ok "self-host/federation.env"

# =============================================================================
# bot-gateway.env
# =============================================================================
if $ENABLE_BOTS; then
	[[ -f "$BOT_ENV" ]] || { env_touch "$BOT_ENV"; printf '# Written by configure.sh; re-running it keeps existing values.\n' >> "$BOT_ENV"; }
	env_default "$BOT_ENV" NODE_ENV production
	env_default "$BOT_ENV" SUPABASE_URL http://supabase-kong:8000
	env_set     "$BOT_ENV" SUPABASE_SERVICE_ROLE_KEY "$SERVICE_ROLE_KEY"
	# Storage URLs handed to bots and bridges: SUPABASE_URL replaced by this.
	env_set     "$BOT_ENV" PUBLIC_URL "https://$DB_DOMAIN"
	# Base of the bridge pairing URLs (wss://DOMAIN/bot-gateway/gateway).
	env_domain  "$BOT_ENV" INSTANCE_DOMAIN "$DOMAIN"
	# Link previews of bot messages. The gateway sends its secret only over
	# https or to localhost; DOMAIN resolves to Caddy on the selfcall network.
	env_domain  "$BOT_ENV" FEDERATION_BACKEND_URL "https://$DOMAIN"
	env_set     "$BOT_ENV" INTERNAL_API_SECRET "$(env_get "$FED_ENV" INTERNAL_API_SECRET)"
	# GET /bridge/v2/hosted answers only with this secret; absent, hosting is off.
	if $ENABLE_DISCORD_BRIDGE; then
		env_set "$BOT_ENV" BRIDGE_HOST_SECRET "$BRIDGE_HOST_SECRET"
	else
		env_del "$BOT_ENV" BRIDGE_HOST_SECRET
	fi
	# The same for the host routes of /bridge/v2/matrix.
	if $ENABLE_MATRIX_BRIDGE; then
		env_set "$BOT_ENV" MATRIX_BRIDGE_HOST_SECRET "$MATRIX_BRIDGE_HOST_SECRET"
	else
		env_del "$BOT_ENV" MATRIX_BRIDGE_HOST_SECRET
	fi
	chmod 600 "$BOT_ENV"
	ok "self-host/bot-gateway.env"
fi

# =============================================================================
# discord-bridge.env
# =============================================================================
if $ENABLE_DISCORD_BRIDGE; then
	[[ -f "$BRIDGE_ENV" ]] || { env_touch "$BRIDGE_ENV"; printf '# Written by configure.sh; re-running it keeps existing values.\n' >> "$BRIDGE_ENV"; }
	env_set "$BRIDGE_ENV" BRIDGE_HOST_SECRET "$BRIDGE_HOST_SECRET"
	chmod 600 "$BRIDGE_ENV"
	ok "self-host/discord-bridge.env"
fi

# =============================================================================
# matrix-bridge.env
# =============================================================================
if $ENABLE_MATRIX_BRIDGE; then
	[[ -f "$MATRIX_ENV" ]] || { env_touch "$MATRIX_ENV"; printf '# Written by configure.sh; re-running it keeps existing values.\n' >> "$MATRIX_ENV"; }
	env_set "$MATRIX_ENV" BRIDGE_HOST_SECRET "$MATRIX_BRIDGE_HOST_SECRET"
	chmod 600 "$MATRIX_ENV"
	ok "self-host/matrix-bridge.env"
fi

# =============================================================================
# livekit.yaml
# =============================================================================
if $ENABLE_VOICE; then
	lk_key="$(env_get "$FED_ENV" LIVEKIT_API_KEY)"
	lk_secret="$(env_get "$FED_ENV" LIVEKIT_API_SECRET)"
	redis_pw="$(env_get "$ENV_FILE" REDIS_PASSWORD)"
	if [[ -f "$LIVEKIT_YAML" ]]; then
		if $LIVEKIT_CHANGED; then
			tmp="$(mktemp "$LIVEKIT_YAML.XXXXXX")"
			O="  domain: $OLD_LIVEKIT_DOMAIN" N="  domain: $LIVEKIT_DOMAIN" awk '
				$0 == ENVIRON["O"] { print ENVIRON["N"]; next } { print }' "$LIVEKIT_YAML" > "$tmp"
			mv "$tmp" "$LIVEKIT_YAML"
		fi
		grep -q "^  $lk_key: $lk_secret\$" "$LIVEKIT_YAML" ||
			warn "self-host/livekit.yaml exists and lacks LIVEKIT_API_KEY/SECRET from federation.env; delete it to regenerate"
		ok "self-host/livekit.yaml kept"
	else
		[[ -f "$LIVEKIT_EXAMPLE" ]] || die "missing $LIVEKIT_EXAMPLE"
		tmp="$(mktemp "$LIVEKIT_YAML.XXXXXX")"
		{
			printf '# Written by self-host/configure.sh from webrtc/livekit.yaml.example; kept on re-run.\n'
			printf '# Keys, Redis password and webhook match federation.env and .env.\n'
			printf '# TURN is off: it relays through UDP 30000-40000 (turn.relay_range_*), which\n'
			printf '# docker-compose.yml does not publish. Clients without UDP use ICE/TCP on 7881.\n\n'
			K="$lk_key" S="$lk_secret" R="$redis_pw" D="$LIVEKIT_DOMAIN" awk '
				BEGIN { k = ENVIRON["K"]; s = ENVIRON["S"]; r = ENVIRON["R"]; d = ENVIRON["D"] }
				/^[^ #]/                                   { section = $0 }
				section == "turn:" && $0 == "  enabled: true" { print "  enabled: false"; next }
				$0 == "  YOUR_API_KEY: YOUR_API_SECRET"    { print "  " k ": " s; next }
				$0 == "  domain: live.yourdomain.com"      { print "  domain: " d; next }
				$0 == "  address: harmony-redis:6379"     { print "  address: redis:6379"; next }
				$0 == "  password: YOUR_REDIS_PASSWORD_HERE" { print "  password: " r; next }
				$0 == "# webhook:"                         { print "webhook:"; next }
				$0 == "#   api_key: YOUR_API_KEY"          { print "  api_key: " k; next }
				$0 == "#   urls:"                          { print "  urls:"; next }
				$0 == "#     - https://yourdomain.com/api/livekit/webhook" { print "    - http://federation-server:3001/api/livekit/webhook"; next }
				{ print }' "$LIVEKIT_EXAMPLE"
		} > "$tmp"
		if grep -vE '^[[:space:]]*#' "$tmp" | grep -qE 'YOUR_|yourdomain|enabled: true' ||
			! grep -q '^webhook:' "$tmp" || ! grep -q '^  address: redis:6379$' "$tmp" ||
			! grep -q "^  $lk_key: $lk_secret\$" "$tmp"; then
			rm -f "$tmp"
			die "webrtc/livekit.yaml.example no longer has the lines configure.sh fills in; update configure.sh"
		fi
		mv "$tmp" "$LIVEKIT_YAML"
		ok "self-host/livekit.yaml"
	fi
	chmod 600 "$LIVEKIT_YAML"
fi

# =============================================================================
# Validate
# =============================================================================
( cd "$SCRIPT_DIR" && docker compose config -q ) ||
	die "docker compose rejects the configuration above (Compose $compose_version)"

echo
ok "Configuration complete."
echo
if [[ -d "$DB_DATA_DIR" ]]; then
	info "Existing install: 'docker compose up -d' applies configuration changes; 'harmony update' also updates the code."
	$LISTENER_NEW && warn "a new harmony_listener password was generated; run 'bash bootstrap.sh' once to set it"
	[[ -n "$OLD_DB_DOMAIN" && "$OLD_DB_DOMAIN" != "$DB_DOMAIN" ]] && warn "files are now served from https://$DB_DOMAIN; once the stack is up, 'bash bootstrap.sh --migrations-only' moves instance_config.storage_origin there, and sticker and emoji uploads are refused until it does"
	$VAPID_NEW && info "Push notifications use a new VAPID key; restart the federation services (update.sh does)."
else
	info "Next steps (in self-host/):"
	echo "  1) docker compose pull && docker compose up -d${PROFILES:+   # profiles: $PROFILES}"
	echo "  2) bash bootstrap.sh          # load the database schema"
	echo "  3) harmony admin create     # the admin account; sign-up stays closed until then"
	echo "  4) harmony registration     # apply REGISTRATION=$REGISTRATION"
	echo "  (harmony install does all of this.)"
	echo
	if $ENABLE_VOICE; then
		info "DNS: $DOMAIN, $DB_DOMAIN and $LIVEKIT_DOMAIN must point at this host."
	else
		info "DNS: $DOMAIN and $DB_DOMAIN must point at this host."
	fi
fi
if $ENABLE_STUDIO; then
	info "Supabase Studio: https://$DB_DOMAIN (user supabase, DASHBOARD_PASSWORD in supabase/.env)"
else
	info "Supabase Studio: off. 'harmony studio on' starts it."
fi
info "Back up self-host/*.env, livekit.yaml and supabase/.env (harmony backup does): they hold the only copy of the secrets."

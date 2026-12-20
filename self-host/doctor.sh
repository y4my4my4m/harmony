#!/usr/bin/env bash
# =============================================================================
# Harmony doctor: checks an installed instance, each check OK, WARN or FAIL
# with a one-line fix. Exit status 1 when any check FAILs.
#
#   bash doctor.sh [--offline]
#
# --offline skips the checks that need the internet: this host's public
# address (DNS and reachability compare against it) and the latest release.
#
# "From outside" checks request the public URL from this host, through DNS:
# they cover DNS, TLS and the proxy, but a firewall that only filters other
# networks passes them. Behind NAT without hairpinning they fail even when
# the instance is reachable; the local fallback then names that case.
# =============================================================================
set -uo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

OFFLINE=false
for arg in "$@"; do
	case "$arg" in
		--offline) OFFLINE=true ;;
		-h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}"; exit 0 ;;
		*) die "unknown argument: $arg (see --help)" ;;
	esac
done

N_OK=0; N_WARN=0; N_FAIL=0
report() { # LEVEL "check" "detail" ["fix"]
	local level="$1" check="$2" detail="$3" fix="${4:-}" tag
	case "$level" in
		OK)   tag="${c_green}[ OK ]${c_reset}"; N_OK=$((N_OK + 1)) ;;
		WARN) tag="${c_yellow}[WARN]${c_reset}"; N_WARN=$((N_WARN + 1)) ;;
		FAIL) tag="${c_red}[FAIL]${c_reset}"; N_FAIL=$((N_FAIL + 1)) ;;
	esac
	printf '%s %-14s %s\n' "$tag" "$check" "$detail"
	[[ -z "$fix" || "$level" == OK ]] || printf '       %-14s fix: %s\n' "" "$fix"
}
section() { printf '\n%s%s%s\n' "$c_bold" "$1" "$c_reset"; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# --- context -------------------------------------------------------------------
if [[ ! -f "$ENV_FILE" || ! -f "$FED_ENV" || ! -f "$SB_ENV" ]]; then
	report FAIL config "self-host/.env, federation.env or supabase/.env is missing" "harmony install"
	exit 1
fi
DOMAIN="$(env_get "$ENV_FILE" DOMAIN)"
DB_DOMAIN="$(env_get "$ENV_FILE" DB_DOMAIN)"; DB_DOMAIN="${DB_DOMAIN:-db.$DOMAIN}"
LIVEKIT_DOMAIN="$(env_get "$ENV_FILE" LIVEKIT_DOMAIN)"; LIVEKIT_DOMAIN="${LIVEKIT_DOMAIN:-live.$DOMAIN}"
TLS="$(env_get "$ENV_FILE" CADDY_TLS)"
# docker-compose.yml passes internal for an empty or absent CADDY_TLS. Two words are a certificate
# and key file pair (Caddyfile tls CERT KEY): the admin's own certificate, which Caddy neither
# obtains nor renews.
INTERNAL_TLS=false; OWN_TLS=false
case "${TLS:-internal}" in
	internal) INTERNAL_TLS=true ;;
	*[[:space:]]*) OWN_TLS=true ;;
esac
VOICE=false; truthy "$(env_get "$ENV_FILE" ENABLE_VOICE)" && VOICE=true
BOTS=false; truthy "$(env_get "$ENV_FILE" ENABLE_BOTS)" && BOTS=true
DISCORD=false; truthy "$(env_get "$ENV_FILE" ENABLE_DISCORD_BRIDGE)" && DISCORD=true
MATRIX=false; truthy "$(env_get "$ENV_FILE" ENABLE_MATRIX_BRIDGE)" && MATRIX=true
VERSION="$(env_get "$ENV_FILE" HARMONY_VERSION)"

# Local entry point: HARMONY_HTTPS_PORT is [address:]port.
https_pub="$(env_get "$ENV_FILE" HARMONY_HTTPS_PORT)"; https_pub="${https_pub:-443}"
LOCAL_PORT="${https_pub##*:}"
LOCAL_ADDR=127.0.0.1
if [[ "$https_pub" == *:* ]]; then
	LOCAL_ADDR="${https_pub%:*}"
	case "$LOCAL_ADDR" in 0.0.0.0|"") LOCAL_ADDR=127.0.0.1 ;; "[::]") LOCAL_ADDR="[::1]" ;; esac
fi

# How people reach the server: public, tunnel or lan (lib.sh setup_installed).
SETUP="$(setup_installed "$DOMAIN" "$($OFFLINE || echo doh)")"
# SETUP=lan in .env: only devices that trust Caddy's CA connect. setup_installed also reads lan from
# an internal CA without that answer.
LAN_ANSWER=false; [[ "$(setup_kind "$(env_get "$ENV_FILE" SETUP)")" == lan ]] && LAN_ANSWER=true
reached="$(case "$SETUP" in public) echo "public IP, " ;; tunnel) echo "Cloudflare Tunnel, " ;; lan) echo "LAN, " ;; esac)"

printf '%sHarmony doctor%s  %s  (images %s, %sTLS %s)\n' "$c_bold" "$c_reset" "https://$DOMAIN" "${VERSION:-?}" "$reached" "$(if $INTERNAL_TLS; then echo "internal CA"; elif $OWN_TLS; then echo "own certificate"; else echo "Let's Encrypt"; fi)"

PUBLIC4=""; PUBLIC6=""
if ! $OFFLINE && command -v curl >/dev/null; then
	PUBLIC4="$(public_ip4)"
	PUBLIC6="$(public_ip6)"
fi

# Caddy's local root, to verify internal certificates. An own certificate may come from a CA this
# host does not trust (a Cloudflare Origin CA, a company's): -k, check_tls judges it.
CA_ARGS=()
$OWN_TLS && CA_ARGS=(-k)
if $INTERNAL_TLS && [[ -n "$(svc_id caddy)" ]]; then
	if docker exec "$(svc_id caddy)" cat /data/caddy/pki/authorities/local/root.crt > "$TMP/root.crt" 2>/dev/null; then
		CA_ARGS=(--cacert "$TMP/root.crt")
	fi
fi

# fetch public|local URL OUTFILE [curl args]: HTTP status on stdout ("000"
# when no answer). A public fetch writes the response headers to OUTFILE.hdr and verifies against
# the system's roots: through a proxy or tunnel the certificate is the proxy's. With internal TLS,
# a public fetch whose certificate fails that check (curl exit 60) is repeated with Caddy's root
# (CA_ARGS): answered then, the request reached this server's own Caddy, and OUTFILE.own holds
# the address curl connected to (%{remote_ip}). With an own certificate (-k) OUTFILE.own names the
# address of whichever server answered.
fetch() {
	local where="$1" url="$2" outfile="$3" host code rc=0 own
	shift 3
	host="${url#https://}"; host="${host%%/*}"
	local -a args=(-sS -o "$outfile" -w '%{http_code}' --max-time 15 -H 'Accept: application/json' "$@")
	if [[ "$where" == local ]]; then
		args+=(--resolve "$host:$LOCAL_PORT:$LOCAL_ADDR" ${CA_ARGS[@]+"${CA_ARGS[@]}"})
		url="https://$host:$LOCAL_PORT${url#https://"$host"}"
	else
		: > "$outfile.hdr"
		rm -f "$outfile.own"
		args+=(-D "$outfile.hdr")
	fi
	code="$(curl "${args[@]}" "$url" 2>"$outfile.err")" || rc=$?
	if [[ "$where" == public && $rc == 60 && ${#CA_ARGS[@]} -gt 0 ]]; then
		# A WebSocket upgrade answers 101 and holds the connection until --max-time: exit 28.
		own="$(curl "${args[@]}" -w '%{http_code} %{remote_ip}' "${CA_ARGS[@]}" "$url" 2>/dev/null)"
		if [[ "${own%% *}" =~ ^[1-5][0-9][0-9]$ ]]; then
			code="${own%% *}"
			printf '%s' "${own#* }" > "$outfile.own"
		fi
	fi
	printf '%s' "$code"
}

# public_records NAME: NAME's A and AAAA records in public DNS (lib.sh doh_records), one per line,
# read once per run; empty without an answer.
public_records() {
	[[ -f "$TMP/dns.$1" ]] || { doh_records "$1" A; doh_records "$1" AAAA; } > "$TMP/dns.$1"
	cat "$TMP/dns.$1"
}

# fail_own_public CHECK URL OUTFILE: FAIL when a public fetch of URL reached this server's own
# Caddy (OUTFILE.own) at an address of the public records: everyone who connects there gets the
# certificate of Caddy's own CA. A loopback or private address, or one only this network's DNS
# gives, is the path of this host and its network only; SETUP=lan serves that network. An own
# certificate that fails verification at a public address is refused there too, with the reason
# curl gives (OUTFILE.err). Status 1 when nothing is reported.
fail_own_public() {
	local addr host="${2#*://}"
	host="${host%%/*}"
	[[ -f "$3.own" ]] && ! $LAN_ANSWER || return 1
	addr="$(cat "$3.own")"
	[[ -n "$addr" ]] && ! is_private_addr "$addr" || return 1
	if $OWN_TLS; then
		report FAIL "$1" "$2 answers at $addr, a public address, with a certificate that visitors and other servers refuse: $(sed -n '1s/^curl: ([0-9]*) //p' "$3.err")" \
			"a certificate from a public CA in CADDY_TLS, or a proxy that accepts this one in front of $host (a Cloudflare Origin CA certificate: a Proxied record)"
		return
	fi
	[[ " $(public_records "$host" | tr '\n' ' ') " == *" $addr "* ]] || return 1
	report FAIL "$1" "$2 answers from this server's own Caddy at $addr, a public address: visitors and other servers that connect there get a certificate from Caddy's own CA and refuse it" \
		"route $host through a proxy or a Cloudflare Tunnel instead of straight to $addr, or use Let's Encrypt (harmony config, answer 1)"
}

# fail_own_record CHECK URL: with internal TLS, fail_own_public for each public record of URL's
# host that is this server's address, requested there once per run. Status 1 when nothing is
# reported: no answer (a router without hairpin NAT) and another certificate (a proxy on that
# address) leave the result to the other requests.
fail_own_record() {
	local addr out host="${2#*://}"
	host="${host%%/*}"
	$INTERNAL_TLS && ! $LAN_ANSWER && [[ "$SETUP" != tunnel && -n "$PUBLIC4$PUBLIC6" ]] || return 1
	for addr in $(public_records "$host"); do
		[[ "$addr" == "$PUBLIC4" || "$addr" == "$PUBLIC6" ]] || continue
		out="$TMP/own.$host.$addr"
		[[ -f "$out.hdr" ]] || fetch public "https://$host/" "$out" --resolve "$host:443:$addr" --connect-timeout 5 >/dev/null
		fail_own_public "$1" "$2" "$out" && return
	done
	return 1
}

# behind_proxy NAME: NAME resolves to public addresses, none of them this server's: a proxy or a
# tunnel answers for it, and a request from here takes the path everyone else's takes. False
# while this server's address is unknown.
behind_proxy() {
	local addr public=false
	[[ -n "$PUBLIC4$PUBLIC6" ]] || return 1
	dns_addrs "$1" "$($OFFLINE || echo doh)"
	for addr in $DNS4 $DNS6; do
		is_private_addr "$addr" && continue
		[[ "$addr" == "$PUBLIC4" || "$addr" == "$PUBLIC6" ]] && return 1
		public=true
	done
	$public
}

# public_path NAME: whether a check requests NAME through DNS. With internal TLS only a name
# behind a proxy or tunnel: a LAN name is checked through this server's own port.
public_path() {
	if $INTERNAL_TLS; then
		behind_proxy "$1"
	else
		[[ -n "$(resolve4 "$1")$(resolve6 "$1")" ]]
	fi
}

# explain_public CODE OUTFILE URL: the cause of a failed public request that got an HTTP answer,
# in PUBLIC_WHY and PUBLIC_FIX; both empty for no answer (000). cf-ray in OUTFILE.hdr marks
# Cloudflare, which answers 502 for a tunnel origin that fails (a cloudflared container that
# cannot resolve host.docker.internal among the causes), 521-523 for an origin it cannot
# connect to, 525/526 for a failed origin handshake or certificate, and 530 for a tunnel without
# a connector. A proxy that connects to Caddy over HTTP receives Caddy's redirect to the same URL
# over HTTPS. Any other answer is the proxy's in front of this server, PUBLIC_WHY carrying its
# code and Server header: 502-504 it has no usable answer from Caddy, 401/403 an access rule
# refuses the request, a redirect elsewhere is a login; PUBLIC_FIX is empty for other codes.
explain_public() {
	local code="$1" out="$2" url="$3" host loc srv cf=false tunnel proxy="the proxy in front of this server" unresolved
	PUBLIC_WHY=""; PUBLIC_FIX=""
	[[ "$code" =~ ^[1-5][0-9][0-9]$ ]] || return 0
	host="${url#https://}"; host="${host%%/*}"
	grep -qi '^cf-ray:' "$out.hdr" 2>/dev/null && cf=true
	loc="$(sed -n 's/^[Ll]ocation: *//p' "$out.hdr" 2>/dev/null | tr -d '\r' | tail -1)"
	srv="$(sed -n 's/^[Ss]erver: *//p' "$out.hdr" 2>/dev/null | tr -d '\r' | tail -1)"
	$cf && tunnel="a Cloudflare Tunnel: public hostname $host to https://$(cloudflared_host):$LOCAL_PORT, Origin Server Name $host, No TLS Verify on"
	case "$code" in
		301|302|307|308)
			if [[ -n "$loc" && "${loc%%\?*}" == "${url%%\?*}" ]]; then
				PUBLIC_WHY="HTTP $code to the same URL, a redirect loop (browsers: too many redirects): the proxy in front connects to Caddy over HTTP, which Caddy redirects to HTTPS"
				if $cf; then
					PUBLIC_FIX="$tunnel; a proxied record: Cloudflare, SSL/TLS, encryption mode $(if $INTERNAL_TLS; then echo "Full"; elif $OWN_TLS; then echo "Full (strict), or Full for a certificate whose CA Cloudflare does not trust"; else echo "Full (strict)"; fi), not Flexible"
				else
					PUBLIC_FIX="the proxy in front must connect to Caddy over HTTPS, port $LOCAL_PORT"
				fi
			fi ;;
		502)
			if $cf; then
				PUBLIC_WHY="Cloudflare has no usable answer from this server (HTTP 502)"
				PUBLIC_FIX="$tunnel"
				if unresolved="$(cloudflared_unresolved)"; then
					PUBLIC_FIX+="; cloudflared's container $unresolved cannot resolve host.docker.internal: $(cloudflared_add_host "$unresolved")"
				fi
			fi ;;
		521|522|523)
			if $cf; then
				PUBLIC_WHY="Cloudflare cannot connect to this server (HTTP $code)"
				PUBLIC_FIX="port 443 open to the internet at the firewall and the router; or $tunnel"
			fi ;;
		525)
			if $cf; then
				PUBLIC_WHY="Cloudflare's TLS handshake with Caddy fails (HTTP 525)"
				PUBLIC_FIX="harmony logs caddy: Caddy holds no certificate for $host"
			fi ;;
		526)
			if $cf; then
				PUBLIC_WHY="Cloudflare refuses the certificate Caddy serves (HTTP 526)"
				if $INTERNAL_TLS; then
					PUBLIC_FIX="Cloudflare, SSL/TLS: encryption mode Full, not Full (strict); Caddy's certificates come from its own CA"
				elif $OWN_TLS; then
					PUBLIC_FIX="the certificate CADDY_TLS names has expired, does not cover $host, or comes from a CA Cloudflare does not trust: replace it (a public CA, or a Cloudflare Origin CA certificate), or Cloudflare, SSL/TLS: encryption mode Full"
				else
					PUBLIC_FIX="harmony logs caddy: the Let's Encrypt certificate is missing or expired"
				fi
			fi ;;
		530)
			if $cf; then
				PUBLIC_WHY="Cloudflare finds no origin for $host (HTTP 530): a tunnel without a running connector, or a hostname the tunnel does not route"
				PUBLIC_FIX="start cloudflared, then check the tunnel's public hostnames in Cloudflare Zero Trust"
			fi ;;
	esac
	[[ -z "$PUBLIC_WHY" ]] || return 0
	$cf && proxy=Cloudflare
	PUBLIC_WHY="HTTP $code${srv:+ (Server: $srv)} from $proxy"
	case "$code" in
		502|503|504)
			PUBLIC_WHY+=", which has no usable answer from Caddy"
			PUBLIC_FIX="the proxy's upstream for $host: https://<this server>:$LOCAL_PORT, TLS server name $host$($INTERNAL_TLS && echo ", certificate check off or Caddy's root trusted")" ;;
		401|403)
			PUBLIC_WHY+=", which refuses the request: an address allowlist or an access rule"
			PUBLIC_FIX="let every address reach $host without a login (an IP allowlist, a WAF rule, Bot Fight Mode, Cloudflare Access): other servers and the apps call it" ;;
		301|302|303|307|308)
			PUBLIC_WHY+=", a redirect${loc:+ to ${loc%%\?*}}: usually a login in front of the instance"
			PUBLIC_FIX="exempt $host from the login (Cloudflare Access, an SSO proxy): other servers and the apps call it without one" ;;
	esac
}

# --- host ----------------------------------------------------------------------
check_host() {
	section "Host"
	local cv mem avail swap kb_free
	cv="$(compose_version)"
	if version_ge "${cv:-0}" "$COMPOSE_MIN"; then
		report OK compose "Docker Compose $cv"
	else
		report FAIL compose "Docker Compose ${cv:-missing}; $COMPOSE_MIN or later is required" "upgrade the docker-compose-plugin package (or rerun https://get.docker.com)"
	fi

	mem="$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null)"
	avail="$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null)"
	swap="$(awk '/^SwapTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null)"
	if [[ -n "$mem" ]]; then
		if (( mem < 1900 )); then
			report WARN memory "${mem} MB RAM, ${swap} MB swap; 2 GB is the minimum" "a larger server, or swap: harmony install offers a swap file"
		elif (( swap == 0 && mem < 3900 )); then
			report WARN memory "${mem} MB RAM, no swap; a memory peak can kill a service" "add a 2 GB swap file (fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile)"
		elif (( avail < 256 )); then
			report WARN memory "${avail} MB of ${mem} MB available" "check 'docker stats' for the service using it"
		else
			report OK memory "${mem} MB RAM (${avail} MB available), ${swap} MB swap"
		fi
	fi

	local dir mount
	for dir in "$SELF_HOST_DIR" "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null)"; do
		[[ -d "$dir" ]] || continue
		mount="$(df -P "$dir" 2>/dev/null | awk 'NR==2 {print $6}')"
		kb_free="$(df -Pk "$dir" 2>/dev/null | awk 'NR==2 {print $4}')"
		local pct; pct="$(df -P "$dir" 2>/dev/null | awk 'NR==2 {gsub("%","",$5); print $5}')"
		[[ -n "$kb_free" ]] || continue
		if (( kb_free < DISK_RESERVE_KB )); then
			report FAIL disk "$((kb_free / 1024)) MB free on $mount ($dir): Postgres cannot start and Redis cannot write on a full disk, and harmony backup refuses to start" "free space: harmony repair (empties container logs over $(human_kb "$LOG_TRIM_KB")), old backups in self-host/backups, 'docker image prune' for unused images"
		elif (( kb_free < 5242880 || pct > 90 )); then
			report WARN disk "$((kb_free / 1048576)) GB free on $mount, ${pct}% used" "free space before uploads and the database fill it"
		else
			report OK disk "$((kb_free / 1048576)) GB free on $mount"
		fi
		[[ "$mount" == "$(df -P "$SELF_HOST_DIR" | awk 'NR==2 {print $6}')" && "$dir" != "$SELF_HOST_DIR" ]] && break
	done

	check_container_logs
	check_files
	check_checkout

	local last age
	last="$(latest_backup)"
	if [[ -z "$last" ]]; then
		report WARN backup "no backup in self-host/backups" "harmony backup, then copy it off this machine"
	else
		age=$(( ( $(date +%s) - $(stat -c %Y "$last/manifest") ) / 86400 ))
		if (( age > 7 )); then
			report WARN backup "last backup $age days old ($(basename "$last"))" "harmony backup (a cron job: 0 4 * * * $SELF_HOST_DIR/harmony backup)"
		else
			report OK backup "last backup $(basename "$last") ($age days old)"
		fi
	fi
}

# Logs of this stack's containers (container_logs, lib.sh). A json-file log without max-size keeps
# every line; containers created from docker-compose.yml's x-logging rotate theirs. Past
# LOG_TRIM_KB: WARN, FAIL from 1 GB in all.
check_container_logs() {
	local svc name max bytes path total=0 n=0 level=WARN
	local -a open=() big=()
	while IFS=$'\t' read -r svc name max bytes path; do
		[[ -n "$name" ]] || continue
		n=$((n + 1))
		[[ "$max" != none ]] || open+=("$svc")
		if [[ "$bytes" =~ ^[0-9]+$ ]] && (( bytes / 1024 > LOG_TRIM_KB )); then
			big+=("$name $(human_kb $((bytes / 1024)))")
			total=$((total + bytes / 1024))
		fi
	done < <(container_logs)
	(( n > 0 )) || return 0
	if [[ ${#big[@]} -gt 0 ]]; then
		(( total < 1048576 )) || level=FAIL
		report "$level" logs "$(human_kb "$total") in container logs over $(human_kb "$LOG_TRIM_KB"): ${big[*]}" "harmony repair (empties them)"
	fi
	if [[ ${#open[@]} -gt 0 ]]; then
		report WARN "log rotation" "${#open[@]} containers keep every log line, created before log rotation: ${open[*]}" \
			"harmony update, or in self-host/: docker compose up -d (recreates them with rotation)"
	elif [[ ${#big[@]} -eq 0 ]]; then
		report OK logs "all $n containers rotate their logs"
	fi
}

# Public files without the modes the containers need (modes.sh): FAIL for supabase/, whose
# supabase-db and kong run as their own users, and for an install that builds its images.
check_files() {
	local p level=WARN
	local -a unread=()
	while IFS= read -r -d '' p; do unread+=("${p#./}"); done < <(public_unreadable)
	if [[ ${#unread[@]} -eq 0 ]]; then
		report OK files "the checkout and supabase/ are readable to the containers"
		return
	fi
	for p in "${unread[@]}"; do [[ "$p" != self-host/supabase* ]] || level=FAIL; done
	[[ "$(env_get "$ENV_FILE" COMPOSE_FILE)" != *docker-compose.build.yml* ]] || level=FAIL
	report "$level" files "${#unread[@]} files or directories the containers read lack o+r (first: ${unread[0]}); a container that runs as another user cannot read them" \
		"bash $SELF_HOST_DIR/configure.sh --non-interactive (keeps every answer; harmony update runs it)"
}

# Edits to tracked files (tracked_edits, lib.sh). harmony update moves an edit of
# supabase-overrides.yml or docker-compose.yml into docker-compose.override.yml when
# local_edit_movable holds, no override exists yet and Compose renders the same configuration
# from it; it carries the rest across a
# release by three-way merge and stops, the checkout as it was, on a conflict. COMPOSE_FILE
# without docker-compose.override.yml leaves the override out.
check_checkout() {
	local f cf
	local -a movable=() stuck=() other=()
	git -C "$REPO_DIR" rev-parse --git-dir >/dev/null 2>&1 || return 0
	while IFS= read -r f; do
		[[ -n "$f" ]] || continue
		if [[ " ${LOCAL_EDIT_COMPOSE[*]} " != *" $f "* ]]; then
			other+=("$f")
		elif [[ ! -e "$LOCAL_OVERRIDE" && -f "$REPO_DIR/$f" ]] && local_edit_movable "$f"; then
			movable+=("$f")
		else
			stuck+=("$f")
		fi
	done < <(tracked_edits)
	if [[ ${#movable[@]} -eq 0 && ${#stuck[@]} -eq 0 && ${#other[@]} -eq 0 ]]; then
		report OK checkout "no edits to tracked files"
	fi
	[[ ${#movable[@]} -eq 0 ]] ||
		report WARN checkout "edited: ${movable[*]}; Compose settings of this instance belong in self-host/docker-compose.override.yml" \
			"harmony update (moves the edit there)"
	[[ ${#stuck[@]} -eq 0 ]] ||
		report WARN checkout "edited: ${stuck[*]}; harmony update cannot move the edit into docker-compose.override.yml, and a release that changes the same lines stops it" \
			"put the change in self-host/docker-compose.override.yml (!reset drops a setting), then git -C $REPO_DIR checkout -- ${stuck[*]}"
	[[ ${#other[@]} -eq 0 ]] ||
		report WARN checkout "edited: ${other[*]}; a release that changes the same lines stops harmony update" \
			"git -C $REPO_DIR diff shows the edit; git -C $REPO_DIR checkout -- FILE returns a file to the release"
	cf="$(env_get "$ENV_FILE" COMPOSE_FILE)"
	if [[ -n "$cf" && -e "$LOCAL_OVERRIDE" && ":$cf:" != *:docker-compose.override.yml:* ]]; then
		report WARN override "COMPOSE_FILE in .env leaves out docker-compose.override.yml, so Compose does not load it" \
			"bash $SELF_HOST_DIR/configure.sh --non-interactive (adds it after the build overlay)"
	fi
}

# --- containers ----------------------------------------------------------------
check_containers() {
	section "Containers"
	local svc state health line bad=0 n=0
	local -A seen=()
	while IFS=$'\t' read -r svc state health; do
		[[ -n "$svc" ]] || continue
		seen[$svc]="$state/$health"
	done < <(compose ps --all --format '{{.Service}}\t{{.State}}\t{{.Health}}' 2>/dev/null)
	while read -r svc; do
		[[ -n "$svc" ]] || continue
		n=$((n + 1))
		line="${seen[$svc]:-}"
		state="${line%%/*}"; health="${line#*/}"
		if [[ -z "$line" ]]; then
			report FAIL "$svc" "not created" "docker compose up -d"
			bad=1
		elif [[ "$state" != running ]]; then
			report FAIL "$svc" "$state" "docker compose up -d; then harmony logs $svc"
			bad=1
		elif [[ "$health" == unhealthy ]]; then
			report FAIL "$svc" "running, unhealthy" "harmony logs $svc"
			bad=1
		elif [[ "$health" == starting ]]; then
			report WARN "$svc" "running, health check starting" "wait a minute and re-run"
			bad=1
		fi
	done < <(compose config --services 2>/dev/null)
	(( bad )) || report OK containers "all $n services running"

	# A Redis down at this point may be one that cannot load its append-only file.
	local aof rc=0
	case "${seen[redis]:-}" in
		restarting/*|exited/*|dead/*|running/unhealthy)
			aof="$(redis_aof_check)" || rc=$?
			if (( rc == 3 )); then
				report FAIL "redis file" "Redis cannot load its append-only file: $aof is damaged, by a write cut short (a full disk, a crash)" \
					"harmony repair (truncates it at the damage and keeps the original beside it)"
			fi
			;;
	esac

	# Containers run the image the configuration names.
	local id want have stale=()
	for svc in web federation-server federation-worker bot-gateway; do
		id="$(svc_id "$svc")"; [[ -n "$id" ]] || continue
		want="$(docker inspect -f '{{.Config.Image}}' "$id" 2>/dev/null)"
		have="$(docker inspect -f '{{.Image}}' "$id" 2>/dev/null)"
		[[ "$(docker image inspect -f '{{.Id}}' "$want" 2>/dev/null)" == "$have" ]] || stale+=("$svc")
	done
	if [[ ${#stale[@]} -gt 0 ]]; then
		report WARN images "${stale[*]} run an older image than ${VERSION:-configured}" "docker compose up -d"
	fi
}

# --- instance limits -----------------------------------------------------------
# Rate limits count rows of an unlogged table; purge-automod trims it.
check_activity_purge() {
	if [[ "$(db_sql -c "SELECT count(*) FROM cron.job WHERE jobname = 'purge-automod'" 2>/dev/null)" == "1" ]]; then
		report OK "activity purge" "purge-automod is scheduled"
	else
		report WARN "activity purge" "purge-automod is not scheduled: automod_recent_activity grows without bound" \
			"SELECT cron.schedule('purge-automod', '*/10 * * * *', 'SELECT public.automod_purge()');"
	fi
}

# pg_cron connects to each job's recorded nodename:nodeport. A restore from an install on another
# port keeps that port and every run fails with "connection failed". Fields: active jobs on this
# server with another port | active jobs | active jobs whose latest run failed, unless it started
# over a day ago, with the start of its message.
#
# The latest run is the highest runid: a run that failed to connect can carry NULL start_time and
# end_time (pg_cron.c, CRON_TASK_ERROR). A job scheduled without a name has a NULL jobname.
check_scheduled_jobs() {
	local row wrong active failing
	row="$(db_sql <<'SQL' 2>/dev/null
SELECT count(*) FILTER (WHERE j.nodeport <> current_setting('port')::integer
                          AND (j.nodename IN (coalesce(nullif(current_setting('cron.host', true), ''), 'localhost'),
                                              'localhost', '127.0.0.1', '::1', '')
                               OR j.nodename LIKE '/%')),
       count(*),
       coalesce(string_agg(coalesce(j.jobname, 'job ' || j.jobid) || ' (' || last.msg || ')', ', '
                           ORDER BY j.jobname, j.jobid)
                  FILTER (WHERE last.status = 'failed'
                            AND (last.start_time IS NULL OR last.start_time > now() - interval '1 day')), '')
  FROM cron.job j
  LEFT JOIN LATERAL (
        SELECT d.status, d.start_time,
               left(regexp_replace(coalesce(d.return_message, ''), '[|\s]+', ' ', 'g'), 40) AS msg
          FROM cron.job_run_details d
         WHERE d.jobid = j.jobid
         ORDER BY d.runid DESC LIMIT 1) last ON true
 WHERE j.active;
SQL
)" || { report WARN "scheduled jobs" "could not read cron.job: is pg_cron installed?" "harmony logs db"; return; }
	IFS='|' read -r wrong active failing <<<"$row"
	if [[ "${wrong:-0}" != 0 ]]; then
		report FAIL "scheduled jobs" "$wrong of $active connect to another port than this database's ($(db_sql -c 'SHOW port' 2>/dev/null)): every run fails, and presence never times out, voice rosters keep people who left, purges stop" "harmony repair"
	elif [[ -n "$failing" ]]; then
		report WARN "scheduled jobs" "latest run failed: $failing" "harmony logs db"
	else
		report OK "scheduled jobs" "$active active, none failing in the last day"
	fi
}

# --- database ------------------------------------------------------------------
# supabase/volumes/db/roles.sql sets authenticator's password when Postgres creates the database;
# the image skips its init scripts on every later start.
check_db_init() {
	if [[ "$(db_sql -c "SELECT rolpassword IS NULL FROM pg_authid WHERE rolname = 'authenticator'" 2>/dev/null)" == t ]]; then
		report FAIL "db init" "authenticator has no password: Supabase's init scripts (supabase/volumes/db/*.sql) did not run when the database was created, and auth, rest, realtime and storage cannot sign in" \
			"an install with no data yet, in self-host/: docker compose down; mv supabase/volumes/db/data supabase/volumes/db/data.failed; bash install.sh (https://docs.mony.lol/self-host/troubleshooting#umask)"
	else
		report OK "db init" "Supabase's init scripts ran (authenticator has a password)"
	fi
}

check_database() {
	section "Database"
	if ! db_ready; then
		report FAIL database "Postgres does not answer" "harmony logs db"
		return
	fi
	check_db_init

	local applied files missing=() extra=0 v f
	applied="$(db_sql -c 'SELECT version FROM supabase_migrations.schema_migrations' 2>/dev/null)"
	for f in "$REPO_DIR"/db_schema/migrations/*.sql; do
		v="$(basename "$f")"; v="${v:0:14}"
		grep -qxF "$v" <<<"$applied" || missing+=("$v")
	done
	files="$(ls "$REPO_DIR"/db_schema/migrations/*.sql 2>/dev/null | wc -l | tr -d ' ')"
	while read -r v; do
		[[ -n "$v" && ! -e "$(ls "$REPO_DIR/db_schema/migrations/${v}"_*.sql 2>/dev/null | head -1)" ]] && extra=$((extra + 1))
	done <<<"$applied"
	if [[ ${#missing[@]} -gt 0 ]]; then
		report FAIL migrations "${#missing[@]} of $files migrations not applied (first: ${missing[0]})" "bash bootstrap.sh --migrations-only (harmony update does it)"
	elif (( extra > 0 )); then
		report WARN migrations "the database has $extra migration(s) this checkout lacks: the code is older than the database" "harmony update"
	else
		report OK migrations "$files applied, at the checkout's head"
	fi

	# Policy blocks guarded on realtime.messages skip when the chain runs before Realtime
	# creates it, and the migration is still recorded. RLS with no SELECT policy refuses every
	# private channel: presence, calls, user events.
	# 20261025100001 creates only absent policies and is safe to run again; harmony update skips
	# it once the ledger records it.
	local rt_policies p absent_rt=() rt_fix rt_mig=""
	rt_policies="$(db_sql -c "SELECT string_agg(polname, ',') FROM pg_policy WHERE polrelid = to_regclass('realtime.messages')" 2>/dev/null)"
	for p in authenticated_users_can_receive authenticated_users_can_send realtime_messages_session_aal; do
		[[ ",$rt_policies," == *",$p,"* ]] || absent_rt+=("$p")
	done
	for p in "$REPO_DIR"/db_schema/migrations/20261025100001_*.sql; do [[ -f "$p" ]] && rt_mig="$p"; done
	if [[ -n "$rt_mig" ]]; then
		rt_fix="in self-host/: docker compose exec -T db psql -U supabase_admin -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 < ../db_schema/migrations/$(basename "$rt_mig")"
	else
		rt_fix="harmony update (migration 20261025100001 installs them)"
	fi
	if [[ "$(db_sql -c "SELECT to_regclass('realtime.messages') IS NULL" 2>/dev/null)" == t ]]; then
		report FAIL realtime-policies "realtime.messages does not exist: Realtime never created its schema, and private channels (presence, calls, user events) fail" "harmony logs realtime; once it is healthy, $rt_fix"
	elif [[ ${#absent_rt[@]} -gt 0 ]]; then
		report FAIL realtime-policies "realtime.messages lacks ${absent_rt[*]}: private channels (presence, calls, user events) are refused" "$rt_fix"
	else
		report OK realtime-policies "receive, send and session AAL policies on realtime.messages"
	fi

	# The security-notice triggers on GoTrue's tables skip the same way when the chain runs before
	# the auth service migrates: no notice of a new sign-in or a changed second factor.
	# 20261025100003 creates only absent triggers and is safe to run again.
	local auth_triggers t absent_auth=() auth_fix="harmony update (migration 20261025100003 installs them)" auth_mig=""
	auth_triggers="$(db_sql -c "SELECT string_agg(tgname, ',') FROM pg_trigger WHERE tgrelid IN (to_regclass('auth.sessions'), to_regclass('auth.mfa_factors'))" 2>/dev/null)"
	for t in harmony_session_created harmony_session_deleted harmony_mfa_factor_verified harmony_mfa_factor_deleted; do
		[[ ",$auth_triggers," == *",$t,"* ]] || absent_auth+=("$t")
	done
	for p in "$REPO_DIR"/db_schema/migrations/20261025100003_*.sql; do [[ -f "$p" ]] && auth_mig="$p"; done
	[[ -n "$auth_mig" ]] &&
		auth_fix="in self-host/: docker compose exec -T db psql -U supabase_admin -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 < ../db_schema/migrations/$(basename "$auth_mig")"
	if [[ ${#absent_auth[@]} -gt 0 ]]; then
		report FAIL security-notices "auth tables lack ${absent_auth[*]}: no notice of a new sign-in or a changed second factor" "$auth_fix"
	else
		report OK security-notices "sign-in and second-factor triggers on auth.sessions and auth.mfa_factors"
	fi

	# Storage blocks guarded on storage.objects or storage.buckets skip on a database without
	# those tables, the session AAL block also where the applying role may not create policies on
	# storage.objects, and the migration is still recorded. 20261025100004 creates only absent
	# objects, replaces superseded policy definitions, and is safe to run again.
	local st_have st_name absent_st=() st_list st_detail st_fix st_mig=""
	st_fix="harmony update (migration 20261025100004 installs them)"
	for p in "$REPO_DIR"/db_schema/migrations/20261025100004_*.sql; do [[ -f "$p" ]] && st_mig="$p"; done
	[[ -n "$st_mig" ]] &&
		st_fix="in self-host/: docker compose exec -T db psql -U supabase_admin -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 < ../db_schema/migrations/$(basename "$st_mig")"
	if [[ "$(db_sql -c "SELECT to_regclass('storage.objects') IS NULL OR to_regclass('storage.buckets') IS NULL" 2>/dev/null)" == t ]]; then
		report FAIL storage-policies "storage.objects or storage.buckets does not exist: uploads fail" "harmony logs storage; once it is healthy, $st_fix"
	else
		st_have="$(db_sql -c "SELECT string_agg(name, '|') FROM (
			SELECT polname AS name FROM pg_policy WHERE polrelid IN ('storage.objects'::regclass, 'storage.buckets'::regclass)
			UNION ALL SELECT 'bucket ' || id FROM storage.buckets
			UNION ALL SELECT 'trigger ' || tgname FROM pg_trigger WHERE tgrelid = 'storage.objects'::regclass) s" 2>/dev/null)"
		for st_name in storage_objects_session_aal \
			"Server owners can delete server banners" "Bot owners can upload bot avatars" \
			"Soundboard managers can upload sounds" "Soundboard managers can delete sounds" \
			"Room members can read message media" "Room members can upload message media" \
			"Uploaders and admins can delete message media" "Authenticated users can upload user_media" \
			"Users can upload personal emojis" "Users can delete personal emojis" \
			"Authenticated users read the message_media bucket" \
			"bucket message_media" "bucket soundboard" "trigger drive_track_object" "trigger drive_forget_object"; do
			[[ "|$st_have|" == *"|$st_name|"* ]] || absent_st+=("$st_name")
		done
		if [[ ${#absent_st[@]} -gt 0 ]]; then
			st_list="$(printf '"%s", ' "${absent_st[@]}")"
			st_detail="storage lacks ${st_list%, }: uploads and reads that depend on them fail"
			[[ " ${absent_st[*]} " == *" storage_objects_session_aal "* ]] &&
				st_detail+="; without storage_objects_session_aal a session short of its second factor reaches storage"
			report FAIL storage-policies "$st_detail" "$st_fix"
		else
			report OK storage-policies "message media, soundboard, personal emoji and Drive policies, buckets and triggers on storage"
		fi
	fi

	# Upload limits: storage's FILE_SIZE_LIMIT (the ceiling) and instance_config.upload_ceiling_bytes
	# are one number; storage_upload_limit enforces each account's limit under it.
	local ul_env ul_run ul_db ul_trig ul_sid ul_mig="" ul_fix
	ul_env="$(upload_ceiling)"
	ul_sid="$(svc_id storage)"
	ul_run=""
	[[ -z "$ul_sid" ]] || ul_run="$(docker exec "$ul_sid" printenv FILE_SIZE_LIMIT 2>/dev/null || true)"
	ul_db="$(db_sql -c "SELECT config_value #>> '{}' FROM public.instance_config WHERE config_key = 'upload_ceiling_bytes'" 2>/dev/null || true)"
	ul_trig="$(db_sql -c "SELECT count(*) FROM pg_trigger WHERE tgrelid = to_regclass('storage.objects') AND tgname = 'storage_upload_limit'" 2>/dev/null || true)"
	for p in "$REPO_DIR"/db_schema/migrations/20261031100001_*.sql; do [[ -f "$p" ]] && ul_mig="$p"; done
	ul_fix="harmony update"
	[[ -n "$ul_mig" ]] &&
		ul_fix="in self-host/: docker compose exec -T db psql -U supabase_admin -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 < ../db_schema/migrations/$(basename "$ul_mig")"
	if [[ -z "$ul_db" || "$ul_trig" != 1 ]]; then
		report FAIL upload-limits "storage.objects lacks the storage_upload_limit trigger or its settings: per-account upload limits are not enforced" "$ul_fix"
	elif [[ -n "$ul_run" && "$ul_run" != "$ul_env" ]]; then
		report WARN upload-limits "storage runs with FILE_SIZE_LIMIT=$ul_run, supabase/.env has $ul_env" "harmony config --upload-ceiling $ul_env"
	elif [[ "$ul_db" != "$ul_env" ]]; then
		report WARN upload-limits "the admin panel's ceiling is $ul_db bytes, storage's FILE_SIZE_LIMIT $ul_env: uploads between the two fail at storage, or limits stop short of it" "harmony config --upload-ceiling $ul_env"
	else
		report OK upload-limits "ceiling $(human_size "$ul_env") in storage and the admin panel; per-account limits enforced"
	fi

	check_storage_origin
	check_activity_purge
	check_scheduled_jobs

	local cfg_domain
	cfg_domain="$(db_sql -c "SELECT config_value #>> '{}' FROM public.instance_config WHERE config_key = 'domain'" 2>/dev/null)"
	if [[ "$cfg_domain" == "$DOMAIN" ]]; then
		report OK domain "instance_config.domain = $DOMAIN"
	elif [[ -z "$cfg_domain" || "$cfg_domain" == localhost ]]; then
		report FAIL domain "instance_config.domain is '${cfg_domain:-unset}'" "bash bootstrap.sh"
	else
		report FAIL domain "instance_config.domain is $cfg_domain, .env has $DOMAIN: handles and ActivityPub ids disagree" "set one of them to the other (Admin, Instance; or HARMONY_DOMAIN=$cfg_domain harmony config)"
	fi

	local admins
	admins="$(db_sql -c 'SELECT count(*) FROM public.profiles WHERE is_local AND is_admin' 2>/dev/null)"
	if [[ "$admins" =~ ^[1-9] ]]; then
		ADMIN_USER="$(db_sql -c 'SELECT username FROM public.profiles WHERE is_local AND is_admin ORDER BY created_at LIMIT 1' 2>/dev/null)"
		report OK admin "$admins admin(s), first: @$ADMIN_USER"
	else
		report WARN admin "no admin account" "harmony admin create"
	fi

	check_registration

	if db_sql -c "SELECT 1 FROM pg_roles WHERE rolname = 'harmony_listener'" 2>/dev/null | grep -q 1; then
		report OK listener "harmony_listener role exists"
	else
		report WARN listener "no harmony_listener role: queued jobs wait for the periodic sweep" "bash bootstrap.sh && docker compose restart federation-worker"
	fi

	# Supabase log collection. Logflare's Postgres backend deletes no log line (its retention
	# applies to BigQuery only), and its replication slot never confirms: Postgres keeps the
	# write-ahead log behind it up to max_slot_wal_keep_size (4 GB).
	local gb=1073741824 bytes size slot fix
	fix="harmony analytics off --delete-logs (harmony analytics on afterwards collects again, from empty)"
	read -r bytes size <<<"$(db_sql -d _supabase -c "SELECT s, pg_size_pretty(s) FROM (SELECT coalesce(sum(pg_total_relation_size(c.oid)), 0) AS s
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '_analytics' AND c.relkind = 'r') t" 2>/dev/null | tr '|' ' ')"
	if [[ "$bytes" =~ ^[0-9]+$ ]]; then
		if (( bytes > gb )); then
			report WARN "stored logs" "_supabase._analytics holds $size of collected logs" "$fix"
		else
			report OK "stored logs" "$size in _supabase._analytics"
		fi
	fi
	read -r slot bytes size <<<"$(db_sql -c "SELECT slot_name, d, pg_size_pretty(d) FROM (SELECT slot_name, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint AS d
		FROM pg_replication_slots WHERE slot_name LIKE 'cainophile\_%' AND restart_lsn IS NOT NULL) t ORDER BY d DESC LIMIT 1" 2>/dev/null | tr '|' ' ')"
	if [[ -n "$slot" && "$bytes" =~ ^[0-9]+$ ]] && (( bytes > gb )); then
		report WARN "logflare slot" "replication slot $slot holds $size of write-ahead log" "$fix"
	fi
	if [[ ",$(env_get "$ENV_FILE" COMPOSE_PROFILES)," != *",logs,"* && -n "$(compose --profile logs ps -q analytics vector 2>/dev/null)" ]]; then
		report WARN "log collection" "analytics or vector runs though log collection is off in .env; it keeps filling the database" "harmony analytics off --delete-logs"
	fi

	# Supabase Studio: one shared password, no limit on guesses, the whole database behind it.
	if [[ ",$(env_get "$ENV_FILE" COMPOSE_PROFILES)," == *",studio,"* ]]; then
		report WARN studio "Supabase Studio is public at https://$(env_get "$ENV_FILE" DB_DOMAIN), behind one password that reaches the whole database" "harmony studio off when you are done with it"
	elif [[ -n "$(compose --profile studio ps -q studio meta 2>/dev/null)" ]]; then
		report WARN studio "studio or meta runs though Studio is off in .env" "harmony studio off"
	fi
}

# --- DNS and TLS ---------------------------------------------------------------
check_dns() {
	section "DNS"
	local name a4 a6 level
	$INTERNAL_TLS && level=WARN || level=FAIL
	$OWN_TLS && [[ "$SETUP" == lan ]] && level=WARN
	if [[ -z "$PUBLIC4" ]]; then
		$OFFLINE || report WARN "public IP" "could not determine this server's public address" "HARMONY_PUBLIC_IP=x.x.x.x harmony doctor"
	fi
	local doh=doh create route
	$OFFLINE && doh=""
	create="create: A NAME -> ${PUBLIC4:-<this server address>}"
	$INTERNAL_TLS && create="create: A NAME -> this server's address, or behind a Cloudflare Tunnel a Proxied CNAME to <tunnel id>.cfargotunnel.com"
	# A tunnel install is public: its names fail like Let's Encrypt ones.
	case "$SETUP" in
		tunnel)
			level=FAIL
			route="add NAME to the Cloudflare Tunnel as a public hostname (https://$(cloudflared_host):$LOCAL_PORT, Origin Server Name NAME, No TLS Verify on), which creates its Proxied record"
			create="$route" ;;
		lan) create="resolve NAME to this server on the network: a local DNS server, the router's DNS, or /etc/hosts on each device" ;;
	esac
	# With the app public, a missing API or voice name fails whatever the TLS mode: browsers
	# everywhere call it. A tunnel name set to DNS only is meant to be public.
	local addr app_public=false app_proxied=false
	dns_addrs "$DOMAIN" "$doh"
	for addr in $DNS4 $DNS6; do is_private_addr "$addr" || app_public=true; done
	if tunnel_dns_only "$DOMAIN" "$doh"; then
		app_public=true; app_proxied=true
	elif $app_public && behind_proxy "$DOMAIN"; then
		app_proxied=true
	fi
	while read -r name; do
		[[ -n "$name" ]] || continue
		dns_addrs "$name" "$doh"
		a4="$DNS4"; a6="$DNS6"
		local public=false hosts="" cfonly=true
		for addr in $a4 $a6; do
			is_private_addr "$addr" || public=true
			is_cloudflare_addr "$addr" || cfonly=false
		done
		[[ -n "$DNS_LOCAL" ]] && hosts=" (public DNS; /etc/hosts here: $DNS_LOCAL)"
		if tunnel_dns_only "$name" "$doh"; then
			# The tunnel serves only proxied names.
			report FAIL "$name" "a Cloudflare Tunnel name set to DNS only: it resolves to fd10:aec2:5dae::, which nothing can reach" "Cloudflare, DNS: set the $name record to Proxied (orange cloud)"
		elif [[ -n "$doh" && -n "$a4$a6" ]] && edge_cert_missing "$name"; then
			local rename="an Advanced certificate for $name (Cloudflare, SSL/TLS, Edge Certificates)"
			[[ "$name" == "$DB_DOMAIN" ]] && rename="HARMONY_DB_DOMAIN=$EDGE_FLAT harmony install, with $EDGE_FLAT routed like $name; or $rename"
			[[ "$name" == "$LIVEKIT_DOMAIN" ]] && rename="HARMONY_LIVEKIT_DOMAIN=$EDGE_FLAT harmony install, with $EDGE_FLAT routed like $name; or $rename"
			report FAIL "$name" "Cloudflare proxies it but has no certificate for it: Universal SSL covers $EDGE_ZONE and *.$EDGE_ZONE, one level deep" "$rename"
		elif [[ -z "$a4$a6" && -n "$DNS_LOCAL" ]]; then
			report WARN "$name" "this server's /etc/hosts maps it to $DNS_LOCAL, which hides its public records" "run doctor without --offline, or from another machine: dig +short $name"
		elif [[ -z "$a4$a6" && "$name" != "$DOMAIN" ]] && $app_public; then
			local use="sign-in, data, uploads and live updates" fix="${create//NAME/$name}" var=HARMONY_DB_DOMAIN
			[[ "$name" == "$LIVEKIT_DOMAIN" ]] && use="voice and video" && var=HARMONY_LIVEKIT_DOMAIN
			if $app_proxied && [[ -n "$doh" ]] && edge_flat "$name"; then
				fix="$var=$EDGE_FLAT harmony install, with $EDGE_FLAT routed like $DOMAIN: Cloudflare's free certificate covers $EDGE_ZONE and *.$EDGE_ZONE only; or $name routed like $DOMAIN with an Advanced certificate"
			elif [[ "$SETUP" == tunnel ]]; then
				fix="${route//NAME/$name}"
			elif $app_proxied; then
				fix="create $name, routed like $DOMAIN (the same tunnel, or a proxied record)"
			fi
			report FAIL "$name" "no DNS record; the app at https://$DOMAIN calls it for $use" "$fix"
		elif [[ -z "$a4$a6" ]]; then
			report "$level" "$name" "no DNS record" "${create//NAME/$name}"
		elif [[ "$SETUP" == tunnel ]] && ! $cfonly; then
			local mine=""
			for addr in $a4 $a6; do [[ "$addr" == "$PUBLIC4" || "$addr" == "$PUBLIC6" ]] && mine="$addr"; done
			if [[ -n "$mine" ]]; then
				report WARN "$name" "points at this server ($mine), not at the Cloudflare Tunnel this instance is set up for$hosts" "delete the A and AAAA records of $name, then ${route//NAME/$name}"
			else
				report WARN "$name" "points to ${a4:-$a6}, not Cloudflare: not through the Cloudflare Tunnel this instance is set up for$hosts" "delete the A and AAAA records of $name, then ${route//NAME/$name}"
			fi
		elif [[ "$SETUP" == tunnel ]]; then
			report OK "$name" "${a4:-$a6}: Cloudflare, Proxied$hosts"
		elif ! $public; then
			report WARN "$name" "resolves only to private addresses (${a4:-$a6}): reachable on this network only, not by other instances or from outside" "point $name at a public address, or proxy it"
		elif [[ -n "$PUBLIC4" && " $a4 " != *" $PUBLIC4 "* ]] && $INTERNAL_TLS; then
			report OK "$name" "${a4:-$a6}, not this server ($PUBLIC4): served through a proxy or tunnel, which internal TLS allows$hosts"
		elif [[ -n "$PUBLIC4" && " $a4 " != *" $PUBLIC4 "* ]] && $OWN_TLS; then
			report OK "$name" "${a4:-$a6}, not this server ($PUBLIC4): served through a proxy, which a certificate of your own allows$hosts"
		elif [[ -n "$PUBLIC4" && " $a4 " != *" $PUBLIC4 "* ]]; then
			report "$level" "$name" "points to ${a4:-$a6}, this server is $PUBLIC4$hosts" "set: A $name -> $PUBLIC4 (DNS only, not proxied, while certificates are issued)"
		elif [[ -n "$a6" && -n "$PUBLIC6" && " $a6 " != *" $PUBLIC6 "* ]]; then
			report WARN "$name" "AAAA $a6, this server's IPv6 is $PUBLIC6" "set: AAAA $name -> $PUBLIC6, or remove the AAAA record"
		elif [[ -n "$a6" && -z "$PUBLIC6" && -n "$PUBLIC4" ]] && $OWN_TLS; then
			report WARN "$name" "has AAAA $a6 but this server has no public IPv6: clients that try IPv6 first do not reach it" "remove the AAAA record of $name"
		elif [[ -n "$a6" && -z "$PUBLIC6" && -n "$PUBLIC4" ]]; then
			report WARN "$name" "has AAAA $a6 but this server has no public IPv6: Let's Encrypt tries IPv6 first" "remove the AAAA record of $name"
		else
			report OK "$name" "${a4:-$a6}$hosts"
		fi
	done < <(instance_names)
}

# served_cert HOST:PORT NAME: the certificate HOST:PORT serves for NAME (SNI), PEM; empty without one.
served_cert() { timeout 15 openssl s_client -connect "$1" -servername "$2" </dev/null 2>/dev/null | openssl x509 2>/dev/null; }

check_tls() {
	section "TLS certificates"
	local name end days issuer cert own_fix="replace the certificate and key CADDY_TLS names, then docker compose restart caddy"
	while read -r name; do
		[[ -n "$name" ]] || continue
		cert=""
		# A certificate of one's own is checked where Caddy serves it: a proxy in front serves another.
		if ! $INTERNAL_TLS && ! $OWN_TLS && [[ -n "$(resolve4 "$name")" ]]; then
			cert="$(served_cert "$name:443" "$name")"
		fi
		[[ -n "$cert" ]] || cert="$(served_cert "$LOCAL_ADDR:$LOCAL_PORT" "$name")"
		if [[ -z "$cert" ]]; then
			if $OWN_TLS; then
				report FAIL "$name" "no certificate served" "harmony logs caddy: Caddy loads the certificate and key CADDY_TLS names, paths inside the caddy container"
			else
				report FAIL "$name" "no certificate served" "harmony logs caddy (Let's Encrypt needs DNS and ports 80/443 reaching this server)"
			fi
			continue
		fi
		end="$(printf '%s\n' "$cert" | openssl x509 -noout -enddate | sed 's/^notAfter=//')"
		issuer="$(printf '%s\n' "$cert" | openssl x509 -noout -issuer | sed 's/^issuer= *//')"
		days=$(( ( $(date -d "$end" +%s) - $(date +%s) ) / 86400 ))
		if [[ "$issuer" == *"Caddy Local Authority"* ]]; then
			if $INTERNAL_TLS; then
				report OK "$name" "Caddy's internal CA (short-lived, renewed by Caddy; devices must trust its root)"
			elif $OWN_TLS; then
				report FAIL "$name" "served by Caddy's internal CA, not the certificate CADDY_TLS names" "harmony logs caddy"
			else
				report FAIL "$name" "served by Caddy's internal CA, not Let's Encrypt" "check DNS and ports 80/443, then harmony logs caddy"
			fi
		elif $OWN_TLS && [[ "$(printf '%s\n' "$cert" | openssl x509 -noout -checkhost "$name" 2>/dev/null)" != *" does match "* ]]; then
			report FAIL "$name" "the certificate CADDY_TLS names does not cover it ($issuer)" "$own_fix, with $name among its names (a wildcard covers one level)"
		elif (( days < 7 )) && $OWN_TLS; then
			report FAIL "$name" "expires in $days days ($issuer); Caddy does not renew a certificate of your own" "$own_fix"
		elif (( days < 7 )); then
			report FAIL "$name" "expires in $days days ($issuer)" "harmony logs caddy: renewal is failing"
		elif (( days < 21 )) && $OWN_TLS; then
			report WARN "$name" "expires in $days days; Caddy does not renew a certificate of your own" "$own_fix"
		elif (( days < 21 )); then
			report WARN "$name" "expires in $days days; Caddy renews 30 days ahead" "harmony logs caddy"
		else
			report OK "$name" "valid $days more days ($(printf '%s' "$issuer" | sed -n 's/.*O *= *\([^,]*\).*/\1/p'))$($OWN_TLS && echo ", a certificate of your own")"
		fi
	done < <(instance_names)
}

# --- federation and services ---------------------------------------------------
# probe "check" PATH VALIDATOR-REGEX FIX: public first (public_path), then local.
probe() {
	local check="$1" path="$2" expect="$3" fix="$4" code public=false
	local where="https://$DOMAIN$path"
	PUBLIC_WHY=""; PUBLIC_FIX=""
	fail_own_record "$check" "$where" && return
	if public_path "$DOMAIN"; then
		public=true
		code="$(fetch public "$where" "$TMP/body")"
		fail_own_public "$check" "$where" "$TMP/body" && return
		if [[ "$code" == 200 ]] && grep -qE "$expect" "$TMP/body"; then
			report OK "$check" "$where$($INTERNAL_TLS && [[ -f "$TMP/body.own" ]] && echo " (answered by this server's own Caddy)")"
			return
		fi
		explain_public "$code" "$TMP/body" "$where"
	fi
	code="$(fetch local "$where" "$TMP/body")"
	if [[ "$code" == 200 ]] && grep -qE "$expect" "$TMP/body"; then
		if $INTERNAL_TLS && ! $public; then
			report OK "$check" "$where (internal TLS; checked through $LOCAL_ADDR:$LOCAL_PORT)"
		elif [[ -n "$PUBLIC_WHY" ]]; then
			report FAIL "$check" "answers on this server but not at $where from here: $PUBLIC_WHY" \
				"${PUBLIC_FIX:-the proxy in front must pass $DOMAIN to this server: https://<this server>:$LOCAL_PORT, TLS server name $DOMAIN}"
		else
			report FAIL "$check" "answers on this server but not at $where from here" "DNS of $DOMAIN, the firewall (80/443) or NAT"
		fi
	else
		report FAIL "$check" "$where: HTTP $code $(head -c 120 "$TMP/body" 2>/dev/null | tr -d '\n')$(head -c 120 "$TMP/body.err" 2>/dev/null | tr -d '\n')" "$fix"
	fi
}

# The browser's Realtime handshake through Caddy and Kong. 101 is the upgrade; Kong answers 401
# for a wrong anon key and 503 when Realtime is down; 000 is no answer. Without it live updates,
# presence, typing and calls fail (CHANNEL_ERROR / TIMED_OUT in the browser console).
check_realtime_socket() {
	local path code where anon own=""
	anon="$(env_get "$ENV_FILE" SUPABASE_ANON_KEY)"
	path="/realtime/v1/websocket?apikey=$anon&vsn=1.0.0"
	where="wss://$DB_DOMAIN/realtime/v1/websocket"
	local -a upgrade=(--http1.1 --max-time 5 -H 'Connection: Upgrade' -H 'Upgrade: websocket'
		-H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==')
	code="$(fetch local "https://$DB_DOMAIN$path" "$TMP/realtime" "${upgrade[@]}")"
	if [[ "$code" != 101 ]]; then
		report FAIL realtime "$where: HTTP $code on this server; live updates, presence, typing and calls fail" \
			"harmony logs realtime; harmony logs kong (503: Realtime is down; 401: SUPABASE_ANON_KEY differs from Kong's)"
		return
	fi
	fail_own_record realtime "$where" && return
	if public_path "$DB_DOMAIN"; then
		code="$(fetch public "https://$DB_DOMAIN$path" "$TMP/realtime" "${upgrade[@]}")"
		fail_own_public realtime "$where" "$TMP/realtime" && return
		[[ "$code" == 101 ]] || explain_public "$code" "$TMP/realtime" "https://$DB_DOMAIN$path"
		if [[ "$code" != 101 && -n "$PUBLIC_WHY" ]]; then
			report FAIL realtime "upgrades on this server but not at $where from here: $PUBLIC_WHY" \
				"${PUBLIC_FIX:-a proxy in front of Caddy must pass WebSocket upgrades (Cloudflare: Network, WebSockets on)}"
			return
		elif [[ "$code" == 000 ]]; then
			report FAIL realtime "upgrades on this server but $where does not answer from here" \
				"DNS of $DB_DOMAIN, the firewall (80/443) or NAT"
			return
		elif [[ "$code" != 101 ]]; then
			report FAIL realtime "upgrades on this server but not at $where from here (HTTP $code)" \
				"a proxy in front of Caddy must pass WebSocket upgrades (Cloudflare: Network, WebSockets on)"
			return
		fi
		$INTERNAL_TLS && [[ -f "$TMP/realtime.own" ]] && own=" (answered by this server's own Caddy)"
	fi
	report OK realtime "$where upgrades$own"
}

check_federation() {
	section "Federation (the public URL)"
	if [[ -n "${ADMIN_USER:-}" ]]; then
		probe webfinger "/.well-known/webfinger?resource=acct:$ADMIN_USER@$DOMAIN" "\"subject\" *: *\"acct:$ADMIN_USER@$DOMAIN\"" \
			"harmony logs federation-server; harmony logs caddy"
	else
		report WARN webfinger "skipped: no admin account to look up" "harmony admin create"
	fi
	probe nodeinfo "/.well-known/nodeinfo" '"links"' "harmony logs federation-server; harmony logs caddy"
	probe instance-info "/api/federation/instance-info" "\"supabaseUrl\" *: *\"https://$DB_DOMAIN\"" \
		"Caddy must strip /api/federation; PUBLIC_SUPABASE_URL in federation.env must be https://$DB_DOMAIN"
}

check_services() {
	section "Services"
	local vpub vpriv vsubj code
	vpub="$(env_get "$FED_ENV" VAPID_PUBLIC_KEY)"; vpriv="$(env_get "$FED_ENV" VAPID_PRIVATE_KEY)"; vsubj="$(env_get "$FED_ENV" VAPID_SUBJECT)"
	if [[ ${#vpub} -ne 87 || ${#vpriv} -ne 43 || -z "$vsubj" ]]; then
		report FAIL push "VAPID keys or subject missing in federation.env" "bash configure.sh --non-interactive (generates them), then docker compose up -d"
	else
		code="$(fetch local "https://$DOMAIN/api/federation/push/vapid-key" "$TMP/vapid")"
		if [[ "$code" == 200 ]] && grep -q "$vpub" "$TMP/vapid"; then
			report OK push "VAPID configured (subject $vsubj)"
		else
			report FAIL push "the backend does not serve the VAPID key (HTTP $code)" "docker compose up -d federation-server; harmony logs federation-server"
		fi
	fi

	local smtp port
	smtp="$(env_get "$SB_ENV" SMTP_HOST)"; port="$(env_get "$SB_ENV" SMTP_PORT)"
	if [[ -z "$smtp" || "$smtp" == supabase-mail ]]; then
		report WARN email "no SMTP server: password reset and email confirmation do not work" "harmony config (answer y to SMTP)"
	elif timeout 6 bash -c "exec 3<>/dev/tcp/$smtp/${port:-587}" 2>/dev/null; then
		report OK email "SMTP $smtp:${port:-587} reachable"
	else
		report WARN email "SMTP $smtp:${port:-587} does not accept connections from this server" "check the host and port; many VPS providers block outgoing 25/587 until asked"
	fi

	code="$(fetch local "https://$DB_DOMAIN/auth/v1/health" "$TMP/auth" -H "apikey: $(env_get "$ENV_FILE" SUPABASE_ANON_KEY)")"
	if [[ "$code" == 200 ]]; then
		report OK auth "https://$DB_DOMAIN/auth/v1/health"
	else
		report FAIL auth "https://$DB_DOMAIN/auth/v1/health: HTTP $code" "harmony logs auth; harmony logs kong"
	fi
	check_auth_linking
	check_signup_limits
	check_signup_captcha
	check_storage_backend

	# The cache answers every public storage read with X-Cache-Status, a miss included.
	fetch local "https://$DB_DOMAIN/storage/v1/object/public/avatars/doctor-probe" "$TMP/media" -D "$TMP/media.h" >/dev/null
	if grep -qi '^x-cache-status:' "$TMP/media.h" 2>/dev/null; then
		report OK media-cache "public storage reads go through the media cache"
	else
		report WARN media-cache "public storage reads bypass the media cache: every server a post reaches downloads its media from storage" \
			"docker compose up -d media-cache; docker compose restart caddy; harmony logs media-cache"
	fi

	check_realtime_socket

	if $BOTS; then
		probe bot-gateway "/bot-gateway/health" '"status" *: *"ok"' "harmony logs bot-gateway"
	fi

	if $DISCORD; then
		local s1 s2
		s1="$(env_get "$BOT_ENV" BRIDGE_HOST_SECRET)"; s2="$(env_get "$BRIDGE_ENV" BRIDGE_HOST_SECRET)"
		if [[ ${#s1} -lt 32 || "$s1" != "$s2" ]]; then
			report FAIL discord "BRIDGE_HOST_SECRET differs between bot-gateway.env and discord-bridge.env" "bash configure.sh --non-interactive, then docker compose up -d"
		elif [[ -z "$(svc_id discord-bridge-host)" ]]; then
			report FAIL discord "discord-bridge-host is not running" "docker compose up -d; harmony logs discord-bridge-host"
		else
			report OK discord "bridge host running; communities see it once offered in Instance admin, Config, General"
		fi
	fi

	if $MATRIX; then
		local m1 m2
		m1="$(env_get "$BOT_ENV" MATRIX_BRIDGE_HOST_SECRET)"; m2="$(env_get "$MATRIX_ENV" BRIDGE_HOST_SECRET)"
		if [[ ${#m1} -lt 32 || "$m1" != "$m2" ]]; then
			report FAIL matrix "MATRIX_BRIDGE_HOST_SECRET in bot-gateway.env is not BRIDGE_HOST_SECRET in matrix-bridge.env" "bash configure.sh --non-interactive, then docker compose up -d"
		elif [[ -z "$(svc_id matrix-bridge-host)" ]]; then
			report FAIL matrix "matrix-bridge-host is not running" "docker compose up -d; harmony logs matrix-bridge-host"
		else
			report OK matrix "bridge host running; communities see it once offered in Instance admin, Config, General"
		fi
	fi

	if $VOICE; then
		check_voice
	fi
}

# Uploads in a bucket (STORAGE_BACKEND s3): the settings the storage container runs with, whether
# supabase/.env or an override file gave them. `stub` is the stack's own bucket name. Keys may also
# come from the host (an instance role), hence WARN.
check_storage_backend() {
	local sid name value bucket="" missing=""
	sid="$(svc_id storage)"
	[[ -n "$sid" ]] || return 0
	if [[ "$(docker exec "$sid" printenv STORAGE_BACKEND 2>/dev/null || true)" != s3 ]]; then
		report OK storage-backend "uploads are kept under supabase/volumes/storage"
		return 0
	fi
	for name in STORAGE_S3_BUCKET GLOBAL_S3_BUCKET; do
		[[ -n "$bucket" ]] || bucket="$(docker exec "$sid" printenv "$name" 2>/dev/null || true)"
	done
	[[ -n "$bucket" && "$bucket" != stub ]] || missing="bucket, "
	for name in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
		value="$(docker exec "$sid" printenv "$name" 2>/dev/null || true)"
		[[ -n "$value" ]] || missing+="$name, "
	done
	if [[ -n "$missing" ]]; then
		report WARN storage-backend "storage runs with STORAGE_BACKEND=s3 and without ${missing%, }: uploads fail and stored files do not load" \
			"STORAGE_S3_BUCKET, STORAGE_S3_ACCESS_KEY_ID and STORAGE_S3_SECRET_ACCESS_KEY in supabase/.env, then docker compose up -d storage"
	else
		report OK storage-backend "uploads are kept in the bucket $bucket"
	fi
}

# instance_config.storage_origin against https://DB_DOMAIN, the web app's SUPABASE_URL and so the
# origin of every public object URL. Sticker and emoji uploads under another origin are refused;
# empty, any origin is accepted.
check_storage_origin() {
	local want have
	want="$(printf 'https://%s' "$DB_DOMAIN" | tr '[:upper:]' '[:lower:]')"
	have="$(db_sql -c "SELECT config_value #>> '{}' FROM public.instance_config WHERE config_key = 'storage_origin'" 2>/dev/null || true)"
	have="$(printf '%s' "${have%/}" | tr '[:upper:]' '[:lower:]')"
	if [[ "$have" == "$want" ]]; then
		report OK storage-origin "instance_config.storage_origin = $want"
	elif [[ -z "$have" ]]; then
		report WARN storage-origin "instance_config.storage_origin is empty: sticker and emoji uploads accept a file URL on any host" "bash bootstrap.sh --migrations-only"
	else
		report WARN storage-origin "instance_config.storage_origin is $have, files are served from $want: sticker and emoji uploads are refused" "bash bootstrap.sh --migrations-only"
	fi
}

# PROVIDER_LINKING_DOMAINS (linking.sh): a value GoTrue cannot parse stops the auth service. A
# provider in the default linking domain joins existing accounts by address, and
# ENABLE_EMAIL_AUTOCONFIRM=true makes every address it sends verified. One of GoTrue's own
# providers counts once the auth service has it on, with a sign-in button or without:
# /auth/v1/authorize takes any of them.
check_auth_linking() {
	local value env running on ids="" id builtin="" custom="" autoconfirm=false
	value="$(env_get "$SB_ENV" PROVIDER_LINKING_DOMAINS)"
	if ! linking_valid "$value"; then
		report FAIL "auth linking" "PROVIDER_LINKING_DOMAINS in supabase/.env is not comma-separated provider=domain pairs; the auth service does not start with it" \
			"correct it in supabase/.env (e.g. custom:authentik=custom:authentik), then docker compose up -d auth"
		return
	fi
	env="$(auth_env)"
	running="$(printf '%s\n' "$env" | sed -n 's/^GOTRUE_EXPERIMENTAL_PROVIDER_LINKING_DOMAINS=//p')"
	if [[ -n "$env" && "$running" != "$value" ]]; then
		report WARN "auth linking" "the auth service runs with an older PROVIDER_LINKING_DOMAINS than supabase/.env" "docker compose up -d auth"
		return
	fi
	truthy "$(env_get "$SB_ENV" ENABLE_EMAIL_AUTOCONFIRM)" && autoconfirm=true
	on="$(oauth_enabled "$env")"
	for id in $on; do
		[[ "$(linking_mode "$value" "$id")" != "by address" ]] || builtin+="${builtin:+ }$id"
	done
	if db_ready; then
		ids="$(db_sql -c "SELECT string_agg(e ->> 'id', ' ' ORDER BY e ->> 'id')
			FROM public.instance_config c,
			     jsonb_array_elements(CASE WHEN jsonb_typeof(c.config_value) = 'array' THEN c.config_value ELSE '[]'::jsonb END) e
			WHERE c.config_key = 'custom_oauth_providers'" 2>/dev/null)"
		for id in $ids; do
			[[ "$(linking_mode "$value" "$id")" != "by address" ]] || custom+="${custom:+ }$id"
		done
	fi
	[[ -n "$ids$on" ]] || return 0
	if $autoconfirm && [[ -n "$builtin" ]]; then
		report WARN "auth linking" "$builtin join existing accounts by address, and ENABLE_EMAIL_AUTOCONFIRM=true counts every address as verified: whoever adds an address to their account there signs in to the Harmony account that has it" \
			"harmony auth linking ID --separate-accounts, for each"
	fi
	if $autoconfirm && [[ -n "$custom" ]]; then
		report WARN "auth linking" "$custom join existing accounts by address, and ENABLE_EMAIL_AUTOCONFIRM=true counts every address as verified: whoever sets an address at the provider signs in to the Harmony account that has it" \
			"harmony auth add-provider ID --separate-accounts, for each"
	fi
	if $autoconfirm && [[ -n "$builtin$custom" ]]; then
		return
	elif [[ -n "$builtin$custom" ]]; then
		report OK "auth linking" "$builtin${builtin:+${custom:+ }}$custom join existing accounts by verified address; the others are kept apart"
	else
		report OK "auth linking" "your sign-in providers keep their accounts apart"
	fi
}

# Registration (admin.sh registration). Email sign-up follows REGISTRATION through the auth
# service's sign-up switch (DISABLE_SIGNUP) or, with the switch off, through the sign-up hook
# (instance_config.registration_policy, 20261126500001). Sign-in providers set to create
# accounts (signup_providers) create none while the switch is on.
check_registration() {
	local policy env live open_reg stored hook=false opened want_open
	policy="$(env_get "$ENV_FILE" REGISTRATION | lower)"; policy="${policy:-open}"
	[[ "$policy" != invite-only ]] || policy=invite
	env="$(auth_env)"
	live="$(printf '%s\n' "$env" | sed -n 's/^GOTRUE_DISABLE_SIGNUP=//p' | head -1)"
	open_reg="$(db_sql -c "SELECT config_value #>> '{}' FROM public.instance_config WHERE config_key = 'open_registration'" 2>/dev/null)"
	stored="$(db_sql -c "SELECT config_value #>> '{}' FROM public.instance_config WHERE config_key = 'registration_policy'" 2>/dev/null)"
	if grep -qx 'GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED=true' <<<"$env" && hook_applies_registration; then hook=true; fi
	opened="$(signup_modes | awk -F '\t' '$2 == "open" || $2 == "domains" { print $1 }' | tr '\n' ' ')"
	opened="${opened% }"
	if [[ "$policy" == open ]]; then want_open=true; else want_open=false; fi

	if [[ "$live" == false && "$policy" != open && ( "$hook" != true || "$stored" != "$policy" ) ]]; then
		report FAIL registration ".env says $policy, but the auth service takes new accounts and its sign-up hook does not apply $policy: anyone can sign up" \
			"harmony registration $policy"
	elif [[ -z "$live" || "$open_reg" != "$want_open" || ( "$policy" == open && ( "$live" != false || ( -n "$stored" && "$stored" != open ) ) ) ]]; then
		report WARN registration ".env says $policy; sign-up disabled=${live:-?}, registration_policy=${stored:-unset}, open_registration=${open_reg:-?}" \
			"harmony registration $policy"
	elif [[ "$live" == true && -n "$opened" ]]; then
		report WARN registration "$policy; the auth service refuses every new account, so $opened create none" "harmony registration $policy"
	elif [[ "$live" == false && "$policy" != open ]]; then
		report OK registration "$policy, applied by the sign-up hook${opened:+; providers that create accounts: $opened}"
	else
		report OK registration "$policy${opened:+; providers with their own rule: $opened}"
	fi
}

# Sign-up limits run in GoTrue's before-user-created hook and key on Sb-Forwarded-For.
check_signup_limits() {
	local env fn on enforce
	env="$(auth_env)"
	if [[ -z "$env" ]] || ! db_ready; then
		return
	fi
	if ! grep -qx 'GOTRUE_HOOK_BEFORE_USER_CREATED_ENABLED=true' <<<"$env" \
		|| ! grep -qx 'GOTRUE_SECURITY_SB_FORWARDED_FOR_ENABLED=true' <<<"$env"; then
		report WARN "signup limits" "the auth service does not run the sign-up hook with the client's address" "docker compose up -d auth"
		return
	fi
	fn="$(db_sql -c "SELECT to_regprocedure('public.before_user_created_hook(jsonb)') IS NOT NULL" 2>/dev/null)"
	if [[ "$fn" != t ]]; then
		report FAIL "signup limits" "the auth service calls public.before_user_created_hook, which does not exist: every sign-up fails" "bash bootstrap.sh --migrations-only"
		return
	fi
	# bootstrap.sh leaves a function that allows every account until the migration has run.
	if [[ "$(db_sql -c "SELECT to_regclass('public.signup_ledger') IS NOT NULL" 2>/dev/null)" != t ]]; then
		report WARN "signup limits" "sign-ups work, without limits: their migration has not run" "bash bootstrap.sh --migrations-only"
		return
	fi
	on="$(db_sql -c "SELECT config_value #>> '{}' FROM public.instance_config WHERE config_key = 'signup_limits_enabled'" 2>/dev/null)"
	enforce="$(db_sql -c "SELECT config_value #>> '{}' FROM public.instance_config WHERE config_key = 'signup_enforce_caps'" 2>/dev/null)"
	if [[ "$on" == false ]]; then
		report OK "signup limits" "off (Admin, Invites)"
	elif [[ "$enforce" == true ]]; then
		report OK "signup limits" "hook on, network and domain caps refuse"
	else
		report OK "signup limits" "hook on, network and domain caps observe"
	fi
}

# Sign-up check (20261111100001): off until an admin sets a provider and both keys. Then a dummy token
# goes to the provider's siteverify from the database, the path the hook's requests take: a working
# secret answers invalid-input-response, a wrong one invalid-input-secret (Turnstile and hCaptcha).
check_signup_captcha() {
	local cfg provider site secret probe verdict detail codes message host unverified
	db_ready || return 0
	[[ "$(db_sql -c "SELECT to_regprocedure('public.signup_captcha_check(text,text,text,text)') IS NOT NULL" 2>/dev/null)" == t ]] || return 0
	cfg="$(db_sql -c "SELECT coalesce(max(btrim(config_value #>> '{}', '\" ')) FILTER (WHERE config_key = 'signup_captcha_provider'), 'off')
		|| '|' || (coalesce(max(btrim(config_value #>> '{}', '\" ')) FILTER (WHERE config_key = 'signup_captcha_site_key'), '') <> '')::text
		|| '|' || (coalesce(max(btrim(config_value #>> '{}', '\" ')) FILTER (WHERE config_key = 'signup_captcha_secret'), '') <> '')::text
		FROM public.instance_config WHERE config_key LIKE 'signup\_captcha\_%'" 2>/dev/null)"
	IFS='|' read -r provider site secret <<<"$cfg"
	case "$provider" in
		turnstile) host=challenges.cloudflare.com ;;
		hcaptcha) host=api.hcaptcha.com ;;
		*) report OK "signup check" "off (Admin, Invites, Sign-up check)"; return 0 ;;
	esac
	if [[ "$site" != true || "$secret" != true ]]; then
		report WARN "signup check" "$provider is chosen without both keys: no check is asked" "Admin, Invites, Sign-up check: enter both keys and test them"
		return 0
	fi
	if [[ "$(db_sql -c "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'http')" 2>/dev/null)" != t ]]; then
		report FAIL "signup check" "the database has no http extension: every asked sign-up is allowed unverified" \
			"run the supabase/postgres image of supabase-overrides.yml, then bash bootstrap.sh --migrations-only"
		return 0
	fi
	probe="$(db_sql -c "SELECT r ->> 'verdict', r ->> 'detail',
			coalesce((SELECT string_agg(c, ',') FROM jsonb_array_elements_text(r -> 'codes') c), ''),
			replace(coalesce(r ->> 'message', ''), '|', '/')
		FROM (SELECT public.signup_captcha_check(k.p, k.s, 'harmony-doctor-probe', NULL) r
		        FROM (SELECT max(btrim(config_value #>> '{}', '\" ')) FILTER (WHERE config_key = 'signup_captcha_provider') p,
		                     max(btrim(config_value #>> '{}', '\" ')) FILTER (WHERE config_key = 'signup_captcha_secret') s
		                FROM public.instance_config WHERE config_key LIKE 'signup\_captcha\_%') k) x" 2>/dev/null)"
	IFS='|' read -r verdict detail codes message <<<"$probe"
	if [[ "$detail" == network ]]; then
		report FAIL "signup check" "the database cannot reach $host:443 (${message:-no answer}): every asked sign-up is allowed unverified" \
			"allow outbound HTTPS from the db container"
	elif [[ ",$codes," == *,invalid-input-secret,* || ",$codes," == *,missing-input-secret,* ]]; then
		report FAIL "signup check" "$host refuses the secret key: every asked sign-up is allowed unverified" \
			"Admin, Invites, Sign-up check: paste the secret key again and test it"
	elif [[ "$verdict" == pass ]]; then
		report WARN "signup check" "the secret key passes any token, as a provider's test key does" "Admin, Invites, Sign-up check: enter the widget's own keys"
	elif [[ "$verdict" == fail ]]; then
		report OK "signup check" "$provider, secret key accepted by $host"
	else
		report WARN "signup check" "$host answered ${codes:-without a verdict}" "Admin, Invites, Sign-up check: test the keys"
	fi
	unverified="$(db_sql -c "SELECT coalesce(sum(unverified), 0) FROM public.signup_captcha_counts WHERE day >= current_date - 6" 2>/dev/null)"
	if [[ "${unverified:-0}" =~ ^[0-9]+$ ]] && (( unverified > 0 )); then
		report WARN "signup check" "$unverified asked sign-up(s) in 7 days were allowed unverified: the provider was unreachable or refused the secret" \
			"Admin, Invites, Sign-up check: test the keys"
	fi
}

check_voice() {
	local key secret yaml="$SELF_HOST_DIR/livekit.yaml" code pub addr
	key="$(env_get "$FED_ENV" LIVEKIT_API_KEY)"; secret="$(env_get "$FED_ENV" LIVEKIT_API_SECRET)"
	if [[ ! -f "$yaml" ]]; then
		report FAIL livekit "self-host/livekit.yaml is missing" "bash configure.sh --non-interactive"
		return
	fi
	if ! grep -q "^  $key: $secret\$" "$yaml"; then
		report FAIL livekit "livekit.yaml lacks LIVEKIT_API_KEY/SECRET of federation.env" "delete self-host/livekit.yaml, run bash configure.sh --non-interactive, docker compose up -d"
	elif [[ -z "$(env_get "$FED_ENV" LIVEKIT_URL)" || -z "$(env_get "$FED_ENV" LIVEKIT_PUBLIC_URL)" ]]; then
		report FAIL livekit "LIVEKIT_URL / LIVEKIT_PUBLIC_URL missing in federation.env" "bash configure.sh --non-interactive, docker compose up -d"
	else
		code="$(fetch local "https://$DOMAIN/api/livekit/health" "$TMP/lk")"
		if [[ "$code" == 200 ]] && grep -q '"healthy"' "$TMP/lk"; then
			report OK livekit "the backend reaches LiveKit"
		else
			report FAIL livekit "the backend cannot use LiveKit (HTTP $code: $(head -c 100 "$TMP/lk" 2>/dev/null))" "harmony logs livekit"
		fi
	fi

	code="$(fetch local "https://$LIVEKIT_DOMAIN/" "$TMP/lkroot")"
	if [[ "$code" == 200 ]]; then
		report OK signalling "https://$LIVEKIT_DOMAIN answers"
	else
		report FAIL signalling "https://$LIVEKIT_DOMAIN: HTTP $code" "harmony logs caddy; harmony logs livekit"
	fi

	# Media ports. TCP is tried against the published address (the public one
	# when bound to all interfaces); UDP cannot be probed from here.
	pub="$(compose port livekit 7881 2>/dev/null | head -1)"
	addr="${pub%:*}"; addr="${addr:-0.0.0.0}"
	case "$addr" in 0.0.0.0|"[::]"|::) addr="${PUBLIC4:-127.0.0.1}" ;; esac
	if [[ -n "$pub" ]] && timeout 6 bash -c "exec 3<>/dev/tcp/$addr/${pub##*:}" 2>/dev/null; then
		report OK "media tcp" "$addr:${pub##*:} accepts connections"
	else
		local fix="open 7881/tcp in the firewall (ufw allow 7881/tcp) and at the provider; test from another machine: nc -vz $addr 7881"
		[[ "$SETUP" != tunnel ]] || fix="the Cloudflare Tunnel carries no call media: forward 7881/tcp and 7882/udp to this server at the router, or list a TURN relay under rtc.turn_servers in self-host/livekit.yaml"
		report WARN "media tcp" "${addr}:${pub##*:} (7881/tcp) not reachable from this server" "$fix"
	fi
	local fw=""
	if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
		ufw status 2>/dev/null | grep -qE '^7882(/udp)?[[:space:]]+ALLOW' && fw=ok || fw=blocked
	fi
	if [[ "$fw" == blocked ]]; then
		report WARN "media udp" "ufw is active without a rule for 7882/udp" "ufw allow 7882/udp"
	else
		report OK "media udp" "7882/udp published$( [[ -n "$fw" ]] && echo ", allowed by ufw"); also open it at the provider's firewall"
	fi
}

# --- versions ------------------------------------------------------------------
check_versions() {
	section "Versions"
	local latest pinned cur
	if ! $OFFLINE; then
		latest="$(latest_release)"
		if [[ -z "$latest" ]]; then
			report WARN release "could not reach GitHub to compare versions" ""
		elif [[ "$VERSION" == edge ]]; then
			report OK release "edge channel (master); latest release ${latest}"
		elif [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && ! version_ge "$VERSION" "${latest#v}"; then
			report WARN release "running $VERSION, release ${latest} is available" "harmony update"
		else
			report OK release "running ${VERSION}; latest release ${latest}"
		fi
	fi
	local spec name svc repo var min stack_img run_img
	# The image configure.sh sets: the stack's own from its *_MIN on, otherwise *_MIN.
	for spec in gotrue:auth:supabase/gotrue:GOTRUE_IMAGE:GOTRUE_MIN \
		storage:storage:supabase/storage-api:STORAGE_IMAGE:STORAGE_MIN \
		realtime:realtime:supabase/realtime:REALTIME_IMAGE:REALTIME_MIN; do
		IFS=: read -r name svc repo var min <<<"$spec"
		min="$(sed -n "s/^$min=//p" "$SELF_HOST_DIR/configure.sh")"
		stack_img="$(stack_image "$repo")"
		version_ge "${stack_img##*:v}" "$min" || stack_img="$repo:v$min"
		run_img="$(docker inspect -f '{{.Config.Image}}' "$(svc_id "$svc")" 2>/dev/null)"
		if [[ "$run_img" == "$repo":v* ]] && ! version_ge "${run_img##*:v}" "${stack_img##*:v}"; then
			report WARN "$name" "the $svc service runs $run_img, older than $stack_img" \
				"bash configure.sh --non-interactive (sets $var), then docker compose up -d $svc"
		elif [[ -n "$run_img" ]]; then
			report OK "$name" "$svc service on $run_img"
		fi
	done
	pinned="$(sed -n 's/^SUPABASE_REF_DEFAULT=//p' "$SELF_HOST_DIR/configure.sh")"
	cur="$(cat "$SELF_HOST_DIR/supabase/.harmony-supabase-ref" 2>/dev/null)"
	if [[ -n "$cur" && "$cur" != "$pinned" ]]; then
		report WARN supabase "stack at ${cur:0:12}, this release pins ${pinned:0:12}" "harmony backup, then bash configure.sh --refresh-supabase && docker compose up -d"
	else
		report OK supabase "stack at ${cur:0:12} (pinned)"
	fi
}

# --- security ------------------------------------------------------------------
# Baseline of the pinned stack (supabase/postgres:15.8.1.060 with every service
# started once, plus harmony_listener). pgsodium_trg_mask_update is pgsodium's own
# trigger on older Supabase images. A known automated attack on exposed
# Postgres plants an event trigger whose function creates a superuser whenever
# an admin runs DDL; these checks look for its traces and for the exposure.
SEC_EVENT_TRIGGERS="graphql_watch_ddl=graphql.increment_schema_version
graphql_watch_drop=graphql.increment_schema_version
issue_graphql_placeholder=extensions.set_graphql_placeholder
issue_pg_cron_access=extensions.grant_pg_cron_access
issue_pg_graphql_access=extensions.grant_pg_graphql_access
issue_pg_net_access=extensions.grant_pg_net_access
pgrst_ddl_watch=extensions.pgrst_ddl_watch
pgrst_drop_watch=extensions.pgrst_drop_watch
pgsodium_trg_mask_update=pgsodium.trg_mask_update"
SEC_LOGIN_ROLES="authenticator harmony_listener pgbouncer postgres supabase_admin supabase_auth_admin supabase_functions_admin supabase_read_only_user supabase_replication_admin supabase_storage_admin"
# Host ports of Postgres, Supavisor, the Supabase CLI's Postgres, Kong,
# Logflare and Redis; none is published by this stack.
SEC_PORTS="5432 6543 54322 8000 8443 4000 6379"
SEC_FN_PATTERN='(create|alter)[[:space:]]+(role|user)|superuser|copy[[:space:]][^;]*[[:space:]]program|pg_read_server_files|pg_execute_server_program|lo_import|dblink_exec'

check_security() {
	section "Security"
	if ! db_ready; then
		report FAIL database "Postgres does not answer; security checks skipped" "harmony logs db"
		return
	fi
	local rows r bad=() list

	rows="$(db_sql -c "SELECT e.evtname || '=' || n.nspname || '.' || p.proname
		FROM pg_event_trigger e JOIN pg_proc p ON p.oid = e.evtfoid
		JOIN pg_namespace n ON n.oid = p.pronamespace ORDER BY 1" 2>/dev/null)"
	while read -r r; do
		[[ -n "$r" ]] || continue
		grep -qxF "$r" <<<"$SEC_EVENT_TRIGGERS" || bad+=("${r%%=*} -> ${r#*=}()")
	done <<<"$rows"
	if [[ ${#bad[@]} -gt 0 ]]; then
		report FAIL "event triggers" "not Supabase's: ${bad[*]}" \
			"unless you made them: DROP EVENT TRIGGER <name>; DROP FUNCTION <function>; then check roles below and restore from a backup older than them (docs: https://docs.mony.lol/self-host/troubleshooting#security)"
	else
		report OK "event triggers" "only Supabase's"
	fi

	bad=()
	rows="$(db_sql -c "SELECT rolname FROM pg_roles WHERE rolsuper ORDER BY 1" 2>/dev/null)"
	while read -r r; do
		[[ -n "$r" && "$r" != supabase_admin ]] || continue
		bad+=("$r")
	done <<<"$rows"
	if [[ " ${bad[*]} " == " postgres " ]]; then
		report WARN superusers "postgres is a superuser; it is not on the pinned image (supabase/postgres:15.8.1.060)" \
			"if your Supabase stack is not the pinned one, expected; otherwise: ALTER ROLE postgres NOSUPERUSER"
	elif [[ ${#bad[@]} -gt 0 ]]; then
		report FAIL superusers "${bad[*]} (only supabase_admin is expected)" \
			"unless you made them: DROP ROLE <name>; as supabase_admin (docker compose exec db psql -U supabase_admin -h 127.0.0.1)"
	else
		report OK superusers "supabase_admin only"
	fi

	bad=()
	rows="$(db_sql -c "SELECT rolname FROM pg_roles WHERE rolcanlogin ORDER BY 1" 2>/dev/null)"
	while read -r r; do
		[[ -n "$r" ]] || continue
		[[ " $SEC_LOGIN_ROLES " == *" $r "* ]] || bad+=("$r")
	done <<<"$rows"
	if [[ ${#bad[@]} -gt 0 ]]; then
		report FAIL "login roles" "unexpected: ${bad[*]}" \
			"unless you made them: ALTER ROLE <name> NOLOGIN, find how they appeared, then DROP ROLE"
	else
		report OK "login roles" "only the stack's"
	fi

	list="$(db_sql -c "SELECT string_agg(n.nspname || '.' || p.proname, ', ' ORDER BY 1)
		FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
		  AND p.prosrc ~* '$SEC_FN_PATTERN'
		  AND (n.nspname, p.proname) <> ('extensions', 'grant_pg_net_access')
		  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
		                    AND d.objid = p.oid AND d.deptype = 'e')" 2>/dev/null)"
	if [[ -n "$list" ]]; then
		report WARN functions "bodies that manage roles or reach the server's files or programs: $list" \
			"read each (\\sf name in psql); drop any you did not write"
	else
		report OK functions "none manage roles or reach server files"
	fi

	list="$(db_sql -c "SELECT string_agg(x, ', ' ORDER BY x) FROM (
		SELECT lanname AS x FROM pg_language WHERE NOT lanpltrusted AND lanname NOT IN ('internal', 'c')
		UNION SELECT extname FROM pg_extension
		 WHERE extname IN ('dblink', 'adminpack', 'file_fdw', 'plpython3u', 'plperlu', 'pltclu')) s" 2>/dev/null)"
	if [[ -n "$list" ]]; then
		report WARN extensions "installed: $list (run code or reach files as the server)" "unless you need them: DROP EXTENSION <name>"
	else
		report OK extensions "no untrusted languages or risky extensions"
	fi

	if [[ "$(db_sql -c "SELECT count(*) FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
		WHERE d.datname = current_database() AND s.setrole = 0
		  AND EXISTS (SELECT 1 FROM unnest(s.setconfig) c WHERE c LIKE 'app.settings.jwt\_secret=%')" 2>/dev/null)" != 0 ]]; then
		report WARN "jwt secret" "app.settings.jwt_secret is a database default: any session can read the JWT secret" \
			"bash bootstrap.sh --migrations-only (removes it)"
	elif docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(svc_id rest)" 2>/dev/null |
		grep -q '^PGRST_APP_SETTINGS_JWT_SECRET='; then
		report WARN "jwt secret" "PostgREST sets app.settings.jwt_secret in every request: SQL run through the API can read the JWT secret" \
			"harmony update (supabase-overrides.yml removes PGRST_APP_SETTINGS_JWT_SECRET)"
	else
		report OK "jwt secret" "not stored in the database settings or PostgREST's"
	fi

	local key ex cur weak=()
	for key in POSTGRES_PASSWORD JWT_SECRET DASHBOARD_PASSWORD; do
		ex="$(env_get "$SELF_HOST_DIR/supabase/.env.example" "$key")"
		cur="$(env_get "$SB_ENV" "$key")"
		[[ -z "$cur" || ( -n "$ex" && "$cur" == "$ex" ) ]] && weak+=("$key")
	done
	if [[ ${#weak[@]} -gt 0 ]]; then
		report FAIL secrets "supabase/.env keeps Supabase's example value for ${weak[*]}" \
			"replace them with random values (docs: self-hosting#security); configure.sh generates them on a new install"
	else
		report OK secrets "Supabase secrets are not the example values"
	fi
	cur="$(env_get "$SB_ENV" JWT_SECRET)"
	if [[ -n "$cur" && ${#cur} -lt 32 ]]; then
		report WARN "jwt secret length" "JWT_SECRET has ${#cur} characters: it can be guessed offline, and PostgREST stays on v12.2.12" \
			"set a random value of at least 32 characters, then bash configure.sh --non-interactive && docker compose up -d; everyone signs in again"
	fi

	check_exposure
}

# Ports of SEC_PORTS published beyond loopback by Docker, and answering on the
# public address. A Docker-published port bypasses ufw/firewalld rules.
check_exposure() {
	local ours id name ports item addr port ip p who
	local -a items hits=() others=() open=()
	local -A owner=()
	ours=" $(compose ps -aq 2>/dev/null | tr '\n' ' ') "
	while IFS=$'\t' read -r id name ports; do
		[[ -n "$ports" ]] || continue
		IFS=',' read -r -a items <<<"$ports"
		for item in "${items[@]}"; do
			item="${item# }"
			[[ "$item" == *"->"* ]] || continue
			item="${item%%->*}"; port="${item##*:}"; addr="${item%:*}"
			[[ " $SEC_PORTS " == *" $port "* ]] || continue
			case "$addr" in 127.*|"[::1]"|::1) continue ;; esac
			owner[$port]="$name"
			if [[ "$ours" == *" $id "* ]]; then hits+=("$name $addr:$port"); else others+=("$name $addr:$port"); fi
		done
	done < <(docker ps --no-trunc --format '{{.ID}}\t{{.Names}}\t{{.Ports}}' 2>/dev/null)
	if [[ ${#hits[@]} -gt 0 ]]; then
		report FAIL published "$(printf '%s, ' "${hits[@]}" | sed 's/, $//') published on every interface" \
			"remove those ports: entries from the compose files (only Caddy and LiveKit publish ports); docker compose up -d"
	else
		report OK published "no database, Kong, Logflare or Redis port published by this stack"
	fi
	if [[ ${#others[@]} -gt 0 ]]; then
		report WARN "other containers" "on this host publish $(printf '%s, ' "${others[@]}" | sed 's/, $//')" \
			"bind them to 127.0.0.1 or stop them: Docker-published ports bypass ufw"
	fi

	if $OFFLINE || [[ -z "$PUBLIC4$PUBLIC6" ]]; then
		$OFFLINE || report WARN reachable "public address unknown; ports not probed" "HARMONY_PUBLIC_IP=x.x.x.x harmony doctor"
		return
	fi
	local out="$TMP/ports"; : > "$out"
	for ip in $PUBLIC4 $PUBLIC6; do
		for p in $SEC_PORTS; do
			( timeout 3 bash -c "exec 3<>/dev/tcp/$ip/$p" 2>/dev/null && printf '%s %s\n' "$ip" "$p" >> "$out" ) &
		done
	done
	wait
	while read -r ip p; do
		[[ -n "$p" ]] || continue
		[[ "$ip" == *:* ]] && ip="[$ip]"
		who="${owner[$p]:-a process on the host, not Docker}"
		open+=("$ip:$p ($who)")
	done < <(sort -u "$out")
	if [[ ${#open[@]} -gt 0 ]]; then
		report FAIL reachable "listening on the public address (tried from this server): $(printf '%s, ' "${open[@]}" | sed 's/, $//')" \
			"unpublish or stop them, and block them at the provider's firewall; Postgres must never face the internet"
	else
		report OK reachable "$SEC_PORTS closed on ${PUBLIC4}${PUBLIC6:+ and $PUBLIC6}"
	fi
}

ADMIN_USER=""
check_host
check_containers
check_database
check_dns
check_tls
check_federation
check_services
check_security
check_versions

echo
printf '%s%d OK, %d WARN, %d FAIL%s\n' "$c_bold" "$N_OK" "$N_WARN" "$N_FAIL" "$c_reset"
[[ $N_FAIL -eq 0 ]]

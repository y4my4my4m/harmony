---
title: The harmony command
description: Reference for the harmony operator command of a self-hosted instance, every subcommand and flag, and every check harmony doctor runs.
---

# The harmony command

`harmony` is the operator command of an instance installed with the
[installer](/self-host/install). This page lists every subcommand with its
options and exit behaviour, every check `harmony doctor` runs, and the
scripts behind the commands.

The command is `self-host/harmony` in the checkout. Installed as root, the
installer links it as `/usr/local/bin/harmony`; otherwise run it by its path,
`/opt/harmony/self-host/harmony`. It finds the checkout through the link, so
it works from any directory.

## Synopsis

```text
harmony install [--dir DIR] [--ref REF] [--non-interactive]
harmony update [--version V]
harmony doctor [--offline]
harmony backup [--no-storage] [--label TEXT]
harmony restore <backup> [--yes]
harmony repair
harmony status
harmony logs [service ...] [-n N] [--no-follow]
harmony admin create [--email E] [--username U] [--password P] [--display-name N]
harmony admin reset-password (--email E | --username U) [--password P]
harmony admin invite <email> [--send]
harmony registration [open | invite | closed]
harmony auth providers
harmony auth add-provider ID [--name N] (--issuer URL [--userinfo | --id-token] | --authorize-url URL --token-url URL --userinfo-url URL)
                             [--client-id C] [--client-secret-file FILE|-] [options]
                             [--separate-accounts | --link-existing-accounts [--provider-verifies-email]]
harmony auth remove-provider ID
harmony auth linking PROVIDER (--separate-accounts | --link-existing-accounts [--provider-verifies-email])
harmony config
harmony config --upload-ceiling [SIZE]
harmony analytics [on | off [--delete-logs]]
harmony studio [on | off]
harmony bridges
harmony bridges add discord | matrix | both
harmony bridges remove discord | matrix [--delete-data] [--yes]
harmony version
harmony help
```

## Output and exit status

- Progress lines start with `==>`, successes with `✓`. Warnings start with
  `!` and go to standard error. Colours appear only on a terminal.
- An error prints `Error: ` and a message on standard error, and exits with
  status 1. Exceptions are noted per command below.
- `status`, `logs`, `backup`, `repair`, `admin`, `registration` and `config` need an
  installed instance; without `self-host/.env` they stop with
  `not installed yet: /opt/harmony/self-host/harmony install`.
- An unknown command stops with `unknown command: NAME (harmony help)`.
- Prompts read the terminal (`/dev/tty`). With `HARMONY_NONINTERACTIVE=1`, or
  without a terminal, every prompt takes its default.

## harmony install

```text
harmony install [--dir DIR] [--ref REF] [--non-interactive]
```

Runs the installer, `install.sh`, on this checkout: a first install, or a
safe re-run that keeps the configuration, secrets, data and admin account and
offers the current answers as defaults. On an instance whose `.env` has no
`ENABLE_ANALYTICS`, log collection defaults to off; see
[harmony update](#harmony-update). `--dir` and `--ref` choose where and
which version to download, so they apply when the installer is piped from
`curl`; a re-run uses the checkout it belongs to. [Install](/self-host/install)
describes the questions, the steps and every environment variable.

Exit status: 0 once the summary is printed; the `harmony doctor` run that
follows does not change it. 1 when a check or step fails.

## harmony update

```text
harmony update [--version V]
```

Updates the code, the configuration, the images and the database, then
recreates the containers that changed, taking a backup first.
[Update](/self-host/update-backup#update-an-instance) describes the steps.

An instance whose `.env` has no `ENABLE_ANALYTICS` never chose
[log collection](/self-host/#log-collection) and runs it anyway. The update
writes `ENABLE_ANALYTICS=false`, removes `analytics` and `vector`, deletes the
logs they stored (as `harmony analytics off --delete-logs`) and prints one
line with the space freed. `HARMONY_ANALYTICS=y harmony update`, or
`harmony analytics on` afterwards, keeps it on. `ENABLE_ANALYTICS=true` stays
on.

An instance whose `.env` has no `ENABLE_STUDIO` ran Supabase Studio without
choosing it. The update writes `ENABLE_STUDIO=false`, removes `studio` and `meta`
and prints one line. `HARMONY_STUDIO=y harmony update`, or `harmony studio on`
afterwards, keeps it on. Nothing in the database changes.

Before it pulls images, the update empties container logs over 100 MB, which
only containers created without [log rotation](/self-host/docker-compose#container-logs)
reach, and prints one line with the space freed. It stops there, with
`Update stopped during: space` and nothing else changed, when less than 1 GB
stays free where `self-host/` lives or in Docker's data directory. After it
recreates the containers, a Redis that cannot load its append-only file gets it
repaired, as [harmony repair](#harmony-repair) does.

| Option | Effect |
|---|---|
| `--version V`, `--version=V` | Target version. `X.Y.Z` means tag `vX.Y.Z`; `edge` means the `master` branch; any other value is a tag, branch or commit name |

Without `--version`, a checkout on a release tag moves to the newest release
and a checkout on a branch fast-forwards to its upstream.

| Environment variable | Effect |
|---|---|
| `HARMONY_REMOTE` | Git remote to fetch, default `origin` |
| `HARMONY_SKIP_BACKUP=1` | No backup before migrating, and no old update backup deleted |
| `HARMONY_KEEP_UPDATE_BACKUPS=N` | Update backups kept of each kind, default 5; `0` keeps all. Also read from `.env` |
| `HARMONY_BUILD=1` or `0` | Switch to building Harmony's images from the checkout, or back to published images |
| `HARMONY_VERSION` | Image tag for this run, instead of the one derived from the checkout |

Exit status: 0 after `Update complete (VERSION).`. On a failure it prints
`Update stopped during: STEP` and the state it left (see
[When an update stops](/self-host/update-backup#when-an-update-stops)), and
exits non-zero.

## harmony doctor

```text
harmony doctor [--offline]
```

Checks the instance. Each check prints one line, `[ OK ]`, `[WARN]` or
`[FAIL]`, then the check's name and a detail; a WARN or FAIL adds a `fix:`
line. The last line counts the results: `N OK, N WARN, N FAIL`.

| Option | Effect |
|---|---|
| `--offline` | Skips the checks that need the internet: the server's public address (DNS and port reachability compare against it) and the latest release |

| Environment variable | Effect |
|---|---|
| `HARMONY_PUBLIC_IP` | The server's public IPv4, when the lookup fails |

Exit status: 1 when any check FAILs, or when `self-host/.env`,
`federation.env` or `supabase/.env` is missing (check `config`, fix
`harmony install`). WARN results alone exit 0.

The checks that request the public URL run from the server itself, through
DNS. They cover DNS, TLS and the proxy, but a firewall that filters only
other networks passes them. Behind NAT without hairpinning they fail even
when the instance is reachable from outside; each such check then retries
through the server's own HTTPS port and says so.

The sections run in this order: Host, Containers, Database, DNS, TLS
certificates, Federation, Services, Security, Versions.

### Host

| Check | Tests | Result | Fix |
|---|---|---|---|
| `compose` | The Docker Compose version | FAIL when missing or older than 2.24.4 | Upgrade the `docker-compose-plugin` package, or re-run `https://get.docker.com` |
| `memory` | RAM, available memory and swap | WARN under 1900 MB of RAM; with no swap and under 3900 MB; with under 256 MB available | A larger server or a 2 GB swap file; `docker stats` names the service using the memory |
| `disk` | Free space where `self-host/` lives, and in Docker's data directory when that is another filesystem | FAIL under 1 GB free: Postgres cannot start and Redis cannot write on a full disk, and `harmony backup` refuses to start; WARN under 5 GB or over 90% used | `harmony repair` empties container logs over 100 MB; delete old backups in `self-host/backups`; `docker image prune` removes unused images |
| `logs` | Size of each container's log, and whether it rotates | FAIL when logs over 100 MB add up to 1 GB or more; WARN under that; OK when every container rotates its log | `harmony repair` empties them |
| `log rotation` | Containers whose json-file log has no `max-size`: created before log rotation | WARN, naming them | `harmony update`, or `docker compose up -d` in `self-host/`, recreates them with rotation |
| `files` | The files the containers read are readable to every user: the files git tracks in the checkout and their directories, and `self-host/supabase/` less its data, its `.env` files, `test.http` and `docker-compose.override.yml` | FAIL when one in `supabase/` is not (`supabase-db` and `kong` run as their own users), or one anywhere with `HARMONY_BUILD=1`; WARN otherwise. Names the first | `bash configure.sh --non-interactive` in `self-host/` (keeps every answer; `harmony update` runs it). See [A restrictive umask](/self-host/troubleshooting#umask) |
| `checkout` | Files git tracks in the checkout that differ from the release | WARN, naming them. An edit of `supabase-overrides.yml` or `docker-compose.yml` that an override can express: `harmony update` moves it into `docker-compose.override.yml`. Any other edit stops an update whose release changes the same lines | `harmony update` for the first kind; otherwise move the change into `self-host/docker-compose.override.yml` and `git -C /opt/harmony checkout -- FILE`. See [Local changes](/self-host/configuration#local-changes) |
| `override` | `COMPOSE_FILE` in `.env`, when set, lists `docker-compose.override.yml`: Compose loads the override by itself only without `COMPOSE_FILE` | WARN | `bash configure.sh --non-interactive` in `self-host/` (adds it after the build overlay) |
| `backup` | The newest backup in `self-host/backups` | WARN when there is none, or when it is more than 7 days old | `harmony backup`, then copy it off the server; [schedule it](/self-host/update-backup#schedule-backups) |

### Containers

| Check | Tests | Result | Fix |
|---|---|---|---|
| the service's name | Each service of the enabled profiles is created, running and healthy | FAIL `not created`, a stopped state, or `running, unhealthy`; WARN `running, health check starting` | `docker compose up -d`, then `harmony logs SERVICE`; for a starting check, wait a minute and re-run |
| `containers` | Reported OK when every service runs | | |
| `redis file` | When `redis` restarts, has stopped or is unhealthy: its append-only file, with `redis-check-aof` in a one-off container | FAIL when a file is damaged, naming it | `harmony repair` |
| `images` | `web`, `federation-server`, `federation-worker` and `bot-gateway` run the image the configuration names | WARN when one runs an older image | `docker compose up -d` |

### Database

| Check | Tests | Result | Fix |
|---|---|---|---|
| `database` | Postgres answers | FAIL; the other database checks are skipped | `harmony logs db` |
| `db init` | `authenticator` has a password, which Supabase's `supabase/volumes/db/roles.sql` sets when Postgres creates the database | FAIL when it has none: the init scripts did not run, and auth, rest, Realtime and storage cannot sign in | A new database, on an install that holds no data yet: see [A restrictive umask](/self-host/troubleshooting#umask) |
| `migrations` | Every file in `db_schema/migrations/` is recorded in `supabase_migrations.schema_migrations` | FAIL when some are not applied; WARN when the database has migrations the checkout lacks (the code is older than the database) | `bash bootstrap.sh --migrations-only` (`harmony update` runs it); for the WARN, `harmony update` |
| `activity purge` | The `purge-automod` pg_cron job exists; [instance limits](/self-host/configuration#instance-limits) count rows it trims | WARN when absent | Schedule `public.automod_purge()` every 10 minutes |
| `scheduled jobs` | Active pg_cron jobs on this database connect to its port, and none failed its latest run in the last day | FAIL when jobs connect to another port: every run fails, presence never times out, voice rosters keep people who left and purges stop; WARN naming a job whose latest run failed | `harmony repair` for the port; `harmony logs db` for a failed run |
| `realtime-policies` | `realtime.messages` exists and has the receive, send and session AAL policies | FAIL when one is missing: every private Realtime channel (presence, calls, user events) is refused. FAIL when the table is missing: Realtime never created its schema | Run migration `20261025100001` again; it creates only the missing policies. In `self-host/`: `docker compose exec -T db psql -U supabase_admin -h 127.0.0.1 -d postgres -v ON_ERROR_STOP=1 < ../db_schema/migrations/20261025100001_realtime_policy_converge.sql`. `harmony update` does not: the ledger records it as applied. With the table missing, `harmony logs realtime` first |
| `security-notices` | The new-sign-in and second-factor triggers exist on `auth.sessions` and `auth.mfa_factors` | FAIL when one is missing: no security notice for a new sign-in or a changed second factor | Run `db_schema/migrations/20261025100003_auth_triggers_converge.sql` as printed (safe to re-run; `harmony update` runs it once) |
| `storage-policies` | The message media, soundboard, personal emoji and Drive policies on `storage.objects` and `storage.buckets`, the `message_media` and `soundboard` buckets and the Drive triggers on `storage.objects` exist | FAIL when one is missing: the uploads and reads that depend on it fail; a missing `storage_objects_session_aal` lets a session short of its second factor reach storage. FAIL when `storage.objects` or `storage.buckets` is missing | Run `db_schema/migrations/20261025100004_storage_converge.sql` as printed: it creates what is missing, replaces a superseded policy definition and keeps a bucket's configured limits. `harmony update` runs it once. With a table missing, `harmony logs storage` first |
| `upload-limits` | The `storage_upload_limit` trigger exists on `storage.objects` with its settings; the storage container's `FILE_SIZE_LIMIT`, the one in `supabase/.env` and `instance_config.upload_ceiling_bytes` agree | FAIL when the trigger or the settings are missing: per-account upload limits are not enforced. WARN when storage runs another `FILE_SIZE_LIMIT` than `supabase/.env`, or the database holds another ceiling | Run `db_schema/migrations/20261031100001_upload_limits.sql` as printed (safe to re-run); for a WARN, `harmony config --upload-ceiling SIZE` |
| `domain` | `instance_config.domain` equals `DOMAIN` in `.env` | FAIL when unset or still `localhost`; FAIL when the two differ, since handles and ActivityPub ids disagree | `bash bootstrap.sh`; for a difference, see [Domain mismatch](/self-host/troubleshooting#domain-mismatch) |
| `admin` | A local admin account exists | WARN when none does | `harmony admin create` |
| `registration` | `REGISTRATION` in `.env` matches the auth service's sign-up switch, `instance_config.registration_policy` and `open_registration`; with the switch off, the sign-up hook applies the policy | FAIL when the switch is off for `invite` or `closed` and the hook does not apply the policy: anyone can sign up. WARN on a mismatch, and when providers set to make accounts cannot because the switch is on | `harmony registration POLICY` |
| `listener` | The `harmony_listener` role exists | WARN: queued jobs wait for the periodic sweep | `bash bootstrap.sh && docker compose restart federation-worker` |
| `stored logs` | Size of `_supabase._analytics`, where log collection keeps its logs | WARN above 1 GB | `harmony analytics off --delete-logs`; `harmony analytics on` afterwards collects again, from empty |
| `logflare slot` | Write-ahead log a `cainophile_…` replication slot (Logflare's) holds back | WARN above 1 GB; Postgres keeps up to 4 GB (`max_slot_wal_keep_size`) | Same |
| `log collection` | `analytics` or `vector` runs while `COMPOSE_PROFILES` lacks `logs` | WARN: it keeps filling the database | `harmony analytics off --delete-logs` |
| `studio` | Supabase Studio is on, or `studio` or `meta` runs while `COMPOSE_PROFILES` lacks `studio` | WARN: it is public behind one password that reaches the whole database | `harmony studio off` |

### DNS

One line per name: the domain, `DB_DOMAIN`, and `LIVEKIT_DOMAIN` with voice
on. The checks follow the setup kind the first line names: `SETUP` in
`self-host/.env` ([How will people reach this server?](/self-host/install#the-questions)),
or for an instance installed before it existed, `CADDY_TLS` read with DNS
and whether a Cloudflare Tunnel connector runs on the server (`cloudflared`
with its `tunnel` command, in a container or as a service; a DNS-over-HTTPS
proxy is none).
With internal TLS and no tunnel (a LAN install), each FAIL here is a WARN,
except a tunnel record set to DNS only, a name Cloudflare has no certificate
for, and a missing API or voice name while the domain is public; a name
pointing at another public address passes as a proxy in front of the server.
With a certificate of your own, a name pointing at another public address
passes too, and nothing asks for DNS only while certificates are issued.
Behind a Cloudflare Tunnel (`SETUP=tunnel`), a name without records FAILs with
the public hostname to add, and one resolving to any address outside
Cloudflare's ranges, this server's included, is a WARN.

| Check | Tests | Result | Fix |
|---|---|---|---|
| `public IP` | The server's public IPv4 can be looked up | WARN when it cannot (not run with `--offline`) | `HARMONY_PUBLIC_IP=x.x.x.x harmony doctor` |
| the name | Its A, AAAA and CNAME records | FAIL with no record; for the API or voice name of a public domain the fix is a record routed like the domain, and behind Cloudflare, for a name two or more levels below the zone, `HARMONY_DB_DOMAIN=` or `HARMONY_LIVEKIT_DOMAIN=` a name one level below it (`db.chat.example.com` becomes `db-chat.example.com`); FAIL when no A record holds the server's IPv4; WARN when an AAAA record differs from the server's IPv6; WARN when an AAAA record exists and the server has no public IPv6 (Let's Encrypt tries IPv6 first); FAIL for a Cloudflare Tunnel record set to DNS only: a CNAME to `<tunnel id>.cfargotunnel.com`, which resolves to `fd10:aec2:5dae::` only (when nothing resolves here, Cloudflare's DNS-over-HTTPS resolver is asked for the CNAME, except with `--offline`); FAIL for a name two or more levels below its Cloudflare zone whose TLS handshake fails with alert 40: Universal SSL covers the zone and `*.zone` only (the zone comes from the SOA over DNS-over-HTTPS; not run with `--offline`); WARN when the name resolves only to private addresses; behind a Cloudflare Tunnel, WARN when an address lies outside Cloudflare's ranges (an A record to this server, or elsewhere), private ones included. Loopback answers come from `/etc/hosts` (cloud-init writes `127.0.1.1 <fqdn>`) and are set aside: the public records are then read over DNS-over-HTTPS, or, with `--offline`, WARN | Create or correct the A record (DNS only, not proxied, while certificates are issued); correct or remove the AAAA record; set a tunnel record to Proxied ([Behind a Cloudflare Tunnel](/self-host/install#cloudflare-tunnel)); for a name without an edge certificate, `HARMONY_DB_DOMAIN=` or `HARMONY_LIVEKIT_DOMAIN=` a name one level below the zone and `harmony install`, or an Advanced certificate; for `/etc/hosts`, `dig +short NAME` from another machine; behind a tunnel, delete the A and AAAA records and add the name to the tunnel as a public hostname (`https://localhost:443`, from a cloudflared container on a network of its own `https://host.docker.internal:443`; **Origin Server Name** the name, **No TLS Verify** on), which creates its Proxied record |

### TLS certificates

One line per name. The check reads the certificate served on 443 for the
name, or through the server's own HTTPS port when that fails. With a
certificate and key of your own in `CADDY_TLS` (the first line names it
`own certificate`), it reads the one Caddy serves through the server's own
port, since a proxy in front serves another.

| Result | Meaning | Fix |
|---|---|---|
| FAIL `no certificate served` | Caddy has no certificate for the name | `harmony logs caddy`; Let's Encrypt needs DNS and ports 80/443 reaching the server |
| FAIL `served by Caddy's internal CA, not Let's Encrypt` | Issuance failed and Caddy fell back to its own CA | Check DNS and ports 80/443, then `harmony logs caddy` |
| FAIL under 7 days left | Renewal is failing | `harmony logs caddy` |
| WARN under 21 days left | Caddy renews 30 days ahead, so renewal is overdue | `harmony logs caddy` |
| FAIL `the certificate CADDY_TLS names does not cover it` | A certificate of your own lacks the name | A certificate with the name among its names (a wildcard covers one level) |
| FAIL under 7 days left, WARN under 21, with a certificate of your own | Caddy does not renew it | Replace the certificate and key `CADDY_TLS` names, then `docker compose restart caddy` |
| OK | Days left and issuer; with internal TLS, Caddy's internal CA | |

### Federation

Requests through the public URL, as other servers make them. A check that
fails publicly but answers through the server's own port reports
`answers on this server but not at URL from here`, with the cause when the
answer names one:

| Public answer | Cause | Fix |
|---|---|---|
| A redirect to the same URL | A proxy or tunnel connects to Caddy over HTTP, and Caddy redirects every such request to HTTPS: browsers report too many redirects | A Cloudflare Tunnel: route the hostname to `https://localhost:443`, from a cloudflared container on a network of its own `https://host.docker.internal:443` (with `--add-host=host.docker.internal:host-gateway`), with **Origin Server Name** and **No TLS Verify** ([Behind a Cloudflare Tunnel](/self-host/install#cloudflare-tunnel)). A proxied record: SSL/TLS encryption mode **Full** with internal TLS, **Full (strict)** with Let's Encrypt, never **Flexible** |
| Cloudflare 502 | A tunnel's request to the server failed; a cloudflared container on a Docker network of its own without `host.docker.internal` among its extra hosts is named: Docker on Linux resolves that name only through `--add-host=host.docker.internal:host-gateway` | The tunnel route, as above; for that container, the extra host `host.docker.internal:host-gateway`: in docker compose `extra_hosts` on its service, started by `docker run` a second connector of the same tunnel with `--add-host` (a token, or the first one's credentials file and arguments) before the first is removed |
| Cloudflare 521, 522, 523 | Cloudflare cannot connect to the server | Port 443 open at the firewall and forwarded by the router, or a tunnel |
| Cloudflare 525 | Caddy has no certificate for the name | `harmony logs caddy` |
| Cloudflare 526 | Full (strict) refuses Caddy's certificate | With internal TLS, mode **Full**; with Let's Encrypt, `harmony logs caddy` |
| Cloudflare 530 | A tunnel without a running connector, or a hostname the tunnel does not route | Start `cloudflared`; check the tunnel's public hostnames |
| Another proxy's 502, 503 or 504 | The proxy in front has no usable answer from Caddy | Its upstream for the name: `https://` the server, port 443, TLS server name the name; with internal TLS, certificate checks off or Caddy's root trusted |
| A 401 or 403 | An address allowlist or access rule in front refuses the request (Cloudflare's WAF or Bot Fight Mode included) | Let every address reach the name without a login: other servers and the apps call it |
| A redirect elsewhere | Usually a login in front of the instance, such as Cloudflare Access | Exempt the name from the login |
| Any other code | The proxy in front answers, not Caddy | The proxy must pass the name to the server's port 443 |
| No answer | The public URL does not reach the server from here | The domain's DNS, the firewall (80/443) or NAT |

For an answer of another proxy, the check's line carries its HTTP code and its
`Server` header when it sends one.

With internal TLS, a domain on a LAN is checked through the server's own port
only; one behind a proxy or tunnel (a public address that is not the server's)
is requested publicly first. A public request whose certificate the system's
roots refuse but Caddy's own root accepts reached the server's own Caddy. At a
loopback or private address (the domain resolves to the server here, through
`/etc/hosts` or the LAN), or at one the domain's public records do not hold,
the check passes, noting `answered by this server's own Caddy`. At an address
of the public records it FAILs: everyone who connects there gets the
certificate of Caddy's own CA, which browsers and other servers refuse; the fix
is a proxy or tunnel in front of that address, or Let's Encrypt. When the
public records hold the server's own public address, that address is requested
too; no answer there (a router without hairpin NAT) or another server's
certificate (a proxy of your own) leaves the result to the server's own port.
The public records are read over DNS-over-HTTPS; without an answer nothing
FAILs on them. `SETUP=lan` passes at any address, and `SETUP=tunnel` skips the
request to the server's own address.

With a certificate and key of your own, requests through the server's own port,
and public ones that reach a loopback or private address, pass whoever issued
it: the server need not trust a Cloudflare Origin CA or a company CA. The TLS
lines check that certificate. At a public address a certificate the system's
roots refuse FAILs with the reason, except with `SETUP=lan`.

| Check | Requests | Expects | Fix on failure |
|---|---|---|---|
| `webfinger` | `/.well-known/webfinger?resource=acct:ADMIN@DOMAIN` for the first admin | The admin's `subject`; WARN `skipped` without an admin | `harmony logs federation-server`; `harmony logs caddy` |
| `nodeinfo` | `/.well-known/nodeinfo` | A `links` list | `harmony logs federation-server`; `harmony logs caddy` |
| `instance-info` | `/api/federation/instance-info` | `supabaseUrl` equal to `https://db.DOMAIN` | The proxy must strip `/api/federation`; `PUBLIC_SUPABASE_URL` in `federation.env` must be `https://db.DOMAIN` |

### Services

| Check | Runs | Tests | Result and fix |
|---|---|---|---|
| `push` | always | `VAPID_PUBLIC_KEY` (87 characters), `VAPID_PRIVATE_KEY` (43) and `VAPID_SUBJECT` in `federation.env`, and the backend serving the public key at `/api/federation/push/vapid-key` | FAIL when missing: `bash configure.sh --non-interactive`, then `docker compose up -d`. FAIL when not served: `docker compose up -d federation-server`; `harmony logs federation-server` |
| `email` | always | `SMTP_HOST` in `supabase/.env` is set and accepts a TCP connection on `SMTP_PORT` (default 587) | WARN with no SMTP server: `harmony config`. WARN when unreachable: check the host and port; many VPS providers block outgoing 25 and 587 until asked |
| `auth` | always | `https://db.DOMAIN/auth/v1/health` answers 200 | FAIL: `harmony logs auth`; `harmony logs kong` |
| `auth linking` | always | `PROVIDER_LINKING_DOMAINS` in `supabase/.env` is comma-separated `provider=domain` pairs, the auth service runs with it, and while `ENABLE_EMAIL_AUTOCONFIRM=true` no provider joins accounts by address: neither one of your own on the sign-in page nor a built-in one the auth service has on (`GOTRUE_EXTERNAL_<ID>_ENABLED`, with a button or without) | FAIL when it does not parse (the auth service does not start): correct it, then `docker compose up -d auth`. WARN when the service runs an older value: `docker compose up -d auth`. WARN for a provider joining by address: `harmony auth linking ID --separate-accounts` for a built-in one, `harmony auth add-provider ID --separate-accounts` for your own |
| `signup limits` | always | The auth service runs the sign-up hook with `Sb-Forwarded-For` on, and `public.before_user_created_hook` exists | WARN when the service lacks them: `docker compose up -d auth`. FAIL without the function, as every sign-up then fails, and WARN while the migration has not run and sign-ups work without limits: `bash bootstrap.sh --migrations-only`. OK says whether the network and domain caps observe or refuse, or that an admin turned the limits off |
| `signup check` | always | With a captcha provider set: both keys, the `http` extension, and a dummy token sent to the provider from the database | OK when off, or when the provider accepts the secret key. WARN for a provider without both keys, a test key that passes any token, or sign-ups allowed unverified in the last 7 days. FAIL without the `http` extension, when the database cannot reach the provider on port 443, or when the provider refuses the secret key: asked sign-ups are then allowed unverified |
| `storage-backend` | always | What the storage container runs with: with `STORAGE_BACKEND=s3`, a bucket other than `stub`, the stack's own value, and both AWS keys | WARN when one is missing: set the [`STORAGE_S3_*` keys](/self-host/configuration#supabase-env) in `supabase/.env`, then `docker compose up -d storage`. Credentials of the host (an instance role) need no keys |
| `realtime` | always | A WebSocket upgrade at `wss://db.DOMAIN/realtime/v1/websocket` answers 101, on the server and through the public name (with internal TLS, as for the federation checks) | FAIL with the status on the server: 503, Realtime is down (`harmony logs realtime`); 401, `SUPABASE_ANON_KEY` differs from Kong's. FAIL through the public name only: with a cause the answer names, as for the federation checks; with no answer, DNS, the firewall (80/443) or NAT, as for the federation checks; with another status, that status, and a proxy in front must pass WebSocket upgrades |
| `bot-gateway` | bots on | `/bot-gateway/health` reports `"status": "ok"` through the public URL | FAIL: `harmony logs bot-gateway` |
| `discord` | Discord bridge hosting on | `BRIDGE_HOST_SECRET` is at least 32 characters and equal in `bot-gateway.env` and `discord-bridge.env`; `discord-bridge-host` runs | FAIL: `bash configure.sh --non-interactive`, then `docker compose up -d`; `harmony logs discord-bridge-host` |
| `matrix` | Matrix bridge hosting on | `MATRIX_BRIDGE_HOST_SECRET` in `bot-gateway.env` is at least 32 characters and equal to `BRIDGE_HOST_SECRET` in `matrix-bridge.env`; `matrix-bridge-host` runs | FAIL: `bash configure.sh --non-interactive`, then `docker compose up -d`; `harmony logs matrix-bridge-host` |
| `livekit` | voice on | `livekit.yaml` exists and holds `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` of `federation.env`; `LIVEKIT_URL` and `LIVEKIT_PUBLIC_URL` are set; `/api/livekit/health` reports healthy | FAIL for a key mismatch: delete `self-host/livekit.yaml`, run `bash configure.sh --non-interactive`, `docker compose up -d`. Otherwise `harmony logs livekit` |
| `signalling` | voice on | `https://live.DOMAIN` answers 200 | FAIL: `harmony logs caddy`; `harmony logs livekit` |
| `media tcp` | voice on | A TCP connection to the published 7881 on the public address | WARN: open 7881/tcp in the firewall and at the provider; test from another machine with `nc -vz ADDRESS 7881`. Behind a Cloudflare Tunnel, which carries no call media: forward 7881/tcp and 7882/udp at the router, or list a TURN relay under `rtc.turn_servers` |
| `media udp` | voice on | UDP cannot be probed; with `ufw` active, a rule allowing 7882/udp | WARN when `ufw` lacks it: `ufw allow 7882/udp`. OK reminds you to open it at the provider's firewall too |

### Security

These checks look for the traces of a known automated attack on exposed
Postgres, and for the exposure itself.
[Security checks](/self-host/troubleshooting#security) explains how to respond.

| Check | Tests | Result | Fix |
|---|---|---|---|
| `database` | Postgres answers | FAIL; the security checks are skipped | `harmony logs db` |
| `event triggers` | Every event trigger is one of Supabase's and calls Supabase's function: `graphql_watch_ddl`, `graphql_watch_drop`, `issue_graphql_placeholder`, `issue_pg_cron_access`, `issue_pg_graphql_access`, `issue_pg_net_access`, `pgrst_ddl_watch`, `pgrst_drop_watch`, `pgsodium_trg_mask_update` | FAIL, listing each other trigger with its function | Unless you made them: `DROP EVENT TRIGGER`, `DROP FUNCTION`, then check the roles and restore a backup older than them |
| `superusers` | Only `supabase_admin` is a superuser | WARN when `postgres` also is (it is not on the pinned image); FAIL for any other | For `postgres` on the pinned stack: `ALTER ROLE postgres NOSUPERUSER`. Others, unless you made them: `DROP ROLE` as `supabase_admin` |
| `login roles` | Only the stack's roles can log in: `authenticator`, `harmony_listener`, `pgbouncer`, `postgres`, `supabase_admin`, `supabase_auth_admin`, `supabase_functions_admin`, `supabase_read_only_user`, `supabase_replication_admin`, `supabase_storage_admin` | FAIL, listing the others | Unless you made them: `ALTER ROLE NAME NOLOGIN`, find how they appeared, then `DROP ROLE` |
| `functions` | No function body (outside extensions) creates or alters roles, mentions `superuser`, or uses `COPY ... PROGRAM`, `pg_read_server_files`, `pg_execute_server_program`, `lo_import` or `dblink_exec` | WARN, listing them | Read each (`\sf NAME` in psql); drop any you did not write |
| `extensions` | No untrusted procedural language, and none of `dblink`, `adminpack`, `file_fdw`, `plpython3u`, `plperlu`, `pltclu` | WARN, listing them | Unless you need them: `DROP EXTENSION NAME` |
| `jwt secret` | `app.settings.jwt_secret` is not a database default, and PostgREST does not set it per request | WARN for either | Database default: `bash bootstrap.sh --migrations-only`. PostgREST: `harmony update` (`supabase-overrides.yml` removes it) |
| `secrets` | `POSTGRES_PASSWORD`, `JWT_SECRET` and `DASHBOARD_PASSWORD` in `supabase/.env` are set and differ from Supabase's example values | FAIL, naming them | [Change them](/self-host/troubleshooting#change-supabase-s-example-secrets) |
| `jwt secret length` | `JWT_SECRET` has at least 32 characters | WARN | [Change it](/self-host/troubleshooting). Below 32, PostgREST stays on `v12.2.12` |
| `published` | No container of this stack publishes 5432, 6543, 54322, 8000, 8443, 4000 or 6379 beyond 127.0.0.1 | FAIL, naming them | Remove those `ports:` entries from the compose files, then `docker compose up -d` |
| `other containers` | The same ports, for containers outside this stack | WARN, naming them | Bind them to 127.0.0.1 or stop them: Docker-published ports bypass `ufw` |
| `reachable` | Those ports are closed on the server's public IPv4 and IPv6 address, tried from the server | WARN when the public address is unknown; FAIL, naming each open port and its owner | Unpublish or stop them, and block them at the provider's firewall |

### Versions

| Check | Tests | Result | Fix |
|---|---|---|---|
| `release` | `HARMONY_VERSION` against the latest GitHub release (not run with `--offline`) | WARN when GitHub is unreachable; WARN when a newer release exists; OK on `edge` | `harmony update` |
| `gotrue` | The auth service's image against `GOTRUE_IMAGE`'s minimum (the Supabase stack's own `supabase/gotrue` image when newer) | WARN when the service runs an older one | `bash configure.sh --non-interactive` (sets `GOTRUE_IMAGE`), then `docker compose up -d auth` |
| `storage` | The storage service's image against `STORAGE_IMAGE`'s minimum, the same way | WARN when the service runs an older one | `bash configure.sh --non-interactive` (sets `STORAGE_IMAGE`), then `docker compose up -d storage` |
| `realtime` | The realtime service's image against `REALTIME_IMAGE`'s minimum, the same way | WARN when the service runs an older one | `bash configure.sh --non-interactive` (sets `REALTIME_IMAGE`), then `docker compose up -d realtime` |
| `supabase` | The Supabase stack's commit (`supabase/.harmony-supabase-ref`) against the commit `configure.sh` pins | WARN when they differ | `harmony backup`, then `bash configure.sh --refresh-supabase && docker compose up -d` |

## harmony backup

```text
harmony backup [--no-storage] [--label TEXT]
```

Writes `self-host/backups/YYYYmmdd-HHMMSS[-TEXT]/` with the database, the
database roles, the configuration files and the Vault key, and the uploads.
It starts the database alone first when it is not running.
[Backups](/self-host/update-backup#back-up-an-instance) lists the contents.

A backup leaves at least 1 GB free on the filesystem of `self-host/backups`:
below it Postgres cannot start and Redis cannot write.

- With less than 1 GB free it refuses before it starts anything.
- It refuses when the newest backup's dump plus the uploads would not leave
  1 GB free, and names the sizes.
- A dump or upload archive that brings free space below 1 GB is stopped.

Each refusal says where space comes from: `harmony repair` (container logs),
old backups, `docker image prune`, and `--no-storage` when the uploads do not
fit.

| Option | Effect |
|---|---|
| `--no-storage` | Leaves out the uploads (`storage.tar`) |
| `--label TEXT` | Appends `-TEXT` to the directory name; characters other than letters, digits, `.`, `_` and `-` become `-` |

Exit status: 0 with `Backup: DIRECTORY (SIZE)`. 1 on a failure. A failed
backup deletes what it wrote, and stops the database again when it started it.
When Postgres does not become ready within 240 s on a disk with less than 1 GB
free, the error says the disk is full.

## harmony repair

```text
harmony repair
```

Brings an instance back after its disk filled:

1. Empties container logs over 100 MB and prints the space freed. Only a
   container created without [log rotation](/self-host/docker-compose#container-logs)
   has one.
2. Stops with `free space first` when less than 1 GB is still free where
   `self-host/` lives or in Docker's data directory. Postgres cannot start on a
   full disk.
3. When `redis` restarts, has stopped or is unhealthy, checks its append-only
   file with `redis-check-aof`. A damaged file is copied to
   `appendonlydir.damaged-TIME` in the `redis-data` volume, then truncated at
   the first command Redis cannot read (`redis-check-aof --fix`). The commands
   after it are lost. When the base file itself cannot be mended, Redis starts
   empty: queued federation deliveries, caches and presence are lost, and the
   database keeps everything else. Once Redis is healthy, `federation-server`,
   `federation-worker` and `livekit` restart and connect to it.
4. Runs `docker compose up -d` and prints the services' status.
5. Once the database is healthy, points scheduled jobs on the instance's own
   database at its port (`public.cron_local_port_repair()`). A restore from an
   install whose Postgres listened on another port leaves every job failing.
   `harmony update` and `harmony restore` do the same.

Nothing else is deleted. Exit status: 0 once the stack is started, even when
Redis stays unhealthy (a warning says so); 1 when the disk is still full.

## harmony restore

```text
harmony restore <backup> [--yes]
```

Replaces the database, and the configuration and uploads when the backup
holds them. The current database and uploads move aside first.
[Restore](/self-host/update-backup#restore-a-backup) describes the steps.

| Argument or option | Effect |
|---|---|
| `<backup>` | A backup directory, a tar archive of one, or a bare `.dump` file (database only) |
| `--yes`, `-y` | No confirmation prompt |

Without `--yes` it shows what it replaces and asks; without a terminal it
stops with `restore replaces the running instance's data; pass --yes to
confirm`. A backup without `config.tar` needs an installed instance. Exit
status: 0 with `Restore complete.`, 1 on a failure, naming the moved-aside
data.

## harmony status

```text
harmony status
```

Prints the instance URL, then:

| Line | Shows |
|---|---|
| `code` | `git describe` of the checkout and its branch, or `detached` |
| `images` | `HARMONY_VERSION`, with `(built from this checkout)` when building locally |
| `profiles` | `COMPOSE_PROFILES`: `voice`, `bots`, `discord`, `logs`, or `(none)` |
| `register` | The registration policy |
| `backup` | The newest backup's directory name, or `none` |

followed by a table of the services with their status and image.

## harmony logs

```text
harmony logs [service ...] [-n N] [--no-follow]
```

Shows the last lines of the named services' logs and follows them (Ctrl+C
stops). Without a service, all of them.

| Argument or option | Effect |
|---|---|
| `service` | A Compose service: `caddy`, `web`, `federation-server`, `federation-worker`, `redis`, `livekit`, `bot-gateway`, `discord-bridge-host`, `matrix-bridge-host`, `db`, `auth`, `rest`, `realtime`, `storage`, `imgproxy`, `kong`, `meta`, `studio`, `analytics`, `vector` |
| `federation` | `federation-server` and `federation-worker` |
| `supabase` | `db`, `auth`, `rest`, `realtime`, `storage` and `kong` |
| `-n N` | Lines of history per service, default 200 |
| `--no-follow` | Print and exit |

## harmony admin create

```text
harmony admin create [--email E] [--username U] [--password P] [--display-name N]
```

Creates an instance admin the way the app creates any account: the account
with its address confirmed, then its profile, then its federation keys. An
existing account becomes an admin.

| Option | Effect | When absent |
|---|---|---|
| `--email E` | The account's email | `HARMONY_ADMIN_EMAIL`, else asks (default: `ADMIN_EMAIL` in `.env`) |
| `--username U` | 3 to 24 characters of `a-z`, `0-9`, `_`, not a [reserved name](/use/getting-started#set-up-your-profile) | `HARMONY_ADMIN_USERNAME`, else asks (default: the email's local part, or `owner` when that is shorter than 3 or reserved) |
| `--password P` | 8 characters or more | `HARMONY_ADMIN_PASSWORD`, else asks twice; empty generates one |
| `--display-name N` | The profile's display name | the username |

| Account state | Result |
|---|---|
| No account with that email | Created with the given or generated password; a generated one is shown once, as for `reset-password` |
| Account and profile exist | Made an admin; the password stays as it is, even with `--password` |
| Account exists, profile never created | Takes the given or generated password, gets its profile, made an admin |

It fails with `the username U belongs to another account` when another local
profile has the username, with `the username U is reserved` for a reserved name, and needs the `federation-server` container running
and the instance domain set (`bash bootstrap.sh`).

## harmony admin reset-password

```text
harmony admin reset-password (--email E | --username U) [--password P]
```

Sets a new password on any local account, found by email or username, and
confirms that it signs in. Without either option it asks for the email
(default: `ADMIN_EMAIL` in `.env`). Without `--password` it asks twice, without
echoing; an empty answer generates one. It fails with `no such account` when
nothing matches.

A generated password is never written to the command's output. In a terminal
it is shown on the terminal's alternate screen, which keeps no scrollback,
until you press Enter; Ctrl-C clears it too and stops the command. Without a
terminal (a script, a pipe), or with `HARMONY_NONINTERACTIVE=1`, it goes to
`self-host/.secret-<date>-<time>-<pid>` (`~/harmony-secret-XXXXXX` when
`self-host/` is not writable), readable by your user only, and only that path
is printed: delete the file once the password is stored. With neither, the
command stops before the password changes. `--password` puts the password in
your shell history; the prompt does not.

## harmony admin invite

```text
harmony admin invite <email> [--send]
```

Creates a single-use invitation for the address, as **Invites** in the admin
panel does. The link opens `https://DOMAIN/reset-password?invite=1&token_hash=…`,
where the person chooses a password and then a username. Opening it uses
nothing up, so a link preview or mail scanner that opens it first leaves it
working; the token is spent when the password is submitted. It expires 24 hours
after it is made, unless the sign-in service sets `GOTRUE_MAILER_OTP_EXP`.

| Option | Effect |
|---|---|
| none | Prints the link; send it yourself |
| `--send` | Emails the invitation. Needs SMTP; without it, the command stops with `--send needs SMTP (harmony config); without it, send the printed link yourself` |

An address whose account exists stops the command with `an account with the
address … exists; nothing was created`. An address already invited gets a new
link, and the one before stops working. An invitation whose
`/auth/v1/verify` link was opened without a password being chosen stays open,
and the command makes it a new link; with `--send` it stops and asks you to run
it without `--send`. The invitation is listed in the admin
panel under **Invites**, invited by **Command line**; on a database not yet
updated, the command warns that it was not recorded, and the panel lists it
as made outside Harmony.

## harmony registration

```text
harmony registration [open | invite | closed]
```

Sets who can create an account with an email address. Without an argument it applies
`REGISTRATION` from `.env` (default `open`). `invite-only` is accepted for
`invite`.

| Policy | Email sign-up | `open_registration` |
|---|---|---|
| `open` | anyone | `true` |
| `invite` | invited addresses only, through `harmony admin invite` or the admin panel's **Invites** | `false` |
| `closed` | no one; invitations still work | `false` |

A sign-in provider follows the policy unless `harmony auth sign-up` gives it a
rule of its own.

It writes `REGISTRATION` to `.env`, the policy to `instance_config.registration_policy`
and `open_registration`, then `DISABLE_SIGNUP` to `supabase/.env`, and recreates
the auth service when `DISABLE_SIGNUP` changed. The sign-up hook applies the policy.
`DISABLE_SIGNUP` is the auth service's own switch: on, it refuses every new account,
a sign-in provider's included. It is off for every policy where the auth service runs
the sign-up hook and the database's hook applies the policy, and on for `invite` and
`closed` otherwise. `harmony update` makes the same move once both hold. `open` stops
with `no admin exists yet; create one first (harmony admin create), then open
registration` while there is no admin.

## harmony auth

```text
harmony auth providers
harmony auth add-provider ID [--name N] (--issuer URL [--discovery-url URL] [--userinfo | --id-token] |
                             --authorize-url URL --token-url URL --userinfo-url URL)
                             [--client-id C] [--client-secret-file FILE|-] [--scopes "S ..."]
                             [--icon URL] [--email-optional | --require-email] [--no-pkce | --pkce]
                             [--separate-accounts | --link-existing-accounts [--provider-verifies-email]]
harmony auth remove-provider ID
harmony auth linking PROVIDER (--separate-accounts | --link-existing-accounts [--provider-verifies-email])
harmony auth sign-up PROVIDER (--follow-registration | --open | --domains D[,D...])
```

Sign-in through an OpenID Connect or OAuth 2.0 provider you run, such as
Authentik or Keycloak. [OAuth sign-in](/self-host/oauth#your-own-identity-provider)
walks through it.

`providers` lists the built-in providers (`discord`, `github`, `google`, `twitch`, and
any other the auth service has on), whether the auth service has each on, and
what a first sign-in does with an existing account that has the same address
(**EXISTING ACCOUNTS**: `separate`, `by address`, or `shared: NAME`), and whom a
first sign-in makes a new account for (**NEW ACCOUNTS**: `as registration`, `anyone`
or `at DOMAINS`; see `sign-up` below). Then it
lists your own providers the same way, with where the sign-in service reads
each person's address and name (**ADDRESS FROM**: `userinfo` or `ID token`),
whether the sign-in page shows them, and the redirect (callback) URL to
register with them,
`API_EXTERNAL_URL/auth/v1/callback`. It warns about buttons whose provider the
auth service no longer has, and about providers on that join accounts by
address while `ENABLE_EMAIL_AUTOCONFIRM=true`.

`add-provider` creates the provider `custom:ID`, or updates it when it exists,
and puts its button on the sign-in page. `ID` is 1 to 43 characters of `a-z`,
`0-9` and `-`. With `--issuer`, it fetches the issuer's discovery document
first, refuses the provider when it cannot or when the document's `issuer`
differs, and stores the document's authorization, token and userinfo
endpoints: the auth service reads each person from userinfo
([ID token or userinfo](/self-host/oauth#id-token-or-userinfo)).

| Option | Effect |
|---|---|
| `--name N` | Button text: **Continue with N**. Required for a new provider |
| `--issuer URL` | OIDC: the issuer, exactly as the provider's discovery document states it. Endpoints come from `URL/.well-known/openid-configuration` |
| `--discovery-url URL` | OIDC: the discovery document lives elsewhere |
| `--id-token` | With `--issuer`: the auth service reads the person from the ID token instead of userinfo. Amazon Cognito issuers need no option: their userinfo cannot be read, so they always read the ID token, and `--userinfo` is refused |
| `--userinfo` | Switches a provider that reads the ID token to userinfo; needs the client secret |
| `--authorize-url`, `--token-url`, `--userinfo-url` | OAuth 2.0 without discovery: all three for a new provider |
| `--client-id C` | Client ID the provider issued. Required for a new provider |
| `--client-secret-file FILE` | Reads the client secret from `FILE`; `-` reads standard input |
| `--scopes "S ..."` | Space-separated. With `--issuer` the default is `openid email profile`, and `openid` is always added |
| `--icon URL` | `https://` image shown on the button; without it, a key |
| `--email-optional` | Accepts accounts the provider gives no address; `--require-email` undoes it |
| `--no-pkce` | For a provider without PKCE; `--pkce` undoes it |
| `--separate-accounts` | A first sign-in makes a new account, even when an account has the same address. The default for a new provider |
| `--link-existing-accounts` | A first sign-in joins the account that has the same verified address. Refused while `ENABLE_EMAIL_AUTOCONFIRM=true` unless `--provider-verifies-email` is given too |
| `--provider-verifies-email` | With `--link-existing-accounts`: states that the provider hands out no address it has not checked |

Without `--client-secret-file`, the secret comes from
`HARMONY_OAUTH_CLIENT_SECRET`, or else from a hidden prompt; empty keeps the
stored secret of an existing provider. A URL option must start with
`https://`. An update keeps what the provider reads unless `--userinfo` or
`--id-token` says otherwise. A change makes the provider again under the same
id, with its button, settings and accounts, so it needs the client secret;
when the auth service refuses the new form, the old one is put back.

The two account options write `PROVIDER_LINKING_DOMAINS` in
`supabase/.env` (`custom:ID=custom:ID` keeps the provider apart) and recreate
the auth service before the provider is saved. An update without either
keeps the provider's setting. See
[First sign-in and existing accounts](/self-host/oauth#first-sign-in-and-existing-accounts).

`remove-provider` deletes the provider and its button, then its entries in
`PROVIDER_LINKING_DOMAINS` and in the sign-up rules. An account that signed in only through it has no
way in: one the provider joined by address gets a password with
`harmony admin reset-password`; one it kept apart signs in only through the
provider, so adding the provider back under the same id restores it.

`linking` sets what a first sign-in through a built-in provider (`github`,
`google`, `twitch`, or another the auth service supports) does with an
existing account that has the same address. `--separate-accounts` writes
`PROVIDER=PROVIDER` to `PROVIDER_LINKING_DOMAINS`: a new account every time.
`--link-existing-accounts` writes `PROVIDER=default`: the account with the
same verified address is joined. It is refused while
`ENABLE_EMAIL_AUTOCONFIRM=true` unless `--provider-verifies-email` is given,
and for `github` it is refused even then: GitHub hands the auth service every
address on the account, unverified ones included. A change recreates the auth
service. `configure.sh` keeps the built-in providers apart while addresses
are confirmed automatically and leaves an entry written here alone; see
[Existing accounts](/self-host/oauth#existing-accounts).

`sign-up` sets whom a first sign-in through a provider makes a new account for.
`PROVIDER` is a built-in provider (`discord`, `google`, ...) or your own, with or
without `custom:`. People who already have an account sign in whatever the rule.

| Option | New accounts through the provider |
|---|---|
| `--follow-registration` | As `harmony registration` allows email sign-up. The default |
| `--open` | Anyone the provider signs in, while registration is `invite` or `closed` too |
| `--domains D[,D...]` | Addresses the provider reports as verified at a listed domain or a subdomain of one; `myschool.edu` admits `cs.myschool.edu`, not `evilmyschool.edu`. Also limits the provider while registration is `open` |

Use `--open` for an identity provider only your people have accounts at; with a
public service such as Discord or Google it opens the instance to everyone there.
The rule is stored in `instance_config.signup_providers`, which the admin panel's
**Invites** tab also edits. When the auth service's switch still refuses every new
account, `sign-up` hands registration to the sign-up hook first (as
`harmony registration` does), or says why it cannot.

Messages from the auth service come through as they are, for example
`adding the provider failed (HTTP 400: URL cannot resolve to private network
addresses)`; [Troubleshooting](/self-host/oauth#troubleshooting-your-own-provider)
explains them.

## harmony config

```text
harmony config
```

Asks the configuration questions again, with the current answers as
defaults, and applies them:

| Question | Notes |
|---|---|
| Public domain for your instance | Changing it rewrites every URL derived from it; accounts other servers already know keep the old domain in their ids |
| Instance display name | |
| Admin email | Let's Encrypt and Web Push contact |
| How will people reach this server? | `1` its own public IP, Let's Encrypt; `2` a Cloudflare Tunnel; `3` this network only. `2` and `3` use Caddy's local CA. Offers the configured kind; see [the installer's question](/self-host/install#the-questions) |
| Enable voice/video? | LiveKit; needs the `live.` record, UDP 7882 and TCP 7881 |
| Which bridges should this instance run? | `none`, `discord`, `matrix` or `both`; a bridge turns the bot gateway on. See [harmony bridges](#harmony-bridges) |
| Enable the bot gateway? | Asked with `none`. Bots, and bridges people run themselves |
| Run Supabase log collection? | Logflare and vector; see [Log collection](/self-host/#log-collection) |
| Registration | `open`, `invite` or `closed` |
| Configure outgoing email (SMTP) now? | Then SMTP host, port, username, password (empty keeps the current one) and sender address |

Then it removes the container of each service turned off (`livekit`,
`bot-gateway`, `discord-bridge-host`, `matrix-bridge-host`, `analytics`, `vector`), pulls images,
runs `docker compose up -d`, and re-applies the registration policy when an admin
exists. It ends with `Configuration applied. Check it: harmony doctor`.

It needs a terminal; without one it stops with `harmony config asks
questions; for scripted changes run: HARMONY_...=... bash configure.sh
--non-interactive`. A scripted change, in `self-host/`:

```bash
HARMONY_VOICE=n bash configure.sh --non-interactive
docker compose --profile voice rm -sf livekit   # a service turned off keeps running otherwise
docker compose up -d
harmony registration
```

### Upload ceiling

```text
harmony config --upload-ceiling [SIZE]
```

Sets the largest file storage accepts, the ceiling of every upload limit in
**Config** → **Uploads**: writes `FILE_SIZE_LIMIT` in `supabase/.env`, runs
`docker compose up -d storage` so storage restarts with it, and writes the
same number into `instance_config.upload_ceiling_bytes`. `SIZE` is bytes, or a
number followed by `MB` or `GB` (1 MB is 1,048,576 bytes), from 1 MB to 5 TB.
Without `SIZE` it prints the current ceiling. Upload limits above a lowered
ceiling are named in a warning; they count as the ceiling until changed. It
needs no terminal. See [Upload limits](/self-host/configuration#upload-limits).

```bash
harmony config --upload-ceiling 2GB
```

## harmony analytics

```text
harmony analytics [on | off [--delete-logs]]
```

Turns Supabase's log collection, Logflare (`analytics`) and `vector`, on or
off: sets `ENABLE_ANALYTICS` and the `logs` profile in `.env`, then starts
both containers, or stops and removes them. Without an argument it prints
whether they run and the size of the logs they stored. It needs no terminal.
See [Log collection](/self-host/#log-collection) for what it costs.

| Argument or option | Effect |
|---|---|
| `on` | `docker compose up -d analytics vector` |
| `off` | `docker compose --profile logs rm -sf analytics vector`. Removed rather than stopped: a stopped container with a restart policy reads as a failure to monitors |
| `--delete-logs` | With `off`: empties the `_analytics` schema of the `_supabase` database, where Logflare keeps the logs and its own tables, and drops its publication `logflare_pub`; Logflare recreates both at its next start. Drops Logflare's replication slots (`cainophile_…`) and runs `CHECKPOINT`, which releases the write-ahead log they held. Prints the space freed |

`harmony config` asks the same question; `HARMONY_ANALYTICS=y` or `n` sets
it for `configure.sh`. On an instance that never answered it, `harmony config`,
`harmony install` and `harmony update` default it to `n` and delete the
stored logs.

## harmony studio

```text
harmony studio [on | off]
```

Turns Supabase Studio, the database browser, on or off: sets `ENABLE_STUDIO` and
the `studio` profile in `.env`, then starts `studio` and `meta`, or stops and
removes them. Without an argument it prints whether it runs. It is off on a new
instance, and an update turns it off on an instance that never chose it.

While it runs, Studio is public at `https://DB_DOMAIN`, with one shared password
(`DASHBOARD_PASSWORD`) and no limit on guesses, and that password reaches the whole
database. Turn it on when you need it and off afterwards. Harmony does not use
Studio or `meta`: the app, the federation backend and every `harmony` command
work without them.

## harmony bridges

```text
harmony bridges
harmony bridges add discord | matrix | both
harmony bridges remove discord | matrix [--delete-data] [--yes]
```

The chat bridges this instance runs for its communities. Without an argument it prints
whether the bot gateway and each bridge host run, how many communities' bridges run there,
and which of them the admin panel offers. It needs no terminal, except that `remove` asks
before it stops communities' bridges.

| Command or option | Effect |
|---|---|
| `add discord`, `add matrix`, `add both` | Turns the bot gateway on if it is off, writes the host's secret and starts `discord-bridge-host`, `matrix-bridge-host`, or both. Images already present are not updated. Communities see a bridge once you offer it in **User settings** → **Instance admin** → **Config** → **General**, under **Discord bridge** or **Matrix bridge**; see [Hosting Discord bridges](/self-host/discord-bridges) and [Hosting Matrix bridges](/self-host/matrix-bridges) |
| `remove discord`, `remove matrix` | Says how many communities' bridges stop and asks, turns that bridge's two offers in the admin panel off, and removes the container and its secret. Communities keep their bridges' settings, and the host's volume stays. The other bridge and the bot gateway stay on |
| `--delete-data` | With `remove`: also deletes the host's volume, `harmony_discord-bridge-data` or `harmony_matrix-bridge-data` |
| `--yes` | With `remove`: does not ask. Without a terminal, `remove` needs it when communities' bridges run there, when the database does not answer, and with `--delete-data` |

Bots and the bridges people run themselves need the bot gateway alone: `harmony config`,
or `HARMONY_BOTS=y` for `configure.sh`.

## harmony version

```text
harmony version
```

Prints `git describe` of the checkout, then the image tag
(`HARMONY_VERSION`).

## harmony help

`harmony`, `harmony help`, `harmony -h` and `harmony --help` print the
usage.

## Scripts behind the commands

Each command is a thin layer over a script in `self-host/`. Run them from
there (`cd /opt/harmony/self-host`) for steps the command does not expose.

| Script | Behind | Direct use |
|---|---|---|
| `install.sh` | `harmony install` | `bash install.sh [--dir DIR] [--ref REF] [--non-interactive]` |
| `update.sh` | `harmony update` | `HARMONY_REF=REF bash update.sh` |
| `doctor.sh` | `harmony doctor` | `bash doctor.sh [--offline]` |
| `backup.sh` | `harmony backup`, `harmony restore` | `bash backup.sh create [--no-storage] [--label TEXT]`; `bash backup.sh restore <backup> [--yes]` |
| `admin.sh` | `harmony admin`, `harmony registration` | also `bash admin.sh has-admin`: exit status 0 when a local admin exists |
| `configure.sh` | `harmony config`, and every install, update and restore | see below |
| `bootstrap.sh` | install, update and restore | see below |
| `lib.sh`, `linking.sh` | | Shared helpers; sourced, never run |

### configure.sh

```text
bash configure.sh [--non-interactive | --refresh-supabase]
```

Writes `.env`, `federation.env`, `bot-gateway.env`, `discord-bridge.env`, `matrix-bridge.env`,
`livekit.yaml` and `supabase/.env`, and fetches the upstream Supabase stack
into `supabase/` when it is absent. It never starts or touches the running
stack; `docker compose up -d` applies its changes.

Re-running merges: a key already present keeps its value and a missing key
is added. Secrets of an existing install are never regenerated; values
derived from the domain are rewritten only when the domain changes. A new
`supabase/.env` has sign-up disabled until `harmony registration` runs.
While `ENABLE_EMAIL_AUTOCONFIRM=true`, and on the run that sets up SMTP, each
built-in sign-in provider without an entry in `PROVIDER_LINKING_DOMAINS` gets
`PROVIDER=PROVIDER`; see [Existing accounts](/self-host/oauth#existing-accounts).

| Option | Effect |
|---|---|
| `--non-interactive` | Answers from the environment (also the case without a terminal) |
| `--refresh-supabase` | Fetches `supabase/` again at `SUPABASE_REF`, keeping the answers; never touches the database or uploads, and refuses a stack whose Postgres major version differs from the database's |
| `-h`, `--help` | Prints its built-in help |

| Environment variable | Effect |
|---|---|
| `HARMONY_DOMAIN`, `HARMONY_INSTANCE_NAME`, `HARMONY_ADMIN_EMAIL`, `HARMONY_SETUP`, `HARMONY_TLS`, `HARMONY_VOICE`, `HARMONY_BOTS`, `HARMONY_DISCORD`, `HARMONY_MATRIX`, `HARMONY_ANALYTICS`, `HARMONY_REGISTRATION`, `HARMONY_DB_DOMAIN`, `HARMONY_LIVEKIT_DOMAIN`, `HARMONY_SMTP_HOST`, `HARMONY_SMTP_PORT`, `HARMONY_SMTP_USER`, `HARMONY_SMTP_PASS`, `HARMONY_SMTP_SENDER` | Answers, as for the [installer](/self-host/install#scripted-installs); each defaults to the configured value. SMTP changes only when `HARMONY_SMTP_HOST` is set |
| `HARMONY_VERSION` | Image tag; default from the checkout: `X.Y.Z` at tag `vX.Y.Z`, otherwise `edge` |
| `HARMONY_BUILD` | `1` builds Harmony's images from the checkout (`docker-compose.build.yml`); `0` returns to published images |
| `HARMONY_HTTP_PORT`, `HARMONY_HTTPS_PORT` | `[address:]port` Caddy publishes for 80 and 443 |
| `SUPABASE_REF` | Commit, tag or branch of the upstream Supabase stack; default the pinned commit |
| `SUPABASE_REPO` | Git URL of the Supabase repository |

### bootstrap.sh

```text
bash bootstrap.sh [--migrations-only]
```

Applies each pending file of `db_schema/migrations/` in version order and
records it in `supabase_migrations.schema_migrations`, the ledger the
Supabase CLI also reads. A file that loses a deadlock (SQLSTATE `40P01`) or
waits past its lock timeout (`55P03`), as under the traffic of a running
instance, runs again from its start, five times in all, after 2, 4, 8 and
16 seconds, each with a line such as `20261203100001_forum_channels.sql:
deadlock (40P01); try 2 of 5 in 2 s`. Any other error, or the fifth such
failure, leaves the file unrecorded and stops the run, leaving the database
at the last file that succeeded; the failed one may be partly applied, and
running it again completes it. It then removes the
JWT secret from the database settings (`app.settings.jwt_secret`) unless a
function reads it, and reloads PostgREST's schema cache.

On every run it also copies `FILE_SIZE_LIMIT` from `supabase/.env`
(`52428800` when absent) into `instance_config.upload_ceiling_bytes`.

Without `--migrations-only` it also creates or updates the
`harmony_listener` role from `__LISTENER_PW` in `federation.env`, and on a
new database (domain still `localhost`) writes the domain and instance name
into `instance_config`.

It needs the Realtime and Storage services of the Supabase stack running.
Both build their schemas through their own migrations after Postgres starts:
Realtime once its health check first passes, storage-api when it starts.
Before the first file, `bootstrap.sh` waits up to 300 s, in total, for
Realtime to report healthy (when it belongs to the database container's
Compose project) and for `realtime.messages` (partitioned), `realtime.send`
and the `storage.buckets` columns storage-api adds; past that it stops with
`still missing after 300 s: …`. A database whose schemas are complete passes
at once.

| Environment variable | Effect |
|---|---|
| `SUPABASE_DB_CONTAINER` | The Postgres container; default the stack's `db` service, else `supabase-db` |

### update.sh

| Environment variable | Effect |
|---|---|
| `HARMONY_REF` | Target tag, branch or commit (`harmony update --version` sets it) |
| `HARMONY_REMOTE` | Git remote, default `origin` |
| `HARMONY_SKIP_BACKUP=1` | No backup before migrating, and no old update backup deleted |
| `HARMONY_KEEP_UPDATE_BACKUPS=N` | Update backups kept of each kind, default 5; `0` keeps all. Also read from `.env` |

Nothing in it deletes volumes, data directories or any backup other than its
own past the number kept.

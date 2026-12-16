---
title: Troubleshooting
description: Causes and fixes for common problems on a self-hosted Harmony instance, the messages of its installer and harmony command, and its security checks.
---

# Troubleshooting

This page lists problems on a self-hosted instance with their causes and
fixes: symptoms first, then the messages the installer and the `harmony`
command print, then what a failing security check means. Messages are
quoted as the scripts print them; `…` stands for a variable part.

## Start here

```bash
harmony doctor            # every check, each with a fix
harmony status            # versions, profiles, container states
harmony logs SERVICE      # one service's log; federation, supabase for groups
```

[The harmony command](/self-host/cli#harmony-doctor) describes every check
`harmony doctor` runs.

## Symptoms

| Symptom | Likely cause | Fix |
|---|---|---|
| The installer says a port is in use | Another web server holds 80 or 443 | `ss -ltnp 'sport = :80'` names it. Stop and disable it (`systemctl disable --now nginx apache2`), or [put Caddy behind it](/self-host/docker-compose#behind-another-reverse-proxy) |
| The browser shows a certificate error | A record missing or pointing elsewhere, an AAAA record that does not match, or ports 80 and 443 closed to the internet, so Let's Encrypt cannot validate | The DNS and TLS rows of `harmony doctor`, then `harmony logs caddy` |
| The browser says too many redirects | A Cloudflare Tunnel hostname routed to `http://localhost:80`, or a proxied record under SSL/TLS mode Flexible: Cloudflare connects over HTTP, and Caddy redirects every such request to the same URL over HTTPS | Route the tunnel hostname to `https://localhost:443`, from a cloudflared container `https://host.docker.internal:443` ([Behind a Cloudflare Tunnel](/self-host/install#cloudflare-tunnel)), or set the mode to Full (Full (strict) with Let's Encrypt); the Federation rows of `harmony doctor` name it |
| On a LAN install, browsers warn about the certificate | Devices do not trust Caddy's own certificate authority | Install its root certificate on each device; see [Install on a LAN](/self-host/install#install-on-a-lan) |
| The page loads, sign-in fails | The `db.` record missing or pointing elsewhere, or the auth service down | The `auth` row and the DNS rows of `harmony doctor`; `harmony logs auth` |
| Right after an update, sign-in or uploads fail with 502 until the stack restarts or 10 minutes pass; `harmony logs kong` shows `connect() failed` to an address the service no longer has | Kong kept the address `auth` or `storage` had before the update recreated it, for the 600 seconds of Docker's DNS answer. The stack's Kong has `KONG_DNS_VALID_TTL: 5`, which bounds that to seconds | `docker compose restart kong` in `self-host/` |
| Nobody can create an account | Registration is `invite` or `closed`, or no admin exists yet (sign-up stays closed until one does) | `harmony registration open`; `harmony admin create` first when there is no admin |
| Sign-in through your own provider refuses new people while registration is closed | The provider follows registration | `harmony auth sign-up ID --open`, or `--domains example.edu` for your own addresses ([New accounts per provider](/self-host/oauth#new-accounts-per-provider)) |
| Other servers cannot find your users | Federation endpoints unreachable from outside | The Federation rows of `harmony doctor`; `harmony logs federation` |
| Messages and posts reach other servers late | No `harmony_listener` role: the worker logs `No listener DB connection set` and picks jobs up through a 60-second sweep | `bash bootstrap.sh && docker compose restart federation-worker` in `self-host/` |
| Calls connect but nobody hears anything | UDP 7882 or TCP 7881 blocked at a firewall, or LiveKit announcing a wrong address | The `media tcp` and `media udp` rows of `harmony doctor`; `harmony logs livekit`; [Voice and video](/self-host/voice) |
| Password reset emails never arrive | No SMTP server, or the provider blocks outgoing 25 and 587 | The `email` row of `harmony doctor`; `harmony logs auth`; [Email](/self-host/email) |
| Push notifications never arrive | VAPID keys missing or not served | The `push` row of `harmony doctor`; [Push notifications](/self-host/push) |
| The proxy answers 502 | The federation server is down or unhealthy | `docker compose ps` (it reports `healthy` once `/health` answers 200); `docker exec harmony-caddy wget -qO- http://federation-server:3001/health`; `harmony logs federation-server` |
| A new install stops at `Realtime (…) is restarting/unhealthy after 300 s`; `harmony logs db` shows `Permission denied` on a file in `/docker-entrypoint-initdb.d/` | Supabase's init scripts were written under a umask of 077 or 027 and left private, and Postgres could not read them when it created the database | See [A restrictive umask](#umask) |
| Services restart in a loop; `docker compose ps` shows `Exited (137)` | The kernel killed them for lack of memory | Add swap or memory; the `memory` row of `harmony doctor` |
| The disk fills; a file under `/var/lib/docker/containers/` is gigabytes, typically `supabase-kong`'s `*-json.log` | The container was created without [log rotation](/self-host/docker-compose#container-logs), before 1.9.9, and keeps every line; Kong writes one per request. The `logs` and `log rotation` rows of `harmony doctor` name them | See [After the disk filled](#disk-full) |
| After a full disk, `harmony logs redis` shows `Bad file format reading the append only file appendonly.aof.N.incr.aof` and Redis restarts in a loop | A write to Redis's append-only file was cut short. The `redis file` row of `harmony doctor` names the file | `harmony repair`; see [After the disk filled](#disk-full) |
| `harmony backup` stops with `Postgres did not become ready within 240 s` | Postgres cannot start on a full disk: crash recovery writes to `pg_wal` first (`could not write to file "pg_wal/xlogtemp.N": No space left on device` in `harmony logs db`) | See [After the disk filled](#disk-full) |
| The disk fills; most of the database is the `_supabase` database or the write-ahead log (`supabase/volumes/db/data/pg_wal`) | [Log collection](/self-host/#log-collection) stores every request and deletes none, and its replication slot holds up to 4 GB of write-ahead log. The `stored logs`, `logflare slot` and `log collection` rows of `harmony doctor` warn above 1 GB | `harmony analytics off --delete-logs`. On an instance whose `.env` has no `ENABLE_ANALYTICS`, `harmony update` does the same |
| Forgot the admin password | | `harmony admin reset-password --email you@example.com` |
| `harmony doctor` warns `no admin account` | No admin was created, for example after an interrupted install | `harmony admin create` |
| An update stopped | Its last lines name the step and the state | Fix the cause and run `harmony update` again; see [When an update stops](/self-host/update-backup#when-an-update-stops) |
| `harmony doctor` fails under Security | See [Security checks](#security) | |

## Installer messages

| Message | Cause | Fix |
|---|---|---|
| `the installer runs on Linux (a VPS, a home server, a VM)…` | Another operating system | Use a Linux server or VM |
| `no prebuilt images for … (amd64 and arm64 only)…` | Another CPU architecture | `HARMONY_BUILD=1` builds Harmony's images on the server, if Supabase's run there |
| `… is missing; this installer expects a standard Linux userland` | `tar`, `awk`, `sed` or `getent` absent | Install it with the package manager |
| `missing: …. Install them (e.g. apt-get install -y …) and re-run` | `git`, `curl` or `openssl` absent, and not root or not accepted | Install them, or re-run as root and accept; `HARMONY_INSTALL_PACKAGES=y` without a terminal |
| `Docker is required: https://docs.docker.com/engine/install/ (or re-run as root and accept the install)` | Docker absent, and not root or not accepted | Re-run as root and accept, or `HARMONY_INSTALL_DOCKER=y` without a terminal |
| `this user cannot use Docker; run the installer as root (… \| sudo bash) or join the docker group` | Permission denied on the Docker socket | Run as root, or add the user to the `docker` group |
| `the Docker daemon is not running; start it (systemctl start docker) and re-run` | Docker installed but stopped | `systemctl start docker` |
| `the Docker Compose plugin is missing…` | Docker without `docker compose` | Install `docker-compose-plugin` (Docker's repository) or `docker-compose-v2` (Ubuntu), or reinstall Docker with `https://get.docker.com` |
| `Docker Compose … is too old; 2.24.4 or later is required (upgrade docker-compose-plugin)` | An old Compose plugin | Upgrade it |
| `… MB free on …; the images alone take about 5 GB` | Under 4 GB free where Harmony goes | Free space, or install elsewhere with `HARMONY_DIR` |
| `not enough disk space for a swap file` | Under 6 GB free on `/` when creating `/swapfile` | Free space, or decline the swap file |
| `… exists and is not a Harmony checkout; choose another directory: HARMONY_DIR=/path (or --dir)` | `/opt/harmony` holds something else | Choose another directory, or empty it |
| `cannot write to …: run the installer as root (curl ... \| sudo bash) or set HARMONY_DIR to a directory of yours` | Not root | Run as root, or `HARMONY_DIR` in your home directory |
| `… predates this installer; update it first: cd …/self-host && bash update.sh` | An older checkout in the install directory | Run that update, then the installer |
| `no tag or branch … in …` | `HARMONY_REF` or `--ref` names nothing in the repository | Check the tag or branch name |
| `HARMONY_DOMAIN is required…`, `HARMONY_ADMIN_EMAIL is required`, `HARMONY_ADMIN_USERNAME must be 3-24 characters of a-z, 0-9 and _`, `HARMONY_ADMIN_PASSWORD needs at least 8 characters`, `HARMONY_REGISTRATION is open, invite or closed`, `HARMONY_SETUP is public, tunnel or lan`, `HARMONY_TLS is acme or internal` | A non-interactive run with a missing or invalid answer | Set the variable; see [Install without prompts](/self-host/install#scripted-installs) |
| `port(s) … are in use by another program…` | Another program holds 80/tcp, 443/tcp, or with voice 7881/tcp or 7882/udp | Stop it (often `systemctl disable --now nginx apache2`), or [put Caddy behind it](/self-host/docker-compose#behind-another-reverse-proxy) |
| `stopped; re-run the installer when DNS is ready` | Quit at the DNS step | Create the records and re-run |
| `stopped; nothing was changed` | Declined the settings summary | Re-run |
| `the instance name cannot contain $ # " \ or a backtick, or start with a quote…` | The name would break the `.env` files | Choose a plainer name now; the admin panel accepts any name later |
| `cannot pull …. A release's images appear some minutes after its tag…` | The images for this version are not published yet, or the registry is unreachable | Wait and re-run; `HARMONY_VERSION` selects another tag; `HARMONY_BUILD=1` builds them |
| `… did not become healthy: harmony logs …` | `auth`, `rest`, `kong` or `federation-server` failed to start within 3 minutes | `harmony logs` for that service; memory (`harmony doctor`) |

## Configuration and database messages

`configure.sh` and `bootstrap.sh` run during installs, updates and restores.

| Message | Cause | Fix |
|---|---|---|
| `supabase/volumes/db/data holds a database, but supabase/.env has no JWT_SECRET/POSTGRES_PASSWORD…` | `supabase/.env` was lost or emptied; new secrets would lock the database out | Restore `supabase/.env` from a backup (`config.tar`) |
| `could not fetch … from https://github.com/supabase/supabase (network, or no such commit/tag/branch)` | No access to GitHub, or a wrong `SUPABASE_REF` | Check the network and `SUPABASE_REF` |
| `… runs Postgres …; the database in supabase/volumes/db/data is Postgres … and would not start…` | A refresh to a Supabase stack with another Postgres major version | Stay on the pinned commit; `supabase/` is unchanged |
| `chmod could not give all … files and directories the containers read o+r; run configure.sh as their owner or root…` (warning) | Some of the files belong to another user, and `configure.sh` runs neither as that user nor as root | Run it as root or as the checkout's owner; the `files` check of `harmony doctor` names the first. See [A restrictive umask](#umask) |
| `docker compose rejects the configuration above (Compose …)` | An edited file Compose cannot parse, or an old Compose | Read the error above it; check hand edits to the `.env` files |
| `… failed. It was not recorded; later migrations were skipped.` then `migration failed - database is at the last migration that succeeded; …` | A migration hit an SQL error; the lines after it show the `ERROR` and its SQLSTATE. `40P01` (deadlock) or `55P03` (lock timeout) five times in a row: the instance's traffic held the tables the migration changes | Read the error, `harmony logs db`; re-run once fixed, or, after a deadlock or lock timeout, when the instance is quieter. Report it if the error comes from the migration itself |
| `Postgres in … did not become ready within 180 s…` | The database container is not starting | `harmony logs db`; disk space and memory |
| `still missing after 300 s: …` | Realtime or storage-api has not created the named objects (`realtime.*`: Realtime, `storage.buckets.*`: storage-api). They create them after Postgres starts; a service that is stopped, unhealthy or cannot reach the database never does | `docker compose ps realtime storage`; `harmony logs realtime`, `harmony logs storage`; once both run, `bash bootstrap.sh` in `self-host/` |
| `Realtime (…) is … after 300 s; its schema appears once its health check passes…` | Realtime's health check did not pass | `harmony logs realtime`; then `bash bootstrap.sh` in `self-host/` |
| `no role can modify the schema: tried postgres and supabase_admin` | Neither role can connect inside the container | `harmony logs db` |
| `app.settings.jwt_secret kept: read by …` (warning) | A function reads the JWT secret from the database settings | Read the named functions; the `jwt secret` check stays WARN while it is kept |

## Update messages

| Message | Cause | Fix |
|---|---|---|
| `the checkout is detached at …; set the target: harmony update --version X.Y.Z` | The checkout sits on a commit that is not a release tag | `harmony update --version X.Y.Z`, or `--version edge` |
| `branch … tracks no remote branch; set the target: harmony update --version X.Y.Z` | A local branch without an upstream | Pass `--version` |
| `Your local changes to the following files would be overwritten by checkout`, then `git could not check out … (local changes to tracked files? …)` | 1.9.8 or older: an edit to a file the release also changes | [Local changes stop an update](#local-changes) |
| `edits to … conflict with …` | An edit and the release change the same lines. The checkout is where it was, the edits in place | Move the change into `self-host/docker-compose.override.yml` ([Local changes](/self-host/configuration#local-changes)), `git -C /opt/harmony checkout -- FILE`, then `harmony update` |
| `git could not fast-forward … (local commits…)`, `git could not check out …` | Local commits, or a file of yours where the release puts one | `git -C /opt/harmony status` shows them |
| `branch … has diverged from …; reconcile it by hand` | Local commits on the branch | Reset or rebase the branch by hand |
| `… is no branch, tag or commit of origin` | `--version` names nothing | Check the version; release `X.Y.Z` means tag `vX.Y.Z` |
| `… free on … (…); an update pulls images and writes a backup, and leaves at least 1.0 GB free.` | Less than 1 GB free once container logs over 100 MB are emptied. Nothing but those logs changed | Free space and run `harmony update` again; see [After the disk filled](#disk-full) |
| `Update stopped during: …` | A step failed | [When an update stops](/self-host/update-backup#when-an-update-stops) lists each state |

## Admin and registration messages

| Message | Cause | Fix |
|---|---|---|
| `not installed yet: …/harmony install` | No `self-host/.env` | `harmony install` |
| `federation-server is not running; start the stack: docker compose up -d` | `harmony admin` runs its calls inside that container | `docker compose up -d` in `self-host/` |
| `instance_config.domain is not set yet; run bootstrap.sh first` | The database was never bootstrapped | `bash bootstrap.sh` in `self-host/` |
| `the username … belongs to another account` | Another local profile has it | Choose another `--username` |
| `no admin exists yet; create one first (harmony admin create), then open registration` | `harmony registration open` before an admin exists | `harmony admin create` first |
| `--send needs SMTP (harmony config); without it, send the printed link yourself` | `harmony admin invite --send` without SMTP | Set up [email](/self-host/email), or send the printed link |
| `no such account` | `reset-password` found no account with that email or local username | Check the address or username |
| `the passwords differ` | The two entries did not match | Run it again |
| `harmony config asks questions; for scripted changes run: HARMONY_...=... bash configure.sh --non-interactive` | `harmony config` without a terminal | Run it in a terminal, or script `configure.sh` as [shown](/self-host/cli#harmony-config) |

## Backup and restore messages

| Message | Cause | Fix |
|---|---|---|
| `pg_dump failed; no backup written`, `pg_dump wrote nothing; no backup written` | The database did not answer, or the disk is full | `harmony logs db`; free space |
| `… free on …; a backup leaves at least 1.0 GB free, …` | Less than 1 GB free where `self-host/backups` lives. Nothing was written | Free space: `harmony repair` empties container logs over 100 MB; old backups can go once copied off the server; `docker image prune` |
| `the backup needs about … and leaves 1.0 GB free; … is free on …` | The newest backup's dump plus the uploads would not leave 1 GB | Free space, or `harmony backup --no-storage` and copy `supabase/volumes/storage` off the server another way |
| `stopped: free space on … fell below 1.0 GB during the dump` (or `while archiving uploads`) | The backup grew past the estimate. The partial backup is deleted | Free space and run it again |
| `Postgres did not become ready within 240 s, with … free on …: Postgres cannot start on a full disk` | Postgres stops at start without space for its write-ahead log | See [After the disk filled](#disk-full) |
| `Postgres did not become ready within 240 s; check: docker compose logs db` | The database container is not starting | `harmony logs db` |
| `restore replaces the running instance's data; pass --yes to confirm` | `harmony restore` without a terminal | Add `--yes` |
| `a database-only backup needs a configured install; run harmony install first` | Restoring a bare `.dump` on a server without configuration | Install first, then restore |
| `… holds no database.dump`, `… is not a backup directory, a tar archive of one, or a .dump file` | The argument is not a backup | Point at the backup directory |
| `pg_restore errors beyond the expected ones (details in …)` (warning) | The dump loaded with errors beyond the ones on Supabase-owned objects | Read the log it names; `harmony doctor` |
| `the restored database has no migration ledger; see …. The previous data is in: …` | The dump did not load | Read the log; the previous database and uploads are kept under the names printed |
| `could not write the Vault key into the db-config volume` | The database image could not run to write the key | `harmony logs db` |
| `could not extract uploads; the database is restored` | `storage.tar` could not be unpacked | Check disk space, then run the restore again |

## Local changes stop an update {#local-changes}

Up to 1.9.8, `harmony update` stops at `code` when a file git tracks has an
edit and the release changes that file:

```
error: Your local changes to the following files would be overwritten by checkout:
	self-host/supabase-overrides.yml
```

Nothing changed: the checkout and the containers are as they were. To keep the
edit and update:

1. Save it: `git -C /opt/harmony diff > ~/local-edits.patch`.
2. Put the change where updates leave it. Uploads on S3 or Cloudflare R2 take
   `STORAGE_BACKEND=s3` and the `STORAGE_S3_*` keys of
   [`supabase/.env`](/self-host/configuration#supabase-env) from 1.9.8; sign-in
   providers take **Admin** → **Instance** → **Authentication**. Anything else
   goes in [`self-host/docker-compose.override.yml`](/self-host/configuration#local-changes),
   which reads its `${NAME}` variables from `self-host/.env`, not
   `supabase/.env`. Do this first, so no service restarts without the setting.
3. Return the file to the release and update:
   `git -C /opt/harmony checkout -- self-host/supabase-overrides.yml`, then
   `harmony update`.
4. `harmony doctor` then shows no `checkout` warning.

From 1.9.9, `harmony update` does this itself (see
[Edits to tracked files](/self-host/update-backup#tracked-edits)).

## After the disk filled {#disk-full}

A full disk stops more than the write that filled it:

- Postgres stops at start, when its crash recovery cannot write to `pg_wal`.
- Redis leaves an append-only file it refuses to load, and restarts in a
  loop.
- `harmony backup` cannot start the database.

The database itself is intact: Postgres replays its write-ahead log once it has
space.

1. Find what grew. `sudo du -xh --max-depth=2 /var/lib/docker | sort -h | tail`
   and `du -sh /opt/harmony/self-host/backups/*`. A container log of
   gigabytes is one created without
   [log rotation](/self-host/docker-compose#container-logs).
2. Run `harmony repair`. It empties container logs over 100 MB, checks that
   1 GB is free, repairs Redis's append-only file when Redis cannot load it,
   keeping the original beside it, and starts the stack. When it says
   `free space first`, delete old backups you have copied elsewhere, or run
   `docker image prune`, and run it again.
3. `harmony doctor`, then `harmony backup`, and copy the backup off the
   server.
4. `harmony update`. From 1.9.9 every container rotates its log.

On a release before 1.9.9, which has no `harmony repair`, the same by hand,
in `self-host/` as root:

```bash
truncate -s 0 "$(docker inspect -f '{{.LogPath}}' supabase-kong)"
docker compose stop redis
docker compose run --rm --no-deps --entrypoint sh redis -c \
  'cd /data && cp -a appendonlydir appendonlydir.damaged && cd appendonlydir && redis-check-aof --fix appendonly.aof.manifest'
docker compose up -d
```

`redis-check-aof --fix` asks before it truncates; answer `y`. The commands after
the damage are lost. Repeat the `truncate` line for any other large log.

## Domain mismatch {#domain-mismatch}

`harmony doctor` fails `domain` when `instance_config.domain` in the
database differs from `DOMAIN` in `self-host/.env`. Handles and ActivityPub
ids then disagree. `bootstrap.sh` writes the database value only on a new
database, so it does not follow a later change of `DOMAIN`.

Make the two equal. To put `.env` back to the database's domain:

```bash
cd /opt/harmony/self-host
HARMONY_DOMAIN=chat.example.com bash configure.sh --non-interactive
docker compose up -d
```

To change the database's value instead, as `supabase_admin`
(`docker compose exec db psql -U supabase_admin -h 127.0.0.1 -d postgres`):

```sql
UPDATE public.instance_config SET config_value = to_jsonb('chat.example.com'::text)
 WHERE config_key = 'domain';
```

Other servers keep the domain in the ids of every account and post they
know, so an instance that has federated keeps its domain.

## A restrictive umask {#umask}

Under a umask of 077 or 027, common on hardened servers, git and tar create
files only their owner, or owner and group, can read: 0600 and 0700, or 0640
and 0750. A bind mount keeps the host file's mode, as does a `COPY` in an
image build, and some containers read as their own user: `supabase-db` runs
Supabase's init scripts as `postgres`, `kong` reads its configuration as
`kong`, and the images `HARMONY_BUILD=1` builds run as `node`.

`configure.sh` gives the files the containers read the modes umask 022
gives (readable to every user, directories and executables searchable):
the files git tracks in the checkout and their directories, and
`self-host/supabase/` less its data (`volumes/db/data`, `volumes/storage`),
its `.env` files, `test.http` and `docker-compose.override.yml`.
`harmony install`, `harmony update`, `harmony config`, `harmony restore`
and `configure.sh --refresh-supabase` run it, and it prints
`… files and directories the containers read made readable to them (o+r)`
when it changes some. Other files keep their modes. The secret files,
`.env`, `federation.env`, `bot-gateway.env`, `discord-bridge.env`,
`matrix-bridge.env`, `livekit.yaml` and `supabase/.env`, stay 0600: each run that writes one
sets that mode. `self-host/backups/` is 0700.

Postgres runs the init scripts only when it creates the database. A
database created while they were unreadable stays without them: its service
roles have no passwords, the `db init` check of `harmony doctor` fails, and
Realtime finds no `_realtime` schema. The install stopped at
`Realtime (…) is restarting/unhealthy after 300 s`, with `Permission denied`
in `harmony logs db`; it never came up and holds no data. Give it a new
database:

```bash
cd /opt/harmony/self-host
docker compose down
mv supabase/volumes/db/data supabase/volumes/db/data.failed
bash install.sh
```

A checkout whose `configure.sh` predates this (`harmony doctor` has no
`files` check) stops the same way again. Remove that install and run the
installer again:

```bash
cd /opt/harmony/self-host && docker compose down -v
rm -rf /opt/harmony
curl -fsSL https://raw.githubusercontent.com/y4my4my4m/harmony/master/self-host/install.sh | sudo bash
```

## Security checks {#security}

The Security section of `harmony doctor` looks for the traces of a known
automated attack on exposed Postgres, which plants an event trigger whose
function creates a superuser the next time an administrator changes the
schema, and for the exposure that lets it in.

A failing `event triggers`, `superusers` or `login roles` check means the
database may be compromised, unless you created the object yourself. Then:

1. Stop publishing the port that let it in. The `published` and `reachable`
   checks name it; remove its `ports:` entry and block it at the provider's
   firewall. Ports published by Docker bypass `ufw` and `firewalld`.
2. Restore a backup taken before the object appeared (`harmony restore`).
3. [Change the secrets](#change-supabase-s-example-secrets).

The SQL the fixes name runs as `supabase_admin`, in `self-host/`:

```bash
docker compose exec db psql -U supabase_admin -h 127.0.0.1 -d postgres
```

The WARN checks:

- `functions`: read each listed function with `\sf NAME` in psql and drop
  any you did not write.
- `extensions`: drop the listed extensions unless you need them
  (`DROP EXTENSION NAME`).
- `jwt secret`: `bash bootstrap.sh --migrations-only` removes the database
  default; `harmony update` brings the override that stops PostgREST from
  setting it.
- `other containers`: containers outside Harmony publish database-type
  ports; bind them to 127.0.0.1 or stop them.

### Change Supabase's example secrets {#change-supabase-s-example-secrets}

`configure.sh` generates every secret on a new install. The `secrets` check
fails when `supabase/.env` still holds Supabase's example value (or nothing)
for one of these. Change it in `self-host/supabase/.env`:

- `DASHBOARD_PASSWORD`: set a random value (`openssl rand -hex 16`), then
  `docker compose up -d`.
- `JWT_SECRET`: set a random value of at least 32 characters
  (`openssl rand -base64 48`), then
  `bash configure.sh --non-interactive && docker compose up -d`.
  `configure.sh` re-signs the anon and service keys with it and writes them
  to every file that holds them. Everyone signs in again.
- `POSTGRES_PASSWORD`: it is the password of `postgres`, `supabase_admin`,
  `authenticator`, `pgbouncer`, `supabase_auth_admin`,
  `supabase_functions_admin` and `supabase_storage_admin`. As
  `supabase_admin` in psql, run `ALTER ROLE NAME PASSWORD 'NEW';` for each,
  set the same value in `supabase/.env`, then `docker compose up -d`.

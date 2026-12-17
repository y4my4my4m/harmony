---
title: Install Harmony
description: Install a Harmony instance on a Linux server with one command, including DNS, the installer's questions, scripted and LAN installs, the admin account and registration.
---

# Install Harmony

This guide installs a Harmony instance on a Linux server with the
one-command installer, `self-host/install.sh`. It covers the DNS records,
every question the installer asks, what it does, scripted and LAN installs,
and the first steps after it finishes. [Self-host Harmony](/self-host/#what-you-need)
lists what the server needs.

## Create the DNS records {#dns}

For a server reached at its own public address, create these records at your
DNS provider with that IPv4 address (shown in your provider's dashboard, or by `curl -4 ifconfig.me` on
the server). The examples use `chat.example.com` as the domain:

| Type | Name | Value | For |
|---|---|---|---|
| A | `chat.example.com` | the server's IPv4 address | The app and federation |
| A | `db.chat.example.com` | the server's IPv4 address | Sign-in, data and uploads (the Supabase API) |
| A | `live.chat.example.com` | the server's IPv4 address | Voice and video; skip it if you turn voice off |

- Use your own name in place of `chat.example.com`. A bare domain such as
  `example.com` works too; the other two names then become `db.example.com`
  and `live.example.com`. `HARMONY_DB_DOMAIN` and `HARMONY_LIVEKIT_DOMAIN`
  choose other names for the API and for voice.
- With an IPv6 address on the server, add matching AAAA records, or none.
  Let's Encrypt tries IPv6 first, so an AAAA record that points elsewhere, or
  exists while the server has no public IPv6, makes certificate issuance fail.
- With Cloudflare, set the records to **DNS only** (grey cloud) while the
  certificates are issued.
- Behind a Cloudflare Tunnel the records are the tunnel's public hostnames,
  which the installer lists: see [Behind a Cloudflare Tunnel](#cloudflare-tunnel).
  On a network of its own, the names resolve on that network: see
  [Install on a LAN](#install-on-a-lan).
- DNS changes take minutes to an hour to propagate. The installer checks the
  A records and shows what is still missing.

## Run the installer

Log in to the server as root and run:

```bash
curl -fsSL https://raw.githubusercontent.com/y4my4my4m/harmony/master/self-host/install.sh | bash
```

Logged in as another user, pipe it to `sudo bash` instead. From a checkout
of the repository, `bash self-host/install.sh` installs that checkout in
place.

The questions read the terminal directly (`/dev/tty`), so they work under
`curl | bash`. Press Enter to accept the default shown in brackets.

## What the installer does

In order:

1. **Checks the host.** Linux on x86_64 or arm64; `tar`, `awk`, `sed` and
   `getent` present; `git`, `curl` and `openssl` present or, as root and with
   your consent, installed with the package manager (apt, dnf, yum, apk,
   pacman or zypper).
2. **Checks Docker.** When Docker is missing it offers, as root, to install
   it with the official script from `https://get.docker.com` and enables the
   service. It then requires a running daemon the current user may use and
   the Compose plugin 2.24.4 or later.
3. **Checks memory.** It warns under about 2 GB of RAM. With no swap and
   under 4 GB of RAM it offers to create a 2 GB `/swapfile` and adds it to
   `/etc/fstab`.
4. **Downloads Harmony** into `/opt/harmony`: the newest release that ships
   the installer (release tags `vX.Y.Z`, pre-releases excluded), else the
   default branch. It stops with under 4 GB free there and warns under 10 GB.
   An existing checkout in that directory is used as it is.
5. **Asks the questions** below.
6. **Checks the ports**: 80/tcp and 443/tcp, plus 7881/tcp and 7882/udp with
   voice on, must be free. Ports Harmony's own containers already hold do not
   count.
7. **Checks DNS** as the setup kind expects it: with its own public IP, an A
   record pointing at the server's public IPv4 address for each name (see
   [When DNS is not ready](#when-dns-is-not-ready)); behind a Cloudflare
   Tunnel, the tunnel's records, followed by the public hostname each name
   needs; on a LAN, what the server resolves.
8. **Shows the settings** and asks to confirm.
9. **Writes the configuration** with `configure.sh`: the `.env` files,
   `livekit.yaml`, and the Supabase stack in `self-host/supabase/`, with
   fresh random secrets. The secret files are mode 0600 and the files the
   containers read readable to them, whatever the umask
   ([A restrictive umask](/self-host/troubleshooting#umask)).
10. **Downloads the images and starts the stack**; several GB on a first run.
11. **Loads the database** with `bootstrap.sh`: applies the migrations,
    creates the `harmony_listener` role and, on a new database, writes the
    domain and instance name. It then waits for `auth`, `rest`, `kong` and
    `federation-server` to report healthy.
12. **Creates the admin account.** Sign-up stays closed until it exists.
13. **Applies the registration policy.**
14. **Links the `harmony` command** to `/usr/local/bin/harmony` (as root,
    unless that path holds something other than a link).
15. **Prints a summary**, then runs `harmony doctor`. Behind a tunnel the
    summary repeats the public hostnames; on a LAN it says where Caddy's root
    certificate is.

## The questions

| Question | Meaning | Default |
|---|---|---|
| Domain for your instance | The domain from the DNS records, such as `chat.example.com`. Handles look like `@you@chat.example.com`, and other servers keep it in your ids: choose it once | the current one on a re-run |
| How will people reach this server? | `1` its own public IP: a VPS, or ports 80 and 443 forwarded at home; Caddy obtains Let's Encrypt certificates. `2` a [Cloudflare Tunnel](#cloudflare-tunnel), no open ports; Caddy uses its own certificates. `3` this network only, a [LAN install](#install-on-a-lan); devices trust Caddy's own certificate. Stored as `SETUP` in `self-host/.env` (`public`, `tunnel` or `lan`) | the current answer on a re-run; otherwise what the domain's DNS and this server suggest: `2` for a CNAME to `<tunnel id>.cfargotunnel.com` set to DNS only, or for a tunnel connector on this server (`cloudflared` run with its `tunnel` command, in a container or as a service; a DNS-over-HTTPS proxy is none) while the domain has no record or only Cloudflare's addresses; `3` for private addresses only; `1` otherwise. A proxied record answers with Cloudflare's addresses whatever it points at: without a connector here it reads as `1`, a proxy in front of this server |
| Admin email | Your login. Also the contact Let's Encrypt and push services see | the current one on a re-run |
| Admin username | Your handle: 3 to 24 characters of `a-z`, `0-9` and `_`, not a [reserved name](/use/getting-started#set-up-your-profile). Not asked when an admin exists | the email's local part, reduced to those characters; `owner` when that leaves fewer than 3 or a reserved name |
| Admin password | 8 characters or more, asked twice. Not asked when an admin exists | Enter generates one, shown once after the summary |
| Instance name | Shown in the app, and to other servers as the instance's name (NodeInfo, the instance actor). It cannot be blank or contain `$`, `#`, `"`, `\` or a backtick, or start with a quote; the admin panel accepts any name later. Harmony, the software's name, asks for a confirmation | the domain; the current name on a re-run, and the domain for an instance still named Harmony by an earlier installer |
| Enable voice and video? | Voice channels, calls and screen sharing (LiveKit). Needs the `live.` record and ports 7881/tcp and 7882/udp | `y` |
| Which bridges should this instance run? | `none`, `discord`, `matrix` or `both`: this server then runs that bridge for your communities, with their own bot or account or with this instance's; see [Discord bridges](/self-host/discord-bridges) and [Matrix bridges](/self-host/matrix-bridges). It turns the bot gateway on. `harmony bridges` adds or removes one later | `none` |
| Enable bots? | Asked with `none`. The bot gateway, for bots and the bridges people run themselves; about 45 MB of RAM when idle | `y` on a new install |
| Run Supabase log collection? | Logflare and vector store every service's logs in the database for Supabase Studio's Logs pages, for 0.7 to 2 GB of memory; `harmony logs` works without them. `harmony analytics on\|off` changes it later; see [Log collection](/self-host/#log-collection) | `n`, also on an instance installed before the question existed; answered `n` there, the installer removes `analytics` and `vector` and deletes the logs they stored |
| Set up email (SMTP) now? | Then: SMTP server, SMTP port, SMTP username, SMTP password, sender address. Without it, accounts work but nobody can reset a forgotten password; see [Email](/self-host/email) | `n`; port `587`, sender `noreply@` your domain |
| Registration | `open`: anyone can sign up. `invite`: only people you invite. `closed`: no new accounts | `open` |

On a re-run, every default is the current configuration. An instance
installed before the setup question existed has no `SETUP`. `harmony update`
asks nothing: it writes `SETUP=public` with Let's Encrypt, and leaves `SETUP`
out with Caddy's own certificates, which read as `2` when a tunnel connector
runs on this server or the domain is a tunnel record set to DNS only, else `3`.
`harmony update` leaves `CADDY_TLS` as written, an absent one included
(Docker Compose then passes `internal`); only a blank `CADDY_TLS=` beside
`SETUP=public` gets the admin email, and one that holds the previous admin
email gets the new one. A `CADDY_TLS` set by hand that
contradicts `SETUP` stays, and the next `harmony update` follows it:
`internal` beside `SETUP=public` keeps Caddy's own certificates and removes
`SETUP`; an email beside `SETUP=tunnel` or `SETUP=lan` keeps Let's Encrypt
and writes `SETUP=public`. A certificate and key pair of your own
(`CADDY_TLS=CERT KEY`) stays whatever the answer; `HARMONY_TLS=acme harmony config`
(or `internal`) replaces it.

A reverse proxy of your own in front of Caddy is not an answer here: see
[Put Caddy behind another reverse proxy](/self-host/docker-compose#behind-another-reverse-proxy).

## When DNS is not ready

With its own public IP (answer `1`), when a name has no A record or points
elsewhere, the installer lists the records to create and offers:

```text
   1) I've created the records, check again (DNS can take a few minutes)
   2) Change how people reach this server: a Cloudflare Tunnel, or this network only
   3) Continue anyway; certificates follow once DNS is right
   4) Quit
```

Option 3 installs anyway; Caddy obtains the certificates once the records
point at the server, and `harmony doctor` shows when they do. Without a
terminal, the installer continues as with option 3. Option 2 asks the setup
question again, offering `3` when the domain resolves to private addresses
only, else `2`, and checks DNS as the new answer expects: [behind a Cloudflare Tunnel](#cloudflare-tunnel)
or [on a LAN](#install-on-a-lan).

Behind a tunnel or on a LAN the installer does not stop at the DNS step: it
lists what each name resolves to and continues.

## After the installer finishes

The summary shows the URL, the admin login, the registration policy and where
the secrets live. A generated admin password follows on a separate screen
that Enter clears. Without a terminal, or with `--non-interactive`
(`HARMONY_NONINTERACTIVE=1`), it goes to a file readable by your user only,
`self-host/.secret-<date>-<time>-<pid>` (`~/harmony-secret-XXXXXX` when
`self-host/` is not writable), and the summary prints that path. **Store the
password now**: it is shown once; delete the file once it is stored.
`harmony admin reset-password` sets a new one if it is lost.

Open the firewall, if the server has one. The installer does not touch it:

```bash
ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp
ufw allow 7881/tcp && ufw allow 7882/udp     # voice and video
```

Many providers also have a firewall in their dashboard; open the same ports
there.

Then check the instance:

```bash
harmony doctor
```

The installer already ran it once. Each line is OK, WARN or FAIL with a fix;
[the harmony command](/self-host/cli#harmony-doctor) lists every check.

## Sign in and open the admin panel

Open `https://chat.example.com` and sign in with the admin email and
password. The admin panel is in **User settings** → **Instance admin**
(`https://chat.example.com/admin`). Its tabs are **Overview**,
**Federation**, **Users**, **Signups**, **Invites**, **Retention**, **Reports**, **Anti-spam**,
**Webhooks**, **Content**, **Emojis**, **Stickers**, **Config**, **Funding**,
**Drive** and **Tools**. The instance name, description, rules, icon and legal links
are under **Config** → **Branding**, the largest file each account may upload
under **Config** → **Uploads**. **Webhooks** sets who may create
[outgoing webhooks](/build/outgoing-webhooks), their rates, the cap per
person and blocked destinations, turns incoming webhooks off, and lists every
outgoing webhook with its destination and last day's deliveries.

Instance moderators see the same entry as **Instance moderation**, with the
**Federation**, **Users**, **Signups**, **Reports**, **Anti-spam** and **Webhooks**
tabs; on **Webhooks** they can turn a webhook off but not change the settings.
[Reviewing signups](/run/signup-review) covers **Signups**.

## Add more admins

```bash
harmony admin create --email friend@example.com --username friend
```

This creates the account with its address confirmed, sets up its profile and
makes it an instance admin. Without `--password` it asks for one, or
generates and prints one. An account that already exists becomes an admin
and keeps its password. [harmony admin create](/self-host/cli#harmony-admin-create)
has every option.

## Choose who can register

```bash
harmony registration open      # anyone can create an account
harmony registration invite    # only people you invite
harmony registration closed    # no new accounts
```

| Policy | Email sign-up | `instance_config.open_registration` |
|---|---|---|
| `open` | anyone | `true` |
| `invite` | invited addresses | `false` |
| `closed` | no one; invitations still work | `false` |

The command records the policy as `REGISTRATION` in `self-host/.env` and in
`instance_config.registration_policy`, which the sign-up hook applies, updates
`open_registration` and restarts the auth service. `open` refuses to run before
an admin account exists. NodeInfo advertises the policy to other servers
(`openRegistrations`).

Sign-in providers (Google, Discord, your own identity provider) follow the
policy by default. Each can have a rule of its own, on the admin panel's
**Invites** tab or with `harmony auth sign-up`: anyone it signs in, or only
addresses it has verified at domains you list. A school or company that closes
registration and lets its own sign-in make accounts for `@myschool.edu` runs:

```bash
harmony registration closed
harmony auth sign-up school --domains myschool.edu
```

See [harmony auth](/self-host/cli#harmony-auth).

### Invite someone

An invitation makes an account for one email address. It works in every
registration policy, also while sign-up is off. Make it in the admin panel or
with `harmony admin invite`: while registration is `invite` or `closed`, the
sign-up hook admits a new address only with the pass these take first, so an
invitation sent from Supabase Studio is refused.

In the admin panel, open **Invites**:

1. Enter the address in **Email address**.
2. Leave **Send by email** off to get a link, or turn it on to have the sign-in
   service email it. Without SMTP the switch is off, with the reason under it.
3. Select **Create invitation**. The single-use link appears with **Copy** and
   the time it expires: 24 hours after it is made, unless the sign-in service
   sets `GOTRUE_MAILER_OTP_EXP`.

The page states the registration policy in force. **Pending invitations**
lists each open invitation with who made it, when, whether it went out as a
link or by email, and when its link expires. **Copy new link** makes and copies
a new link; the one before stops working. **Revoke** withdraws the invitation:
the link stops working and the unused account is deleted. An invitation whose
person has signed in moves to **Accepted and revoked**, with the username they
chose, and can no longer be revoked. An address that already has an account is
refused, and nothing is created. Each invitation, new link and revoke appears
in **Overview** → **Recent Activity**.

From the server:

```bash
harmony admin invite friend@example.com           # prints the link; send it yourself
harmony admin invite friend@example.com --send    # emails it (needs SMTP)
```

Both open Harmony's password page (`/reset-password?invite=1`), where the
person chooses a password and stays signed in; they then pick a username.
The link works once. Someone who opened it and left before choosing a
password is listed as accepted; they set a password with **Forgot your
password?** on the sign-in page (needs SMTP), or you set one with
`harmony admin reset-password`.

## Install without prompts {#scripted-installs}

Without a terminal, or with `--non-interactive`, every answer comes from the
environment. Changes to the host (Docker, packages, swap) happen only when
their variable is `y`.

```bash
curl -fsSL https://raw.githubusercontent.com/y4my4my4m/harmony/master/self-host/install.sh | \
  HARMONY_DOMAIN=chat.example.com \
  HARMONY_ADMIN_EMAIL=you@example.com \
  HARMONY_ADMIN_USERNAME=you \
  HARMONY_INSTANCE_NAME="Example Chat" \
  HARMONY_VOICE=y HARMONY_BOTS=n HARMONY_REGISTRATION=invite \
  HARMONY_INSTALL_DOCKER=y \
  bash -s -- --non-interactive
```

Answers:

| Variable | Meaning | Default |
|---|---|---|
| `HARMONY_DOMAIN` | The instance's domain | required |
| `HARMONY_ADMIN_EMAIL` | Admin login, Let's Encrypt and push contact | required |
| `HARMONY_ADMIN_USERNAME` | Admin handle | the email's local part |
| `HARMONY_ADMIN_PASSWORD` | Admin password, 8 characters or more | generated, shown once after the summary or written to a file ([After the installer finishes](#after-the-installer-finishes)) |
| `HARMONY_INSTANCE_NAME` | Instance name; `Harmony` is taken with a warning | the domain; the current name on a re-run |
| `HARMONY_VOICE` | `y` or `n`: voice and video | `y` |
| `HARMONY_BOTS` | `y` or `n`: bot gateway | `y` on a new install |
| `HARMONY_DISCORD` | `y` or `n`: run Discord bridges for your communities; `y` turns bots on | `n` |
| `HARMONY_MATRIX` | `y` or `n`: run Matrix bridges for your communities; `y` turns bots on | `n` |
| `HARMONY_ANALYTICS` | `y` or `n`: Supabase's log collection (Logflare and vector) | `n`; the current setting on a re-run, `n` when the instance never answered |
| `HARMONY_REGISTRATION` | `open`, `invite` or `closed` | `open` |
| `HARMONY_SMTP_HOST` | SMTP server; setting it configures email | unset: no email |
| `HARMONY_SMTP_PORT` | SMTP port | `587` |
| `HARMONY_SMTP_USER`, `HARMONY_SMTP_PASS` | SMTP login | empty |
| `HARMONY_SMTP_SENDER` | From address | `noreply@` the domain |
| `HARMONY_SETUP` | `public`, `tunnel` or `lan`: the answer to [How will people reach this server?](#the-questions) | the current answer; otherwise what the domain's DNS and this server suggest, as the question's default: a Cloudflare-proxied A record without a tunnel connector here is `public` |
| `HARMONY_TLS` | `acme` or `internal`, the answer before `HARMONY_SETUP`: `acme` answers `public`; `internal` keeps a current `tunnel` or `lan`, and is otherwise `tunnel` when a tunnel connector runs on this server or the domain is a tunnel record set to DNS only, else `lan`. `HARMONY_SETUP` wins over it | unset |
| `HARMONY_DB_DOMAIN` | Name of the API: sign-in, data, uploads, the live connection | `db.` the domain |
| `HARMONY_LIVEKIT_DOMAIN` | Name of voice and video signalling | `live.` the domain |

Host and source:

| Variable | Meaning | Default |
|---|---|---|
| `HARMONY_DIR` | Install directory | `/opt/harmony` |
| `HARMONY_REPO` | Git URL to clone | `https://github.com/y4my4my4m/harmony.git` |
| `HARMONY_REF` | Tag or branch of a new checkout. An existing checkout stays as it is; `harmony update --version` moves it | the newest release that ships the installer, else the default branch |
| `HARMONY_VERSION` | Image tag | derived from the checkout: `X.Y.Z` on tag `vX.Y.Z`, otherwise `edge` |
| `HARMONY_BUILD=1` | Build Harmony's images on the server instead of downloading them | off |
| `HARMONY_HTTP_PORT`, `HARMONY_HTTPS_PORT` | `[address:]port` Caddy publishes for 80 and 443 | `80`, `443` |
| `HARMONY_PUBLIC_IP` | The server's public IPv4, when the installer cannot look it up | looked up |
| `HARMONY_NONINTERACTIVE=1` | Same as `--non-interactive` | off |

Consent and extras:

| Variable | Effect |
|---|---|
| `HARMONY_INSTALL_DOCKER=y` | Install Docker with `https://get.docker.com` when missing |
| `HARMONY_INSTALL_PACKAGES=y` | Install missing `git`, `curl`, `openssl` |
| `HARMONY_CREATE_SWAP=y` | Create a 2 GB `/swapfile` when RAM is under 4 GB and there is no swap |
| `HARMONY_CLI_LINK=n` | No `/usr/local/bin/harmony` link |
| `HARMONY_SKIP_DOCTOR=1` | No `harmony doctor` run at the end |

Options:

| Option | Same as |
|---|---|
| `--dir DIR` | `HARMONY_DIR=DIR` |
| `--ref REF` | `HARMONY_REF=REF` |
| `--name NAME` | `HARMONY_INSTANCE_NAME=NAME` |
| `--non-interactive` | `HARMONY_NONINTERACTIVE=1` |
| `-h`, `--help` | Prints the installer's built-in help |

In a non-interactive run, the installer stops when a required answer is
missing or invalid, or when a port is in use; it continues past DNS records
that are not ready.

## Install on a LAN

For a server on your home network without public DNS, answer **3** to
*How will people reach this server?*, or set `HARMONY_SETUP=lan`. Caddy then
signs certificates with its own certificate authority instead of Let's
Encrypt (`SETUP=lan` and `CADDY_TLS=internal` in `self-host/.env`). The
installer lists what each name resolves to on the server and does not stop
for missing records; its summary prints the command below.

- Each device resolves the three names to the server: a local DNS server,
  your router's DNS, or `/etc/hosts` entries.
- Browsers warn until each device trusts Caddy's root certificate. Copy it
  off the server and install it as a trusted root:

  ```bash
  cd /opt/harmony/self-host
  docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt harmony-root.crt
  ```

- Such an instance federates only with servers that reach it and trust its
  certificates.
- `harmony doctor` reports DNS problems as WARN instead of FAIL, and checks
  the federation endpoints through the server's own port.
- Voice on a LAN needs LiveKit's address set by hand; see
  [Voice and video](/self-host/voice).

## Behind a Cloudflare Tunnel {#cloudflare-tunnel}

A server without a public address can be reached through a Cloudflare Tunnel
(`cloudflared`). Cloudflare then holds the public certificates and the
server uses Caddy's own ones: answer **2** to *How will people reach this
server?*, or set `HARMONY_SETUP=tunnel` (`SETUP=tunnel` and
`CADDY_TLS=internal` in `self-host/.env`). The installer then:

- proposes API and voice names one level below the Cloudflare zone, such as
  `db-chat.example.com` and `live-chat.example.com`, before it writes any
  configuration and before their records exist (see the free certificate
  below). `HARMONY_DB_DOMAIN` and `HARMONY_LIVEKIT_DOMAIN` keep the names
  they give;
- lists what each name resolves to, and names any that bypass the tunnel: an
  A record to this server, or any other address that is not Cloudflare's. It
  does not compare the records with the server's public IP;
- prints the public hostname each name needs, in this form, and again in its
  summary:

  ```text
        chat.example.com          https://localhost:443, Origin Server Name chat.example.com, No TLS Verify on
        db-chat.example.com       https://localhost:443, Origin Server Name db-chat.example.com, No TLS Verify on
  ```

  The port is `HARMONY_HTTPS_PORT`. When a cloudflared container runs on a
  Docker network of its own, the service is `https://host.docker.internal:443`,
  and when that container lacks `--add-host=host.docker.internal:host-gateway`
  the installer says so, with how to give it that name while the tunnel runs.

The rules behind those lines:

- Route **every** name through the tunnel: `chat.example.com`,
  `db-chat.example.com`, and with voice `live-chat.example.com`. The app
  calls the API name for sign-in, data, uploads and the live connection
  (`wss://db-chat.example.com/realtime/v1/websocket`).
- Cloudflare's free edge certificate (Universal SSL) covers `example.com` and
  `*.example.com`, one level deep. A proxied `db.chat.example.com` or
  `live.chat.example.com` has no certificate: browsers fail the handshake
  (`SSL alert number 40`) and the app reports CORS errors. Use names one level
  below the zone, for example `HARMONY_DB_DOMAIN=db-chat.example.com` and
  `HARMONY_LIVEKIT_DOMAIN=live-chat.example.com`, or order an Advanced
  certificate for the deeper names. The installer and `harmony doctor` detect
  this and name the replacement. An app on the bare domain (`example.com`)
  keeps the defaults.
- Each name is a CNAME to `<tunnel id>.cfargotunnel.com` set to **Proxied**
  (orange cloud). A tunnel record set to DNS only resolves to
  `fd10:aec2:5dae::`, which nothing can reach: the site may load while
  sign-in, messages and live updates hang. `harmony doctor` reports it, and
  warns about a name that resolves to any address outside Cloudflare's, this
  server's included: an A record in place of the tunnel's.
- Point each public hostname at `https://localhost:443`, the port being
  `HARMONY_HTTPS_PORT` (default 443), and set its **Origin Server Name** to
  that same hostname. cloudflared otherwise sends `localhost` as the TLS
  server name, for which Caddy has no site and no certificate: the handshake
  fails, **No TLS Verify** or not. Caddy's certificates are signed by its own
  CA, so also turn **No TLS Verify** on, or give cloudflared Caddy's root
  certificate as its CA pool (`caPool`). A hostname routed to
  `http://localhost:80` loops: Caddy redirects HTTP to HTTPS, and browsers
  report too many redirects.
- When cloudflared runs in its own container, `localhost` is that container.
  Point the hostnames at `https://host.docker.internal:443` instead, and keep
  `HARMONY_HTTPS_PORT` bound to an address that container can reach. Docker
  on Linux resolves `host.docker.internal` in a container only when it starts
  with `--add-host=host.docker.internal:host-gateway` (docker compose:
  `extra_hosts: ["host.docker.internal:host-gateway"]`); the `docker run`
  command Cloudflare's dashboard gives has none, and without it every name
  routed there answers 502. Docker sets extra hosts when it creates a
  container. In docker compose, add the `extra_hosts` line to its service and
  run `docker compose up -d`. Started by `docker run`, start a second
  connector of the same tunnel with the flag
  (`docker run -d --restart unless-stopped --add-host=host.docker.internal:host-gateway cloudflare/cloudflared tunnel run --token <tunnel token>`;
  a tunnel run from a credentials file takes the first container's image,
  arguments and mounts instead), and once Cloudflare Zero Trust lists it,
  `docker rm -f` the first. When Cloudflare answers 502, `harmony doctor`
  names a running connector that lacks the flag.
- Every request then arrives from cloudflared, on a private address the
  Caddyfile trusts as a proxy, carrying the visitor's address in
  `X-Forwarded-For`. Caddy forwards that address as `X-Real-IP`: the rate
  limits of the federation backend and the bot gateway, and the logs behind
  Caddy, keep each visitor's own address.
- Voice and video run through LiveKit in two parts. Signaling is a WebSocket to
  `wss://live.chat.example.com`, which the tunnel carries like the other names. Media
  goes from each browser straight to the address LiveKit advertises, on 7882/udp
  or 7881/tcp, which neither a tunnel nor Cloudflare's proxy carries: calls then
  connect but stay silent. With a public address, forward 7881/tcp and 7882/udp
  to the server and set `rtc.node_ip` in `self-host/livekit.yaml` to that
  address (or `use_external_ip: true`). Without one (CGNAT), media needs a TURN
  relay it can reach, listed under `rtc.turn_servers`. Otherwise leave voice off.
  With voice on, the installer says so at its DNS step and in its summary.

## Re-run the installer

The installer is safe to re-run, with the same command or `harmony install`:
it keeps the configuration, secrets, data and admin account, and uses the
current answers as defaults. It does not update the code; `harmony update`
does. Re-run it to repair an installation, or use `harmony config` to change
answers.

## Install a specific version or a fork

- A release: `--ref v1.7.9` (or `HARMONY_REF=v1.7.9`). The image tag follows
  the checkout: `1.7.9` on tag `v1.7.9`.
- The edge channel: `--ref master`. The image tag is `edge`, which the image
  workflow publishes from master.
- A fork: `HARMONY_REPO=https://github.com/you/harmony.git` and
  `HARMONY_BUILD=1`, since the published images carry upstream's code.

Release images appear some minutes after their tag; an install started
before then stops at the image download and can be re-run.

## Uninstall

This deletes the instance and its data. Back up first if anything should
survive, and move the backup off the server.

```bash
cd /opt/harmony/self-host
harmony backup                  # optional
docker compose down -v          # containers, networks, Caddy certificates, Redis, the Vault key
cd / && rm -rf /opt/harmony     # code, configuration, database, uploads, backups
rm -f /usr/local/bin/harmony
```

`docker image ls` lists the downloaded images; `docker image rm` removes them.

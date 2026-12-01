---
title: OAuth sign-in
description: Let people sign in to a self-hosted Harmony instance with Google, GitHub, Twitch, Discord or an identity provider you run.
---

# OAuth sign-in

This page is for operators who want **Continue with Google**,
**Continue with GitHub**, **Continue with Twitch** or **Continue with Discord**
on their sign-in page, or a button for an identity provider they run
themselves, such as Authentik, Keycloak or Better Auth. The second case has its
own section, [Your own identity provider](#your-own-identity-provider).

Each provider needs two things: credentials in the Supabase sign-in service,
which runs the OAuth exchange, and the provider's button turned on in the
app. Either one alone does nothing useful: a button without credentials
fails, and credentials without a button are never used. For the four built-in
providers both are set in the admin panel.

## How a sign-in goes

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Sign-in service (db.chat.example.com)
  participant P as Provider
  B->>A: Continue with GitHub
  A->>P: redirect to the provider's consent page
  P->>A: /auth/v1/callback with a code
  A->>B: redirect to chat.example.com/auth/callback with a session
```

A person signing in with a provider for the first time gets a new account and
then picks a username, as after a normal registration; when an account already
has their address, see [Existing accounts](#existing-accounts). Registration
set to `invite` or `closed` (`harmony registration`) stops these new accounts
too, unless the provider has a sign-up rule of its own: see
[New accounts per provider](#new-accounts-per-provider).

### New accounts per provider

Each provider follows the registration policy unless it has a rule of its own,
set on the admin panel's **Invites** tab or with
[`harmony auth sign-up`](/self-host/cli#harmony-auth):

| Rule | A first sign-in makes an account for |
|---|---|
| Same as registration (default) | Whoever email sign-up admits |
| Anyone it signs in | Everyone with an account at the provider |
| Verified addresses at these domains | Addresses the provider reports as verified, at a listed domain or a subdomain of one |

People who already have an account sign in whatever the rule. **Anyone it
signs in** suits an identity provider only your people have accounts at; on a
public service such as Discord or Google it admits everyone there. A domain list
also limits a provider while registration is open. A refused sign-in ends on the
app's sign-in page with the reason.

A first sign-in through Discord fills in the person's Discord display name and
avatar, and suggests their Discord username.

## Create the provider application

In the developer console of each provider you want, create an OAuth
application for the instance:

| Provider | Where |
|---|---|
| Google | Google Cloud console → APIs & Services → Credentials → an OAuth client ID of type web application |
| GitHub | Settings → Developer settings → OAuth Apps → New OAuth App |
| Twitch | Twitch developer console → Applications → Register your application |
| Discord | Discord Developer Portal → your application → OAuth2. The client ID is the application ID; **Reset Secret** shows the client secret |

Give it this callback (redirect) URL:

```text
https://db.chat.example.com/auth/v1/callback
```

The host is `DB_DOMAIN`, the Supabase API, not the app's domain. The URL is
`API_EXTERNAL_URL` from `self-host/supabase/.env` followed by
`/auth/v1/callback`; the admin panel shows it with a **Copy** button.

Note the client ID and client secret the provider gives you.

A Discord application that already runs this instance's Discord bridge bot can
sign people in as well: add the callback URL to its OAuth2 redirects and use
its client ID and secret here.

## Set it up in the admin panel

1. Open **User settings** → **Instance admin** → **Config** →
   **Authentication**.
2. In the provider's card, paste the **Client ID** and the **Client secret**,
   then select **Save**.
3. Switch on **On sign-in page**.

The card's badge follows the sign-in service: **Applying…** until it has
taken the credentials, about 15 seconds, then **Active**. Nothing restarts and
nobody is signed out.

The secret is write-only: the panel shows **Saved** in its place and never
sends it back to a browser. Leave a field empty to keep the stored value; type
a new one to replace it. **Clear** deletes both and turns the provider off.
For a provider set here, switching **On sign-in page** off hides the button and
also turns the provider off in the sign-in service, so `/auth/v1/authorize`
refuses it too.

### How the credentials reach the sign-in service

The database keeps the client ID, and the secret in Supabase Vault
(`auth_provider_credentials`, readable by no client). Every 10 seconds the
federation server renders them into `50-harmony-oauth.env` in the
`auth-config` volume, mode `0600`:

```bash
# Written by the Harmony federation server from Admin, Authentication. Edits are overwritten.
GOTRUE_EXTERNAL_DISCORD_ENABLED='true'
GOTRUE_EXTERNAL_DISCORD_CLIENT_ID='123456789012345678'
GOTRUE_EXTERNAL_DISCORD_SECRET='…'
GOTRUE_EXTERNAL_DISCORD_REDIRECT_URI='https://db.chat.example.com/auth/v1/callback'
```

The sign-in service runs with `--config-dir` on that volume, read-only, and
reloads it five seconds after it changes. Only the federation server's
`HARMONY_AUTH_CONFIG_DIR` writes it; client IDs and secrets are limited to
letters, digits and `. _ ~ + / = -` in the database and again before the file
is written.

A provider set in the admin panel replaces the `supabase/.env` values below
for that provider. A cleared one stays off: the sign-in service never forgets
a value it loaded, so the file says `ENABLED=false` for it.

When the panel says the sign-in service does not take credentials from it, the
federation server has no `HARMONY_AUTH_CONFIG_DIR`: an instance whose
`docker-compose.yml` predates 1.9.8, or a manual deployment. Use the variables
below there, or mount one directory read-write into the federation server
(`HARMONY_AUTH_CONFIG_DIR`) and read-only into the sign-in service, started as
`auth --config-dir <dir>`. Both run as uid 1000 in their images.

## Set it up in supabase/.env

Without the admin panel, add three lines per provider to
`self-host/supabase/.env`:

```bash
GITHUB_ENABLED=true
GITHUB_CLIENT_ID=your-client-id
GITHUB_SECRET=your-client-secret
```

| Provider | Variables |
|---|---|
| Google | `GOOGLE_ENABLED`, `GOOGLE_CLIENT_ID`, `GOOGLE_SECRET` |
| GitHub | `GITHUB_ENABLED`, `GITHUB_CLIENT_ID`, `GITHUB_SECRET` |
| Twitch | `TWITCH_ENABLED`, `TWITCH_CLIENT_ID`, `TWITCH_SECRET` |
| Discord | `DISCORD_ENABLED`, `DISCORD_CLIENT_ID`, `DISCORD_SECRET` |

Apply them:

```bash
cd /opt/harmony/self-host
docker compose up -d
```

`self-host/supabase-overrides.yml` passes them to the sign-in service as
`GOTRUE_EXTERNAL_GITHUB_ENABLED`, `GOTRUE_EXTERNAL_GITHUB_CLIENT_ID` and
`GOTRUE_EXTERNAL_GITHUB_SECRET` (and likewise for `GOOGLE`, `TWITCH` and
`DISCORD`), with `GOTRUE_EXTERNAL_<PROVIDER>_REDIRECT_URI` set to
`API_EXTERNAL_URL/auth/v1/callback`. `configure.sh` neither writes nor
removes these keys, so they survive `harmony config` and `harmony update`.
The admin panel shows such a provider as **Set on the server**.

On a manual deployment with your own Supabase stack, set the
`GOTRUE_EXTERNAL_*` variables on its `auth` service directly; the upstream
compose file has no lines for them.

## Show the buttons

Each provider's **On sign-in page** switch in **Authentication** shows its
button. The buttons appear on the sign-in and registration pages the next time
they load, in the order Google, Twitch, GitHub, Discord.

The app decides which buttons to show in this order:

1. The providers switched on in the admin panel
   (`instance_config.oauth_providers`), when at least one is on.
2. Otherwise, `ENABLED_OAUTH_PROVIDERS` in `self-host/.env`, a comma-separated
   list such as `google,github` (`VITE_ENABLED_OAUTH_PROVIDERS` in a static
   build). A change needs `docker compose up -d`.
3. Otherwise, no buttons, and no divider between them and the email form.

Switching every provider off in the admin panel therefore falls back to
`ENABLED_OAUTH_PROVIDERS`. To hide all buttons, leave that variable empty
as well.

## Check it

- The provider's card in **Authentication** says **Active**.
- Open the sign-in page in a private window and select the provider's
  button. The provider's consent page should open.
- An error page from the provider about the redirect URI means the callback
  URL registered with the provider differs from
  `https://db.chat.example.com/auth/v1/callback`.
- An error after the provider's page sends you back comes from the sign-in
  service: `harmony logs auth` shows it. A provider whose `_ENABLED` key is
  not `true` is refused there.
- A card stuck on **Applying…**: `harmony logs federation-server` names a
  directory it cannot write, and `harmony logs auth` a file it cannot read
  (`reloader: error loading config`).

## Existing accounts

A first sign-in through Google, GitHub, Twitch or Discord either joins the account that
already has the person's address, or makes a new one. Which of the two is safe
depends on whether the instance confirms addresses by email.

Without SMTP the sign-in service confirms addresses automatically
(`ENABLE_EMAIL_AUTOCONFIRM=true`), and it then counts every address a provider
sends as verified, whether the provider checked it or not. Joining by address
would let anyone in:

- GitHub sends every address on the GitHub account, unverified ones included.
  Whoever adds your address to their GitHub account would sign in to your
  Harmony account, the admin's included.
- Google's `email_verified` and Discord's `verified` are ignored the same way,
  and the sign-in service takes the address Twitch sends as verified in every
  case.
- The other way round: whoever registers here with someone else's address,
  which nobody checks, would receive that person's first sign-in through any
  provider.

So the built-in providers are kept apart while addresses are confirmed
automatically. `configure.sh`, which `harmony install`, `harmony config` and
`harmony update` run, adds an entry per built-in provider to
`PROVIDER_LINKING_DOMAINS` in `self-host/supabase/.env`, also on the run that
sets up SMTP, since the accounts made before it never proved their address:

```bash
PROVIDER_LINKING_DOMAINS=discord=discord,github=github,google=google,twitch=twitch
```

An entry already there stays, so a choice made with `harmony auth linking`
holds across updates; an instance kept apart before 1.9.8 gains
`discord=discord` on its next update. The domains apply to a provider set in
the admin panel as to one set in `supabase/.env`. An instance that sends email from the start gets no
entries and joins by verified address.

| The person | Kept apart (without SMTP) | Joined by address |
|---|---|---|
| Signed in with this provider before | Signed in to that account | Signed in to that account |
| New, and no account has their address | A new account | A new account |
| New, and an account has their address | A new, separate account with the same address | Linked to that account when the provider marks the address verified |

People who signed in through the provider before keep their accounts, those
it joined by address included. Only first sign-ins change.

An account made by a first sign-in through a provider that is kept apart
belongs to that provider: the sign-in service lets it in only through the
provider. It cannot set a password, change its address, reset a password by
email or add a passkey, and `harmony admin reset-password` cannot give it a
password. The account that already had the address keeps its password.

Set it per provider:

```bash
harmony auth linking github --separate-accounts          # the default without SMTP
harmony auth linking google --link-existing-accounts     # with SMTP configured
harmony auth linking google --link-existing-accounts --provider-verifies-email
```

`--link-existing-accounts` writes `PROVIDER=default`. It is refused while
`ENABLE_EMAIL_AUTOCONFIRM=true` unless `--provider-verifies-email` states that
the provider hands out only addresses it has checked, and for GitHub it is
refused even then. `harmony auth providers` lists each provider under
**EXISTING ACCOUNTS**, and `harmony doctor` warns about a provider the sign-in
service has on that joins by address under automatic confirmation. A provider
counts once its `_ENABLED` key is `true`, button or not:
`/auth/v1/authorize` takes it without one.

An instance that ran without SMTP and set it up before 1.9.2 still holds the
accounts it made without it, whose addresses nobody checked. Keep its
providers apart with `harmony auth linking ID --separate-accounts`.

With SMTP, the sign-in service still takes the address Twitch sends as
verified in every case: Twitch documents it as verified, nothing here checks
it. Keep Twitch apart unless you rely on that.

## Your own identity provider

Any OpenID Connect (OIDC) provider can sign people in to Harmony, and so can
an OAuth 2.0 provider with a userinfo endpoint. Its button,
**Continue with NAME**, comes after the built-in ones on the sign-in and
registration pages.

The sign-in service (Supabase Auth, GoTrue) runs the exchange. It keeps the
provider's settings and client secret in its own table,
`auth.custom_oauth_providers`, which the API roles cannot read. The app
only knows the provider's id, name and icon, from
`instance_config.custom_oauth_providers`. `harmony auth add-provider` writes
both; the admin panel lists them but cannot change them.

### Requirements

- **Sign-in service 2.196.0.** Harmony's self-host stack runs it from
  Harmony 1.9.1 on (`harmony update`). Custom providers arrived in 2.187.0;
  issuers ending in `/` (Authentik) work from 2.190.0, and key sets that mix
  algorithms from 2.196.0.
- **HTTPS everywhere.** The issuer and every endpoint start with `https://`,
  with a certificate the `auth` container trusts: a public CA, not a
  self-signed one.
- **A public address.** The sign-in service refuses a provider whose host is
  `localhost` or `*.localhost`, or resolves to a loopback, private
  (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) or link-local address.
  It checks when you add the provider and again at sign-in. A provider on
  the same machine or LAN needs a DNS name that resolves to a public address
  from inside the `auth` container; see
  [A provider on the same machine or LAN](#a-provider-on-the-same-machine-or-lan).
- **A userinfo endpoint** that answers with `sub` and `email`. OIDC
  providers have one; see [ID token or userinfo](#id-token-or-userinfo).
- **An email address**, unless you add the provider with `--email-optional`.

### 1. Register Harmony with the provider

Create an OAuth client (an "application") at the provider:

| Setting | Value |
|---|---|
| Client type | Confidential (web application), with a client secret |
| Redirect URI | `https://db.chat.example.com/auth/v1/callback` |
| Scopes | `openid`, `email`, `profile` |
| Grant | Authorization code; PKCE (S256) allowed |

The redirect URI is the one the built-in providers use:
`API_EXTERNAL_URL` from `self-host/supabase/.env` followed by
`/auth/v1/callback`. `harmony auth providers` prints it, and so does
**Config** → **Authentication** in the admin panel.

### 2. Add it to Harmony

On the server:

```bash
harmony auth add-provider authentik --name Authentik \
  --issuer https://auth.example.com/application/o/harmony/ \
  --client-id hQ3gH2Xk8 \
  --icon https://auth.example.com/static/dist/assets/icons/icon.png
```

It asks for the client secret without showing it. For scripts, pass
`--client-secret-file FILE` (`-` reads standard input) or set
`HARMONY_OAUTH_CLIENT_SECRET`. Before it stores anything, it fetches
`ISSUER/.well-known/openid-configuration`, checks that its `issuer` equals
`--issuer`, and takes the provider's authorization, token and userinfo
endpoints from it. The provider's accounts stay apart from existing ones
([First sign-in and existing accounts](#first-sign-in-and-existing-accounts)):

```text
==> Recreating the auth service with PROVIDER_LINKING_DOMAINS=custom:authentik=custom:authentik...
==> Saving sign-in provider custom:authentik...
 ✓ Sign-in provider custom:authentik (Authentik) added; its button shows on the next load of the sign-in page
 ✓ Address and name: from the provider's userinfo endpoint
 ✓ Existing accounts: kept apart; a first sign-in through custom:authentik makes a new account

   Redirect (callback) URL to register with the provider:

     https://db.chat.example.com/auth/v1/callback
```

The provider's id is `custom:authentik`. Reload the sign-in page: the button
**Continue with Authentik** is there. Every option is in the
[command reference](/self-host/cli#harmony-auth).

### Authentik

1. **Applications** → **Providers** → **Create** → **OAuth2/OpenID
   Provider**. Name it `Harmony`; pick an authorization flow (the implicit
   consent flow skips the consent screen).
2. **Client type**: Confidential. **Redirect URIs/Origins**: Strict,
   `https://db.chat.example.com/auth/v1/callback`.
3. **Signing Key**: pick one, such as *authentik Self-signed Certificate*.
   Without one, Authentik signs ID tokens with HS256, which only matters
   with `--id-token`: the sign-in service refuses HS256.
4. Keep the default scope mappings (`openid`, `email`, `profile`).
5. **Applications** → **Applications** → **Create**: name `Harmony`, slug
   `harmony`, provider `Harmony`.
6. Open the provider. **OpenID Configuration Issuer** is the issuer, such as
   `https://auth.example.com/application/o/harmony/`, trailing slash
   included. Note the **Client ID** and **Client Secret**.

```bash
harmony auth add-provider authentik --name Authentik \
  --issuer https://auth.example.com/application/o/harmony/ \
  --client-id <Client ID>
```

Authentik's `email` scope sends `email_verified`; see
[First sign-in and existing accounts](#first-sign-in-and-existing-accounts)
for when it matters.

### Dex

Dex keeps its clients in its own configuration. Add Harmony under
`staticClients`, with the redirect URI from
[step 1](#1-register-harmony-with-the-provider):

```yaml
staticClients:
- id: harmony
  name: Harmony
  secret: <a long random string>
  redirectURIs:
  - https://db.chat.example.com/auth/v1/callback
```

```bash
harmony auth add-provider dex --name Dex \
  --issuer https://sso.example.com/dex \
  --client-id harmony
```

The issuer is the address Dex is served at, path included, without a
trailing slash. With the LDAP connector, Dex's `email` scope sends
`email_verified: true`; see
[First sign-in and existing accounts](#first-sign-in-and-existing-accounts)
for when it matters.

**YunoHost's `dex` app** registers the client when it is installed:

```bash
yunohost app install dex -a "domain=sso.example.com&path=/dex&oidc_name=harmony&oidc_secret=<a long random string>&oidc_callback=db.chat.example.com/auth/v1/callback"
```

`oidc_callback` is the redirect URI without `https://`; the app adds the
scheme. The issuer is then `https://sso.example.com/dex`. That app sends a
name and an address, no `preferred_username` and no picture: the username of
a first sign-in is the part of the address before `@`, and the display name
is the directory's name. Checked with Dex 2.46.1 as packaged by YunoHost.

### A provider on the same machine or LAN

A provider that shares the server or its network often has a name that is
public from outside and resolves to a LAN address from inside the `auth`
container. The sign-in service then refuses it with
`URL cannot resolve to private network addresses`. Give the `auth` container
the provider's public address in `self-host/docker-compose.override.yml`:

```yaml
services:
  auth:
    extra_hosts:
      - "sso.example.com:203.0.113.10"
```

```bash
cd self-host && docker compose up -d auth
```

Docker Compose reads that file with `docker-compose.yml` on every command,
`harmony update` included, so the entry stays when the container is made
again. A line added to a running container's `/etc/hosts` does not. An
install whose `self-host/.env` sets `COMPOSE_FILE` (`HARMONY_BUILD=1`) lists
its files there: add `docker-compose.override.yml` to that list.

The public address has to answer from the server itself. On a home network
that needs NAT loopback (hairpin NAT) on the router.

### Any other OIDC provider

Keycloak, Zitadel, Better Auth's OAuth provider, Kanidm and the like
work the same way. The issuer is the `issuer` value of the provider's
discovery document; check it before adding:

```bash
curl -s https://sso.example.com/realms/main/.well-known/openid-configuration | jq -r .issuer
```

```bash
harmony auth add-provider keycloak --name "Example SSO" \
  --issuer https://sso.example.com/realms/main --client-id harmony
```

When the discovery document is not at `ISSUER/.well-known/openid-configuration`,
give its URL as well:

```bash
harmony auth add-provider betterauth --name "Example Account" \
  --issuer https://auth.example.com/api/auth \
  --discovery-url https://auth.example.com/.well-known/openid-configuration \
  --client-id harmony
```

With Better Auth, register the client with the redirect URI above and the
`openid`, `email` and `profile` scopes. Its ID token carries no address; its
userinfo endpoint does, which is where Harmony reads it.

### ID token or userinfo

An OIDC provider can hand over the person's address and name in the ID
token, from its userinfo endpoint, or both. OpenID Connect lets it keep them
for userinfo when the sign-in also gets an access token, and Better Auth and
Authelia (4.39 and later) do. The sign-in service reads only one of the two:

| Added with | Reads | Needs |
|---|---|---|
| `--issuer` | userinfo, with the access token from the token endpoint | A `userinfo_endpoint` in the discovery document |
| `--issuer` and `--id-token` | The ID token, verified against the provider's keys | The address in the ID token; an RS, ES, PS or EdDSA signing key (HS256 is refused) |

Without `--id-token`, `add-provider` stores the provider with the endpoints
of its discovery document; a document without `userinfo_endpoint` gives an
ID token provider. So does Amazon Cognito
(`https://cognito-idp.REGION.amazonaws.com/POOL`): its userinfo sends
`email_verified` as text, which the sign-in service cannot read, and its ID
token carries the address. `--userinfo` is refused for it. Harmony 1.9.1 to 1.9.7 added every `--issuer` provider as
an ID token one, and they stay that way while they work. `harmony auth
providers` shows each one under **ADDRESS FROM**.

A sign-in through an ID token provider that keeps the address for userinfo
ends with `Error getting user email from external provider`. Switch it:

```bash
harmony auth add-provider betterauth --userinfo
```

It asks for the client secret again: the sign-in service does not hand back
the stored one, and the provider is made again under the same id. Its
button, settings and accounts stay. If the sign-in service refuses the new
form, the old one is put back with the secret you gave. `--id-token`, with
`--issuer`, switches back.

### OAuth 2.0 without discovery

A provider without OIDC discovery needs its three endpoints. Its userinfo
response must carry `sub` and `email`:

```bash
harmony auth add-provider forge --name "Example Forge" \
  --authorize-url https://forge.example.com/oauth/authorize \
  --token-url https://forge.example.com/oauth/token \
  --userinfo-url https://forge.example.com/api/v1/user \
  --scopes "read:user user:email" --client-id 7c1f0e
```

### First sign-in and existing accounts

The sign-in service knows a person by the provider's `sub` claim. What a
first sign-in does with an account that already has the same address is set
per provider:

| The person | Kept apart (default) | `--link-existing-accounts` |
|---|---|---|
| Signed in with this provider before | Signed in to that account | Signed in to that account |
| New, and no account has their address | A new account; they pick a username and display name, prefilled from the provider's `name`, `preferred_username` and `picture` | The same |
| New, and an account has their address | A new, separate account with the same address | When the address counts as verified, the provider is linked to that account and they are signed in to it; otherwise a separate account is made, and it must confirm its address by email before it can sign in |

Registration set to `invite` or `closed` refuses the new accounts, as it does
for the built-in providers, unless the provider has a
[rule of its own](#new-accounts-per-provider); existing accounts still sign in.

A new provider is kept apart. `harmony auth add-provider` adds
`custom:ID=custom:ID` to `PROVIDER_LINKING_DOMAINS` in
`self-host/supabase/.env` and recreates the sign-in service before it saves
the provider:

```bash
PROVIDER_LINKING_DOMAINS=custom:authentik=custom:authentik
```

Linking follows the address. An address counts as verified when the provider
marks it so (`email_verified: true`), or always when the instance confirms
addresses automatically (`ENABLE_EMAIL_AUTOCONFIRM=true`, the default without
SMTP). With automatic confirmation, anyone who can make your provider vouch
for an address signs in to the Harmony account that has it, the admin's
included, whether or not the provider checked the address: self-registration
in Keycloak or Authentik lets anyone type any address. So
`--link-existing-accounts` is refused while `ENABLE_EMAIL_AUTOCONFIRM=true`,
unless you add `--provider-verifies-email` for a provider that only hands out
addresses it has checked:

```bash
harmony auth add-provider authentik --link-existing-accounts             # with SMTP configured
harmony auth add-provider authentik --link-existing-accounts --provider-verifies-email
harmony auth add-provider authentik --separate-accounts                  # back to the default
```

Each runs on an existing provider too and changes only this setting.
`harmony auth providers` shows it per provider under **EXISTING ACCOUNTS**,
and `harmony doctor` warns about a provider that links by address under
automatic confirmation. An account a provider kept apart signs in only
through it, as for the [built-in providers](#existing-accounts).

`PROVIDER_LINKING_DOMAINS` takes comma-separated `provider=domain` pairs:
providers that share the name after `=` link to each other and to nothing
else (`custom:a=staff,custom:b=staff`). A value that is not such pairs stops
the sign-in service from starting; `harmony doctor` checks it. After editing
it by hand, run `docker compose up -d auth`.

### Change or remove a provider

`harmony auth add-provider` with an existing id updates that provider; give
only what changes, and it keeps reading what it read. A new client secret:

```bash
harmony auth add-provider authentik --client-secret-file /root/authentik-secret
```

```bash
harmony auth providers                   # the providers, whether the sign-in page shows them, how they link
harmony auth remove-provider authentik   # removes the provider, its button and its linking entry
```

An account that signed in only through a removed provider has no way in.
One the provider joined by address gets back in with a password:
`harmony admin reset-password --username NAME`. One it kept apart signs in
only through the provider; adding the provider back under the same id lets it
in again.

The client secret is in the database, so it is in every backup
(`harmony backup`), like the rest of the `auth` schema.

### On a manual deployment

With your own Supabase stack, the `auth` service needs:

- the `supabase/gotrue` image at `v2.196.0` or later;
- `GOTRUE_CUSTOM_OAUTH_EXTERNAL_URL` set to the public URL of the sign-in
  service, `https://db.chat.example.com/auth/v1`, when `API_EXTERNAL_URL`
  lacks the `/auth/v1` path. The callback is this URL followed by
  `/callback`.

`harmony auth` works with the self-host stack only. Elsewhere, create the
provider through the sign-in service's admin API with the service role key,
then add its button to `instance_config`. As `harmony auth add-provider`
does, give the endpoints of the provider's discovery document, so the
sign-in service reads userinfo:

```bash
curl -X POST https://db.chat.example.com/auth/v1/admin/custom-providers \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"provider_type":"oauth2","identifier":"custom:authentik","name":"Authentik",
       "authorization_url":"https://auth.example.com/application/o/authorize/",
       "token_url":"https://auth.example.com/application/o/token/",
       "userinfo_url":"https://auth.example.com/application/o/userinfo/",
       "client_id":"...","client_secret":"...","scopes":["openid","email","profile"]}'
```

`"provider_type":"oidc"` with `"issuer"` in place of the three endpoints
reads the ID token instead ([ID token or userinfo](#id-token-or-userinfo)).

```sql
UPDATE public.instance_config
   SET config_value = '[{"id":"custom:authentik","name":"Authentik","icon":"https://auth.example.com/icon.png"}]'
 WHERE config_key = 'custom_oauth_providers';
```

### Troubleshooting your own provider

`harmony logs auth` shows the sign-in service's side of each attempt.

| Symptom | Cause | Fix |
|---|---|---|
| `URL cannot resolve to private network addresses` or `URL cannot point to localhost or loopback addresses` | The provider's host resolves to a LAN, loopback or link-local address from the `auth` container | Use a DNS name that resolves to a public address, or give the container that address: [A provider on the same machine or LAN](#a-provider-on-the-same-machine-or-lan) |
| `oidc: issuer mismatch, expected A got B` | `--issuer` differs from the discovery document's `issuer`, often by a trailing `/` | Pass B exactly |
| `the discovery document of ISSUER names no userinfo_endpoint` | `--userinfo` for a provider without userinfo | Use `--id-token` |
| `switching custom:ID to read from userinfo makes it again and needs the client secret` | `--userinfo` or `--id-token` changes what the provider reads | Give the secret (prompt, `--client-secret-file` or `HARMONY_OAUTH_CLIENT_SECRET`) |
| `discovery request to ... returned 404 Not Found` | No discovery document under the issuer | Check the issuer, or pass `--discovery-url` |
| `x509: certificate signed by unknown authority` | The provider's certificate is not from a public CA | Serve it with a publicly trusted certificate |
| `this auth service has no custom sign-in providers` | The sign-in service is older than 2.187.0 | `harmony update` |
| The provider's page says the redirect URI is invalid | The redirect URI registered with the provider differs | Register `https://db.chat.example.com/auth/v1/callback` exactly |
| Back on Harmony: `failed to verify ID token`, with `unsupported` algorithm | An ID token provider signs with HS256 | `harmony auth add-provider ID --userinfo`, or give the client an RSA, EC or Ed25519 signing key (Authentik: **Signing Key**) |
| Back on Harmony: `Error getting user email from external provider`, and `harmony auth providers` says `ID token` | The provider keeps the address for userinfo (Better Auth, Authelia 4.39+) | `harmony auth add-provider ID --userinfo` |
| Back on Harmony: `Error getting user profile from external provider`, and `harmony logs auth` says `cannot unmarshal string into Go struct field Claims.email_verified` | The provider's userinfo sends `email_verified` as text, as Amazon Cognito does | `harmony auth add-provider ID --issuer URL --id-token` (Cognito needs no `--id-token`); it asks for the client secret |
| Back on Harmony: `Error getting user email from external provider`, from a userinfo provider | No address from the provider | Grant the `email` scope or map an email claim; or re-add with `--email-optional` |
| Back on Harmony: `Unverified email with custom:ID` | The provider sent `email_verified: false` and the instance confirms addresses by email | The person confirms through the email they received, or the provider marks addresses verified |
| Back on Harmony: `This instance is not taking new accounts.` or `This instance takes new accounts by invitation only.` | Registration is `closed` or `invite`, and the provider follows it | `harmony auth sign-up ID --open` or `--domains`, or invite the person first |
| Back on Harmony: `Signups not allowed for this instance` | The auth service's own sign-up switch is on (`DISABLE_SIGNUP=true`), which refuses every new account | `harmony registration` with your policy; `harmony doctor` says why the switch stays on |
| Back on Harmony: `New accounts through this sign-in are limited to some email domains…` or `…need an email address the sign-in provider has verified.` | The provider's domain list does not include the address, or the provider did not mark it verified | Add the domain (`harmony auth sign-up ID --domains`), or have the provider verify addresses |
| A JSON page saying `custom provider custom:ID not found` | The button outlived its provider | `harmony auth remove-provider ID` |
| No button | The provider has no entry in `instance_config` (`harmony auth providers` shows `no button`) | Run `harmony auth add-provider ID` again |

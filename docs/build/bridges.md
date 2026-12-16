---
title: Writing a bridge
description: How a Discord or Matrix bridge program works against Harmony - the Bridge v2 API, its configuration object, relayed authors, and message, thread and emoji mapping.
---

# Writing a bridge

A bridge relays messages between Harmony channels and another platform. This page is for developers who write or modify a bridge program: it describes the Bridge v2 API, the configuration a bridge receives, and how a bridge maps authors, messages, threads, reactions and emoji between the two sides. Server owners who want to connect a server to Discord should read [Discord bridge](/run/discord-bridge); operators who host bridges should read [Discord bridges](/self-host/discord-bridges).

The official bridge is [harmony-discord-bridge](https://github.com/y4my4my4m/harmony-discord-bridge). It is the reference client for everything on this page.

## Scope

A Discord bridge is a bot of type Bridge, tied to one server through a bridge record that holds its configuration and channel pairs. Its setup API, the routes under `/bridge/v2`, and the Discord mapping routes are Discord's.

A Matrix bridge is set up the same way through its own routes, under [`/bridge/v2/matrix`](#matrix-bridge-setup). The reference client is [harmony-matrix-bridge](https://github.com/y4my4my4m/harmony-matrix-bridge); its [README](https://github.com/y4my4my4m/harmony-matrix-bridge#readme) covers service configuration and deployment. A Matrix program can also run as a [custom bot](#register-a-custom-matrix-bot) its owner registers for chosen channels.

A bridge to another platform can run as an ordinary bot, with the [gateway](/build/gateway) and the [REST API](/build/rest). Its relayed messages then appear under the bot's own name: the server drops `discord_user` and `bridge_source` metadata from a bot whose bridge does not relay the channel.

## How a bridge is set up

A server has at most one Discord bridge. Setting it up under **Server settings** → **Bridges** → **Discord** creates the bridge record and a bot of type Bridge for it, installed in the server with Read messages, Send messages, Manage channels and Manage roles. The bridge program authenticates with that bot's token. How it gets the token depends on where it runs:

| Mode | In the app | Who runs the program | How the program gets the Harmony token |
|---|---|---|---|
| `self` | **Run it yourself** | The community, on its own computer | Trades a one-time setup code for the token with [`POST /bridge/v2/redeem`](#post-redeem) |
| `hosted` | **Use your own bot, run on this instance** | The instance's bridge host, with the community's Discord bot | [`GET /bridge/v2/hosted`](#get-hosted), with the instance's host secret |
| `instance` | **Use *name*'s bot**, named after the instance | The instance's bridge host, with the instance's own Discord bot | [`GET /bridge/v2/hosted/instance`](#get-hosted-instance), with the instance's host secret |

Once it has a token, the program uses the same three things in every mode: the gateway for events, the REST API for writes, and the bridge-bot routes of the Bridge v2 API for its configuration and status.

## Bridge v2 endpoints

Base URL: `https://<instance>/bot-gateway/bridge/v2`.

| Method | Path | Authentication | Purpose |
|---|---|---|---|
| `POST` | [`/redeem`](#post-redeem) | A setup code in the body | Trade a setup code for the bridge bot's token |
| `GET` | [`/config`](#get-config) | `Authorization: Bot <token>` of a bridge bot | Read the bridge's configuration |
| `POST` | [`/status`](#post-status) | Bridge bot token | Report health and the Discord side's channels |
| `POST` | [`/pairs`](#post-pairs) | Bridge bot token | Pair a Discord channel with a Harmony channel from the Discord side |
| `DELETE` | [`/pairs/{discord channel id}`](#delete-pairs) | Bridge bot token | Remove a pair from the Discord side |
| `GET` | [`/imports`](#history-import) | Bridge bot token | List the bridge's history import jobs |
| `POST` | [`/imports`](#history-import) | Bridge bot token | Queue import jobs for pairs |
| `PATCH` | [`/imports/{id}`](#history-import) | Bridge bot token | Report a job's state and progress |
| `POST` | [`/imports/{id}/cancel`](#history-import) | Bridge bot token | Cancel a job |
| `POST` | [`/imports/{id}/messages`](#history-import) | Bridge bot token | Insert a batch of old messages |
| `POST` | [`/imports/{id}/threads`](#history-import) | Bridge bot token | Create an old thread |
| `POST` | [`/imports/{id}/replies/link`](#history-import) | Bridge bot token | Link imported replies to their originals |
| `GET` | [`/hosted`](#get-hosted) | `X-Bridge-Host-Secret` header | List hosted bridges with their tokens |
| `GET` | [`/hosted/instance`](#get-hosted-instance) | `X-Bridge-Host-Secret` header | The instance's Discord bot and the bridges it runs |
| `GET` | [`/discord/authorize`](#discord-authorize-and-callback) | None (browser) | Redirect to Discord's consent screen for the instance bot |
| `GET` | [`/discord/callback`](#discord-authorize-and-callback) | None (browser) | Discord's OAuth2 redirect; links the Discord server to the bridge |

The bridge-bot routes answer `403` `Bot is not a Discord bridge` when the token's bot drives no bridge, and `503` `Bridge lookup unavailable` when the lookup fails. They count against the [REST rate limit](/build/permissions-rate-limits#rest-rate-limits); the others are [limited per IP address](/build/permissions-rate-limits#bridge-v2-public-route-limits). Every response of `/redeem`, `/hosted`, `/hosted/instance` and the `/discord` routes carries `Cache-Control: no-store`.

### POST /redeem

Trades a setup code for the bridge bot's Harmony token. Server owners get the code under **Server settings** → **Bridges** → **Discord** → **Run it myself** → **Get a setup code**.

```json
{ "code": "HB-7KQM-2XRT-9PLD" }
```

The code is `HB-` followed by three groups of four characters. Case, separators and the `HB` prefix are optional when typed. A code lasts 30 minutes, works once, and getting a new code cancels older ones.

```json
{
  "bridge_id": "1c5e…",
  "server_id": "9a02…",
  "harmony_token": "harmony_bot_…",
  "base_url": "https://harmony.example.com",
  "api_url": "https://harmony.example.com/bot-gateway",
  "gateway_url": "wss://harmony.example.com/bot-gateway/gateway"
}
```

| Field | Description |
|---|---|
| `harmony_token` | The bridge bot's token. Redeeming revokes the bot's previous tokens. |
| `base_url` | The instance's public URL. |
| `api_url` | The gateway's base: the REST API is at `{api_url}/api/v1` and this API at `{api_url}/bridge/v2`. |
| `gateway_url` | The gateway WebSocket. |

When the instance has no configured public URL, the three URLs are built from the origin the request reached, without the `/bot-gateway` prefix. Any failure, whether an unknown, used, expired or malformed code, answers `400` `{ "error": "Invalid or expired setup code", "code": "invalid_code" }`.

### GET /config

Returns the bridge's configuration. The gateway also pushes this object as [`BRIDGE_CONFIG_UPDATE`](/build/gateway#bridge-config-update) on each new connection and on every change, so a bridge can rely on events after its first read.

```json
{
  "bridge_id": "1c5e…",
  "server_id": "9a02…",
  "mode": "self",
  "discord_guild_id": "80351110224678912",
  "settings": {
    "sync_member_list": true,
    "sync_presence": false,
    "sync_reactions": true,
    "sync_edits": true,
    "sync_deletes": true
  },
  "updated_at": "2026-10-13T08:12:44.120391+00:00",
  "base_url": "https://harmony.example.com",
  "pairs": [
    {
      "harmony_channel_id": "c2d4f8a0-…",
      "harmony_channel_name": "general",
      "discord_channel_id": "80351110224678913",
      "discord_channel_name": "general",
      "direction": "both"
    }
  ],
  "harmony_channels": [
    { "id": "c2d4f8a0-…", "name": "general", "type": 0, "category": "Text", "category_id": "4b1e…", "encrypted": false }
  ]
}
```

| Field | Type | Description |
|---|---|---|
| `bridge_id` | UUID | |
| `server_id` | UUID | The Harmony server. |
| `mode` | string | `self`, `hosted` or `instance`. |
| `discord_guild_id` | string or `null` | The Discord server the bridge serves. |
| `settings` | object | The server owner's choices: `sync_member_list`, `sync_presence`, `sync_reactions`, `sync_edits`, `sync_deletes`, all booleans. Harmony stores and delivers them; the bridge program applies them. |
| `updated_at` | ISO 8601 | Last configuration change. |
| `base_url` | string or `null` | The instance's public URL. |
| `pairs` | array | Paired channels; see below. |
| `harmony_channels` | array | Every channel of the server the bridge bot can see, categories excluded, ordered by position, then name. |
| `history_import` | object | `{ "enabled": boolean, "reason": null \| "instance_off" \| "bridge_mode" }`. Whether this bridge may [import history](#history-import): the instance switch is `self_run` and the bridge's `mode` is `self`, or the switch is `all`. Absent on a gateway before 1.9.7: treat as disabled. |
| `privacy_version` | string | Opaque. Changes whenever the server's [opt-out list](#privacy) changes; fetch the list again when it differs. |

| Pair field | Description |
|---|---|
| `harmony_channel_id`, `harmony_channel_name` | The Harmony side. |
| `discord_channel_id`, `discord_channel_name` | The Discord side. |
| `direction` | `both`, `to_harmony` or `to_discord`: which way messages flow. |

| Channel field | Description |
|---|---|
| `id`, `name` | |
| `type` | `0` text, `1` voice. |
| `category`, `category_id` | The channel's category name and ID, or `null`. |
| `encrypted` | `true` when the channel's messages are end-to-end encrypted. The bridge cannot read them. |

`503` `Bridge configuration unavailable` means a lookup failed; retry.

### POST /status

The bridge's heartbeat and its view of Discord. The app's bridge page reads it to show health, problems and the Discord channels available for pairing. The app shows the bridge offline when its last report is more than 90 seconds old, so report well within that, for example every 30 seconds.

```json
{
  "version": "2.4.1",
  "discord": {
    "connected": true,
    "application_id": "1100000000000000000",
    "bot_user": { "id": "1100000000000000001", "name": "Harmony Bridge", "avatar": "…" },
    "intents": { "message_content": true, "members": true, "presence": false }
  },
  "harmony": { "connected": true },
  "guilds": [
    {
      "id": "80351110224678912",
      "name": "My Community",
      "icon": "…",
      "channels": [
        {
          "id": "80351110224678913",
          "name": "general",
          "type": 0,
          "parent_id": null,
          "position": 0,
          "can_view": true,
          "can_send": true,
          "can_manage_webhooks": true,
          "everyone_can_view": true
        }
      ]
    }
  ],
  "problems": [{ "code": "cannot_send", "params": { "discord_channel_id": "80351110224678914" } }]
}
```

`everyone_can_view` (bridge 2.8.0) is whether `@everyone` has View Channel and Read Message History in the channel. The app marks a pair whose channel reports `false` as private on Discord and asks a second consent before importing it; the gateway keeps the field only when it is a boolean. Omit it when the `@everyone` role is unknown.

The gateway keeps only these fields. Strings are cut (names to 100 characters, `icon` and `avatar` to 512, `version` to 64); IDs must be 1 to 20 digits, and a guild or channel without a valid `id` is dropped. At most 100 guilds, 500 channels per guild and 50 problems are kept. A problem `code` matches `^[a-z][a-z0-9_]{0,63}$`; it keeps up to 10 `params` whose keys match `^[a-z][a-z0-9_]{0,31}$`, with string values cut to 200 characters, numbers and booleans.

What Harmony stores:

- Always: the status, the version and the time of the report.
- When `discord.connected` is `true`: also the guild snapshot, the Discord application ID and bot name, and the names of paired Discord channels. If no guild is selected and the snapshot holds exactly one, that guild is selected. An `instance` bridge keeps only its own linked guild.

Returns `{ "ok": true, "discord_guild_id": "…" }` with the bridge's guild, which can be `null`. A body that is not an object answers `400`; a stored status over 64 KiB or snapshot over 2 MiB answers `400` `Status not stored`.

The app explains these problem codes, using the `params` shown:

| Code | Shown as | Params |
|---|---|---|
| `discord_token_invalid` | Discord rejected the bot token. | |
| `intent_missing` | Discord refused an intent. | `intent`: `message_content`, `members` or `presence` |
| `bot_not_in_guild` | The bot isn't in the Discord server. | `guild_id` |
| `no_guild` | The bot isn't in any Discord server yet. | |
| `guild_not_selected` | No Discord server chosen yet. | |
| `channel_not_visible` | The bot can't see a channel. | `discord_channel_id` or `harmony_channel_id` |
| `cannot_send` | The bot can't post in a channel. | `discord_channel_id` or `harmony_channel_id` |
| `cannot_manage_webhooks` | The bot can't manage webhooks in a channel. | `discord_channel_id` or `harmony_channel_id` |
| `harmony_auth_failed` | The bridge can no longer sign in to Harmony. | |
| `harmony_channel_missing` | A paired Harmony channel no longer exists. | |
| `harmony_channel_encrypted` | A channel is end-to-end encrypted. | `harmony_channel_id` |
| `rate_limited` | Discord or this instance is slowing the bridge down. | |
| `discord_unreachable` | The bridge can't reach Discord. | |
| `harmony_unreachable` | The bridge can't reach the instance. | |
| `message_content_needed_for_import` | A history import is waiting for the Message Content Intent. | |
| `private_threads_skipped` | A notice: the import left out a channel's private threads. It doesn't count as a problem to fix, and the bridge stays "online". | `discord_channel_id`, optional `count` |

Any other code shows as "The bridge reported a problem" with the code. The app derives `intent_missing`, `no_guild` and `bot_not_in_guild` from the status on its own as well.

### POST /pairs

Pairs a Discord channel with a Harmony channel, for a bridge that offers linking from the Discord side.

| Field | Type | Description |
|---|---|---|
| `discord_channel_id` | string | Required. A channel of the bridge's guild, as the last status report listed it. |
| `harmony_channel_id` | UUID | Required. A channel of the bridge's server that the bridge bot can see; not a category. |
| `direction` | string | `both` (default), `to_harmony` or `to_discord`. |
| `discord_channel_name` | string | Optional; defaults to the name in the snapshot. |

Sending an existing pair again updates its direction and name. Returns `201` with `{ "id", "harmony_channel_id", "discord_channel_id", "direction" }`.

| Status | Cause |
|---|---|
| `400` | A malformed ID or direction, a Harmony channel of another server, no guild selected yet, or a Discord channel not in the selected guild. |
| `403` | `The bridge bot cannot see that Harmony channel` |
| `409` | Either channel is already paired with another. |

### DELETE /pairs

`DELETE /bridge/v2/pairs/{discord channel id}` removes the pair of that Discord channel. Returns `204`, or `404` `That Discord channel is not paired`.

Adding or removing a pair changes the configuration, so the bridge receives `BRIDGE_CONFIG_UPDATE`.

### GET /hosted

For the instance's bridge host, not for community bridges. The request carries `X-Bridge-Host-Secret`, the secret the operator configured on the gateway and the host. Returns the bridges the instance runs with a community's own Discord bot:

```json
[{ "bridge_id": "1c5e…", "harmony_token": "harmony_bot_…", "discord_token": "…" }]
```

`404` while the gateway has no host secret of at least 32 characters or the instance does not host bridges; `401` `Invalid host secret`; `503` `Hosting state unavailable`.

### GET /hosted/instance

For the instance's bridge host. Same header. Returns the instance's own Discord bot and the bridges linked to it:

```json
{
  "application_id": "1100000000000000000",
  "discord_token": "…",
  "presence": false,
  "bridges": [{ "bridge_id": "1c5e…", "harmony_token": "harmony_bot_…", "discord_guild_id": "80351110224678912" }]
}
```

`presence` says whether the instance enables Discord presence for the shared bot. `404` while the instance bot is off or not configured.

### Discord authorize and callback

`GET /bridge/v2/discord/authorize?state=…` and `GET /bridge/v2/discord/callback` run the browser flow behind **Use *name*'s bot**: the app sends the server owner to `authorize`, which redirects to Discord's consent screen; Discord redirects back to `callback`, which links the Discord server to the bridge and returns the browser to the server's **Bridges** settings, **Discord** tab, with `linked=1` or a `link_error` (`state_invalid`, `guild_linked_elsewhere`, `discord_denied`, `exchange_failed`, `limit_reached`). Bridge programs do not call these routes. The operator registers `https://<instance>/bot-gateway/bridge/v2/discord/callback` as the Discord application's redirect URI.

## Matrix bridge setup

Since Harmony 1.9.9 (`matrix_bridge_v2` in the gateway's [capabilities](/build/gateway#ready)). A server has at most one Matrix bridge set up under **Server settings** → **Bridges** → **Matrix**, beside its Discord bridge and any [custom Matrix bots](#register-a-custom-matrix-bot). Setting it up creates the bridge record and a bot for it. That bot is an ordinary bot (type Bot, `bridge_platform` `matrix`) installed with Read messages and Send messages for the paired channels alone: pairing a channel adds it to the install's channel list, unpairing removes it. Its bindings are not the custom-bot RPCs' to change (`22023`).

As a Discord bridge, it runs in one of three modes:

| Mode | Who runs the program | How the program gets its tokens | How a room is paired |
|---|---|---|---|
| `self` | The community | Trades a setup code for the Harmony token with [`POST /redeem`](#matrix-redeem); its Matrix connection is its own configuration | A manager names the room, and the bridge binds it |
| `hosted` | The instance's Matrix bridge host, with the community's own Matrix account | [`GET /host`](#matrix-host), with the host secret | As `self` |
| `instance` | The instance's Matrix bridge host, with the instance's own Matrix connection | [`GET /host`](#matrix-host), with the host secret | With a [room code](#room-codes) posted in the room |

Once it has a Harmony token, the program uses `/config`, `/status` and the gateway in the same way in every mode. A host uses each bridge's own token.

Base URL: `https://<instance>/bot-gateway/bridge/v2/matrix`.

| Method | Path | Authentication | Purpose |
|---|---|---|---|
| `POST` | [`/redeem`](#matrix-redeem) | A setup code in the body | Trade a setup code for the bridge bot's token |
| `GET` | [`/config`](#matrix-config) | `Authorization: Bot <token>` of a Matrix bridge's bot | Read the bridge's configuration |
| `POST` | [`/status`](#matrix-status) | Matrix bridge bot token | Report health, rooms and the pairs' state |
| `GET`, `PUT`, `DELETE` | [`/privacy/optouts`](#matrix-privacy) | Matrix bridge bot token, or a custom Matrix bot's | Opt-outs of Matrix users |
| `POST` | [`/privacy/erase`](#matrix-privacy) | Matrix bridge bot token, or a custom Matrix bot's | Erase what the bridge brought from a Matrix user |
| `GET` | [`/host`](#matrix-host) | `X-Bridge-Host-Secret` header | What the Matrix bridge host runs, with its tokens |
| `POST` | [`/host/status`](#matrix-host-status) | `X-Bridge-Host-Secret` header | Report the host's health |
| `POST` | [`/host/link`](#room-codes) | `X-Bridge-Host-Secret` header | Link a room by a code posted in it |

`/config` and `/status` answer `403` `Bot is not a managed Matrix bridge` when the token's bot drives none and `503` `Bridge lookup unavailable` when the lookup fails. They count against the [REST rate limit](/build/permissions-rate-limits#rest-rate-limits); `/redeem` and the host routes are [limited per IP address](/build/permissions-rate-limits#bridge-v2-public-route-limits), as Discord's. The bot of a Matrix bridge has the bridge limit, 3000 requests a minute over all routes unless the instance changed it.

### Matrix redeem

As [`POST /redeem`](#post-redeem), with codes of the form `MX-XXXX-XXXX-XXXX`, the same answer and the same single failure. The prefix is optional when typed. A code of the other platform answers `400` and is not used up. A code stops working when the manager who got it no longer manages the server.

### Matrix config

Returns the bridge's configuration. The gateway pushes the same object as [`BRIDGE_CONFIG_UPDATE`](/build/gateway#bridge-config-update).

```json
{
  "bridge_id": "6f0a…",
  "server_id": "9a02…",
  "mode": "self",
  "updated_at": "2026-11-26T08:12:44.120391+00:00",
  "base_url": "https://harmony.example.com",
  "privacy_version": "3:1764144000000",
  "pairs": [
    {
      "channel_id": "c2d4f8a0-…",
      "channel_name": "general",
      "room_id": null,
      "room_alias": "#general:example.org",
      "direction": "both",
      "sender_mode": "ghost",
      "encrypted": false
    }
  ]
}
```

| Pair field | Description |
|---|---|
| `channel_id`, `channel_name` | The Harmony channel. |
| `room_id` | The Matrix room. `null` until the bridge binds the room of `room_alias`, and in an `instance` bridge while no code links a room to the channel: leave that pair alone. |
| `room_alias` | The alias a manager named, or `null` for a room named by its ID. |
| `direction` | `both`, `to_harmony` or `to_matrix`. The bridge applies it. |
| `sender_mode` | `ghost` or `relay`; see [Matrix sender modes](#matrix-sender-modes-and-mentions). |
| `encrypted` | `true` when the channel's messages are end-to-end encrypted. Do not relay it. |

`updated_at` moves with the pairs (added, removed, another room, direction or sender mode, a bound room), the bot, the server's opt-outs of Matrix people, and its members' [Matrix opt-outs](#member-opt-out). Status reports do not move it. `503` `Bridge configuration unavailable` means a lookup failed; retry.

For a pair with a `room_alias` and no `room_id`, resolve the alias, join the room, check that it is not encrypted, and bind it with [`PUT /channels/{channel.id}/bridge-room`](/build/rest#matrix-room-binding-and-eligible-members), sending the `room_alias` you resolved. A pair whose alias changed meanwhile answers `409` `room_changed`: read the configuration again. `409` `room_in_use` means another channel of this instance has the room. Join a room only when a pair names it.

Naming a room claims nothing: a manager of any server may name it, and the first bridge that binds it has it. A [room code](#room-codes) posted in the room moves it to the code's channel. The earlier pair then holds no room: its state is `error` with `room_in_use`, [`GET bridge-room`](/build/rest#matrix-room-binding-and-eligible-members) answers a `null` `room_id`, and nothing passes through the channel until it is paired with another room. An `instance` bridge binds no new room through `PUT bridge-room` (`409` `room_in_use`); a room is linked to it by a code alone.

### Matrix status

The bridge's heartbeat, for example every 30 seconds. The app's bridge page reads it.

```json
{
  "version": "0.2.0",
  "connection": "application_service",
  "ready": true,
  "user_id": "@harmony_relay:example.org",
  "homeserver": "https://matrix.example.org",
  "server_name": "example.org",
  "pending": 0,
  "failed": 0,
  "rooms": [
    { "room_id": "!abc:example.org", "name": "General", "alias": "#general:example.org", "encrypted": false, "can_send": true, "members": 42, "invited": false }
  ],
  "pairs": [{ "channel_id": "c2d4f8a0-…", "state": "error", "error": "not_invited" }],
  "problems": [{ "code": "matrix_unreachable", "detail": "connect ECONNREFUSED" }]
}
```

| Field | Description |
|---|---|
| `connection` | `application_service` or `account`. |
| `ready` | The bridge is connected to its homeserver. Rooms are stored only from a report with `ready` `true`. |
| `rooms` | Rooms the bridge's account is in, or invited to (`invited`), for the manager to choose from. A room counts as encrypted unless `encrypted` is `false`. |
| `pairs` | State of each pair: `joining`, `ready` or `error`, and the reason. |

The gateway keeps only these fields. Text loses control characters and is cut: room names and problem details to 200 characters, codes and `version` to 64, pair errors to 300. At most 500 rooms, 1000 pairs and 50 problems are kept; a room without a Matrix room ID, a room or pair named twice, and an alias, user ID, server name or homeserver URL of another shape are dropped, as are a homeserver URL's credentials and query. Returns `{ "ok": true }`; `400` for a body that is not an object.

| Problem code | Shown as |
|---|---|
| `matrix_registration_missing` | The homeserver refuses the application service. |
| `matrix_token_invalid` | The homeserver refuses the account's token. |
| `matrix_unreachable`, `harmony_unreachable` | The bridge cannot reach the homeserver, or the instance. |
| `harmony_auth_failed` | The bridge can no longer sign in to Harmony. |
| `room_encrypted`, `room_not_joined` | A paired room is encrypted, or the bridge is not in it. |

Pair errors: `room_not_found`, `not_invited`, `room_encrypted`, `channel_encrypted`, `cannot_send`, `room_in_use`, `ghosts_unavailable`, `harmony_not_bound`. Any other code is shown with its `detail`, any other pair error as sent.

### Matrix host

For the instance's Matrix bridge host, not for community bridges. The request carries `X-Bridge-Host-Secret`, which equals the gateway's `MATRIX_BRIDGE_HOST_SECRET`. That secret is not the Discord host's: each host reads the tokens of its own platform.

```json
{
  "hosted": [
    { "bridge_id": "1c5e…", "harmony_token": "harmony_bot_…", "homeserver_url": "https://example.org", "access_token": "…" }
  ],
  "instance": {
    "connection": "application_service",
    "homeserver_url": "http://synapse:8008",
    "server_name": "example.org",
    "sender_localpart": "harmony_relay",
    "as_token": "…",
    "hs_token": "…",
    "access_token": null,
    "bridges": [{ "bridge_id": "8f21…", "harmony_token": "harmony_bot_…" }]
  }
}
```

`hosted` lists the communities' bridges with their Matrix accounts. `homeserver_url` there is what a community typed: `https`, a host and an optional port, to be treated as untrusted. `instance` is the operator's connection, `null` while it is off or not configured; with `connection` `account` it carries `access_token` and neither service token. `hosted` is empty while the instance does not host accounts. Poll the list: a bridge it leaves out stops, and one whose tokens changed restarts with them. An account set again gets a new Harmony token.

`404` while the gateway has no host secret of at least 32 characters; `401` `Invalid host secret`; `503` `Host list unavailable` when a lookup failed, with no partial list: keep what runs. Every response carries `Cache-Control: no-store`.

### Matrix host status

```json
{
  "version": "0.2.0",
  "instance": { "ready": true, "user_id": "@harmony_relay:example.org", "server_name": "example.org", "problems": [] },
  "hosted": 3
}
```

`instance` is `null` while the host runs no instance connection. Instance admins see the last report, and the app names `user_id` as the account to invite. Bounded and cleaned as [a bridge's report](#matrix-status). Returns `{ "ok": true }`; `400` for a body that is not an object. The report is also the host's sign of life; the Discord host's is its calls of `/hosted`.

### Room codes

A manager of a server with an `instance` bridge gets a code for one channel, with a direction and a sender mode (`matrix_bridge_room_code(p_bridge_id, p_channel_id, p_direction, p_sender_mode)`, which answers `{ "code", "expires_at", "user_id" }`). The code has the form `ML-XXXX-XXXX-XXXX`, lives 30 minutes, is used once and replaces the channel's earlier one. Someone with power in the Matrix room posts it there, and the host sends it on:

```json
{ "code": "ML-7K2M-QX4P-9RWT", "room_id": "!abc:example.org", "sender": "@sam:example.org" }
```

The host checks that the sender may change the room's state before it sends the code: the gateway takes the code as proof of power over the room. `POST /host/link` returns the linked channel:

```json
{ "bridge_id": "8f21…", "server_name": "Example", "channel_id": "c2d4f8a0-…", "channel_name": "general" }
```

| Status | Cause |
|---|---|
| `400` `invalid_request` | A malformed `room_id` or `sender`. |
| `400` `invalid_code` | The one answer for a malformed, unknown, used or expired code, for one whose manager no longer manages the server or sees the channel, and while the instance does not offer its bridge. |
| `409` `channel_encrypted` | The channel is end-to-end encrypted. The code stays usable. |
| `503` | The room was not linked; try again. |

The code links its own channel alone. A room linked to another channel moves, whichever bridge had it; a room or channel of the same bridge is replaced.

### Matrix privacy

The routes of [Privacy](#privacy) for Matrix people, under `/bridge/v2/matrix/privacy`: `GET /optouts`, `GET`, `PUT` and `DELETE /optouts/{MXID}` (URL-encoded), and `POST /erase` with `{ "user_id": "@sam:example.org" }`. Answers and limits are the same; an ID that is no MXID answers `400` `invalid_remote_user`. They act on the managed bridge's server. A custom Matrix bot names the server by a channel it relays to Matrix, `?channel_id=…` on every request: `400` `channel_required` without one, `403` for a channel it does not relay.

A message, edit or reaction of an opted-out person answers `403` `{ "code": "BRIDGE_AUTHOR_OPTED_OUT" }`. Drop it; do not retry.

## Generalized authors and member privacy

A registered bridge can post an external author separately from the message body:

```json
{
  "content": "Hello from Matrix",
  "metadata": {
    "bridge_author": {
      "platform": "matrix",
      "id": "@sam:example.org",
      "username": "sam",
      "display_name": "Sam",
      "avatar_url": "https://harmony.example/storage/v1/object/public/avatars/bridges/…"
    }
  }
}
```

`platform` is `matrix`, from a bot whose channel is bound to Matrix (`bridge_channel_platform` answers `matrix`). The gateway stores the author as `metadata.matrix_user` with `metadata.bridge_source: "matrix"`; `bridge_author` itself is never stored. `id` is the MXID (`@user:server`, at most 255 characters), not a Harmony profile UUID. `username` is required (1 to 100 characters, not blank); optional `display_name` is at most 100 characters and `avatar_url` an `https://` URL of at most 2048. `matrix_user` holds no other key and never sits beside `discord_user` or `interaction`. A missing binding answers `403`; an invalid author answers `400`. Reactions carry `matrix_user` the same way. A Discord bridge sends `discord_user`, as before; `bridge_author` with `platform: "discord"` is refused. Ordinary client writes cannot supply these server-reserved identities. The app renders Matrix authors with a Matrix badge, without opening a fictitious Harmony profile.

Existing `discord_user` metadata, old messages and Discord v2/legacy registration remain supported.

### Register a custom Matrix bot

For a program that does not use the [Matrix bridge setup](#matrix-bridge-setup). **Server settings** → **Bridges** → **Matrix** offers this to the bot's owner, who also manages the server: it lists the caller's bots installed in the server (`bot_server_permissions` embedding `bots`, filtered on `bot.owner_id`, bots with a `discord_bridges` row left out) and the server's text channels, and calls the RPCs below. A client calls the authenticated Supabase RPC itself:

```js
await supabase.rpc('configure_matrix_bridge', {
  p_bot_id: botId,
  p_server_id: serverId,
  p_channel_ids: channelIds,
})
```

The dedicated bot must be active and already have an active **scoped** read/send installation. Every channel must be a text channel in this server and in that installation's explicit channel allowlist. The RPC replaces this bot's bindings in this server, keeping the room and mode of a channel it keeps, and sets `bots.bridge_platform` to `matrix`; it never changes the bot's type. The bot of a Discord bridge (a `discord_bridges` row, or a bridge-type bot a v1 pairing trusts) and the bot of a managed Matrix bridge are refused. `unconfigure_matrix_bridge(p_bot_id, p_server_id)`, for the bot's owner or a manager of the server, removes the bot's bindings in the server; a bot left with no binding anywhere is an ordinary bot again. The bot itself must not have Manage Server.

### Matrix sender modes and mentions

The running Matrix application service binds each configured channel through `PUT /channels/{channel.id}/bridge-room`, supplying its room ID and initial sender mode. The first binding wins; a custom bot's room changes only after its channel is unpaired, a managed bridge's when a manager names another. Reconfiguring a retained channel does not reset the administrator's mode choice.

Under **Server settings** → **Bridges** → **Matrix**, managers choose a mode for each pair:

- **As their own Matrix users** (`ghost`): stable application-service ghost accounts join the Matrix room with Harmony names/avatars. Messages have no author prefix, and Matrix clients can autocomplete those joined users.
- **Through one shared bridge account** (`relay`): one Matrix sender with explicit Harmony attribution; no new ghosts. Existing configurations default to this mode; the example configuration explicitly recommends ghosts for new installations.

The authenticated manager RPCs are `get_server_matrix_bridges(p_server_id)`, a JSON array of the bindings of the server's custom bots (`bot_id`, `bot_username`, `bot_display_name`, `channel_id`, `channel_name`, `room_id`, `sender_mode`, `sender_mode_set_by_manager`, `active`), and `set_matrix_bridge_sender_mode(p_bot_id, p_channel_id, p_sender_mode)`, which answers the updated binding. A managed bridge's pairs, their rooms, directions and modes are `matrix_bridge_pair(p_bridge_id, p_channel_id, p_room, p_direction, p_sender_mode)` and `matrix_bridge_unpair(p_bridge_id, p_channel_id)`, which answer the bridge's state, as `matrix_bridge_state(p_server_id)` does.

Ghost mode requires the generated exclusive user namespace to be installed on the Matrix homeserver and sufficient room invite permissions. The worker never silently falls back to attribution. It synchronizes only explicitly allowlisted, accepted native members who can view the channel and have not opted out; it leaves tracked ghosts when they become ineligible or the pair returns to relay mode. Matrix accounts and historical events are not erased. Nicknames are room-specific, not global profile changes. Avatars are mirrored as bounded raster bytes from Harmony's own storage, never fetched from arbitrary profile URLs.

Matrix rich replies (`m.relates_to.m.in_reply_to`, without a thread/edit `rel_type`) are forwarded with the mapped native `reply_to` when the parent is still readable. Mappings are scoped to the same bot database, channel and room and work for parents bridged in either direction. Missing/private parents degrade to the new text alone; legacy plain/HTML quote fallbacks are stripped before mention parsing. Outbound reply context, Matrix threads and edits are not mirrored.

Matrix users imported into Harmony use platform-qualified cache/profile identities, show their full MXID in the shared Harmony profile card with a Matrix badge and no native-account actions, and are selectable in the normal mention picker. Matrix mention parts use `bridgeSource: "matrix"`, `userId: "@sam:example.org"`, `isBridged: true`, and `isLocal: false`. The stored composer token is `<@matrix:%40sam%3Aexample.org>`: URI-encode the complete MXID, not its display name. The editor displays the decoded MXID as a mention pill while preserving that token for sends and edits. Do not create Harmony profile rows or infer recipients from names.

The worker translates explicit Matrix `m.mentions.user_ids` and Matrix mention links into actual Harmony mentions for eligible known ghosts, and structured Harmony mentions into Matrix links plus `m.mentions`. In relay mode Matrix has no native autocomplete for Harmony-only users; `!mention <exact-Harmony-username> <message>` is the explicit fallback. This is a bridge command, not a portable Matrix slash-command autocomplete API. Unannotated text and mass-mention-looking strings must not create new pings.

A queued Matrix send keeps its original sender identity durably. A mode change cancels a retry under a different identity rather than duplicating the same source message under a new sender. Read current binding and consent immediately before delivery, with [`bridge-check`](/build/rest#matrix-send-check) in one request; neither platform provides an atomic check-and-send.

See the [Matrix bridge operator/member guide](/run/matrix-bridge).

### Member opt-out

Each accepted member can open **Server menu → Bridge privacy** to independently stop Discord or Matrix bridges from relaying their messages from that server. The authenticated RPCs are `bridge_member_privacy(p_server_id)`, returning `{ "discord": { "bridged": boolean, "opted_out": boolean }, "matrix": { … } }`, and `set_bridge_member_optout(p_server_id, p_platform, p_opted_out)`, returning the same shape. `bridged` says whether the server has a bridge of that platform (a Discord bridge or v1 pairing; a managed Matrix bridge or a Matrix binding in one of its channels). Opting out needs accepted membership; opting back in does not. Neither call accepts another member's ID, and managers cannot change somebody else's preference. A changed Matrix preference changes the configuration of the server's Matrix bridge, which receives `BRIDGE_CONFIG_UPDATE`. Preferences apply to every bridge of the platform in that server, not individual bots or channels, and are kept in `bridge_member_optouts`: they survive leaving, a kick, a ban and rejoining, and go with the server or the account. Bridging defaults to allowed.

The service role reads `bridge_member_optout_ids(p_server_id, p_platform)` (`{ "user_ids": [...] }`) and `bridge_member_relay_allowed(p_bot_id, p_channel_id, p_user_id)`, false when the bot's platform in the channel is one the member opted out of. The database withholds nothing itself. For bridge bots, the gateway withholds message creates, updates and reaction adds of an opted-out member, using the current preference. Public slash-command bot replies and follow-ups also inherit the invoking member's consent from server-owned `metadata.interaction.user_id`; a null message `user_id` does not bypass opt-out. A system notice has no author: it is withheld when one of the members its metadata names opted out. These are `actor_id`, such as the one who started a thread or the moderator of a kick or ban, `subject_id`, the member who joined, left or was removed, and `automod.user_id`, the member whose message an AutoMod alert quotes. A thread such a member started, or started on their message, stays readable so the replies of others arrive, and a bridge reads its name as `Thread`: the app names a thread after its starter message. The same holds for `thread_name` in the notice of a thread another member started on their message, in events and in every read, and while the thread or its starter message cannot be read. Ordinary bots and independent server webhooks are not covered: this is a bridge preference, not a way to hide messages from every integration. Privacy lookups fail closed. The Matrix worker additionally rechecks consent before each queued Harmony-to-Matrix send, including retries, and before exposing fresh ghost profiles or membership.

Opt-out does **not** erase remote copies or guarantee remote cleanup. Deletes and reaction removals still reach every bridge bot, so a bridge can remove what it relayed before. The `metadata` of a delete whose row, or whose thread's name, is withheld from the bridge holds only the [mapping](#message-mapping) it recorded. External bridge programs may already hold previously disclosed payloads; they must recheck the consent endpoint before draining their own queues. A remote check and send are not atomic, so an already in-flight send can still finish.

## Relayed authors

A message the bridge posts for a Discord user carries that user in `metadata.discord_user`:

```json
{
  "content": "hello from Discord",
  "metadata": {
    "discord_user": {
      "id": "80351110224678915",
      "username": "alice",
      "display_name": "Alice",
      "avatar_url": "https://cdn.discordapp.com/avatars/…",
      "joined_at": "2024-03-01T10:00:00.000Z"
    },
    "discord_message_id": "1290000000000000000"
  }
}
```

The server keeps `discord_user` (and `bridge_source`) only from a bot of type Bridge whose bridge relays the channel; from any other bot it drops them. The app then shows the message under the Discord user's display name and avatar, and bots receive it with `author.discord_user: true`, `author.id` set to the Discord ID and `author.bot: false`.

With a numeric `id`, the server's AutoMod treats the relayed author as a person: message flood, duplicate and mention spam rules count that author's messages whether or not the server exempts bots, and new-member rules apply when `joined_at` parses, taking membership age from it and account age from the Discord ID. Other rules apply as to any bot's message. Timeouts are not applied to relayed authors. A blocked message answers `403` `AUTOMOD_BLOCKED`.

## Message mapping

A bridge keeps both sides' message IDs in the Harmony message's metadata.

| Direction | What the bridge does |
|---|---|
| Discord → Harmony | Post the message with `metadata.discord_message_id` (and `discord_user`). Find it later with [`GET /channels/{channel.id}/messages/lookup?discord_message_id=…`](/build/rest#look-up-a-bridged-message). |
| Harmony → Discord | On `MESSAGE_CREATE`, post to Discord, then record the Discord side with [`PATCH /messages/{message.id}/metadata`](/build/rest#merge-message-metadata): `discord_message_id`, `discord_message_ids`, `discord_via_webhook`, `discord_uploaded_files`, and `bridge_source: "harmony"`. A bridge may write these keys, and only these, on messages it did not author, in channels it relays. |

`MESSAGE_UPDATE` and `MESSAGE_DELETE` events carry the message's metadata, or the mapping of it alone ([Member opt-out](#member-opt-out)), so the bridge finds the Discord copy from the event alone. To apply a Discord edit, the bridge edits its own message with `PATCH /messages/{message.id}`; to apply a Discord delete, it deletes with `DELETE /messages/{message.id}`, which needs `manage_messages` for messages it did not write. Skip events whose `author.id` is the bridge bot's own ID, or whose `metadata.discord_user` is set, to avoid echoing.

## Threads

Harmony threads pair with Discord threads per bridge.

- **Discord thread to Harmony.** Create it with [`POST /channels/{channel.id}/threads`](/build/rest#create-thread), passing `discord_thread_id`, the starter in `discord_user`, and `message_id` when the Discord thread started from a bridged message. The call is idempotent per Discord thread. A title the server's AutoMod blocks opens the thread as `Thread`. Post the thread's messages with `thread_id`.
- **Thread permissions.** In a channel its bridge relays, a bot's threads and thread messages need only Send Messages where @everyone's override denies Create Public Threads or Send Messages in Threads: their authors were allowed on Discord. The same holds for a thread message naming a `discord_user` from a [legacy bridge](#legacy-pairing-codes) on a server without a pairing code.
- **Locked threads.** A thread locked on Harmony refuses relayed messages with `403` `Thread is locked`, whatever the bridge bot holds: a relayed author holds no Harmony permission. Unlocked, it takes them again.
- **Harmony thread to Discord.** Messages in a thread arrive with `thread_id`. [`GET /threads/{thread.id}`](/build/rest#get-thread) returns `discord_thread_id: null` for an unpaired thread; create the Discord thread, then record it with [`PUT /threads/{thread.id}/discord`](/build/rest#pair-a-thread-with-a-discord-thread). The first pair stands.
- **Lookup.** [`GET /channels/{channel.id}/threads/lookup?discord_thread_id=…`](/build/rest#look-up-a-bridged-thread) finds the Harmony thread of a Discord thread.

### Forums

A Discord forum pairs with a Harmony forum (Harmony 1.9.10, capability `bridge_forums`). A post is a thread: in a forum, [`POST /channels/{channel.id}/threads`](/build/rest#create-thread) opens a post without `message_id`, with `applied_tags`, and its first message is the next one sent with its `thread_id`. A bot's message outside a post answers `400` `FORUM_POST_REQUIRED`.

- **Tags.** [`GET /channels/{channel.id}/forum`](/build/rest#get-forum) lists them; the [tag routes](/build/rest#create-forum-tag) add, change and delete them with `manage_channels`; [`FORUM_UPDATE`](/build/gateway#forum-update) reports changes made on Harmony.
- **Post state.** [`PATCH /threads/{thread.id}`](/build/rest#update-a-bridged-thread) carries the other platform's rename, close, lock, pin and tags, the last four with Manage Threads (`manage_channels`); [`THREAD_UPDATE`](/build/gateway#thread-update) reports Harmony's. Both report the bridge's own changes back: apply only what differs. A thread with `auto_archived` closed on Harmony's inactivity timer; leave the Discord post open, as Discord runs its own.
- **Copies.** A copy's forum and posts follow their host: tag writes and thread changes on a copy answer `403` `FORUM_REMOTE`.

## Reactions and emoji

- **Discord reaction to Harmony.** Add it with [`PUT /messages/{message.id}/reactions/{emoji}`](/build/rest#add-reaction), with `metadata.discord_user` naming the reacting Discord user. For an emoji with no Harmony counterpart, use an identifier such as `discord:name:id` and set `metadata.remote_emoji_url` to its Discord CDN URL. Remove it with `DELETE` and `{ "discord_user_id": "…" }`.
- **Harmony reaction to Discord.** `MESSAGE_REACTION_ADD` and `MESSAGE_REACTION_REMOVE` carry the emoji's name, image URL and ID.
- **Server emoji.** [`GET /servers/{server.id}/emojis`](/build/rest#list-server-emojis) lists the server's emoji with their `discord_emoji_id`, and [`POST /servers/{server.id}/emojis/discord`](/build/rest#import-a-discord-emoji) imports a Discord emoji once. [`GET /servers/{server.id}/emojis/discord`](/build/rest#list-discord-linked-emojis) lists the emoji limit and the Discord-linked emoji (removed ones too), `update` on the import renames or restores an imported emoji, and [`DELETE /servers/{server.id}/emojis/{emoji.id}`](/build/rest#remove-a-server-emoji) removes one. A reaction with the mapped emoji's UUID counts together with Harmony members' reactions.
- **Soundboard.** [`GET /servers/{server.id}/sounds`](/build/rest#list-server-sounds) lists the server's sounds, [`POST /servers/{server.id}/sounds/discord`](/build/rest#import-a-discord-sound) imports a Discord soundboard sound once, and [`DELETE /servers/{server.id}/sounds/{sound.id}`](/build/rest#delete-a-server-sound) removes one. The gateway downloads the clip itself.

## Members and presence

A bridge registers the Discord members of each relayed channel with [op 6](/build/gateway#register-bridge-data-op-6), and sends their status changes with [op 7](/build/gateway#bridge-presence-update-op-7). The app lists them in mention autocomplete and the member list of the server. The registration lives in the gateway's memory, so send op 6 again after every reconnect. The gateway leaves members on the server's opt-out list out of what the app reads, whatever the registration holds; see [Privacy](#privacy).

## Attachments

### Matrix

The experimental Matrix relay copies supported images/files both ways into destination-owned storage, with accompanying text, authenticated media downloads and current consent/plaintext checks. Audio/video are ordinary files, not transcoded. Transfers are capped at 50 MiB per file (or lower live instance/destination limits), with at most 20 files per Harmony message. Unsupported, oversized or failed transfers produce a visible attachment notice; policy revocation blocks delivery rather than exposing a notice. Encrypted rooms/media, URL-only legacy/external source parts and active file formats remain unsupported. See the [operator/member guide](/run/matrix-bridge#images-and-files) and [scoped byte endpoints](/build/rest#matrix-attachment-bytes).

Native file parts retain private `message_media` paths; Matrix creates may reference only content-addressed uploads belonging to that bot and channel, with canonical metadata verified before insertion. Fresh stored-message reads, not event-supplied URLs, authorize outgoing native bytes. Drive attachments are not relayed: their bytes answer 422. Every acknowledged Matrix attachment event maps to the original Harmony message for reply lookup.

### Discord

Discord CDN attachment URLs expire. The instance administrator chooses how Harmony handles them for bridged messages:

| Mode | Behavior |
|---|---|
| `link` (default) | URLs are stored as the bridge sends them. |
| `refresh` | When a member views a bridged message whose Discord links have expired, the gateway sends the authoring bot [`REFRESH_ATTACHMENTS`](/build/gateway#refresh-attachments). The bridge renews the URLs with Discord and writes the parts back with [`PATCH /messages/{message.id}/content-silent`](/build/rest#patch-content-silently). While the bridge is offline, and for Discord links people post on Harmony, the gateway renews them with the instance Discord bot when one is set up. |
| `mirror` | `file` and `url` parts pointing at `discordapp.com` or `discordapp.net` in created or edited messages are copied into the instance's storage, up to the instance's upload ceiling each, and become `file` parts there. Photos and videos are stored without their location, camera and other metadata ([Photo and video metadata](/build/rest#photo-and-video-metadata)). A failed copy keeps the Discord URL. |

The gateway applies `mirror` on its own, so a bridge sends Discord URLs in every mode. Only `refresh` needs the bridge's help: it must answer `REFRESH_ATTACHMENTS` while it is connected.

## History import

A bridge copies Discord messages as they arrive. History import copies a paired channel's older Discord messages into its Harmony channel, with their original dates. The bridge (2.6.0 and later) reads Discord and posts batches to the routes below; the gateway checks the bridge, the pair and the job on every call. A message imported this way notifies no one, changes no unread count, and is not federated or sent to bots, outgoing webhooks or other clients' realtime feeds; AutoMod and slowmode skip it. Its row carries `metadata.history_import: true` and `metadata.created_via: "history_import"`. The server drops `history_import` and `discord_reply_to` from the `metadata` a bot supplies on an ordinary send or a metadata merge, and refuses them (and any `created_via` other than the app's own) in a member's message.

All routes are under `/bridge/v2/imports`, take `Authorization: Bot <bridge bot token>`, and answer `404` `{ "code": "import_not_found" }` for a job that is not this bridge's, or an `id` that is not a UUID.

The instance admin's switch, `bridge_history_import`, decides which bridges import: `off` (the default) none, `self_run` bridges of `mode` `self`, `all` every bridge, `hosted` and `instance` included (1.9.8). A bridge outside it gets `403` `{ "code": "import_disabled", "reason": "instance_off" | "bridge_mode" }` on every route; `bridge_mode` arises only under `self_run`. In host mode, bridge 2.8.0 runs one import at a time across the instance bot's bridges, which share one Discord login, and one at a time per own-bot bridge. Read `history_import` in the [config](#get-config) and call these routes only while it is enabled: no polling, no command, for a bridge that may not import. The gateway names the feature `bridge_history_import` in its [capabilities](/build/gateway#ready).

A `429` carries `Retry-After` in seconds, repeated as `retry_after` in the body. It is a wait, not a failure: keep the job in its state and try again after it.

### Jobs

One job covers one pair. A pair is importable when its direction is `both` or `to_harmony` and its Harmony channel is not encrypted. The app's settings create jobs too, so the bridge lists jobs and works the ones it finds.

States: `queued`, `running`, `paused`, `done`, `failed`, `cancelled`. Phases: `messages`, `threads`, `replies`.

```json
{
  "id": "…", "harmony_channel_id": "…", "discord_channel_id": "1400000000000000100",
  "state": "running", "phase": "messages", "cancel_requested": false,
  "start_discord_message_id": "…", "start_at": "2023-06-01T00:00:00Z",
  "reached_discord_message_id": "…", "reached_at": "2023-03-02T09:14:00Z",
  "channel_created_at": "2023-01-01T00:00:00Z",
  "threads_total": null, "threads_done": 0, "thread_cursor": null,
  "imported_count": 1200, "skipped_count": 3, "pins_skipped": 0,
  "authors_skipped": 14, "automod_skipped": 0,
  "error": null, "requested_via": "harmony", "requested_by_remote": null,
  "private_approved": false,
  "created_at": "…", "updated_at": "…", "finished_at": null
}
```

A job started in the app (`requested_via` `harmony`) covers a Discord channel whose history `@everyone` cannot read only when `private_approved` is `true`: the person who started it ticked the app's second consent for private channels (1.9.8). Without it, fail the job with `error` `discord_approval_required`; a Discord member who can read the channel starts it with the Discord command instead (`requested_via` `discord`, `private_approved` always `false`). An older gateway omits the field: read it as `false`.

| Route | Body | Answer |
|---|---|---|
| `GET /imports` | none | `200` `{ "imports": [job] }`: this bridge's jobs in every state, oldest first |
| `GET /imports/{id}` | none | `200` `{ "import": job }` |
| `POST /imports` | `{ "discord_channel_ids": ["…"], "requested_by": { "id": "…", "username": "…" } }`; omit the ids to queue every importable pair; `[]` queues nothing. `requested_by` is the Discord member who ran the command; the job keeps it as `requested_by_remote` | `201` `{ "imports": [job] }`, requested via `discord` |
| `PATCH /imports/{id}` | Any of `state`, `phase`, `start_discord_message_id`, `start_at`, `reached_discord_message_id`, `reached_at`, `channel_created_at`, `threads_total`, `threads_done`, `thread_cursor`, `error` (200 characters are kept), `authors_skipped` | `200` `{ "import": job }` |
| `POST /imports/{id}/cancel` | none | `200` `{ "imports": [job] }` |
| `POST /imports/{id}/messages` | `{ "messages": [message] }`, 1 to 100 | `200` `{ "inserted": [{ "discord_message_id", "id" }], "skipped": ["…"], "rejected": [{ "discord_message_id", "reason" }] }` |
| `POST /imports/{id}/threads` | A thread, below | `200` `{ "thread_id": "…" }` |
| `POST /imports/{id}/replies/link` | none | `200` `{ "linked": 12 }` |

| Status and code | Cause |
|---|---|
| `400` `pair_not_importable` (with `discord_channel_id`) | `POST /imports` named a channel that is unpaired, one-way to Discord, or encrypted |
| `400` `invalid_request` | Malformed `discord_channel_ids` |
| `400` `invalid_patch` | A `PATCH` body that is not an object, or has a value out of range |
| `400` `invalid_batch` | A body that is not a list of 1 to 100 messages. A message that cannot be stored does not fail the batch; see `rejected` under [Messages](#messages) |
| `403` `import_disabled` (with `reason`) | Import is off for this bridge; any route |
| `429` `import_busy` | `PATCH` asked for `running` while the instance runs its maximum number of imports. A running job silent for 10 minutes gives its slot away and is set to `paused` |
| `429` `import_rate_limited` | `POST messages` past the instance's messages per minute for one import. Nothing was stored; send the same batch after the wait, at most 60 s |
| `400` `invalid_thread` | A thread body that is not an object or has bad values. With `reason` `thread_deleted`: a person deleted the thread's Harmony copy; skip the thread and carry on |
| `409` `invalid_transition` | `PATCH` asked for a state change the job's state does not allow |
| `409` `import_not_running` | The job is not `running`, or a `PATCH` other than `state` and `error` reached a job that is not `running`. A job whose pair was removed, whose channel became encrypted, whose import was turned off, or whose server's or instance's bridged messages were all removed is set to `failed` with `error` `pair_removed`, `channel_encrypted`, `import_disabled`, `server_purged` or `instance_purged`; stop it and do not retry |
| `500` | `{ "error": "Import request failed" }` |

`PATCH` moves a job from `queued` to `running`, from `running` to `paused`, `done` or `failed` (with `error`), and from `paused` back to `running`. It moves a job to `cancelled` only after `cancel_requested` is true: poll `GET /imports` for that flag, and stop when it is set. A second cancel of a job with `cancel_requested` set, from the app or `POST /imports/{id}/cancel`, sets it to `cancelled` without the bridge, and so does a job that starts while one asked to stop has been silent for 10 minutes. A start of a job with `cancel_requested` set clears the flag and the job keeps running; a `PATCH` to `cancelled` then answers `409` `invalid_transition`. A person restarting a `failed`, `cancelled` or `paused` job in the app sets it back to `queued` with its cursors kept; after a purge the cursors are cleared, and the job starts from the newest message again.

Report `reached_discord_message_id` and `reached_at` after each committed batch, and `phase`, `threads_total` and `threads_done` as the job moves on; the app draws its progress from `start_at`, `reached_at` and `channel_created_at`. Resume a job found `running` or `queued` after a restart from its stored `reached_discord_message_id`.

### Messages

Walk the Discord channel from its newest message back to its first, skipping messages by bots and system messages as the live relay does. Send up to 100 messages per call, each built like a live relayed message:

| Field | Type | Description |
|---|---|---|
| `discord_message_id` | string | Required. Digits. The dedupe key. |
| `created_at` | ISO 8601 | Required. The Discord timestamp. |
| `edited_at` | ISO 8601 | Optional. The message then reads as edited. |
| `content` | array | Required. Harmony content parts, as for an ordinary send. |
| `discord_user` | object | The `metadata.discord_user` a relayed message carries. |
| `reply_to_discord_message_id` | string or null | The replied-to Discord message; linked at once if it is in the channel, otherwise by `replies/link`. |
| `thread_id` | UUID or null | The Harmony thread from `POST threads`. |
| `pinned` | boolean | Pin the message, up to 50 per channel; the rest increment `pins_skipped`. |

Content runs through the same pipeline as an ordinary send, with the instance's [attachment policy](#attachments). User and role mention parts are stored as text: imported history pings nobody.

Leave out messages whose author is no longer a member of the guild and messages of authors on the opt-out list, and report the run's total of those in `authors_skipped`.

`inserted` lists the new rows. `skipped` lists every other ID of the batch: IDs already in the channel (live relayed, or imported before) and IDs dropped because their content came out empty. Sending a batch again is harmless: it answers all `skipped`. `rejected` lists messages that were refused alone, with a `reason`; the rest of the batch is unaffected, and each rejected ID is also in `skipped`, so a bridge that ignores `rejected` still sees every ID answered. A rejection is final: do not send that message again, except `too_long`, which the bridge may shorten and send in a later batch.

| `reason` | Cause |
|---|---|
| `invalid` | A field of the wrong type, a date that is no date, a `thread_id` that is not a thread of the channel, or a content part the server refuses |
| `future_date` | `created_at` or `edited_at` more than a minute ahead of the gateway's clock. Start the walk a few minutes behind now |
| `opted_out` | The author opted out of this server's bridge; see [Privacy](#privacy) |
| `before_opt_in` | Written before the author's last opt-in or restore; see [Privacy](#privacy) |
| `automod` | A blocking keyword, invite or link rule of the server's AutoMod, when its bots are not exempt. Counted in `automod_skipped` |
| `too_long` | Over the instance's message length limit, 2000 characters by default while Discord allows 4000 |
| `check_violation` | Another check of the messages table |

An entry without a usable `discord_message_id` is answered nowhere. A live message and a batch that carry the same `discord_message_id` leave one row. A batch that carries one `discord_message_id` twice stores the first valid copy; the later one is answered in `skipped` and its files are never copied. `imported_count` counts only inserted rows, so do not read `skipped` as imported.

Mirroring attachments makes a batch slow; use a generous HTTP timeout.

### Threads

After the channel's messages, list the Discord threads (active and archived public; skip Discord's private threads, since every Harmony thread is visible to the whole channel) and create each one:

```json
{
  "discord_thread_id": "1400000000000000300", "name": "Weekend",
  "created_at": "2023-02-01T12:00:00Z",
  "starter_discord_message_id": "…", "starter_discord_user_id": "…",
  "discord_user": { "id": "…", "username": "dana" },
  "archived": false, "locked": false,
  "applied_tags": ["…"], "pinned": false,
  "auto_archive_duration": 10080, "last_active_at": "2023-02-03T08:00:00Z"
}
```

The call is idempotent per `discord_thread_id`. A starter that is not in Harmony makes a standalone thread. A forum post's starter is inside the post, so a post is always standalone; its messages, the starter included, go in with its `thread_id`. `applied_tags` (Harmony 1.9.10) names up to 5 of the Harmony forum's tag IDs, moderated ones included, and `pinned` takes the forum's pin from its other post when the bridge bot holds Manage Threads in the forum; a text channel's thread takes neither. `auto_archive_duration` (Harmony 1.9.10) is the Discord thread's: `60`, `1440`, `4320` or `10080` minutes, `1440` without it. For an open thread, `last_active_at` is its last activity on Discord, the later of its last message and its last reopen: Harmony closes the thread once `auto_archive_duration` passes after it with no message, as Discord does, so a thread Discord shows open stays open. A Discord forum has no messages of its own: its import has an empty messages phase. Send the thread's messages with the returned `thread_id` in each message. A thread whose Harmony copy a person deleted answers `400` `{ "code": "invalid_thread", "reason": "thread_deleted" }` and is not created again; one removed with its channel or server, or deleted because its messages were, is. A purge of the server's bridged messages drops the pairs of its threads, so a re-import builds each thread on its re-imported starter.

### Replies

Messages arrive newest first, so a reply often precedes its target. After the thread phase, set `phase` to `replies` and call `POST /imports/{id}/replies/link` once: it links every imported reply whose target is now in the channel. The gateway works through the channel 2,000 rows at a time, each in its own transaction, and keeps its place on the job: a call that times out continues where it stopped when repeated. A write of `phase` starts the linking over. A target that never arrives stays an unresolved reply.

## Privacy

A remote user opts out of a server's bridge, and has what the bridge brought erased. The routes are under `/bridge/v2/privacy`, take the bridge bot token, serve every bridge mode, and act on the bridge's server. `{id}` is a Discord user ID; anything else answers `400` `{ "code": "invalid_remote_user" }`. The gateway names the feature `bridge_privacy` in its [capabilities](/build/gateway#ready).

| Route | Body | Answer |
|---|---|---|
| `GET /privacy/optouts` | none | `200` `{ "version": "…", "remote_user_ids": ["…"] }`. `version` equals the config's `privacy_version` |
| `GET /privacy/optouts/{id}` | none | `200` `{ "opted_out": boolean, "since": "…" \| null, "source": "self" \| "manager" \| "admin" \| null }` |
| `PUT /privacy/optouts/{id}` | none | The status, `opted_out` `true` |
| `DELETE /privacy/optouts/{id}` | none | The status. Opting in lifts the user's own opt-out only: after a removal by a server manager or an instance admin the answer still has `opted_out` `true` with that `source` |
| `POST /privacy/erase` | `{ "remote_user_id": "…" }` | `202` `{ "opted_out": true, "erased": 37, "more": false }`. Opts the user out and deletes their relayed and imported messages, reactions, AutoMod events and the alerts about those events in this server. `erased` counts messages. With `more` `true` the gateway finishes in the background; the database marks the erase unfinished, and a restarted gateway resumes it. `429` `erase_recent` for the same user within 60 s |

A bridge keeps the list and sends nothing of an opted-out author: no message, edit, reaction or thread. The gateway enforces it as well:

- `POST /channels/{id}/messages` and an edit whose `metadata.discord_user.id` is opted out answer `403` `{ "code": "BRIDGE_AUTHOR_OPTED_OUT" }`. Drop the message; do not retry. A silent content update that only re-signs a Discord link (the same URL up to the query) or copies a file into storage still goes through, so the files of messages left on Harmony keep working.
- [`PATCH /messages/{id}/metadata`](/build/rest#merge-message-metadata) that names another author answers the same `403` when the message's author or the new one is opted out.
- A thread is titled `Thread` when its starter, or the author of the message it starts on, is opted out, or opted back in after the thread or that message was written: Discord titles a thread on a message with the message's text. Send `starter_discord_user_id`, the starter message's author, with the thread when Harmony has no copy of that message, and `created_at` on [`POST /channels/{id}/threads`](/build/rest#create-thread) (Harmony 1.9.8).
- A mention part of an opted-out Discord user arrives as the text `@name`.
- A batch of [history import](#history-import) answers `rejected` with `reason` `opted_out` for it.
- Opting in, and a manager's restore, is forward-looking: a batch answers `rejected` with `reason` `before_opt_in` for a message the user wrote before. Do not add the user to the opt-out list for it.
- A delete is always accepted.

Erasing deletes rows without a `MESSAGE_DELETE` event, so a bridge that mirrors Harmony deletes to the remote platform leaves the originals there. The first message of a thread stays as a deleted row without content or author (`metadata.bridge_erased`), also without an event.

Matrix people have the same routes under [`/bridge/v2/matrix/privacy`](#matrix-privacy).

Offer the choice where the remote user is: the Discord bridge registers `/bridge-privacy` (`opt-out`, `opt-in`, `status`, `erase`) for every member, answers only to the caller, and acts on the caller's own ID.

## Legacy pairing codes

Bridges set up before Bridge v2 used a pairing code, `HRM-XXXX-XXXX`, and a configuration file. `GET https://<instance>/bot-gateway/bridge-setup/{pairing code}` answers `{ "pairing_code", "server_id", "base_url", "gateway_url_remote", "api_url_remote", "gateway_url_colocated", "api_url_colocated" }`, or `400` for a malformed code and `404` for an unknown one. A legacy bridge bot (type Bridge, with no v2 bridge record) relays authors in every channel of a server that has such a pairing. The app offers server owners the move to the current bridge.

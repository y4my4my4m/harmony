---
title: Gateway
description: Reference for the Harmony bot gateway WebSocket - connection URL, payloads, opcodes, identify, heartbeat, close codes, event delivery and every event payload.
---

# Gateway

The gateway is the WebSocket a bot keeps open to receive events. This page lists its URL, frame format, opcodes, close codes, the rules that decide which events a bot receives, and the payload of every event. To act on an event, use the [REST API](/build/rest).

## Connect

| Where | URL |
|---|---|
| Behind the instance's reverse proxy | `wss://<instance>/bot-gateway/gateway` |
| Directly, as in local development | `ws://localhost:3002/gateway` |

A bot may hold up to 5 identified connections, unless the instance sets `WS_MAX_CONNECTIONS_PER_BOT`; an identify past the limit closes that connection with `4029`. Every open connection of the bot receives every event, so a bot connected twice handles each event twice.

## Payloads

Every frame in both directions is a JSON object in a text frame:

| Field | Type | Description |
|---|---|---|
| `op` | integer | Opcode. |
| `t` | string | Event name. Present on opcode 0 only. |
| `d` | object | Event data, or the request body of an opcode the bot sends. |

## Opcodes

| Opcode | Name | Direction | Description |
|---|---|---|---|
| 0 | Dispatch | Receive | An event; `t` names it. |
| 1 | Heartbeat | Send | Keeps the connection open. `d` is not read. |
| 2 | Identify | Send | Authenticates the connection with the bot's token. |
| 6 | Register bridge data | Send | Bridge bots: the remote platform's members, for mention autocomplete. See [op 6](#register-bridge-data-op-6). |
| 7 | Bridge presence update | Send | Bridge bots: presence changes of members registered with op 6. See [op 7](#bridge-presence-update-op-7). |
| 11 | Heartbeat ACK | Receive | The answer to each op 1: `{ "op": 11 }`. |

The gateway ignores opcodes it does not know, and ignores op 1, 6 and 7 on a connection that has not identified. A frame that is not valid JSON, or that the gateway fails to handle (an identify whose `token` is not a string, for example), closes the connection with `1008`.

## Identify

Send opcode 2 once the socket is open. A connection that has not identified successfully 30 seconds after opening, unless the instance sets `WS_IDENTIFY_TIMEOUT_MS` (1 to 60 seconds), closes with `4003`.

```json
{ "op": 2, "d": { "token": "harmony_bot_…" } }
```

On success the gateway answers with a `READY` event:

```json
{
  "op": 0,
  "t": "READY",
  "d": {
    "bot": { "id": "3f6c1d2e-…", "username": "ping-bot" },
    "session_id": "b1a7e0c4-…",
    "heartbeat_interval": 30000,
    "capabilities": ["bridge_sound_sync", "bridge_emoji_sync", "bridge_sticker_sync", "bridge_history_import", "bridge_privacy", "matrix_bridge_v2", "matrix_bridge_check", "cards", "bridge_forums", "message_parts"]
  }
}
```

| Field | Type | Description |
|---|---|---|
| `bot.id` | UUID | The bot's ID. Messages and reactions the bot writes carry it. |
| `bot.username` | string | The bot's username. |
| `session_id` | UUID | Identifies this connection. A new connection gets a new one. |
| `heartbeat_interval` | integer | Milliseconds between heartbeats. 30000 unless the instance sets `WS_HEARTBEAT_INTERVAL`. |
| `capabilities` | string[] | Features this gateway has, such as `bridge_emoji_sync` for the [emoji sync endpoints](/build/rest#list-discord-linked-emojis), `matrix_bridge_v2` for the [Matrix bridge setup](/build/bridges#matrix-bridge-setup) and `matrix_bridge_check` for the [Matrix send check](/build/rest#matrix-send-check) `bridge_forums` for the [forum routes](/build/rest#forums), `PATCH /threads/{id}`, `THREAD_UPDATE` and `FORUM_UPDATE`, and `message_parts` for `content_raw` on read [message objects](/build/rest#message-object) and `thread_id` on [Get channel messages](/build/rest#get-channel-messages). Absent on a gateway before 1.9.7, whose newer routes answer `404`. [`GET /users/@me`](/build/rest#get-current-bot) carries the same list. |

The connection starts receiving events before the gateway writes `READY`, so an event can arrive ahead of it. Handle `READY` in the same loop as other events rather than reading it as the first frame.

A refused token closes the connection with `4001` or `4004`, and an identify past the bot's connection limit with `4029`; see [Close codes](#close-codes).

## Heartbeat

Send `{ "op": 1 }` every `heartbeat_interval` milliseconds after `READY`. The gateway answers each with `{ "op": 11 }`.

Once per interval the gateway closes, with `1000` `Heartbeat timeout`, every connection whose last heartbeat, or whose identify when it has sent none, is more than twice the interval old. With the default interval, a bot that stops heartbeating is disconnected 60 to 90 seconds after its last heartbeat. The gateway sends the close frame and drops the connection without waiting for the bot's answer.

Heartbeats also keep the bot shown as **Online** in the app, which shows a bot offline once its last heartbeat is more than 90 seconds old.

## Frame rate limit

A connection may send 120 frames in any 60-second window. Heartbeats (op 1) are not counted; identify and bridge frames are. The frame over the limit closes the connection with `4008` `rate limited`, and frames already received behind it are dropped. Reconnect with a backoff.

## Close codes

| Code | Reason | Cause | Reconnect? |
|---|---|---|---|
| `1000` | `Heartbeat timeout` | No heartbeat for more than twice `heartbeat_interval`. | Yes |
| `1000` | `Server shutting down` | The gateway process is stopping. | Yes, with a backoff |
| `1008` | `Invalid payload` | A frame was not valid JSON or could not be handled. | Yes, after fixing the frame |
| `4001` | `Missing token` | Identify without `d.token`. | No |
| `4003` | `Not authenticated` | No successful identify within 30 seconds of the connection opening, or `WS_IDENTIFY_TIMEOUT_MS`. | Yes, and identify right after the socket opens |
| `4004` | `Invalid or expired token` | The token is unknown, revoked or past its expiry. | No |
| `4004` | `Bot not found or inactive` | The token is valid but its bot is deleted or deactivated. | No |
| `4004` | `Token verification unavailable` | The gateway could not look the token up. | Yes, with a backoff |
| `4004` | `Token revoked`, `Token expired`, `Bot inactive` | An open connection's token was reset, deleted or expired, or its bot was deactivated or deleted. The gateway rechecks open connections every 30 seconds unless the instance sets `WS_REVALIDATE_INTERVAL_MS` (1 to 60 seconds). | No |
| `4008` | `rate limited` | More than 120 frames other than op 1 within 60 seconds. | Yes, with a backoff |
| `4029` | `Too many connections` | The bot already holds 5 identified connections, or `WS_MAX_CONNECTIONS_PER_BOT`. | Yes, with a backoff, after closing a connection |

## Reconnect

There is no resume. After any close, open a new connection and identify again; `READY` carries a new `session_id`. The gateway does not queue events for a disconnected bot or replay them on reconnect. Events that occur while the gateway itself restarts are not sent either, except [`THREAD_UPDATE`](#thread-update) and [`FORUM_UPDATE`](#forum-update): the gateway keeps where it stopped, sends what changes after it starts again at once, and 75 seconds after it starts sends each thread and forum that changed while it was down to the bots connected by then. What changed during those 75 seconds goes out once more then, to the connections opened after the change was sent. After a crash, a change sent just before it can arrive twice.

To recover messages missed while disconnected, read the channels you care about with [`GET /channels/{channel.id}/messages`](/build/rest#get-channel-messages).

## Event delivery

- **Server channels only.** Events come from channels of servers. Direct messages produce no events.
- **Readers.** A bot receives an event for a channel when it has an active installation in the channel's server with the `read_messages` permission, and it can see the channel: either the installation's channel list names it, or, without a list, @everyone can view it. See [Permissions and rate limits](/build/permissions-rate-limits#how-permissions-are-computed).
- **Own events.** A bot receives events for its own messages and reactions. Compare `author.id` or `bot_id` with `bot.id` from `READY` to skip them.
- **Every connection.** Each open connection of the bot receives each event.
- **Encrypted channels.** End-to-end encrypted messages produce no `MESSAGE_CREATE` or `MESSAGE_UPDATE`.
- **Timing.** The gateway reads the database on a schedule: new messages every second (up to 50 per read), edits and deletes every 2 seconds, reactions every 2 seconds (up to 100 new reactions per read), member and moderation events every 2 seconds.
- **Permission changes.** The gateway caches each server's installations and rechecks them every 10 seconds; a removed bot or changed permission or channel list affects delivery within about 10 seconds. Whether @everyone can view a channel is cached for 10 seconds.
- **Author details.** Usernames, display names and avatars are cached for 10 minutes and nicknames for 60 seconds, so a change can take that long to show in events.
- **Without a connection.** An [outgoing webhook](/build/outgoing-webhooks) receives the same events by HTTPS POST, connected or not.
- **Threads.** Messages posted in a thread arrive as `MESSAGE_CREATE` with `thread_id` set, and a new thread's "started a thread" notice as `MESSAGE_CREATE` in the channel. A thread's own changes arrive as [`THREAD_UPDATE`](#thread-update) and a forum's as [`FORUM_UPDATE`](#forum-update), checked every 2 seconds. A thread's deletion has no event. Writing in threads follows [Create message](/build/rest#create-message) and [Create thread](/build/rest#create-thread): a locked thread answers a relayed message `403` `Thread is locked` whatever the bot holds, and a thread title the server's AutoMod blocks answers `403` `AUTOMOD_BLOCKED`, except a bridge's paired thread, which opens as `Thread`.
- **Interactions.** `INTERACTION_CREATE` goes only to the bot whose command was run, on every open connection, without the `read_messages` check: running the command is the member addressing that bot. The gateway reads new interactions every 250 milliseconds. One that cannot reach an open connection fails at once; one older than its 5-second answer window when the gateway reads it is dropped. Outgoing webhooks do not receive it.

Bridge bots additionally respect each native member's **Bridge privacy** setting: message creates, updates and reaction adds of a member who opted out are withheld from them, with the replies of bots to that member's slash commands and the system messages that name them. Deletes and reaction removals reach every bridge bot; the `metadata` of a withheld message's delete holds only the mapping the bridge recorded. The gateway reads a preference at most 5 seconds after a change, a pairing 10; unavailable privacy state discloses no message. See [Member opt-out](/build/bridges#member-opt-out). Ordinary bots and independent server webhooks are unaffected. This does not revoke previously delivered payloads or erase remote copies; queued bridge programs must also [recheck current consent](/build/rest#bridge-registration-and-consent).

## Events

| Event | Sent when | Receivers |
|---|---|---|
| [`READY`](#ready) | Identify succeeds. | The identifying connection |
| [`MESSAGE_CREATE`](#message-create) | A message is posted in a server channel or thread. | Readers of the channel |
| [`MESSAGE_UPDATE`](#message-update) | A message's content changes. | Readers of the channel |
| [`MESSAGE_DELETE`](#message-delete) | A message is deleted. | Readers of the channel |
| [`MESSAGE_REACTION_ADD`](#message-reaction-add) | A reaction is added to a message. | Readers of the channel |
| [`MESSAGE_REACTION_REMOVE`](#message-reaction-remove) | A reaction is removed. | Readers of the channel |
| [`THREAD_UPDATE`](#thread-update) | A thread is renamed, closed or reopened, locked or unlocked, pinned or unpinned, retagged, or given another auto-archive duration. | Readers of the channel |
| [`FORUM_UPDATE`](#forum-update) | A forum's settings or tags change. | Readers of the forum |
| [`SERVER_MEMBER_ADD`](#member-events) | Someone becomes a member of the server. | Bots installed with `read_messages` |
| [`SERVER_MEMBER_REMOVE`](#member-events) | A member leaves, is kicked or banned. | Bots installed with `read_messages` |
| [`SERVER_MEMBER_KICK`](#member-events) | A member is kicked. | Bots installed with `read_messages` |
| [`SERVER_BAN_ADD`](#member-events) | A member is banned. | Bots installed with `read_messages` |
| [`SERVER_BAN_REMOVE`](#member-events) | A ban is lifted. | Bots installed with `read_messages` |
| [`REFRESH_ATTACHMENTS`](#refresh-attachments) | A member asks for expired Discord attachment links of a bridged message to be renewed. | The bot that wrote the message |
| [`BRIDGE_CONFIG_UPDATE`](#bridge-config-update) | The configuration of a Discord or a managed Matrix bridge changes. | The bridge's bot |
| [`INTERACTION_CREATE`](#interaction-create) | A member runs one of the bot's [slash commands](/build/commands). | The bot whose command it is |

### READY

See [Identify](#identify).

### MESSAGE_CREATE

`d` is a message event object:

| Field | Type | Description |
|---|---|---|
| `id` | UUID | Message ID. |
| `server_id` | UUID | Server of the channel. |
| `channel_id` | UUID | Channel ID. A thread's messages carry the thread's parent channel. |
| `thread_id` | UUID or `null` | Thread the message was posted in. |
| `author` | object or `null` | The shown author; see [Authors](#authors). `null` when the author's account no longer exists. |
| `content` | string | The message's `text` parts joined with single spaces, trimmed. Mentions, emoji, links and files are not included; read them from `content_raw`. |
| `content_raw` | array | The stored message parts. See [Message parts](/build/rest#message-parts). |
| `is_system` | boolean | `true` for a notice the server generates, such as "Bob joined the server". See [System messages](#system-messages). |
| `reply_to` | UUID or `null` | ID of the message this one replies to. |
| `timestamp` | ISO 8601 | Creation time. |
| `edited_timestamp` | ISO 8601 | Time of the last content edit. Equal to `timestamp` until the content is edited. |
| `mentions` | string[] | The `user_id` field of each `mention` part. Mention parts the Harmony app writes carry `userId` instead and are absent here; read them from `content_raw`. |
| `mention_everyone` | boolean | `true` when the message mentions @everyone or @here and its author may: a member holding Mention Everyone in the channel, or a bot whose installation has `mention_everyone`. |
| `metadata` | object | Message metadata. Keys the server sets include `bot` and `created_via` (`bot_api` or `webhook`) on bot and webhook messages, `webhook` on webhook messages, and `embeds` once link previews are fetched. |

In `content_raw`, a `file` part whose `path` names an attachment stored on the instance carries a signed `url`, valid for at least six days and 23 hours. An `image` part of a `.jpg`, `.jpeg` or `.png` attachment also carries `render_url`, a signed rendition at most 1600 × 1600 pixels with the same lifetime; it is absent when the rendition cannot be signed.

```json
{
  "op": 0,
  "t": "MESSAGE_CREATE",
  "d": {
    "id": "0b9e5a61-…",
    "server_id": "1e7d…",
    "channel_id": "c2d4f8a0-…",
    "thread_id": null,
    "author": {
      "id": "8a1f3b77-…",
      "username": "alice",
      "display_name": "Alice",
      "avatar": "https://db.harmony.example.com/storage/v1/render/image/public/avatars/…",
      "nickname": "Al",
      "bot": false
    },
    "content": "!ping",
    "content_raw": [{ "type": "text", "text": "!ping" }],
    "is_system": false,
    "reply_to": null,
    "timestamp": "2026-10-13T12:00:00.000000+00:00",
    "edited_timestamp": "2026-10-13T12:00:00.000000+00:00",
    "mentions": [],
    "mention_everyone": false,
    "metadata": {}
  }
}
```

#### Authors

| Author kind | `id` | `bot` | Other fields |
|---|---|---|---|
| Member | Profile UUID | `false` | `nickname`: the member's nickname in the channel's server, or `null`. |
| Bot | Bot UUID | `true` | `nickname` is `null`. |
| Channel webhook | UUID of the webhook's hidden bot | `true` | `webhook: true`. `username` and `display_name` are the name the webhook posted under; `avatar` is its avatar URL or `null`. |
| Relayed Discord user | Discord user ID | `false` | `discord_user: true`, `nickname: null`. Set by a Discord bridge; see [Writing a bridge](/build/bridges#relayed-authors). |

`author.avatar` is an absolute URL. It is omitted when a member or bot has no avatar.

#### System messages

A system message has `is_system: true` and `author: null`: nobody wrote it. `metadata.type` says what happened and `metadata` names the people by profile UUID:

| `metadata.type` | People |
|---|---|
| `member_join`, `member_leave` | `subject_id`: the member |
| `member_kick`, `member_ban` | `subject_id`: the member; `actor_id`: the moderator; `reason` |
| `thread_created` | `actor_id`, or `actor_bot_id` and `discord_user` for a thread a bridge relayed; `thread_id`, `thread_name` (`Thread` for a bridge it is [withheld](/build/bridges#member-opt-out) from) |
| `message_pinned` | `actor_id`: the member who pinned; `message_id`: the message; `thread_id` when the message is in a thread. The notice is in the channel |
| `channel_encryption_enabled`, `channel_encryption_disabled`, `channel_voice_encryption_enabled`, `channel_voice_encryption_disabled` | `actor_id` |
| `automod_alert` | `automod` |

`content` is English text for clients that do not know the type.

### MESSAGE_UPDATE

Sent when a message's stored content changes: an edit by its author, from the app or through the REST API, whatever the message's age. `d` is a message event object built from the edited message, with the same fields as `MESSAGE_CREATE`; `edited_timestamp` is the edit time.

No event is sent for changes that leave the content alone (metadata, pins, link previews) or for a [silent content patch](/build/rest#patch-content-silently).

### MESSAGE_DELETE

Sent once per message, when the message is deleted in the app or through the REST API.

| Field | Type | Description |
|---|---|---|
| `id` | UUID | Message ID. |
| `server_id` | UUID | Server of the channel. |
| `channel_id` | UUID | Channel ID. |
| `thread_id` | UUID or `null` | Thread the message was in. |
| `metadata` | object or `null` | The message's last metadata; for a bridge the message is [withheld](/build/bridges#member-opt-out) from, the mapping it recorded alone. |

A message removed from the database by other means, such as deleting its channel, produces no event.

### MESSAGE_REACTION_ADD

| Field | Type | Description |
|---|---|---|
| `reaction_id` | UUID | Reaction ID. |
| `message_id` | UUID | Message the reaction is on. |
| `server_id` | UUID | Server of the channel. |
| `channel_id` | UUID | Channel of that message. |
| `user_id` | UUID or `null` | Reacting member, when a member reacted. |
| `bot_id` | UUID or `null` | Reacting bot, when a bot reacted. |
| `emoji.id` | UUID or `null` | Custom emoji ID; `null` for a Unicode emoji or a bridged emoji stored without an emoji row. |
| `emoji.name` | string or `null` | Custom emoji shortcode, the Unicode character, or a bridged identifier such as `discord:name:id`. |
| `emoji.url` | string or `null` | Absolute image URL of a custom emoji. For a reaction without an emoji row, its `metadata.remote_emoji_url` when that is an `https` URL on Discord's CDN; otherwise `null`. |
| `emoji.animated` | boolean | `true` when `emoji.url` is a `.gif` or asks Discord's CDN for `animated=true`. |
| `metadata` | object | Reaction metadata; `{}` when unset. |

```json
{
  "op": 0,
  "t": "MESSAGE_REACTION_ADD",
  "d": {
    "reaction_id": "5e2c0b1d-…",
    "message_id": "0b9e5a61-…",
    "channel_id": "c2d4f8a0-…",
    "user_id": "8a1f3b77-…",
    "bot_id": null,
    "emoji": { "id": null, "name": "\ud83d\udc4d", "url": null, "animated": false },
    "metadata": {}
  }
}
```

### MESSAGE_REACTION_REMOVE

Same shape and values as the `MESSAGE_REACTION_ADD` of the removed reaction, as the gateway saw it when it was added. Match on `reaction_id`.

The gateway detects removals by checking a window of the 200 reactions it saw most recently, across the instance, every 2 seconds. Removing a reaction outside that window sends no event.

### THREAD_UPDATE

The [thread object](/build/rest#thread-object) after the change. `discord_thread_id` is set only for the bot whose Discord bridge paired the thread, and a bridge reads `Thread` as the `name` where [Get thread](/build/rest#get-thread) does. The gateway checks for changes every 2 seconds and sends each thread's latest state once; a change made through [`PATCH /threads/{id}`](/build/rest#update-a-bridged-thread) comes back to the bridge that made it.

Threads are sent in the order they changed, up to 2,000 a check; a larger burst, such as a deleted tag leaving every post that carried it, continues on the following checks. An event the gateway cannot prepare is tried again on each of the next checks, ten times in all, and holds back the events behind it meanwhile. A thread whose name cannot be checked against its members' bridge privacy is such an event: a bridge never reads `Thread` for a name that was not checked.

### FORUM_UPDATE

The [forum object](/build/rest#forum-object) after the change, with its tags. Sent once per change, at most every 2 seconds per forum, and tried again as `THREAD_UPDATE` is.

### Member events

`SERVER_MEMBER_ADD`, `SERVER_MEMBER_REMOVE`, `SERVER_MEMBER_KICK`, `SERVER_BAN_ADD` and `SERVER_BAN_REMOVE` share one payload:

```json
{
  "server_id": "55555555-0000-0000-0000-000000000005",
  "user": { "id": "22222222-0000-0000-0000-000000000002", "username": "bob", "display_name": "Bob", "avatar_url": null }
}
```

A kick or a ban also ends the membership, so it is followed by `SERVER_MEMBER_REMOVE`. The moderator and the reason are not included. A member event of a user whose account is gone has `username`, `display_name` and `avatar_url` null.

### REFRESH_ATTACHMENTS

Sent to the bot that wrote a message when all of these hold: the instance's bridge attachment mode is `refresh`, a member viewing the message asks for its expired Discord CDN links to be renewed, the message has a `file` or `url` part on `discordapp.com` or `discordapp.net`, and the bot is connected. Requests for the same message within 15 seconds produce one event.

```json
{
  "op": 0,
  "t": "REFRESH_ATTACHMENTS",
  "d": { "messageId": "0b9e5a61-…", "channelId": "c2d4f8a0-…", "content": [ … ] }
}
```

In `mirror` mode the gateway also sends it for a message whose files it is copying when one of its attachment links has expired or carries no signature; the other files are copied first, so `content` holds their parts with `path` set, and the bot writes those back unchanged.

Field names in this event are camelCase. `content` is the message's stored parts. The bot renews the URLs and writes the parts back with a [silent content patch](/build/rest#patch-content-silently). While the bot is not connected, the gateway renews them itself when the instance has its Discord bot set up. See [Attachments](/build/bridges#attachments).

### BRIDGE_CONFIG_UPDATE

Sent to the bot of a Discord bridge or of a [managed Matrix bridge](/build/bridges#matrix-bridge-setup): once on each new connection, at the gateway's first configuration check after identify, and again whenever the bridge's configuration changes (mode, guild, settings, a channel pair added, removed or changed, or an opt-out). The gateway checks every 5 seconds unless the instance sets `BRIDGE_CONFIG_POLL_MS` (1 to 60 seconds). Status reports do not trigger it.

`d` is the same object [`GET /bridge/v2/config`](/build/bridges#get-config) or [`GET /bridge/v2/matrix/config`](/build/bridges#matrix-config) returns, except that `base_url` is `null` when the instance has no configured public URL.

### INTERACTION_CREATE

Sent when a member runs one of the bot's [slash commands](/build/commands). The bot answers through [Respond](/build/commands#respond) within 5 seconds.

| Field | Type | Description |
|---|---|---|
| `id` | UUID | Interaction ID, used in the response routes. |
| `type` | integer | `2`, a command. |
| `server_id` | UUID | |
| `channel_id` | UUID | A thread's parent channel when run in a thread. |
| `thread_id` | UUID or `null` | Thread the command was run in. A public answer goes there. |
| `user` | object | The member: `id`, `username`, `display_name`, `avatar` (absolute URL, omitted when unset), `bot` (`false`), `domain` (their instance) and `is_local` (`false` for a member of another instance, who runs the command from their copy of the server). |
| `member` | object | `nickname` in this server or `null`, `roles` (role UUIDs), `permissions` (the permission names the member holds in the channel). |
| `data.id` | UUID or `null` | Command ID; `null` when the command was deleted after the member ran it. |
| `data.name` | string | Command name. |
| `data.type` | integer | `1`, a slash command. |
| `data.options` | array | `{ name, type, value }` per option given, or one subcommand (type 1) or group (type 2) entry holding its own `options`. Absent options are left out. |
| `data.resolved` | object | Present when an option names users, channels or roles: `users` and `members` keyed by profile UUID, `channels` keyed by channel UUID (`id`, `name`, `type`, `parent_id`; only `id` and `type` for a channel the bot cannot view), `roles` keyed by role UUID (`id`, `name`, `color`, `position`). |
| `created_at` | ISO 8601 | When the member ran the command. |
| `respond_by` | ISO 8601 | Deadline of the callback, 5 seconds after `created_at`. |
| `expires_at` | ISO 8601 | Deadline of edits and follow-ups, 15 minutes after `created_at`. |

See [Receive an interaction](/build/commands#receive-an-interaction) for an example.

## Bridge opcodes

### Register bridge data (op 6)

Registers the remote platform's members for the channels a bridge relays. The app shows them in mention autocomplete and the member list. There is no reply.

```json
{
  "op": 6,
  "d": {
    "channels": [
      { "harmonyChannelId": "c2d4f8a0-…" },
      { "harmonyChannelId": "7d1e9b30-…", "members": [] }
    ],
    "members": [
      {
        "id": "80351110224678912",
        "username": "alice",
        "displayName": "Alice",
        "avatarUrl": "https://cdn.discordapp.com/avatars/…",
        "source": "discord"
      }
    ]
  }
}
```

- `channels` is required. An entry whose `harmonyChannelId` is not a UUID, is in a server where the bot has no active installation, or is a channel the bot cannot see, is dropped.
- A channel entry with its own `members` array, empty included, uses that list. The top-level `members` list applies to the entries without `members`, and only when those entries are all in one server; otherwise it is ignored.
- Each registration replaces the bot's previous one.
- The data lives in the gateway's memory while any connection of the bot is open, and is dropped when the last one closes.

| Member field | Type | Description |
|---|---|---|
| `id` | string | The member's ID on the remote platform. |
| `username` | string | |
| `displayName` | string | |
| `avatarUrl` | string | |
| `bannerUrl` | string or `null` | Optional. |
| `accentColor` | string or `null` | Optional. |
| `harmonyRoleIds` | string[] | Optional. Harmony roles the member corresponds to. |
| `roles` | array | Optional. Remote roles: `id`, `name`, `color`, `position`. |
| `joinedAt` | string or `null` | Optional. ISO 8601. |
| `createdAt` | string or `null` | Optional. ISO 8601. |
| `presenceStatus` | string | Optional. `online`, `away`, `busy` or `offline`. |
| `customStatus` | object or `null` | Optional. `{ "text", "emoji" }`. |
| `source` | string | `discord`, or `matrix` in an explicitly Matrix registration. |

Discord registrations retain their existing member fields. A durably Matrix-marked bot cannot omit or downgrade its platform to enter the legacy path. Matrix registrations set `d.platform` to `"matrix"` and supply per-channel members with `id` (full MXID), `username`, `displayName`, `avatarUrl` (empty or `null` when absent), and `source: "matrix"`. A current registered Matrix binding is required for every channel. Matrix identities are validated and bounded to 1,000 per list, with usernames/display names at most 100 characters and HTTP(S) avatar URLs at most 2048. Native role, Discord role, presence and arbitrary fields are not accepted as Matrix identity claims. A legacy/ordinary registration cannot inject Matrix members.

A single bot must publish its **whole channel snapshot** on each op 6, not one channel per frame: later frames replace earlier ones. Snapshots from different bots/platforms sharing a channel remain separate; one disconnect does not erase the other's members. Matrix bindings are rechecked before returning cached Matrix members to the frontend. Discord's op 7 presence protocol remains Discord-specific.

### Bridge presence update (op 7)

Changes the presence of members already registered with op 6, without registering again. There is no reply.

```json
{
  "op": 7,
  "d": {
    "updates": [
      { "id": "80351110224678912", "presenceStatus": "busy", "customStatus": { "text": "shipping", "emoji": "\ud83d\ude80" } },
      { "id": "80351110224678913", "presenceStatus": "offline", "customStatus": null }
    ]
  }
}
```

| Field | Description |
|---|---|
| `id` | The remote member's ID: 1 to 20 digits. Other entries are skipped. |
| `presenceStatus` | `online`, `away`, `busy` or `offline`. Absent or any other value leaves the stored status. |
| `customStatus` | `null` clears it; absent leaves it. `text` (a string, cut to 128 characters) is required; `emoji` is a string cut to 64 characters, or `null`. |

An update applies wherever the bot's last op 6 registration lists the member; IDs it does not list are ignored. The app sees the change on its next read of the member list.

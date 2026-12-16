---
title: REST API
description: Every route of the Harmony bot REST API - authentication, request and response bodies, permissions, errors and pagination.
---

# REST API

The bot REST API is how a bot acts: it sends and edits messages, reacts, creates threads, channels and roles, and reads server structure. This page lists every route the gateway registers, with its request body, response and errors. Events arrive over the [gateway](/build/gateway); what each permission allows is explained in [Permissions and rate limits](/build/permissions-rate-limits).

## Requests

| | |
|---|---|
| Base URL | `https://<instance>/bot-gateway/api/v1` (`http://localhost:3002/api/v1` without a reverse proxy) |
| Authentication | `Authorization: Bot <token>` on every request: the word `Bot`, one space, the token |
| Request bodies | JSON, `Content-Type: application/json`, at most 10 MB |
| Responses | JSON, except `204 No Content` |
| IDs | UUIDs, except IDs from Discord (snowflakes: 1 to 20 digits) |
| Timestamps | ISO 8601 |
| CORS | Any origin |

```bash
curl -X POST "https://<instance>/bot-gateway/api/v1/channels/$CHANNEL_ID/messages" \
  -H "Authorization: Bot $HARMONY_BOT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content": "Deploy finished"}'
```

## Errors

An error response is a JSON object with an `error` message. Some errors add fields: `code` (`AUTOMOD_BLOCKED`, or `30010` for the reaction limit), `missing_permissions`, `max_position` or `discord_thread_id`.

```json
{ "error": "Missing permission: send_messages" }
```

| Status | `error` | Cause |
|---|---|---|
| `400` | varies | A missing or invalid field or query parameter. |
| `401` | `Missing Authorization header` | No `Authorization` header. |
| `401` | `Invalid Authorization header format. Expected: Bot TOKEN` | The header is not `Bot <token>`. |
| `401` | `Invalid or expired token` | The token is unknown, revoked or expired, or the bot is inactive. |
| `403` | `Missing permission: <permission>` | The installation lacks the permission, the bot is not installed in the server, or the channel does not exist. |
| `403` | `Channel not visible to this bot` | The bot holds the permission but cannot see the channel. A read also answers it when the visibility lookup fails. |
| `403` | `Missing permission in this channel: <permission>` | The bot sees the channel, and @everyone's override there denies the permission's bit. |
| `403` | `Bot not in server`, `Bot not in guild`, `Bot is not in this server` | No active installation in the server (server read routes). |
| `403` | `Blocked by the server's AutoMod` | The server's AutoMod dropped the message. `code` is `AUTOMOD_BLOCKED`. Sending the same message again meets the same rule. |
| `403` | varies | Editing another author's message, a role outside the bot's reach, a channel no bridge of this bot relays. |
| `404` | varies | Message, channel, thread, role, user or invite not found. A path no route matches answers `Not found`. |
| `409` | varies | A silent content patch lost a race, or a thread is already paired. |
| `422` | varies | A message names a removed or unknown sticker, or a sticker pair that does not match. `code` is `STICKER_REFUSED`. A Discord sticker cannot be imported: see [Import a Discord sticker](#import-a-discord-sticker). |
| `429` | `Rate limit exceeded` | See [Rate limits](/build/permissions-rate-limits#rest-rate-limits). |
| `400` | `Message text exceeds the instance limit of …` | Message text over the instance's length limit, on create, edit and interaction replies. |
| `500` | varies | A database error, including constraint violations. A body that is not valid JSON, or is over 10 MB, answers `Internal server error`. |
| `502` | varies | A Discord emoji, sound or sticker file could not be downloaded or stored. |
| `503` | `Token verification unavailable` | The token lookup failed on the server. Retry. |
| `503` | `Channel access unavailable` | A write whose channel, installation or permissions could not be read. Nothing is changed; send again. An interaction callback cannot be sent again: see [Respond](/build/commands#respond). |

Where [Permissions and rate limits](/build/permissions-rate-limits#channel-access) describes a channel check, the `403` messages above are the ones it produces.

## Pagination

Only [`GET /channels/{channel.id}/messages`](#get-channel-messages) and [`GET /servers/{server.id}/members`](#list-members) take a `limit`. Messages page by time with `before` and `after`; members page by user ID with `after`. Other list routes return every row.

## Route index

Access levels: **Token** needs any valid bot token. **Installed** needs an active installation in the server. A permission name needs that permission in the server's installation; for routes addressed by a channel, message or thread, the server is the channel's and the bot must also pass the [channel checks](/build/permissions-rate-limits#channel-access).

| Method | Path | Access | Purpose |
|---|---|---|---|
| `POST` | [`/channels/{channel.id}/messages`](#create-message) | `send_messages` | Post a message, in the channel or one of its threads |
| `POST` | [`/channels/{channel.id}/attachments`](#upload-a-file) | `send_messages`, `attach_files` | Upload a file to post in the channel |
| `GET` | [`/channels/{channel.id}/messages`](#get-channel-messages) | `read_messages` | List a channel's messages, newest first |
| `GET` | [`/channels/{channel.id}/encryption`](#get-channel-encryption) | `read_messages` | Read the channel's effective message encryption state |
| `GET` | [`/channels/{channel.id}/bridge-platform`](#bridge-registration-and-consent) | `read_messages` | Read this bot/channel's registered bridge platform |
| `GET` | [`/channels/{channel.id}/bridge-consent/{user.id}`](#bridge-registration-and-consent) | `read_messages`; registered bridge | Check current member relay consent |
| `GET` | [`/channels/{channel.id}/bridge-check`](#matrix-send-check) | Token | What a Matrix bridge checks before it relays, in one request |
| `POST` | [`/channels/{channel.id}/bridge-avatar`](#upload-a-matrix-bridge-avatar) | Scoped Matrix bridge with read/send | Store bounded raster avatar bytes |
| `POST` | [`/channels/{channel.id}/bridge-files`](#matrix-attachment-bytes) | Bound Matrix bridge with read/send; plaintext | Store bounded attachment bytes in private message media |
| `GET` | [`/channels/{channel.id}/messages/{message.id}/bridge-files/{index}`](#matrix-attachment-bytes) | Bound Matrix bridge with read/send; current message visibility | Download a stored raw-index attachment, not a supplied URL |
| `GET` | [`/channels/{channel.id}/messages/lookup`](#look-up-a-bridged-message) | `read_messages` | Find a message by the Discord message ID in its metadata |
| `GET` | [`/messages/{message.id}`](#get-message) | `read_messages` | Read one message |
| `PATCH` | [`/messages/{message.id}`](#edit-message) | `send_messages`, own messages | Edit the bot's message |
| `DELETE` | [`/messages/{message.id}`](#delete-message) | Own: channel visible. Others: `manage_messages` | Delete a message |
| `PATCH` | [`/messages/{message.id}/content-silent`](#patch-content-silently) | `send_messages`, own messages | Replace content without an edited marker |
| `PATCH` | [`/messages/{message.id}/metadata`](#merge-message-metadata) | `send_messages`; own messages, or bridge mapping keys | Merge keys into a message's metadata |
| `PUT` | [`/messages/{message.id}/reactions/{emoji}`](#add-reaction) | `add_reactions` | React to a message |
| `DELETE` | [`/messages/{message.id}/reactions/{emoji}`](#remove-reaction) | `add_reactions` | Remove the bot's reactions with one emoji |
| `POST` | [`/channels/{channel.id}/typing`](#trigger-typing) | `send_messages` | No effect; answers as a send would |
| `POST` | [`/channels/{channel.id}/threads`](#create-thread) | `send_messages` | Start a thread on a message, or a standalone thread |
| `GET` | [`/channels/{channel.id}/threads/lookup`](#look-up-a-bridged-thread) | `read_messages`, Discord bridge | Find the thread paired with a Discord thread |
| `GET` | [`/threads/{thread.id}`](#get-thread) | `read_messages` | Read a thread |
| `PUT` | [`/threads/{thread.id}/discord`](#pair-a-thread-with-a-discord-thread) | `read_messages`, Discord bridge | Record the Discord thread a bridge created for a thread |
| `PATCH` | [`/threads/{thread.id}`](#update-a-bridged-thread) | `read_messages`, Discord bridge | Rename, close, lock, pin or tag a thread the bot's bridge paired |
| `GET` | [`/channels/{channel.id}/forum`](#get-forum) | `read_messages` | Read a forum's settings and tags |
| `PATCH` | [`/channels/{channel.id}/forum`](#update-forum) | `read_messages`, `manage_channels`, Discord bridge | Change the settings of a forum the bot's bridge pairs |
| `POST` | [`/channels/{channel.id}/forum/tags`](#create-forum-tag) | `read_messages`, `manage_channels`, Discord bridge | Add a tag to a forum the bot's bridge pairs |
| `PATCH` | [`/channels/{channel.id}/forum/tags/{tag.id}`](#update-forum-tag) | `read_messages`, `manage_channels`, Discord bridge | Change a forum tag |
| `DELETE` | [`/channels/{channel.id}/forum/tags/{tag.id}`](#delete-forum-tag) | `read_messages`, `manage_channels`, Discord bridge | Delete a forum tag |
| `GET` | [`/servers/{server.id}`](#get-server) | Installed | Read a server |
| `GET` | [`/servers/{server.id}/members`](#list-members) | Installed | List a server's members |
| `GET` | [`/servers/{server.id}/channels`](#list-channels) | Installed | List a server's channels |
| `POST` | [`/servers/{server.id}/channels`](#create-channel) | `manage_channels` | Create a text or voice channel |
| `PATCH` | [`/channels/{channel.id}`](#edit-channel) | `manage_channels` | Move a channel: order and category |
| `GET` | [`/servers/{server.id}/categories`](#list-categories) | Installed | List a server's categories |
| `POST` | [`/servers/{server.id}/categories`](#create-category) | `manage_channels` | Create a category |
| `PATCH` | [`/servers/{server.id}/categories/{category.id}`](#edit-category) | `manage_channels` | Rename or move a category |
| `GET` | [`/servers/{server.id}/roles`](#list-roles) | Installed | List a server's roles |
| `POST` | [`/servers/{server.id}/roles`](#create-role) | `manage_roles` | Create a role |
| `PATCH` | [`/servers/{server.id}/roles/{role.id}`](#edit-role) | `manage_roles` | Edit a role |
| `DELETE` | [`/servers/{server.id}/roles/{role.id}`](#delete-role) | `manage_roles` | Delete a role |
| `PUT` | [`/servers/{server.id}/members/{user.id}/roles/{role.id}`](#member-roles) | `manage_roles` | Give a member a role |
| `DELETE` | [`/servers/{server.id}/members/{user.id}/roles/{role.id}`](#member-roles) | `manage_roles` | Take a role from a member |
| `GET` | [`/channels/{channel.id}/permission-overrides`](#list-permission-overrides) | Installed | List a channel's permission overrides |
| `PUT` | [`/channels/{channel.id}/permission-overrides`](#set-a-permission-override) | `manage_channels` | Create, replace or clear an override |
| `DELETE` | [`/channels/{channel.id}/permission-overrides/role/{role.id}`](#delete-a-role-override) | `manage_channels` | Delete a role's override |
| `GET` | [`/emojis`](#list-emojis) | Token | List the instance's emoji, or look one up |
| `POST` | [`/emojis`](#create-emoji) | Token | Record an emoji of another instance |
| `GET` | [`/servers/{server.id}/emojis`](#list-server-emojis) | Installed | List a server's emoji with their Discord links |
| `GET` | [`/servers/{server.id}/emojis/discord`](#list-discord-linked-emojis) | The server's Discord bridge bot | List the emoji limit and Discord-linked emoji |
| `POST` | [`/servers/{server.id}/emojis/discord`](#import-a-discord-emoji) | The server's Discord bridge bot | Import a Discord emoji as a server emoji |
| `DELETE` | [`/servers/{server.id}/emojis/{emoji.id}`](#remove-a-server-emoji) | The server's Discord bridge bot | Remove a server emoji |
| `GET` | [`/servers/{server.id}/stickers/discord`](#list-discord-linked-stickers) | The server's Discord bridge bot | List the sticker limit and Discord-linked stickers |
| `POST` | [`/servers/{server.id}/stickers/discord`](#import-a-discord-sticker) | The server's Discord bridge bot | Import a Discord sticker as a server sticker |
| `DELETE` | [`/servers/{server.id}/stickers/{sticker.id}`](#remove-a-server-sticker) | The server's Discord bridge bot | Remove a server sticker |
| `GET` | [`/servers/{server.id}/sounds`](#list-server-sounds) | The server's Discord bridge bot | List a server's soundboard sounds |
| `POST` | [`/servers/{server.id}/sounds/discord`](#import-a-discord-sound) | The server's Discord bridge bot | Import a Discord soundboard sound |
| `DELETE` | [`/servers/{server.id}/sounds/{sound.id}`](#delete-a-server-sound) | The server's Discord bridge bot | Delete a server sound |
| `GET` | [`/users/@me`](#get-current-bot) | Token | Read the bot itself |
| `GET` | [`/users/{user.id}`](#get-user) | Token | Read a profile |
| `GET` | [`/invites/{code}/preview`](#get-invite-preview) | Token | Read an invite's server card |
| `GET` | [`/commands`](/build/commands#register-commands) | Token | List the bot's slash commands |
| `PUT` | [`/commands`](/build/commands#register-commands) | Token | Replace the bot's slash commands |
| `POST` | [`/commands`](/build/commands#register-commands) | Token | Create or replace one slash command |
| `DELETE` | [`/commands/{command.id}`](/build/commands#register-commands) | Token | Delete a slash command |
| `POST` | [`/interactions/{interaction.id}/callback`](/build/commands#respond) | The bot's interaction | Answer or defer, within 5 seconds |
| `PATCH` | [`/interactions/{interaction.id}/response`](/build/commands#respond) | The bot's interaction | Edit the answer, or post it after a defer |
| `POST` | [`/interactions/{interaction.id}/followups`](/build/commands#respond) | The bot's interaction | Post a follow-up |
| `GET` | [`/guilds/{server.id}`](#deprecated-aliases) | Installed | Deprecated alias of `GET /servers/{server.id}` |
| `GET` | [`/guilds/{server.id}/members`](#deprecated-aliases) | Installed | Deprecated alias of `GET /servers/{server.id}/members` |
| `GET` | [`/guilds/{server.id}/channels`](#deprecated-aliases) | Installed | Deprecated alias of `GET /servers/{server.id}/channels` |

The API has no route that lists the servers a bot is installed in.

## Messages

### Message object

REST routes return this object. It is a subset of the gateway's [message event object](/build/gateway#message-create).

| Field | Type | Description |
|---|---|---|
| `id` | UUID | |
| `channel_id` | UUID | |
| `thread_id` | UUID or `null` | Thread the message is in. |
| `author` | object or `null` | `id`, `username`, `display_name`, `avatar` (absolute URL, omitted when unset), `bot`. |
| `content` | string | The `text` parts joined with single spaces. |
| `content_raw` | array | The stored [message parts](#message-parts), as in the [event object](/build/gateway#message-create): attachments stored on the instance carry a signed `url`, valid for at least six days and 23 hours, and still images a `render_url`. Empty for soft-deleted and end-to-end encrypted messages. See below for where it appears. |
| `reply_to` | UUID or `null` | |
| `timestamp` | ISO 8601 | Creation time. |
| `edited_timestamp` | ISO 8601 | Time of the last content edit; equal to `timestamp` until the content is edited. |
| `mentions` | string[] | As in the event object. |
| `is_system` | boolean | `true` for a notice the server generates; see [System messages](/build/gateway#system-messages). |
| `metadata` | object | |

`content_raw` is on the objects of [Get channel messages](#get-channel-messages), [Get message](#get-message) and [Look up a bridged message](#look-up-a-bridged-message), from gateways listing `message_parts` in their [capabilities](/build/gateway#ready) (Harmony 1.9.10). The objects that answer a send or an edit have none. REST message objects have no `mention_everyone`. `author` is the account that wrote the row: for a relayed Discord message it is the bridge bot, and for a webhook message the webhook's hidden bot.

### Message parts

A message's content is an array of parts. These are the part types a bot sends; the full set is `MessagePart` in `src/types/chat.ts` of the Harmony repository.

| `type` | Fields | Notes |
|---|---|---|
| `text` | `text` | Plain text. Markdown in it is rendered by the app. |
| `url` | `url`, `preview`, optional `label` | A link. Unless `preview` is `false`, the instance fetches a link preview card for it, except for links to the instance itself. A link inside a `text` part gets no card. With `label`, the app shows the label in place of the URL, as a masked link `[label](url)` typed in the app; apps before 1.9.1 show the URL. A label that names another host than the URL's shows the URL instead. |
| `mention` | `userId`, `username`, `domain`, `isLocal` | A member mention; `userId` alone is enough. See [Mentions](#mentions). |
| `role_mention` | `roleId`, `roleName`, `roleColor` | A role mention; `roleId` `here` is @here. See [Mentions](#mentions). |
| `channel_mention` | `channelId`, `name`, optional `messageId` | A channel link. The server fills in `serverId` and the stored name. |
| `emoji` | `emoji`: `{ "id", "name", "url" }` | A custom emoji. |
| `file` | `url`, `fileType`, optional `fileName`, `fileSize`, `altText`, `path`, `mimeType` | An attachment by URL, or a file the bot [uploaded](#upload-a-file) to the same channel, sent as the upload returned it. `fileType` is `image`, `video`, `audio` or `file`: the app shows images and videos inline, plays `audio` in a player, and links the rest. |
| `embed` | `url`, `provider`, `previewId`, optional `collapsed` | Kept only when `url` is an `http(s)` URL of at most 2048 characters, `provider` is one of `harmony-post`, `harmony-invite`, `fediverse-post`, `youtube`, `spotify`, `generic`, and `previewId` is a non-empty string; reduced to those fields. |
| `card` | See [Cards](#cards) | A card the app draws. At most 3 in a message. |

The server drops `system` parts a bot sends, and removes `path` from every part on create and edit, except a `file` part whose `path` is a file this bot uploaded to the message's channel.

### Cards

A `card` part is data the app draws in the viewer's own theme: a leaderboard, a member's progress, the details of a server. A card carries no colour, markup or image URL of its own. Send one only to a gateway whose [`capabilities`](/build/gateway#ready) hold `cards` (Harmony 1.9.9); an older one stores the part, and no app draws it.

```json
{
  "content": [
    { "type": "text", "text": "This week" },
    {
      "type": "card",
      "eyebrow": "Town Hall",
      "title": "Leaderboard",
      "media": { "kind": "emoji", "emoji": "🏆" },
      "blocks": [
        {
          "kind": "ranking",
          "items": [
            { "rank": 1, "user": "8a1f3b77-…", "name": "Leon", "note": "Level 10", "value": "5,312 XP", "progress": 1 },
            { "rank": 2, "user": "0b9e5a61-…", "name": "Sumi", "note": "Level 9", "value": "3,890 XP", "progress": 0.73 }
          ]
        }
      ],
      "footer": "2 members with XP"
    }
  ]
}
```

| Field | Type | Description |
|---|---|---|
| `eyebrow` | string | Small line above the title, at most 80 characters. |
| `title` | string | At most 160 characters. |
| `text` | string | Inline Markdown, at most 1500 characters. Every other field is plain text. |
| `media` | object | `{ "kind": "user", "user", "ring", "badge" }`: an account's avatar, with a progress ring (0 to 1) and a label of at most 8 characters. `{ "kind": "server" }`: the server's icon. `{ "kind": "emoji", "emoji" }`. |
| `aside` | object | `value` (at most 16 characters) and `label` (at most 24), at the end of the header. |
| `blocks` | object[] | At most 10; see below. |
| `footer` | string | At most 200 characters. |

A card needs a `title`, a `text` or a block.

| Block `kind` | Fields |
|---|---|
| `text` | `text`: inline Markdown, at most 1000 characters. |
| `progress` | `value`: 0 to 1. `start` and `end`: labels under the bar, at most 40 characters. |
| `stats` | Up to 6 `items` of `label` and `value` (at most 40 characters each). |
| `fields` | Up to 12 `items` of `label` (at most 60 characters), `value` (at most 300) and optional `user`. |
| `ranking` | Up to 25 `items` of `rank`, `name` (at most 80 characters) and optional `user`, `value`, `note` (at most 24 each) and `progress` (0 to 1). |
| `commands` | `title` and up to 40 `items` of `name` (at most 60 characters) and `text` (at most 120). |
| `chips` | `title` and up to 10 `items` of `text` (at most 60 characters) and `color` (`#rrggbb`, such as a role's). |

`user` is an account's ID. The app shows that account's current name and avatar, opens its profile, and marks the viewer's own row of a `ranking`. A card notifies nobody: add a `mention` part beside it.

Longer text is cut, and unknown fields, unknown blocks and malformed items are dropped. A card with nothing left to draw is dropped whole.

After each card the server stores a `text` part with `cardFallback: true` that spells the card out, at most 1000 characters. Search, AutoMod, notifications, bridges and apps before 1.9.9 read it, and it counts toward the message length limit. A part with `cardFallback` that a bot sends is dropped, so content read back from a message can be sent again. Only a bot's message draws cards.

Members on other Harmony instances (1.9.9 and later) see the card too. Their instance takes cards only from the server's own signed message for a bot, reduces each card by the same limits and writes its text part itself. A `user` reaches it as the account's address and shows as that account only when the instance already knows it; otherwise the item keeps its name and loses the link. Instances before 1.9.9 and other fediverse software read the text.

### Photo and video metadata

Every photo or video the instance stores on a bot's behalf (an [uploaded](#upload-a-file) file, a [mirrored](/build/bridges#attachments) attachment, an [imported Discord emoji](#import-a-discord-emoji)) is stored without its location, camera and other metadata, on the server, before it is written. Bots have no option to keep it. What is removed is what the app removes from its members' uploads: Exif (GPS, camera, dates), XMP and IPTC from JPEG, PNG, WebP, GIF, HEIC and AVIF, and the location, camera and other metadata boxes of MP4 and MOV, without re-encoding. Other formats are stored as they are. Files a bot names by URL and the instance does not copy are not touched.

The text parts of a message may hold at most the instance's message length limit, 2000 characters unless the operator changed it. A longer message fails with `400` and an error such as `Message text exceeds the instance limit of 2000 characters (got 2417)`.

### Mentions

Before storing, the server checks `mention` parts against the accounts it knows, and `role_mention` and `channel_mention` parts against the channel's server:

- A `mention` whose `userId` is an account's ID is stored with that account's `username`, `domain` and `isLocal`, whatever the bot sent. Events and interactions name a member without a host, so send the `userId`. Harmony before 1.9.9 stores the fields as sent. A `mention` of no known account, or of a person a bridge relays, stays as sent.
- A `role_mention` naming a role of that server keeps its part, with the stored role name and color. A `channel_mention` naming a channel of that server keeps its part, with the stored name and the server's ID. Any other such part becomes the text `@roleName` or `#name`.
- @everyone (the server's default role) and @here (`{ "type": "role_mention", "roleId": "here" }`) stay mentions only when the installation has `mention_everyone`; otherwise they become the text `@everyone` or `@here`. @here notifies the members who are online and can view the channel.
- Another role notifies its members when it is mentionable, or when the installation has `mention_everyone`.
- `content` sent as a string reads `@everyone` and `@here` as Discord does: outside code and links, the lowercase words become those mentions when the installation has `mention_everyone`, and stay text otherwise. Text parts are never read for mentions, and neither is relayed content (metadata naming a relayed author), whose author's right the bot does not carry.

Edits and silent content patches apply the same check.

### Create message

`POST /channels/{channel.id}/messages`

| Field | Type | Description |
|---|---|---|
| `content` | string or array | A string becomes one `text` part. An array is the message's [parts](#message-parts). |
| `embeds` | object[] | Each object is appended as an `embed` part and kept only if it is a valid one. |
| `reply_to` | UUID | Message this one replies to, in this channel. A message that no longer exists is not an error: the message is sent without the reply. |
| `thread_id` | UUID | Post in this thread of the channel. The ID of a forum post of the bot that was [removed without a first message](#create-thread) opens that post again. |
| `metadata` | object | Stored with the message; see below. |

```json
{
  "content": [
    { "type": "mention", "userId": "8a1f3b77-…", "username": "alice", "domain": "harmony.example.com", "isLocal": true },
    { "type": "text", "text": " the deploy finished: " },
    { "type": "url", "url": "https://ci.example.com/runs/412", "preview": true }
  ],
  "reply_to": "0b9e5a61-…"
}
```

`metadata` keys the server reserves are dropped: `type`, `federated`, `ap_id`, `from_domain`, `original_url`, `published`, `conversation`, `in_reply_to_ap`, `pending_thread_ap_id`, `federated_at`, `federated_to`, `automod`, `bot`, `created_via`, `embeds`, `suppress_embeds`, `webhook` and `interaction`. The server sets `interaction` (`id`, `name`, `user_id`, and `followup` on follow-ups) on public answers to [slash commands](/build/commands). `discord_user` and `bridge_source` are kept only from a bridge bot whose bridge relays the channel. `bridge_author` names a Matrix author and is accepted only from a bot whose channel is bound to a Matrix room; it is stored as `matrix_user`. Without the binding it answers `403`, an invalid author `400`. `matrix_user` itself is never taken from a bot. See [Relayed authors and member privacy](/build/bridges#generalized-authors-and-member-privacy). The server then sets `bot: true` and `created_via: "bot_api"`.

When the instance's bridge attachment mode is `mirror`, `file` and `url` parts pointing at `discordapp.com` or `discordapp.net` are copied into the instance's storage first; see [Attachments](/build/bridges#attachments). Photos and videos copied this way lose their location, camera and other metadata; see [Photo and video metadata](#photo-and-video-metadata).

Returns `201` with the [message object](#message-object). The instance then fetches link previews for the message's `url` parts. A send whose `metadata.discord_message_id` this bot already stored in the channel answers `200` with that message instead of storing a second one.

| Status | `error` | Cause |
|---|---|---|
| `400` | `Cannot send an empty message` | No part is left after the checks above. |
| `400` | `thread_id is not a thread of this channel` | |
| `500` | `Thread unavailable` | The thread could not be read. Nothing is stored, and a forum post the bot opened stays; send again. |
| `400` | `A forum takes messages in its posts: send with thread_id` | `code` is `FORUM_POST_REQUIRED`. A message to a forum without `thread_id`. |
| `400` | `reply_to names a message in another channel` | `code` is `REPLY_OUT_OF_SCOPE`. |
| `409` | `That Discord message id is taken in this channel` | `code` is `DISCORD_MESSAGE_ID_TAKEN`: another bot's message holds `metadata.discord_message_id`. Final; do not retry. |
| `403` | `Missing permission in this channel: send_messages_in_threads` | A reply in a thread where @everyone's override on the channel denies Send Messages in Threads. Send Messages takes its place for a message of a bot whose bridge relays the channel, whose author was allowed on their platform, for a reply to an [interaction](/build/commands), whose member was allowed to run it there, and for a bot's first message in a forum post it opened, as a member's in their own post. |
| `503` | `Bridge registration unavailable` | A reply in a thread that lacks Send Messages in Threads, from a bot whose bridge could not be read. Nothing is stored; send again. |
| `403` | `Thread is locked` | The bot does not hold Manage Threads in the channel, or the message is relayed: sent by a bridge bot, or naming a relayed author (`discord_user`, `bridge_source`, `bridge_author`). An installation with `manage_channels` holds Manage Threads, unless @everyone's override on the channel denies it. A refused message leaves a forum post the bot opened in place. |
| `403` | `Blocked by the server's AutoMod` | `code` is `AUTOMOD_BLOCKED`. |
| `400` | `Message text exceeds the instance limit of …` | Text over the length limit. |

Channel access errors are listed under [Errors](#errors).

### Upload a file

`POST /channels/{channel.id}/attachments?filename=<name>`

The request body is the file itself, sent with its own `Content-Type` (`image/png`, `video/mp4`…); a JSON, form or multipart body answers `415`. `filename` names it; the server keeps its last path segment, at most 255 characters, `file` when absent. The stored type and extension follow the file's leading bytes, not the declared type or name, and photos and videos lose their [metadata](#photo-and-video-metadata).

Returns `201` with a `file` part to send in a message or an [interaction reply](/build/commands#respond) of the same channel:

```json
{
  "type": "file",
  "path": "c/6b1d…/bridge/9f0c…/0f0e0d0c-….png",
  "url": "https://harmony.example.com/storage/v1/object/sign/message_media/c/6b1d…",
  "fileType": "image",
  "fileName": "deepfried.png",
  "fileSize": 48213,
  "mimeType": "image/png"
}
```

`url` is a signed link valid seven days; `path` is what the app reads. Uploads count toward the server's cap on files bots store (5 GB unless the operator changed it, together with mirrored Discord files and Matrix avatars), and a file no message names after a day is deleted. The bytes count from the start of the upload: send a `Content-Length`, and a file the cap has no room for is refused before it is read. Three uploads of a bot run at once, ten more wait their turn unread. A request has 30 minutes from its first byte to the end of its body, the wait included; past them it is cut off with `408`.

| Status | `error` | Cause |
|---|---|---|
| `413` | `File too large` | Over the instance's upload limit; `max_bytes` gives it. |
| `400` | `The request body is empty` | |
| `415` | `Send the file itself as the request body, with its own Content-Type` | |
| `429` | `Too many uploads at once` | More than 13 uploads of the bot open, or only files being stored at the moment keep the server's cap from taking this one; `Retry-After` and `retry_after` give seconds. |
| `507` | `This server's storage for bot files is full` | The files stored leave the server's cap no room for this one. |

The bot needs `send_messages` and `attach_files` in the channel; see [Channel access](/build/permissions-rate-limits#channel-access). The reverse proxies Harmony ships pass a file of any size to this route; a proxy or CDN of your own in front of the instance may have a lower limit (Cloudflare's is 100 MB).

### Get channel messages

`GET /channels/{channel.id}/messages`

| Query | Default | Description |
|---|---|---|
| `limit` | 50 | Number of messages, at most 100. A larger value returns 100; a value that is not a whole number uses the default. |
| `before` | | ISO 8601 timestamp. Only messages created before it. |
| `after` | | ISO 8601 timestamp. Only messages created after it. |
| `thread_id` | | UUID of a thread of the channel. Only that thread's messages; a value that is not a UUID names no thread and returns none. Gateways listing `message_parts` (Harmony 1.9.10); an older one ignores it. |

Returns an array of [message objects](#message-object), newest first, with or without `after`. The result includes the messages of the channel's threads, soft-deleted messages and end-to-end encrypted messages; the message object has no field that marks the last two. Authors are resolved for members and bots.

`after` with `limit` returns the newest `limit` messages after that time, not the oldest. To read everything since a point, page backwards: request with `before` set to the oldest `timestamp` you received, until you reach messages you already have.

A bot that cannot read the channel, for any reason, gets `403` `Missing permission: read_messages`.

Bridge bots additionally receive only messages whose native author currently permits bridging, including the invoking member on public slash-command bot replies. This also applies to individual and Discord-ID lookups (`404` for hidden messages); privacy lookup failures return an error, never unfiltered history. Filtering happens after the requested page is read, so a page can contain fewer than `limit` results.

### Get message

`GET /messages/{message.id}`

Returns the [message object](#message-object). This route resolves bot authors only: `author` is `null` on messages written by members.

| Status | `error` |
|---|---|
| `404` | `Message not found`, `Channel not found` |
| `403` | `Missing permission: read_messages` |

### Edit message

`PATCH /messages/{message.id}`

| Field | Type | Description |
|---|---|---|
| `content` | string or array | Replaces the message's parts. |

Only messages the bot wrote. `embeds` is not read. The [mention checks](#mentions) and the attachment mirror apply as on create. Returns the [message object](#message-object); bots reading the channel receive `MESSAGE_UPDATE`.

| Status | `error` | Cause |
|---|---|---|
| `400` | `Cannot send an empty message` | |
| `403` | `Cannot edit messages from other bots or users` | Another author's message, or an unknown ID. |
| `403` | `Blocked by the server's AutoMod` | |

### Delete message

`DELETE /messages/{message.id}`

Deletes the message from the database. The bot's own messages need only a channel the bot can see; another author's message needs `manage_messages` and the channel's `MANAGE_MESSAGES` bit. Returns `204`; bots reading the channel receive `MESSAGE_DELETE`. An unknown ID answers `404` `Message not found`.

### Patch content silently

`PATCH /messages/{message.id}/content-silent`

| Field | Type | Description |
|---|---|---|
| `content` | array | Required. Replacement parts. |

Replaces the content of a message the bot wrote without changing `edited_timestamp`, so the app shows no edited marker, and without a `MESSAGE_UPDATE` event. Bridges use it to renew expired attachment URLs. `system` parts are dropped, `embed` parts are checked and [mentions](#mentions) are checked as on create.

The write applies only if the stored content has not changed since the gateway read it. Returns `{ "ok": true }`.

| Status | `error` |
|---|---|
| `400` | `content must be a MessagePart array` |
| `403` | `Cannot update messages from other bots or users` |
| `409` | `Message content changed; re-fetch and retry` |

### Merge message metadata

`PATCH /messages/{message.id}/metadata`

| Field | Type | Description |
|---|---|---|
| `metadata` | object | Required. Merged into the existing metadata; top-level keys replace. |

On the bot's own message, reserved keys are dropped as on create. On another author's message, only a bridge bot whose bridge relays the channel may write, and only these keys: `discord_message_id`, `discord_message_ids`, `discord_via_webhook`, `discord_uploaded_files`, and `bridge_source` with the value `harmony`. Both cases need `send_messages` in the channel. A mapping write on another author's message also requires `read_messages` and current bridge consent; an opted-out message returns `404` without changing or disclosing its metadata.

Does not change `edited_timestamp` and sends no event. Returns `{ "ok": true, "metadata": { … } }` with the merged object. A `discord_message_id` another message of the channel already holds changes nothing: the answer carries the stored metadata.

| Status | `error` |
|---|---|
| `400` | `metadata must be a JSON object` |
| `403` | `Bots can only update metadata on their own messages` |
| `403` | `The author opted out of this bridge`, with `"code": "BRIDGE_AUTHOR_OPTED_OUT"`: the write names another author, and the message's author or the new one opted out |
| `404` | `Message not found` |

### Look up a bridged message

`GET /channels/{channel.id}/messages/lookup?discord_message_id={id}`

Returns the newest message in the channel that is not soft-deleted and whose `metadata.discord_message_id` equals the query value, as a [message object](#message-object). A missing parameter answers `400`; no match answers `404` `Message not found`.

### Trigger typing

`POST /channels/{channel.id}/typing`

Has no effect. Answers as a message to the channel would: `204` where the bot may send, `403` otherwise.

## Reactions

`{emoji}` is a custom emoji's UUID, or the URL-encoded text of any other emoji, for example `%F0%9F%91%8D` for the thumbs-up emoji (U+1F44D), or a bridged identifier such as `discord:name:id`.

### Add reaction

`PUT /messages/{message.id}/reactions/{emoji}`

Optional body: `{ "metadata": { … } }`, stored on the reaction. For an `{emoji}` that is not a custom emoji UUID, `metadata.remote_emoji_url` is the image the app shows; it is kept only when it is an `https` URL on `cdn.discordapp.com` or `media.discordapp.net`.

Each call adds a reaction by the bot. A bridge adds one per remote user, with `metadata.discord_user` naming that user. Returns `204`.

| Status | `error` | Cause |
|---|---|---|
| `400` | `Maximum number of reactions reached (20)` | The message already carries 20 different emoji. `code` is `30010`. |
| `404` | `Message not found` | |

### Remove reaction

`DELETE /messages/{message.id}/reactions/{emoji}`

Removes the bot's reactions with that emoji from the message. An optional body `{ "discord_user_id": "…" }` limits the removal to reactions whose `metadata.discord_user.id` matches. Returns `204`, also when nothing matched.

## Threads

A thread's messages carry the parent channel's `channel_id` and the thread's `thread_id`. Writing in a thread takes the installation's `send_messages` and, in the channel, Send Messages in Threads, which `send_messages` carries unless @everyone's override denies it, or Send Messages for a bot whose bridge relays the channel and a reply to an interaction; see [Create message](#create-message). Changing the bot's own message there takes either.

### Thread object

| Field | Type | Description |
|---|---|---|
| `id` | UUID | |
| `channel_id` | UUID | Parent channel. |
| `parent_message_id` | UUID | The message the thread hangs off; for a standalone thread, its "started a thread" notice. |
| `name` | string | |
| `archived` | boolean | |
| `auto_archived` | boolean | Closed by Harmony's inactivity timer, the thread's auto-archive duration after its last message or state change. A person's close is `false`. |
| `locked` | boolean | A locked thread takes messages only from members and bots that hold Manage Threads in the channel, and no relayed message. |
| `created_at` | ISO 8601 | |
| `applied_tags` | UUID[] | A forum post's tags, as IDs of the forum's tags; empty outside a forum. |
| `pinned` | boolean | The forum's pinned post. A forum pins at most one. |
| `auto_archive_duration` | integer | Minutes without a message after which Harmony closes the thread: `60`, `1440`, `4320` or `10080`. |
| `discord_thread_id` | string or `null` | The Discord thread the calling bot's bridge on that server paired with this thread. |

### Create thread

`POST /channels/{channel.id}/threads`

| Field | Type | Description |
|---|---|---|
| `name` | string | Required. Trimmed and cut to 100 characters. |
| `message_id` | UUID | Start the thread on this message of the channel. Without it the thread is standalone. |
| `discord_thread_id` | string | Discord bridges: pair the new thread with this Discord thread. |
| `discord_user` | object | With `discord_thread_id`: the Discord member who started the thread, `{ "id", "username", "display_name", "avatar_url" }`. The notice names them. |
| `created_at` | string | With `discord_thread_id`: when the Discord thread was created, ISO 8601. |
| `starter_discord_user_id` | string | With `discord_thread_id`: the Discord ID of the author of the message the thread starts on, when Harmony has no copy of it. |
| `applied_tags` | UUID[] | In a forum: up to 5 of its tag IDs. Ignored outside a forum. |
| `auto_archive_duration` | integer | `60`, `1440`, `4320` or `10080` minutes; `1440` by default. A bridge sends its thread's, so the thread idles out on both platforms together. Outside a forum another value is ignored. |
| `message` | object | In a forum: the post's first message, `{ "content", "embeds", "metadata" }` as in [Create message](#create-message). Ignored outside a forum. |

Outside a forum a thread needs Create Public Threads in the channel, as a member's; the installation's `send_messages` carries it unless @everyone's override denies it. The thread of a bot whose bridge relays the channel takes Send Messages in its place: the member who started it was allowed to on their platform.

In a [forum](/use/forums) the thread is a post, which needs Send Messages in the forum. It takes no `message_id`. `applied_tags` may not name a moderated tag, and a forum that requires a tag requires one; a bridge's thread (`discord_thread_id`) takes the forum's tags it names, as its platform applied them, moderated ones only when the bot holds Manage Threads in the forum (others are dropped).

The server's AutoMod judges a thread's title as a message of the bot: a blocked title answers `403` `AUTOMOD_BLOCKED` and opens no thread. A bridge's thread (`discord_thread_id`) opens instead, titled `Thread`, so the replies relayed into it arrive; AutoMod records the one block.

A post's first message is `message`, or the bot's next message sent with the post's `thread_id`. With `message` the post and the message are stored together: a message that Create message would refuse answers with that status and error, and no post is left. Without it, the post is removed while it holds no message: at once when a message the bot sends to it is refused, otherwise 10 minutes after it opened. The ID of a removed post stays the bot's for 30 days: a message sent with it opens the post again, with the title and tags it had, or goes to the post the Discord thread is paired with by then.

A Discord thread is titled `Thread`, and its notice names no member, when the member who started it opted out of the bridge or opted back in after `created_at`. It is titled `Thread` too when the author of its starter message (the message at `message_id`, else `starter_discord_user_id`, written when the thread's ID says) opted out, or opted back in after writing it.

The server posts a system notice with no author, `metadata.type` `thread_created`, `actor_bot_id` the bot, `thread_id` and `thread_name`. A standalone thread hangs off that notice, which also carries `metadata.standalone: true`.

A message holds one thread: when `message_id` already has one, it is returned and no notice is posted. With `discord_thread_id`, the call is idempotent for the bot's bridge: a Discord thread already paired returns its thread, or answers `409` when that thread is in another channel.

Returns `201` with the [thread object](#thread-object), also when an existing thread is returned. With `message`, the object carries `message`, the stored [message object](#message-object).

| Status | `error` | Cause |
|---|---|---|
| `400` | `name is required`, `message_id must be a message id`, `discord_thread_id must be a Discord snowflake`, `applied_tags must be at most 5 forum tag ids`, `auto_archive_duration must be 60, 1440, 4320 or 10080`, `A forum post opens without a parent message` | |
| `400` | `message must be an object` | |
| varies | the errors of [Create message](#create-message) | `message` was refused. |
| `403` | `Missing permission in this channel: create_public_threads` | A thread outside a forum where @everyone's override on the channel denies Create Public Threads, and for a bot whose bridge relays the channel Send Messages too. |
| `503` | `Channel unavailable` | The channel could not be read. Nothing is opened; send again. |
| `503` | `Bridge registration unavailable` | A thread outside a forum that lacks Create Public Threads, from a bot whose bridge could not be read. Nothing is opened; send again. |
| `400` | a sentence; `code` `FORUM_TAG_UNKNOWN`, `FORUM_TAG_LIMIT` or `FORUM_TAG_REQUIRED` | A tag is not the forum's, more than five, or none where the forum requires one. |
| `403` | a sentence; `code` `FORUM_TAG_MODERATED` | A moderated tag. |
| `403` | `Blocked by the server's AutoMod` | `code` is `AUTOMOD_BLOCKED`. The server's AutoMod blocked a post's title. |
| `403` | `The channel is not bridged by this bot` | `discord_thread_id` from a bot whose bridge does not relay the channel. |
| `404` | `Message not found in this channel` | `message_id` is not a message of this channel, or is itself in a thread. |
| `409` | `The Discord thread is paired with a thread of another channel` | `discord_thread_id` is paired with a thread outside this channel. |

### Get thread

`GET /threads/{thread.id}`

Returns the [thread object](#thread-object). A thread that does not exist, or whose channel the bot cannot read, answers `404` `Thread not found`; one that cannot be read, `500` `Thread unavailable`. A bridge reads `Thread` as the `name` of a thread whose creator, or the author of its starter message, [opted out](/build/bridges#member-opt-out) of its platform, on every route that answers a thread. While those members' bridge privacy cannot be read, these routes answer a bridge `500`: it never reads `Thread` for a name that was not checked.

### Look up a bridged thread

`GET /channels/{channel.id}/threads/lookup?discord_thread_id={id}`

Returns the thread of this channel that the bot's Discord bridge paired with the Discord thread. `400` when `discord_thread_id` is not a snowflake, `403` `Channel not visible to this bot` when the bot cannot read the channel, `404` `Thread not found` when the bot runs no bridge on the server or no such pair exists.

### Pair a thread with a Discord thread

`PUT /threads/{thread.id}/discord`

| Field | Type | Description |
|---|---|---|
| `discord_thread_id` | string | Required. The Discord thread the bridge created for this Harmony thread. |

Only the bridge bot of a channel its bridge relays. The first pair stands: the same ID again returns the thread, a different one answers `409` with `discord_thread_id` set to the standing pair. Returns the [thread object](#thread-object).

| Status | `error` |
|---|---|
| `400` | `discord_thread_id must be a Discord snowflake` |
| `403` | `The channel is not bridged by this bot` |
| `404` | `Thread not found` |
| `409` | `Thread is already paired` |

### Update a bridged thread

`PATCH /threads/{thread.id}`

| Field | Type | Description |
|---|---|---|
| `name` | string | Trimmed and cut to 100 characters. |
| `archived` | boolean | Close or reopen the thread. |
| `locked` | boolean | A locked thread refuses replies except from members and bots that hold Manage Threads. |
| `pinned` | boolean | Forum posts only. Pinning a post unpins the forum's other one. |
| `applied_tags` | UUID[] | Forum posts only. Up to 5 of the forum's tag IDs; replaces the post's tags. Moderated tags are allowed, and a forum's `require_tag` does not apply: the other platform decided. |
| `auto_archive_duration` | integer | `60`, `1440`, `4320` or `10080` minutes. |
| `discord_user` | object | With `name`: the Discord member who started the thread, `{ "id" }`. |

Send any of the fields. Only the Discord bridge that paired the thread changes it, and only on a server hosted by this instance: a copy's thread follows its host. A change of `archived`, `locked`, `pinned` or `applied_tags` also needs Manage Threads in the channel, as a member's; an installation with `manage_channels` holds it unless @everyone's override denies it. A field sent with the value the thread has changes nothing and needs no permission. Returns the [thread object](#thread-object). The change reaches the channel's readers as [`THREAD_UPDATE`](/build/gateway#thread-update), the calling bridge included.

A `name` is stored as `Thread` when the member who started the Discord thread, or the author of the message it is on, opted out of the bridge. The starter is the one `discord_user` names, else the one the thread's notice names. A thread titled `Thread` whose notice names no starter keeps that title unless `discord_user` names one who did not opt out. The other fields of the request apply either way.

The server's AutoMod judges a new `name` as a message of the bot: a blocked name answers `403` `AUTOMOD_BLOCKED`.

| Status | `error` | Cause |
|---|---|---|
| `400` | `Send at least one of name, archived, locked, pinned, applied_tags, auto_archive_duration`, `Thread name must be 1 to 100 characters`, `… must be a boolean`, `auto_archive_duration must be 60, 1440, 4320 or 10080` | |
| `400` | a sentence; `code` `THREAD_NOT_FORUM_POST`, `FORUM_TAG_LIMIT` or `FORUM_TAG_UNKNOWN` | `pinned` or `applied_tags` outside a forum; more than five tags; a tag of another forum. |
| `403` | `The channel is not bridged by this bot` | The bot's bridge does not relay the channel. |
| `403` | a sentence; `code` `BRIDGE_THREAD_NOT_PAIRED` or `FORUM_REMOTE` | Another bridge paired the thread, or none did; the thread belongs to a copy. |
| `403` | a sentence; `code` `MANAGE_THREADS_REQUIRED` | A lock, close, pin or tag change without Manage Threads in the channel. |
| `403` | `Blocked by the server's AutoMod` | `code` is `AUTOMOD_BLOCKED`. The server's AutoMod blocked the name. |
| `404` | `Thread not found` | No such thread, or the bot cannot read its channel. |

## Forums

A forum is a channel of type `15` whose messages are all in its posts, which are [threads](#threads). Forums exist on Harmony 1.9.10 and later; a gateway listing the [capability](/build/gateway#identify) `bridge_forums` answers the routes below and sends [`THREAD_UPDATE`](/build/gateway#thread-update) and [`FORUM_UPDATE`](/build/gateway#forum-update).

### Forum object

| Field | Type | Description |
|---|---|---|
| `channel_id` | UUID | |
| `require_tag` | boolean | A member's new post needs a tag. |
| `default_sort` | string | `activity` or `creation`. |
| `default_layout` | string | `list` or `gallery`. |
| `default_reaction_emoji` | string or `null` | A unicode emoji offered on each post. |
| `default_reaction_emoji_id` | UUID or `null` | A server emoji offered on each post. |
| `tags` | [tag object](#forum-tag-object)[] | In position order; at most 20. |

### Forum tag object

| Field | Type | Description |
|---|---|---|
| `id` | UUID | |
| `name` | string | 1 to 20 characters, unique in the forum regardless of case. |
| `emoji` | string or `null` | A unicode emoji. |
| `emoji_id` | UUID or `null` | A server emoji; never set together with `emoji`. |
| `moderated` | boolean | Only members who manage threads apply or remove it. |
| `position` | integer | |

### Get forum

`GET /channels/{channel.id}/forum`

Returns the [forum object](#forum-object). `404` `Forum not found` for a channel that is not a forum or that the bot cannot read.

### Update forum

`PATCH /channels/{channel.id}/forum`

| Field | Type | Description |
|---|---|---|
| `require_tag` | boolean | A member's new post needs a tag. |
| `default_sort` | string | `activity` or `creation`. |
| `default_layout` | string | `list` or `gallery`. |
| `default_reaction_emoji` | string or `null` | A unicode emoji, 1 to 64 characters without whitespace; replaces a server emoji. `null` clears it. |

Send any of the fields; others are ignored. Only a Discord bridge that pairs the forum, on a server hosted by this instance, installed with `manage_channels` and holding Manage Channels in the forum (@everyone's override can deny it there), as a member editing the forum's settings. `/bridge clone-server` copies a Discord forum's settings this way. Returns `200` with the [forum object](#forum-object); the forum's readers get [`FORUM_UPDATE`](/build/gateway#forum-update).

| Status | `error` | Cause |
|---|---|---|
| `400` | `Send at least one of require_tag, default_sort, default_layout, default_reaction_emoji`, `Channel is not a forum` | |
| `400` | a sentence; `code` `FORUM_SETTING_INVALID` | A value the setting does not take, or a `default_reaction_emoji` that is not one emoji. |
| `403` | `The channel is not bridged by this bot` | The bot's bridge does not relay the forum. |
| `403` | `Missing permission in this channel: manage_channels` | The installation lacks `manage_channels`, or @everyone's override denies Manage Channels in the forum. |
| `403` | a sentence; `code` `BRIDGE_CHANNEL_NOT_PAIRED`, `MANAGE_CHANNELS_REQUIRED` or `FORUM_REMOTE` | No bridge of the bot pairs the forum; the bot lost Manage Channels there; the forum belongs to a copy. |
| `404` | `Forum not found` | The bot cannot read the channel. |

### Create forum tag

`POST /channels/{channel.id}/forum/tags`

| Field | Type | Description |
|---|---|---|
| `name` | string | Required. |
| `emoji` | string or `null` | A unicode emoji. |
| `moderated` | boolean | Default `false`. |

Only a Discord bridge that pairs the forum, on a server hosted by this instance, installed with `manage_channels` and holding Manage Channels in the forum (@everyone's override can deny it there), as a member editing the forum's tags. The tag goes after the others. Returns `201` with the [tag object](#forum-tag-object); the forum's readers get [`FORUM_UPDATE`](/build/gateway#forum-update).

### Update forum tag

`PATCH /channels/{channel.id}/forum/tags/{tag.id}`

Any of `name`, `emoji` and `moderated`, as above. A unicode `emoji` replaces a server emoji. Returns `200` with the [tag object](#forum-tag-object).

### Delete forum tag

`DELETE /channels/{channel.id}/forum/tags/{tag.id}`

Returns `204`, also for a tag already gone. Posts that carried the tag lose it.

| Status | `error` | Cause |
|---|---|---|
| `400` | `Send at least one of name, emoji, moderated`, `Channel is not a forum` | |
| `400` | a sentence; `code` `FORUM_TAG_NAME`, `FORUM_TAG_EMOJI` or `FORUM_TAGS_LIMIT` | A name not 1 to 20 characters; an emoji that is not one; a 21st tag. |
| `403` | `The channel is not bridged by this bot` | The bot's bridge does not relay the forum. |
| `403` | `Missing permission in this channel: manage_channels` | The installation lacks `manage_channels`, or @everyone's override denies Manage Channels in the forum. |
| `403` | a sentence; `code` `BRIDGE_CHANNEL_NOT_PAIRED`, `MANAGE_CHANNELS_REQUIRED` or `FORUM_REMOTE` | No bridge of the bot pairs the forum; the bot lost Manage Channels there; the forum belongs to a copy. |
| `404` | `Forum not found`, `Tag not found` | The bot cannot read the channel; no such tag in the forum. |
| `409` | a sentence; `code` `FORUM_TAG_DUPLICATE` | Another tag of the forum has the name. |

## Servers

### Get server

`GET /servers/{server.id}`

| Field | Type | Description |
|---|---|---|
| `id` | UUID | |
| `name` | string | |
| `icon` | string or `null` | Absolute URL of the server's icon; `null` when it has none. |
| `owner_id` | UUID or `null` | The server's owner; `null` when the owner's account was deleted. |
| `description` | string or `null` | |
| `member_count` | integer | |

### List members

`GET /servers/{server.id}/members`

| Query | Default | Description |
|---|---|---|
| `limit` | 100 | Number of members, at most 1000. A larger value returns 1000; a value that is not a whole number uses the default. |
| `after` | | User ID. Only members whose user ID sorts after it. |

Returns member objects ordered by user ID. To read every member, request again with `after` set to the last `user.id` you received, until a page holds fewer than `limit` members. Memberships are not filtered by status, so pending and banned members appear.

| Field | Type | Description |
|---|---|---|
| `user.id` | UUID | Profile ID. |
| `user.username` | string | |
| `user.display_name` | string | |
| `user.domain` | string or `null` | The member's instance. |
| `user.is_local` | boolean | `false` for members from other instances. |
| `user.avatar` | string | Absolute URL; omitted when unset. |
| `nick` | string or `null` | Nickname in this server. |
| `roles` | UUID[] | IDs of the roles the member holds, @everyone not included. |
| `joined_at` | timestamp | When the membership was created. |

`400` `after must be a user id` when `after` is not a UUID. A bot without an installation gets `403` `Bot not in guild`.

### Get channel encryption

`GET /channels/{channel.id}/encryption`

Returns `200` with `{ "messages_encrypted": true }` or `{ "messages_encrypted": false }`, the channel's authoritative effective message encryption state (including inherited server settings). Requires `read_messages` and visibility of the channel under the same rules as reading its messages; otherwise returns `403` `Missing permission: read_messages`.

Returns `503` `Channel encryption status unavailable` if the encryption lookup fails or does not return a boolean. Relay clients must treat an unavailable state as unsafe to relay, not as unencrypted. This endpoint reports state only; it does not change existing message read or write behavior.

### Bridge registration and consent

`GET /channels/{channel.id}/bridge-platform` returns `{ "platform": "matrix" }`, `"discord"`, or `null` for this bot/channel. Requires channel read access; a failed or malformed registration lookup returns `503`.

`GET /channels/{channel.id}/bridge-consent/{user.id}` returns `{ "relay_allowed": true | false }`: `false` when the member opted out of this bot's bridge platform in the channel's server. A malformed profile UUID returns `400`, missing channel read access `403`, and an unavailable/nonboolean consent lookup `503`. Treat anything other than explicit `true` as refusal. Check immediately before queued delivery, not only when receiving an event. This cannot atomically revoke a request already in flight.

### Matrix room binding and eligible members

These endpoints require a currently registered Matrix binding and channel read/send permissions:

| Method | Path | Result |
|---|---|---|
| `PUT` | `/channels/{channel.id}/bridge-room` | Bind `{ "room_id": "!opaqueRoomId", "initial_sender_mode": "ghost" }`; `relay` is also valid. A pair a manager named by alias also needs `room_alias`, the alias the room was resolved from. Returns the current `{ "room_id", "sender_mode" }`, preserving later manager changes. `409` `room_in_use`: another channel has the room. `409` `room_changed`: the channel is paired with another room; a [managed bridge](/build/bridges#matrix-config) reads its configuration again, a custom bot unpairs first. |
| `GET` | `/channels/{channel.id}/bridge-room` | The current binding and manager-selected sender mode. `room_id` is `null` while a managed pair is not bound, and for any pair whose room a [room code](/build/bridges#room-codes) linked to another channel. A custom bot's channel that was never bound answers `503`. |
| `GET` | `/channels/{channel.id}/bridge-members` | Array of eligible native members: `id`, `username`, `display_name`, `avatar_url`, `domain`, `is_local`, `nickname`. Accepted, channel-visible local members only, excluding opt-outs and deleted accounts; nickname takes display-name precedence. `?user_id={user.id}` answers that member alone, or an empty array, under the same rules (Harmony 1.9.9). |
| `GET` | `/channels/{channel.id}/bridge-members/{user.id}/avatar` | Optional `{ "data": "<base64>", "content_type": "image/png" }` from the current eligible member's own Harmony avatars storage object. No caller-supplied URL/path; no external hosts, redirects or SVG. Raster bytes are metadata-stripped and capped at 1 MiB. |

Malformed room/mode/user IDs return `400`, missing binding or permissions `403`, and unavailable or malformed binding/consent data `503`. A bridge cannot reassign a bound room. The avatar endpoint returns `404` for an ineligible member or unsupported/missing picture. Bundled default avatars and external avatar URLs are not mirrored; omit the optional picture rather than discarding text. Mode/member snapshots never replace final delivery-time consent checks.

### Matrix send check

`GET /channels/{channel.id}/bridge-check` answers in one request what the routes above do apart, for a Matrix bridge to read before it relays a message (`matrix_bridge_check` in the gateway's [capabilities](/build/gateway#ready), Harmony 1.9.9; a gateway without it answers `404`). `?user_id={user.id}` adds the member who wrote the message, or is mentioned in it.

```json
{
  "platform": "matrix",
  "room_id": "!abc:example.org",
  "sender_mode": "ghost",
  "messages_encrypted": false,
  "relay_allowed": true,
  "member": { "id": "7b0c…", "username": "alice", "display_name": "Alice", "avatar_url": null, "domain": "harmony.example.com", "is_local": true, "nickname": null }
}
```

| Field | As |
|---|---|
| `platform` | `bridge-platform`: `matrix`, or `null` when the bot has no Matrix binding here or may not read or send in the channel. Every other field is then `null`. |
| `room_id`, `sender_mode` | `GET bridge-room`. `room_id` is `null` for every channel that holds no room. |
| `messages_encrypted` | [`GET /channels/{channel.id}/encryption`](#get-channel-encryption). |
| `relay_allowed` | `bridge-consent`; `null` without `user_id`. |
| `member` | The entry of `bridge-members?user_id=`, in the same shape; `null` when that list is empty, and without `user_id`. |

Nothing in the answer is cached. A malformed channel or user ID answers `400`, a failed or malformed lookup `503`: do not relay then. Relay only with `platform` `matrix`, the expected `room_id`, `messages_encrypted` `false` and `relay_allowed` `true`.

### Matrix attachment bytes

These routes require an active Matrix room binding, scoped channel read/send permissions and verified plaintext channel policy. They do not change the Discord attachment-mode policy.

`POST /channels/{channel.id}/bridge-files` takes the file as the request body, with `X-File-Name: <encodeURIComponent(filename)>` and `X-File-Type: <MIME type>`. Send it with `Content-Type: application/octet-stream`; a JSON, form or multipart body answers `415`. It stores the file as [`POST /channels/{channel.id}/attachments`](#upload-a-file) does: it needs **Attach files** in the channel, counts toward the server's stored-bot-files limit (`507` when full, `429` while only files being stored fill it), keeps to the instance's upload ceiling (`413`) and to the bot's uploads at once (`429`), and strips location and camera metadata. Names of active content (SVG, HTML, scripts, executables) answer `415`, an empty body `400`.

Returns **`201`** with the file part to send in a message: `{ "type": "file", "path": "c/CHANNEL/bridge/BOT/…", "url": "https://…", "fileType": "image", "fileName": "wave.png", "fileSize": 123, "mimeType": "image/png" }`. `fileType` is `image` or `file`; video and audio answer `file`.

`GET /channels/{channel.id}/messages/{message.id}/bridge-files/{index}` takes the **raw stored content-array index**, not an ordinal among files. It checks current message visibility/history, native bridge consent, room binding, plaintext policy and the stored part again after downloading, before emitting bytes. Only the message's own `c/<channel>/…` object is read; a Drive file (`u/<profile>/<file>`) answers `422`, as bots receive no Drive files. At most three downloads run at once across the gateway. No caller-provided URL, path, foreign-room object, external/legacy URL part or encrypted descriptor is fetched.

A successful download has `Content-Type: application/octet-stream`, `Content-Length`, encoded `X-File-Name`, `X-File-Type`, `Content-Disposition: attachment`, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. Bytes are metadata-stripped and bounded by 50 MiB/current bucket policy, including streamed responses and redirects/timeouts. Bad scope/index/metadata returns `400`, missing permission or encrypted channel `403`, invisible/deleted/revoked files `404`, an attachment changed mid-download `409`, size limit `413`, unsupported name/type/signature `415`, unsupported stored/encrypted descriptor `422`, and unavailable policy/storage/consent `503`. Clients must not turn policy failures into successful media delivery. An upload completed before revocation can remain unreferenced; this is not atomic erasure.

### Upload a Matrix bridge avatar

`POST /channels/{channel.id}/bridge-avatar`

Requires a registered Matrix binding and read/send channel permissions. Supply `{ "data": "<standard base64>", "content_type": "image/png" }`; supported raster types are PNG, JPEG, WebP and GIF. Decoded bytes must be nonempty and at most **1 MiB**, with a matching file signature. The endpoint accepts no remote URLs or caller-selected storage paths. It strips identifying media metadata using the normal upload pipeline, stores content-addressed bytes under this bot and the channel's server in the public avatars bucket, and returns `{ "avatar_url": "https://…" }`; an image already stored there is answered without another copy. Avatars count toward the server's cap on files bots store. A bot keeps 1000 avatars in a server: a new one past them replaces the one asked for longest ago, counted in days. Ask again for a picture in use, rather than keeping its URL for good: the answer is the same URL, and the picture is stored again if it was replaced. Invalid bytes/type/size return `400`; missing authorization `403`; a new avatar past the server's cap `507`, or `429` with `retry_after` while only files being stored fill it; storage/registration failure `503`.

An hour after the bot's last binding in a server is gone (the bridge unconfigured, or the bot, the server or the paired channels deleted) its avatars there are deleted.

The relay fetches only authenticated, bounded thumbnails from its configured Matrix homeserver; it never puts Matrix credentials in a public avatar URL. Avatar failure omits the optional picture rather than discarding text.

### List channels

`GET /servers/{server.id}/channels`

Returns every channel of the server, ordered by `order`, including channels the bot cannot see.

| Field | Type | Description |
|---|---|---|
| `id` | UUID | |
| `type` | integer | In Discord's numbering: `0` text, `2` voice, `4` category. |
| `guild_id` | UUID | Server ID. |
| `name` | string | |
| `position` | integer | Same value as `order`. |
| `order` | integer | Sort position. |
| `parent_id` | UUID or `null` | Same value as `category_id`. |
| `category_id` | UUID or `null` | |

### Create channel

`POST /servers/{server.id}/channels`

| Field | Type | Description |
|---|---|---|
| `name` | string | Required. Trimmed and cut to 100 characters, then stored under the channel naming rule below. |
| `type` | integer | `1` creates a voice channel; any other value a text channel. |
| `category_id` | UUID or `null` | |
| `description` | string | Cut to 1024 characters. |
| `order` | integer | Default `0`. |

Channel names follow Discord's rule. A text channel's name is lowercased, each space becomes `-`, ASCII punctuation other than `-` and `_` is dropped, and repeated or edge `-` go: `Release Notes!` is stored as `release-notes`. Letters outside ASCII and emoji stay. A voice channel keeps its spaces and letter case; runs of spaces become one. The returned object carries the stored name.

Returns `201` with the [channel object](#list-channels), whose `type` is in Discord's numbering: `2` for a voice channel. `400` `name is required`, or a name the rule leaves empty; `403` `Missing permission: manage_channels`.

### Edit channel

`PATCH /channels/{channel.id}`

| Field | Type | Description |
|---|---|---|
| `order` | integer | |
| `category_id` | UUID or `null` | `null` removes the channel from its category. |

Other fields are ignored; a body with neither answers `400` `No valid fields to update`. Returns the channel object. `404` `Channel not found`.

### List categories

`GET /servers/{server.id}/categories`

Returns category rows ordered by `order`: `id`, `server_id`, `name`, `order`, `created_at`, `updated_at`, `federation_status`.

### Create category

`POST /servers/{server.id}/categories`

| Field | Type | Description |
|---|---|---|
| `name` | string | Required. Trimmed and cut to 100 characters. |
| `order` | integer | Default `0`. |

Returns `201` with the category row.

### Edit category

`PATCH /servers/{server.id}/categories/{category.id}`

Body: `name` and `order`, as on create, both optional. A body with neither answers `400` `No valid fields to update`. Returns the category row.

## Roles

Permission masks are 64-bit role-permission bitmasks; [Permission bits](/build/permissions-rate-limits#permission-bits) lists the bits. Requests accept a mask as a decimal string or a number; send strings, since numbers above 2^53 lose precision. Bit 0 (administrator) is cleared on every write.

Role writes are bounded by the bot's own reach; see [Role writes](/build/permissions-rate-limits#role-writes). A refused mask answers `403` with `missing_permissions`, the refused bits as a decimal string. A refused position answers `403` with `max_position`, the highest position the bot may use.

### List roles

`GET /servers/{server.id}/roles`

Returns roles ordered by `position`, highest first: `id`, `name`, `color`, `position`, `permissions`, `is_default`, `is_admin`, `mentionable`, `hoist`. `is_default` marks @everyone.

### Create role

`POST /servers/{server.id}/roles`

| Field | Type | Description |
|---|---|---|
| `name` | string | Required. Trimmed and cut to 100 characters. |
| `color` | string or `null` | A CSS colour, stored as hex: `#rgb`, `#rrggbb`, `#rrggbbaa`, a named colour, `rgb()`, `hsl()`, or Discord's integer. Anything else is stored as `null`. |
| `position` | integer | Default `0`. Must be below the bot's position limit. |
| `permissions` | string or number | Bitmask. A value that does not parse is stored as `0`. |
| `mentionable` | boolean | Default `true`. |
| `hoist` | boolean | Default `false`. |

Returns `201` with `id`, `name`, `color`, `position`, `permissions`, `mentionable`, `hoist`.

| Status | `error` |
|---|---|
| `400` | `name is required`, `position must be an integer` |
| `403` | `Missing permission: manage_roles` |
| `403` | `Role position must be below the bot's highest manageable position` (with `max_position`) |
| `403` | `Cannot grant permissions the bot does not hold in this server` (with `missing_permissions`) |

### Edit role

`PATCH /servers/{server.id}/roles/{role.id}`

Same fields as create, all optional. Bits the role already has may stay; bits added must be ones the bot may grant. Returns the role in the same shape as create.

| Status | `error` |
|---|---|
| `403` | `Cannot modify default or admin roles via bot API` |
| `403` | `Role is at or above the bot's highest manageable position` |
| `404` | `Role not found` |

The create errors apply as well.

### Delete role

`DELETE /servers/{server.id}/roles/{role.id}`

Returns `204`. The default role, administrator roles and roles at or above the bot's position limit answer `403`, as on edit.

### Member roles

`PUT /servers/{server.id}/members/{user.id}/roles/{role.id}` gives the member the role; `DELETE` on the same path takes it away. Both return `204`, also when the member already had or lacked the role. The member's server audit log entry names the bot.

| Status | `error` | Cause |
|---|---|---|
| `403` | `Missing permission: manage_roles` | |
| `403` | `Cannot modify default or admin roles via bot API` | @everyone or an administrator role. |
| `403` | `Role is at or above the bot's highest manageable position` | See [Role writes](/build/permissions-rate-limits#role-writes). |
| `403` | `Cannot grant permissions the bot does not hold through this role` | `PUT` only; `missing_permissions` names the bits. |
| `404` | `Role not found` | Not a role of this server. |
| `404` | `Member not found` | Not a member, or a pending or banned one. |
| `400` | `userId and roleId must be UUIDs` | |

## Channel permission overrides

Overrides apply to members and roles; no override can name a bot. The @everyone override of a channel also decides whether bots see it and post in it; see [Channel access](/build/permissions-rate-limits#channel-access).

### List permission overrides

`GET /channels/{channel.id}/permission-overrides`

Returns `id`, `channel_id`, `target_type`, `role_id`, `user_id`, `allow_permissions`, `deny_permissions` for each override of the channel. Needs an installation in the channel's server.

### Set a permission override

`PUT /channels/{channel.id}/permission-overrides`

| Field | Type | Description |
|---|---|---|
| `target_type` | `"role"` or `"user"` | Required. |
| `role_id` | UUID | Required when `target_type` is `role`. |
| `user_id` | UUID | Required when `target_type` is `user`. |
| `allow_permissions` | string or number | Bitmask; default `0`. |
| `deny_permissions` | string or number | Bitmask; default `0`. |

Creates or replaces the override for that role or member. Returns `201` with the new row, or `200` with the updated row. When both masks are `0`, an existing override is deleted and the response is `204`.

A write may make effective only bits the bot holds in the channel: bits it adds to `allow_permissions`, and bits it removes from `deny_permissions`. Others answer `403` `Cannot grant permissions the bot does not hold in this channel` with `missing_permissions`. A mask that does not parse answers `400` `Invalid permission bitmask`.

### Delete a role override

`DELETE /channels/{channel.id}/permission-overrides/role/{role.id}`

Returns `204`. Deleting lifts every deny bit the override carried, so each must be a bit the bot holds in the channel, as for a write.

## Emojis

### List emojis

`GET /emojis`

Returns every emoji row of the instance, every column, except removed ones (a server manager, the owner of a personal emoji or an instance admin removed it; `deleted_at` is set). Every account can read every emoji row.

| Query | Description |
|---|---|
| `url` | Only emoji whose image URL equals this value. |
| `id` | Return this one emoji as an object instead of an array, removed or not (`deleted_at`). `404` `Emoji not found` when absent, `400` when not a UUID. |

### Create emoji

`POST /emojis`

| Field | Type | Description |
|---|---|---|
| `name` | string | Required. |
| `url` | string | Required. http(s) image URL, at most 2048 characters. |
| `domain` | string | Required. The instance the emoji comes from. |

Records an emoji of another instance (`scope` `instance`, no server, the given `domain`) credited to the bot's owner. It is not offered to local accounts. A missing or empty `domain` answers `400`; a non-null `server_id` in the body answers `403`. Returns `201` with `id`, `created_at`, `name`, `url`, `server_id`, `uploader`, `domain`, `scope`.

### List server emojis

`GET /servers/{server.id}/emojis`

Returns the server's emoji: `id`, `name`, `url`, `server_id`, `discord_emoji_id`. `discord_emoji_id` is the Discord emoji a bridge imported the row from, or `null`.

### List Discord-linked emojis

`GET /servers/{server.id}/emojis/discord`

Only the bot of the server's Discord bridge. Returns `{ "limit", "emojis" }`. `limit` is the server's emoji limit. `emojis` holds every active emoji plus removed emoji that still carry a Discord link: `id`, `name`, `url`, `discord_emoji_id`, `removed` (boolean), `imported` (boolean: the bridge imported it, so it may [remove](#remove-a-server-emoji) it; `false` for a member's emoji, also one linked by name, and for one a person restored after the bridge removed it) and `restorable` (boolean: the bridge removed it, so `update` may restore it). An emoji an instance admin purged is listed as removed, with `url` `null` and `imported` and `restorable` `false`. The list is never partial: past 10,000 rows the answer is `500` with `"code": "LIST_TOO_LARGE"`. `403` `Bot is not the Discord bridge of this server`.

### Import a Discord emoji

`POST /servers/{server.id}/emojis/discord`

Only the bot of the server's Discord bridge.

| Field | Type | Description |
|---|---|---|
| `discord_emoji_id` | string | Required. Discord emoji ID. |
| `name` | string | Required. 1 to 32 of `A`–`Z`, `a`–`z`, `0`–`9`, `_`. |
| `animated` | boolean | Fetch the animated (`.gif`) image. |
| `update` | boolean | Overwrite the name of an already imported emoji, and restore it if it was removed. Default `false`. |

| Outcome | Status | Meaning |
|---|---|---|
| `existing` | `200` | The Discord emoji was already imported into this server. |
| `linked` | `200` | A server emoji with the same name (ignoring case) and no Discord link now carries this Discord ID. |
| `updated` | `200` | The emoji was imported before and `update` changed its name or restored it. |
| `created` | `201` | The gateway downloaded the image from Discord's CDN (at most 512 KiB), removed its metadata and created a server emoji. |

The response is `{ "status", "id", "name", "url", "discord_emoji_id", "removed" }`. Importing the same Discord emoji again never creates a second row. `400` for an invalid field; `403` `Bot is not the Discord bridge of this server`, or with `"code": "EMOJI_REMOVED"` when `update` would restore or rename an emoji a person removed, or for an emoji an instance admin purged, which is never imported again; `409` with `"code": "EMOJI_LIMIT"` when the server is at its emoji limit, or `"code": "EMOJI_NAME_TAKEN"` when another emoji already has the name; `502` when the image cannot be downloaded or stored.

### Remove a server emoji

`DELETE /servers/{server.id}/emojis/{emoji.id}`

Only the bot of the server's Discord bridge, and only an emoji it imported. Removes the emoji and answers `204`, also when it was already removed. A removed emoji keeps showing in old messages; the server keeps the 500 the bridge removed last and deletes older ones with their images. `404` when the emoji is not one of this server's; `400` when an ID is not a UUID; `403` `Bot is not the Discord bridge of this server`, or with `"code": "EMOJI_NOT_LINKED"` for an emoji a member uploaded, also one linked to a Discord emoji by name, and for one a person restored after the bridge removed it.

### List Discord-linked stickers

`GET /servers/{server.id}/stickers/discord`

Only the bot of the server's Discord bridge. Returns `{ "limit", "stickers" }`. `limit` is the server's sticker limit. `stickers` holds the active stickers plus removed stickers that still carry a Discord link, oldest first: `id`, `name`, `description`, `url`, `discord_sticker_id`, `removed` (boolean). `403` `Bot is not the Discord bridge of this server`.

### Import a Discord sticker

`POST /servers/{server.id}/stickers/discord`

Only the bot of the server's Discord bridge.

| Field | Type | Description |
|---|---|---|
| `discord_sticker_id` | string | Required. Discord sticker ID. |
| `name` | string | Required. 2 to 30 characters. |
| `description` | string | Required. 1 to 300 characters. |
| `format_type` | integer | Required. Discord's sticker format: `1` PNG, `2` APNG, `3` Lottie, `4` GIF. |
| `update` | boolean | Overwrite the name and description of an already imported sticker, and restore it if it was removed. Default `false`. |

| Outcome | Status | Meaning |
|---|---|---|
| `existing` | `200` | The Discord sticker was already imported into this server. |
| `updated` | `200` | The sticker was imported before and `update` changed its name or description, or restored it. |
| `created` | `201` | The gateway downloaded the image from Discord's CDN, removed its metadata and created a server sticker. |

The response is `{ "status", "id", "name", "description", "url", "discord_sticker_id", "removed" }`. Importing the same Discord sticker again never creates a second row. The image is downloaded only for a new sticker, and must meet the [sticker limits](/run/stickers#add-a-sticker): PNG, APNG or GIF, at most 512 KB and 320 × 320 pixels, an animation at most 5 seconds. `400` for an invalid field; `403` `Bot is not the Discord bridge of this server`, or with `"code": "STICKER_REMOVED"` for a sticker a person deleted on Harmony, which is never imported again; `409` with `"code": "STICKER_LIMIT"` when the server is at its sticker limit, or `"code": "STICKER_NAME_TAKEN"` when another sticker already has the name; `422` with `"code": "STICKER_FILE"` and `"reason"` `lottie`, `type`, `size`, `dimensions` or `duration` when the sticker cannot be copied; `502` when the image cannot be downloaded or stored.

### Remove a server sticker

`DELETE /servers/{server.id}/stickers/{sticker.id}`

Only the bot of the server's Discord bridge, and only a sticker it imported. Retires the sticker and answers `204`, also when it was already retired. A retired sticker leaves the sticker picker and the server's list and cannot be put in a new message; messages that already hold it keep showing it. The server keeps the 60 stickers retired last and deletes older ones with their files. `404` when the sticker is not one of this server's; `400` when an ID is not a UUID; `403` `Bot is not the Discord bridge of this server`, or with `"code": "STICKER_NOT_LINKED"` for a sticker a member uploaded.

### List server sounds

`GET /servers/{server.id}/sounds`

Only the bot of the server's Discord bridge. Returns every sound of the server, linked to Discord or not: `id`, `name`, `emoji`, `emoji_id`, `volume`, `discord_sound_id`. `volume` is a number from 0 to 1 and may arrive as a string such as `"0.50"`. `discord_sound_id` is `null` for a sound that did not come from Discord. `403` `Bot is not the Discord bridge of this server`.

### Import a Discord sound

`POST /servers/{server.id}/sounds/discord`

Only the bot of the server's Discord bridge.

| Field | Type | Description |
|---|---|---|
| `discord_sound_id` | string | Required. Discord soundboard sound ID. |
| `name` | string | Required. 1 to 32 characters after trimming. |
| `emoji` | string or null | Required. A Unicode emoji, 1 to 16 characters. Send `null` when the sound has none or uses `emoji_id`. |
| `emoji_id` | UUID or null | Required. A server emoji. Not together with `emoji`. |
| `volume` | number | Required. 0 to 1. |
| `update` | boolean | Overwrite the name, emoji and volume of an already imported sound. Default `false`. |

| Outcome | Status | Meaning |
|---|---|---|
| `existing` | `200` | The Discord sound was already imported into this server. |
| `updated` | `200` | The sound was imported before and `update` changed its name, emoji or volume. |
| `created` | `201` | The gateway downloaded the clip from Discord's CDN (an MP3 or Ogg file of at most 512 KiB and 5.2 seconds) and created a server sound. |

The response is `{ "status", "id", "name", "emoji", "emoji_id", "volume", "discord_sound_id" }`. Importing the same Discord sound again never creates a second row. `400` for an invalid field; `403` `Bot is not the Discord bridge of this server`, or with `"code": "SOUND_REMOVED"` for a sound a person deleted on Harmony, which is never imported again; `409` with `"code": "SOUND_LIMIT"` when the server already holds 48 sounds; `502` when the clip cannot be downloaded or stored.

### Delete a server sound

`DELETE /servers/{server.id}/sounds/{sound.id}`

Only the bot of the server's Discord bridge, and only a sound it imported. Deletes the sound and its stored clip and answers `204`. `404` when the sound is not one of this server's; `403` `Bot is not the Discord bridge of this server`, or with `"code": "SOUND_NOT_LINKED"` for a sound a member uploaded.

## Users

### Get current bot

`GET /users/@me`

| Field | Type | Description |
|---|---|---|
| `id` | UUID | The bot's ID. |
| `username` | string | |
| `discriminator` | string | |
| `avatar` | string | Absolute URL; omitted when unset. |
| `bot` | boolean | Always `true`. |
| `verified` | boolean | |
| `public` | boolean | Any server owner can add a public bot. |

### Get user

`GET /users/{user.id}`

Any profile the instance knows: `id`, `username`, `display_name`, `avatar`, `bio`. Bot IDs are not profiles and answer `404` `User not found`.

## Invites

### Get invite preview

`GET /invites/{code}/preview`

| Field | Type | Description |
|---|---|---|
| `code` | string | |
| `invite_url` | string | `/invite/<code>` on the gateway's configured public URL. |
| `server_name` | string | |
| `server_description` | string or `null` | |
| `server_icon_url` | string or `null` | |
| `member_count` | integer | Accepted memberships. |

Unknown and used codes answer `404` `Invite not found or expired`; expired codes `404` `Invite expired`.

## Deprecated aliases

`GET /guilds/{server.id}`, `GET /guilds/{server.id}/members` and `GET /guilds/{server.id}/channels` behave as the `/servers/…` routes. Each counts in its own [rate limit bucket](/build/permissions-rate-limits#rest-rate-limits).

## Other gateway endpoints

The gateway serves these outside `/api/v1`. The app and bridge programs call them; a bot does not need them.

| Method | Path | Authentication | Purpose |
|---|---|---|---|
| `GET` | `/health` | None | `{ "status": "ok", "uptime", "timestamp" }`. |
| `GET` | `/status` | A signed-in user's session token, `Authorization: Bearer …` | Connected bots: `connected_bots`, `total_connections`, `bots[]`. |
| `GET` | `/bridged-users/{channel.id}` | User session; member of the channel's server | The op 6 members registered for the channel: `channel_id`, `has_bridge`, `users`. |
| `GET` | `/bridged-users/server/{server.id}` | User session; member of the server | The registered members of all the server's channels, one entry per remote ID. |
| `POST` | `/attachments/refresh` | User session; views the message's channel | Body `{ "messageId" }`. Sends [`REFRESH_ATTACHMENTS`](/build/gateway#refresh-attachments) to the message's bot while it is connected; otherwise the gateway re-signs expired Discord links itself with the instance Discord bot. |
| `GET` | `/bridge-setup/{pairing code}` | None | Legacy Discord bridge pairing lookup; see [Writing a bridge](/build/bridges#legacy-pairing-codes). |
| | `/bridge/v2/…` | Varies | The [Bridge v2 API](/build/bridges#bridge-v2-endpoints), and for Matrix [`/bridge/v2/matrix/…`](/build/bridges#matrix-bridge-setup). |

---
title: ActivityPub reference
description: Endpoints, HTTP signatures, actors, activities, objects, JSON-LD extensions and FEPs of Harmony's ActivityPub implementation, for implementers of other software.
---
# ActivityPub reference

This page describes Harmony's ActivityPub implementation as the federation backend (`federation-backend/`) runs it, for people building or debugging other ActivityPub software. For what federates in user terms, see the [Federation overview](/federation/).

Throughout, `<domain>` is the instance's `INSTANCE_DOMAIN`. Every id is an `https://<domain>/...` URL. ActivityPub responses are served as `application/activity+json`.

## Discovery

### WebFinger

`GET /.well-known/webfinger?resource=<resource>`, answered as `application/jrd+json`.

- `resource` is `acct:<name>@<domain>`, or a URL on this instance's domain: an account's actor id `https://<domain>/users/<name>`, its profile page `https://<domain>/@<name>` or the web app's earlier address of it `https://<domain>/social/profile/<name>`, or a chat server's Group `https://<domain>/servers/<uuid>`. A missing or malformed `resource` answers 400, an unknown name, another domain or another path 404, and a deleted account 410.
- An `acct:` name can match a local account and a local chat server at once. The answer then carries one `rel="self"` link per actor, each tagged with its type in `properties["https://www.w3.org/ns/activitystreams#type"]` (`Person` or `Group`). A URL names one actor. Only public, federation-enabled servers resolve, by their slug or Group URL.
- An account's `aliases` are its actor id and its profile page, and it gets a `http://webfinger.net/rel/profile-page` link to the page. A chat server has no page of its own and gets neither.
- An account also gets the OStatus remote-follow link, `rel` `http://ostatus.org/schema/1.0/subscribe` with `template` `https://<domain>/authorize_interaction?uri={uri}`. Software that sends a user of this instance to act on an account or a post fills `{uri}` with the account's or the post's URI. The page also takes `acct:user@domain`, `@user@domain` and Lemmy's `!community@domain`. It resolves the URI (a stored row first, else WebFinger for a handle, the post or the actor fetched for a URL), shows the account with **Follow** or the post with **Open post**, and asks a signed-out visitor to sign in first. Chat servers and the instance actor get no such link.
- `acct:instance.actor@<domain>` and the instance actor's id resolve to the instance actor, typed `Application`.

```json
{
  "subject": "acct:alice@chat.example.com",
  "aliases": ["https://chat.example.com/users/alice", "https://chat.example.com/@alice"],
  "links": [
    {
      "rel": "self",
      "type": "application/activity+json",
      "href": "https://chat.example.com/users/alice",
      "properties": { "https://www.w3.org/ns/activitystreams#type": "Person" }
    },
    {
      "rel": "http://webfinger.net/rel/profile-page",
      "type": "text/html",
      "href": "https://chat.example.com/@alice"
    },
    {
      "rel": "http://ostatus.org/schema/1.0/subscribe",
      "template": "https://chat.example.com/authorize_interaction?uri={uri}"
    }
  ]
}
```

`/.well-known/host-meta` (XRD) and `/.well-known/host-meta.json` (JRD) carry the `lrdd` template `https://<domain>/.well-known/webfinger?resource={uri}`.

### NodeInfo

`/.well-known/nodeinfo` links schema 2.0 at `/nodeinfo/2.0` and schema 2.1 at `/nodeinfo/2.1`.

| Field | Value |
|---|---|
| `software.name` | `harmony` |
| `software.version` | The backend version |
| `software.repository`, `software.homepage` | `https://github.com/y4my4my4m/harmony`, `https://mony.lol` (2.1 only) |
| `protocols` | `["activitypub"]` |
| `usage` | `users.total`, `users.activeMonth`, `users.activeHalfyear`, `localPosts`. Users are local accounts; suspended and deleted accounts and bots are not counted. Active users signed in, refreshed a session, posted or sent a message in the past 30 or 180 days. Recomputed at most every 10 minutes. |
| `openRegistrations` | The instance's registration setting |
| `metadata` | `nodeName`, `nodeDescription`, `serverDirectory` (the [server directory](#server-directory) URL); `icon`, `banner`, `themeColor` and `maintainer` (`name`, `email`) when set |
| `metadata.features` (2.1 only) | `discord_like_servers`, `voice_chat`, `video_chat`, `emoji_reactions`, `mastodon_compatible`, `misskey_compatible`, `server_directory` |

### Server directory

`GET /servers/directory` lists the chat servers the instance offers to other instances, as an `OrderedCollection` of `Group` summaries. NodeInfo names it in `metadata.serverDirectory`, and the [instance actor](#actors) in `streams` and `harmony:directory`. Responses carry `Cache-Control: no-cache`.

A server is listed while all of these hold: it is hosted on this instance, public, federation-enabled and not suspended; its owner has not turned off **Discoverable across federation**, which is on by default; both instance federation switches are on. Otherwise the collection is empty. Groups are ordered by accepted members, most first, then by creation time, oldest first.

| Request | Answer |
|---|---|
| `GET /servers/directory` | `OrderedCollection` with `totalItems` and `first` (`?page=1`) |
| `GET /servers/directory?page=<n>` | `OrderedCollectionPage` with `partOf`, `totalItems`, up to 20 `Group`s in `orderedItems`, and `next` and `prev` where those pages exist |

`n` runs from 1 to 500: a malformed `n` answers 400, a larger one 404. An unreadable listing answers 503.

The `@context` is ActivityStreams plus `toot`, `discoverable` (`toot:discoverable`) and the `harmony` prefix. Each item is the public part of the server's [Group](#group-chat-server):

```json
{
  "id": "https://chat.example.com/servers/<uuid>",
  "type": "Group",
  "preferredUsername": "book-club",
  "name": "Book Club",
  "summary": "Monthly reads",
  "inbox": "https://chat.example.com/servers/<uuid>/inbox",
  "outbox": "https://chat.example.com/servers/<uuid>/outbox",
  "icon": { "type": "Image", "url": "https://chat.example.com/...", "mediaType": "image/webp" },
  "published": "2026-10-01T12:00:00Z",
  "updated": "2026-11-02T09:30:00Z",
  "discoverable": true,
  "harmony:public": true,
  "harmony:federationEnabled": true,
  "harmony:memberCount": 42,
  "harmony:category": "community"
}
```

`preferredUsername` (the slug), `icon` and `harmony:category` are omitted when unset. `summary` is `""` without a description, and `updated` is the creation time for a server never updated. `harmony:memberCount` counts accepted members. `harmony:category` is one of `gaming`, `technology`, `art_design`, `music`, `education`, `entertainment`, `community`, `science`, `sports` and `other`.

Harmony reads another instance's directory as follows, and other consumers should validate the same way:

- It fetches `/.well-known/nodeinfo`, follows the schema 2.1 link, else 2.0, and takes `metadata.serverDirectory` only when it is an `https` URL on that instance's domain.
- It fetches the collection and its pages signed by its instance actor, for instances that require signed fetches. A document counts only when both its final URL and its `id` are on that domain. A collection may embed its items (`orderedItems` or `items`), embed `first`, or link `first`; `next` is followed only on that domain.
- It keeps an item only when it is a `Group` whose `id` is on that domain and whose `discoverable` is `true`, and drops it when `harmony:public` or `harmony:federationEnabled` is `false` or `harmony:suspended` is set. `name` and `summary` are reduced to plain text, at most 100 and 500 characters.
- It reads nothing from a blocked instance, and leaves out Groups it blocks.
- A join goes through the Group's own document and inbox, as for any server joined by URL.

Pages are cached for 2 minutes, a domain's directory URL for 10 minutes. The directory is read for a signed-in local user only, and not at all while either of the reading instance's federation switches is off.

**Other instances** opens on the servers every known instance lists: the instances in `federated_instances` whose NodeInfo names a directory, none of them blocked. The reading instance's federation backend reads the first page of each, as above, and merges them; the browser fetches nothing from those instances but icons.

| Request | Answer |
|---|---|
| `GET /api/federation/directory/servers?q=<text>&offset=<n>&limit=<n>` | `{ items, total, nextOffset, instances, pending, failed, federationOff }` |

Each item is an entry as `GET /api/federation/directory/remote` gives it plus `instance` (`domain`, `name` from NodeInfo `metadata.nodeName`, `icon`). Groups blocked on the reading instance are left out, of `total` too. Member counts are each instance's own claim: every instance's three largest servers come first, then the rest, each part ordered by member count, most first, then by name. `q` keeps those whose name, summary, handle, category or instance contains it, and the order applies to what it keeps. `limit` is 30 by default and at most 60. An instance's servers are kept for 15 minutes; after that they are served while they are read again, for up to 6 hours after the last good read, and a failed read is tried again after 2 minutes. At most four instances are read at once, each read (NodeInfo, directory and page, bodies included) ending after 20 seconds as failed. A request answers at once with the servers held; holding none, it waits up to 5 seconds for the instances being read. An instance whose last read failed is not waited for. `pending` counts the instances still being read, `failed` names those left out because their last read failed. The order changes as instances answer, so while `pending` is above 0 the app reads the rows it shows again from offset 0, every 3 seconds for up to a minute.

Before it lists them, a request reads the NodeInfo of up to five known Harmony instances whose directory was last read a day ago or never, waiting up to 4 seconds. An instance whose NodeInfo did not answer is left out of that read for an hour. While either federation switch is off the answer is empty with `federationOff: true`.

An instance that serves the directory lists `server-directory` in the `capabilities` of `GET /api/federation/instance-info`. Harmony's apps show **Discoverable across federation** and **Other instances** only on such an instance.

## Actors

| Actor | id | `type` | Inbox | Key |
|---|---|---|---|---|
| Account | `/users/<username>` | `Person` | `/users/<username>/inbox`; shared inbox `/inbox` | `/users/<username>#main-key` |
| Instance actor | `/users/instance.actor` | `Application` | `/users/instance.actor/inbox`, which is the shared inbox | `/users/instance.actor#main-key` |
| Chat server | `/servers/<uuid>` | `Group` | `/servers/<uuid>/inbox`; no shared inbox | `/servers/<uuid>#main-key` |

Keys are 2048-bit RSA, published as PEM in `publicKey.publicKeyPem` with `owner` set to the actor id. A key pair is generated at an account's sign-up, or on its first signed request or first actor fetch where it has none, and on a chat server's first activity or first `Group` fetch. First uses at the same moment share one key. An actor whose key could not be stored is served without `publicKey` and with `Cache-Control: no-store`.

Usernames match `[a-zA-Z0-9_]`, so no account can take `instance.actor`. The instance actor signs forwarded reports and the instance's own fetches. Its outbox is an empty collection, and it has `manuallyApprovesFollowers: true` and `discoverable: false`. Its `streams` lists the [server directory](#server-directory), which `harmony:directory` (`@type: @id`) also names.

### Person

The actor document's `@context` is `https://www.w3.org/ns/activitystreams`, `https://w3id.org/security/v1` and the terms Mastodon's actor context defines for the properties below, plus Harmony's namespace:

```json
{
  "manuallyApprovesFollowers": "as:manuallyApprovesFollowers",
  "toot": "http://joinmastodon.org/ns#",
  "featured": { "@id": "toot:featured", "@type": "@id" },
  "discoverable": "toot:discoverable",
  "indexable": "toot:indexable",
  "Emoji": "toot:Emoji",
  "schema": "http://schema.org#",
  "PropertyValue": "schema:PropertyValue",
  "value": "schema:value",
  "alsoKnownAs": { "@id": "as:alsoKnownAs", "@type": "@id" },
  "movedTo": { "@id": "as:movedTo", "@type": "@id" },
  "harmony": "https://mony.lol/ns#"
}
```

| Property | Value |
|---|---|
| `preferredUsername`, `name` | Username; display name, or the username without one |
| `summary` | Bio as HTML: escaped text, linked `http(s)` URLs, `<p>` paragraphs and `<br>` line breaks |
| `url` | `https://<domain>/@<username>`, the account's public page. Requested with an ActivityPub `Accept`, that URL answers the actor document. |
| `inbox`, `outbox`, `followers`, `following`, `featured` | `/users/<username>/inbox`, `/outbox`, `/followers`, `/following`, `/featured` |
| `endpoints.sharedInbox` | `https://<domain>/inbox` |
| `published` | Account creation time |
| `icon`, `image` | Avatar and banner as `Image` with `url` and, from the file extension, `mediaType` |
| `attachment` | Profile fields as `PropertyValue`: `name` as text, `value` as inline HTML, escaped text with `http(s)` URLs linked `rel="me nofollow noopener noreferrer"` for link verification. Stored markup is reduced to text first. |
| `manuallyApprovesFollowers` | Always present; `true` for a locked account |
| `discoverable`, `indexable` | Both the account's discoverability setting |
| `alsoKnownAs` | Account aliases, when there are any |
| `movedTo` | Target of a completed move |
| `tag`, `emojis` | Custom emoji of the display name and bio: `Emoji` tags, plus a Misskey-style `emojis` map of shortcode to URL |
| `harmony:profileColor`, `harmony:customStatus` | See [Extension properties](#extension-properties) |
| `harmony:instanceRole` | `"admin"` or `"moderator"` for the instance's staff; absent for everyone else |

A receiver stores `harmony:instanceRole` only from the actor's own document or its own `Update`, and shows it as staff of the actor's instance, never of its own: on the account's profile card everywhere, and as the staff badge beside the name in messages and the member list only in a server that instance hosts. Harmony before 1.9.1 does not publish or read it.

A deleted account answers its actor URL with 410 and a `Tombstone` (`id`, `formerType: "Person"`, `deleted`).

The actor is sent again as an `Update` when the display name, bio, avatar, banner, custom status, profile fields, discoverability, colour, the display name's custom emoji, aliases, move target, follow approval or instance staff role change.

### Group (chat server)

A server is served under the read rules in [Reads and access](#reads-and-access). A caller that may not read it gets a stub with `id`, `type`, `harmony:type`, `name`, `inbox`, `publicKey`, `discoverable: false` and `manuallyApprovesFollowers: true`, which is what a `Join` by invite and a check of the Group's signature need. A reader gets the full document:

| Property | Value |
|---|---|
| `harmony:type` | `"ChatServer"` |
| `preferredUsername` | The server's slug, its WebFinger name |
| `name`, `summary` | Server name and description |
| `inbox`, `outbox`, `members` | `/servers/<uuid>/inbox`, `/outbox`, `/members` |
| `followers` | `/servers/<uuid>/followers`; listed, not served. A `Follow` of the Group is answered with `Reject`. |
| `attributedTo` | The owner's actor id |
| `published`, `updated` | Creation and last update times |
| `icon`, `image` | Server icon and banner, omitted when unset |
| `harmony:memberCount` | Accepted members |
| `harmony:channels` | The categories and channels the caller may view |
| `harmony:roles` | The server's roles but the default one, highest position first |
| `harmony:emojis` | The server's custom emojis, oldest first, at most 1000 |
| `harmony:crossServerEmojis` | `true` when members may use the server's custom emojis in other servers |
| `harmony:welcome` | The server's welcome screen and rules, below; absent when it cannot be read |
| `harmony:instanceRules` | This instance's rules, as strings; absent when it has none |
| `discoverable` | `toot:discoverable`: `true` while the server is listed in the [server directory](#server-directory), `false` for a private server, absent for a public server that is not listed |
| `harmony:public` | `true` for a public server, which anyone may join without an invite; `false` for a private one |
| `harmony:federationEnabled` | Whether the server accepts members from other instances |
| `harmony:polls` | `true`: polls in the server's channels federate. A member instance offers polls in its copy only then |
| `harmony:driveLinks` | `true`: the host takes the file of a member's Drive link as a link, not an upload (see [Channel message Note](#channel-message-note)). A member instance sends its Drive links' files to the host only then (1.9.10) |
| `manuallyApprovesFollowers` | `false` |
| `publicKey` | The Group's key, `/servers/<uuid>#main-key` |

Each `harmony:channels` entry has `type` (`harmony:TextChannel`, `harmony:VoiceChannel` or `harmony:Category`), `id` (`/servers/<uuid>/channels/<channel uuid>`), `localId`, `name`, `position`, `order`, `category` and `categoryId` (the parent category's id and UUID, or null), `description` and `channelType` (`text`, `voice` or `category`), and for a text or voice channel `harmony:pins`: `{ "type": "OrderedCollection", "id": "<channel>/pins", "totalItems", "updated" }`, the pins the caller may read and the newest pin's time. A category is listed when it holds a channel the caller may view.

A channel entry also carries, each only when it holds:

| Property | Value |
|---|---|
| `harmony:encryption` | `{ "messages": true, "voice": true }`: end-to-end encrypted on the host. A key is absent when false, and `voice` holds for a voice channel alone |
| `harmony:private` | `true`: `@everyone` cannot view the channel. Also on a category entry |
| `harmony:forum` | The channel is a forum. See [Forum channels](#forum-channels) |

A copy stores them display-only as `channels.host_flags` and `channel_categories.host_flags`: a lock or private mark on the channel, the voice channel's and composer's refusal explained. Encryption settings and permission overrides on the copy stay empty: a client would encrypt to local members only, and an `@everyone` deny there hides the channel. Every channel document of a Group replaces the stored value, so a flag the host turned off is an absent property. A Group without them (Harmony before 1.9.5) leaves a copy with none. A channel's `Add` and `Update` carry the same properties, and a read that fails on the host sends no document instead of one without them.

Each `harmony:roles` entry is a `harmony:Role` with `id` (`/servers/<uuid>/roles/<role uuid>`), `name`, `color` (`#rgb`, `#rrggbb`, `#rrggbbaa` or null; Harmony before 1.9.10 reads `#rrggbb` only), `position`, `hoist`, `mentionable` and, when set, `unicodeEmoji`. Permission bits are not sent: a member instance shows the roles, the host enforces them.

A member instance stores the roles on its copy display-only, with no permissions, and deletes a role of the Group the list no longer names; it reads the pins of a channel whose `harmony:pins` differs from what its copy holds. A Group without these properties (Harmony before 1.9.1) leaves the copy's roles and pins as they are.

Each `harmony:emojis` entry is a `toot:Emoji` with `id` (`/servers/<uuid>/emojis/<emoji uuid>`), `name` (`:shortcode:`) and `icon` (`{ "type": "Image", "url" }`). A removed emoji is not listed. A member instance stores each as a custom emoji of its copy, under its `id`, naming the host's image, which stays on the host: the copy's members pick it in the copy's channels like any server emoji. A reaction with it reaches the host as `:shortcode@<host>:` with the host's image in its `Emoji` tag, which the host reads as its own emoji; a message carries the host's image. A row the instance already held for that image, from an earlier reaction or message, is taken over. An emoji the list no longer names is removed from the copy and still shows where it was used. The copy's instance admins may remove one for their instance, and it stays removed while the Group lists it, also after the admin's account is deleted; its name and image change only with the Group. A copy inserts at most 2000 emojis and changes at most 2000 (renames, new images, restores) an hour; the rest follow at a later sync. Other rows the instance held for one of the images, from activities of the host, are merged into the copy's emoji, so reactions with it show as one. A copy that is deleted keeps its emojis as emojis seen in activities, so reactions and messages elsewhere keep them. The copy stores `harmony:crossServerEmojis`, which decides whether its members may use the emojis in other servers. A Group without these properties (Harmony before 1.9.7) leaves the copy as it is.

`harmony:welcome` is `{ "rules": [{ "title", "description" }], "enabled", "message", "enabledAt", "requireAcceptance", "acceptanceRequiredAt" }`: at most 20 rules, the welcome message only while the screen is enabled, and since when members who join must accept the rules before sending messages (null when they need not). A server with no welcome screen sends its rule titles with empty descriptions. Before a join, the Join remote server dialog lists `harmony:instanceRules`, then the rule titles. A member instance stores `harmony:welcome` as its copy's welcome screen: its members see it once, as on the host, and while acceptance is required a member who joined the copy since then accepts on their own instance, which refuses their messages to the copy until they do. The acceptance stays on the member's instance; the host stores the messages it relays without asking. A Group without `harmony:welcome` (Harmony before 1.9.9) leaves the copy's screen as it is.

A receiver reads whether a server is public from `harmony:public`. Without it, `discoverable: false` means private and anything else public, as Harmony before 1.9.3 wrote `discoverable`; a public Group that is not listed omits `discoverable`, so both readings agree. The Group's `Update` carries the same `discoverable` and `harmony:public`.

`GET /servers/<uuid>/channels/<channel uuid>` serves one text or voice channel: `type`, `name`, `summary`, `context` and `attributedTo` (both the Group id), `position`, `published`, `replies`, the channel's message collection, and `harmony:encryption`, `harmony:private` and `harmony:forum` when they hold.

### Forum channels

A forum is described as a text channel, `type: "harmony:TextChannel"` and `channelType: "text"`, with `harmony:forum`, on its `harmony:channels` entry, its channel document and its `Add` and `Update` objects:

```json
"harmony:forum": {
  "sort": "activity",
  "layout": "list",
  "requireTag": false,
  "defaultReaction": { "emoji": "👍" },
  "tags": [
    { "id": "<tag uuid>", "name": "question", "moderated": false, "emoji": "❓" },
    { "id": "<tag uuid>", "name": "solved", "moderated": true,
      "emoji": { "type": "Emoji", "id": "<group>/emojis/<uuid>", "name": ":check:", "icon": { "type": "Image", "url": "…" } } }
  ]
}
```

`sort` is `activity` (latest message first) or `creation`; `layout` is `list` or `gallery`; `defaultReaction` is null, `{ "emoji": "<unicode>" }` or a `toot:Emoji` of the Group's `harmony:emojis`. `tags` lists at most 20 tags in the forum's order, each with a unicode `emoji`, an `Emoji`, or none. The guidelines are the channel's `description`.

A member instance stores the forum on its copy: channel type forum, its settings, and its tags under the host's ids, so a post's tags name the same tags on every instance. Each document replaces the stored forum; a tag it no longer lists is deleted and leaves the posts that carried it. A custom emoji resolves to the copy's emoji of that `id`, or is left out. An instance without forums (Harmony before 1.9.10) reads a text channel; the forum's posts are threads there, each opened by a "started a thread" notice. Its members can still post top-level messages there and open threads on them: the host refuses such a message, which stays on that instance alone, and a thread on it, whose parent the host lacks. A post its member opens as a thread with no parent reaches the host as any post does, with no tags.

A post is a thread with no parent message (`harmony:standalone`), opened in the forum. Its `ChatThread` carries `harmony:appliedTags` and `harmony:pinned` (see [ChatThread](#chatthread)). The host decides a post opened from another instance: opening needs **Send Messages** in the forum, and its first message by its author too, also when another member's reply reached the post first; other messages need **Send Messages in Threads**, and any message in a locked post **Manage Threads**. A message that opens a post the host does not hold, or reaches a post before it settles, needs **Send Messages** or **Send Messages in Threads**; when the post settles, the host deletes each such message its author could not send there as the post's creator or as a replier, one not yet relayed unrelayed. A post opens on the host with its first message, in either order of arrival: the `Create` of its `ChatThread` alone opens nothing, the first message passes AutoMod as any message, and one AutoMod blocks opens no post. A moderated tag, the lock and the pin change only by a member with **Manage Threads** on the host: a post that applies a moderated tag without it is refused, and an `Update` from the post's creator keeps the host's moderated tags, lock and pin. A locked post takes no change from a member without **Manage Threads**. A refused tag change changes no tag. A forum that requires a tag refuses an untagged post. No instance stores a top-level message in a forum: a message naming a post the instance does not hold opens a stub post (see [ChatThread](#chatthread)). Each instance counts a post's messages itself.

On the host, a post a message opens settles with that message, which may be another member's reply arriving before the post's own first message: under the `Create` of its `ChatThread` that arrived first and waited, sent by any account of the instance of the post's `id`; else under the `ChatThread` read from its `id` on that instance, signed as the host's instance actor, its `attributedTo` an account of that instance and the post's creator. Either settles it only when it names the forum under the server's `Group`: its `context`, or `harmony:channelId` beside `harmony:serverId` naming the server; a channel name or parent message names none. A post settles under no other account. When the host can have no `ChatThread` of it, the message opens the post as its creator's would: its author needs **Send Messages** in the forum, else the host refuses the message before it stores it: for good when the post's `id` answers 404, 410 or any other document, and with a 503 when it could not be read, so that the sending instance delivers the message again. The server's inbox answers the same 503 to any other message of a member without **Send Messages** to the post until a member with it wrote in it. A post whose `ChatThread` is refused there (a missing required tag, a moderated tag without **Manage Threads**) is removed with the message, which the host relays to no instance. A post whose `ChatThread` the host cannot have waits unsettled, with no creator, named by the message's text, which AutoMod judges as its author's rename: its messages are stored and relayed, the post is neither relayed nor counted, and no `Delete` from another instance removes it. Its `ChatThread` settles it when it arrives, or, lacking the required tag, removes it, and the host sends the `Group`'s `Delete` of it. The host tries again each minute for 10 minutes and each half hour after, and removes it the same way after 24 hours; a failed read or write refuses nothing. A settled post is relayed to the other member instances as the `Group`'s `Create`, and its later changes on the host as the `Group`'s `Update`; a `Create` from its creator arriving after it settled is applied as the creator's `Update`. A post counts toward the forum's unread state once it settles.

## Endpoints

| Method and path | Serves |
|---|---|
| `GET /users/<username>` | `Person` actor |
| `GET /users/<username>/outbox` | `OrderedCollection` of the account's public and unlisted posts: `Create` for posts, `Announce` for boosts, under the ids their deliveries carry |
| `GET /users/<username>/activities/<uuid>` | The `Create` of a public or unlisted post, its id `https://<domain>/users/<username>/activities/<post uuid>` |
| `GET /activities/<uuid>` | The `Announce` of a public or unlisted boost, its id `https://<domain>/activities/<boost uuid>`. Apps before 1.9.10 named a boost and a quote `https://<domain>/activities/<uuid>` with a uuid of their own: that address answers too, with the boost's `Announce`, or with the quote's `Note` as `/posts/<uuid>` serves it (410 once deleted, 404 to a reader the post is not for). |
| `GET /users/<username>/followers`, `/following` | `OrderedCollection` of actor ids, accepted follows only |
| `GET /users/<username>/featured` | `OrderedCollection` of up to 10 pinned public or unlisted posts, as embedded `Note`s |
| `GET /users/<username>/inbox` | The account's received activities, to its owner or an instance admin signed in to Harmony; an empty collection to anyone else |
| `POST /users/<username>/inbox` | Personal inbox |
| `POST /inbox` | Shared inbox |
| `GET /users/<username>/quote_authorizations/<uuid>` | FEP-044f `QuoteAuthorization` |
| `GET /posts/<uuid>` | `Note` of a local post; HTML to clients that do not ask for `application/activity+json` or `application/ld+json` |
| `GET /posts/<uuid>/likes` | `OrderedCollection` of `Like` objects, 50 per page |
| `GET /posts/<uuid>/shares` | `OrderedCollection` of the post's public and unlisted boosts, as `Announce` ids, 50 per page |
| `GET /posts/<uuid>/replies` | `OrderedCollection` of public and unlisted reply ids, 20 per page |
| `GET /posts/<uuid>/context` | FEP-7888 context of the thread rooted at the post: `OrderedCollection` of the root and the thread's public and unlisted posts, as ids, oldest first, 20 per page, `attributedTo` the root's author (see [Note (post)](#note-post)). 404 for a reply, a deleted root and a root the caller may not read |
| `GET /messages/<uuid>` | `Note` of a federated chat or direct message; only with an ActivityPub `Accept`, else 406 |
| `GET /servers/directory` | `OrderedCollection` of the servers listed across federation (see [Server directory](#server-directory)) |
| `GET /servers/<uuid>` | `Group` actor |
| `GET /servers/<uuid>/members` | `OrderedCollection` of member actor ids, 500 per page; each page's `harmony:memberRoles` lists `{ member, roles }` for the members on it holding a role, `roles` the `harmony:Role` ids |
| `GET /servers/<uuid>/outbox` | `OrderedCollection` of `Create` activities from the channels the caller may read, 20 per page |
| `GET /servers/<uuid>/channels/<channel uuid>` | Channel object |
| `GET /servers/<uuid>/channels/<channel uuid>/messages` | `OrderedCollection` of the channel's messages as `Note`s, 50 per page; `/outbox` at the same place serves the same collection |
| `GET /servers/<uuid>/channels/<channel uuid>/pins` | `OrderedCollection` of the channel's pinned messages as `Note`s, newest pin first, each with `harmony:pinnedAt`; one page, under the channel's read rules |
| `POST /servers/<uuid>/inbox` | Chat server inbox; on a copy of a remote server, its Group's relays (see [Group relay](#group-relay)) |
| `GET /threads/<uuid>` | `ChatThread` of a thread in a local server's channel; also of a thread a local account opened in a copy of a remote server, signed by that server's Group or its host's instance actor (any other signer reads 404); only with an ActivityPub `Accept`, else 406 |
| `GET /threads/<uuid>/members` | `OrderedCollection` of the thread's member actor ids, 50 per page |
| `GET /channels/<channel uuid>/threads` | `OrderedCollection` of the channel's threads as `ChatThread`s, 20 per page; a thread opened on another instance by id |
| `GET /api/federation/invites/<code>` | JSON preview of a server invite (see [Invites](#invites)) |
| `GET /oembed?url=<post or invite URL>` | oEmbed for posts and invites |
| `POST /api/livekit/federated-token` | LiveKit token for a federated direct-message call (see [Voice](#voice)) |
| `POST /api/federation/activities/ticket` | Ticket to this instance's activity relay, for a player of another instance (see [Play together](#play-together)) |
| `POST /api/federation/activities/start` | Starts an activity in a channel of a server hosted here, for a member of another instance (see [Play together](#play-together)) |
| `POST /api/federation/bot-commands/list`, `/invoke` | A server's slash commands and their invocation, for a member of another instance (see [Bot commands](#bot-commands)) |
| `POST /api/federation/bot-commands/interaction` | The state of a command a local account ran on a server hosted elsewhere, from that server's `Group` (see [Bot commands](#bot-commands)) |

Except `featured`, collections requested without a page parameter answer with `totalItems` and `first`. Account collections page with `?cursor=start&limit=<n>` (default 20, at most 100) and link `next` by cursor. Post and server collections page with `?page=<n>`.

`GET /posts/<uuid>` of a post stored from another instance answers with a 302 redirect to its origin id. A deleted public post answers 410 with a `Tombstone` (`@context`, `id`, `formerType` `Note` or `Question`, `deleted`). Followers-only and direct posts, and anything the caller may not read, answer 404 like an unknown id. The activity ids of other activities Harmony sends are not served.

## HTTP signatures

### Outbound

Every delivery and every ActivityPub `GET` Harmony makes is signed with draft-cavage HTTP Signatures:

- `algorithm="rsa-sha256"`, `keyId` the signing actor's key id.
- `headers="(request-target) host date"`, plus `digest` on a request with a body.
- `Digest: SHA-256=<base64 of the SHA-256 of the body>`.
- Deliveries are `POST` with `Content-Type: application/activity+json`.

Harmony does not send RFC 9421 signatures. Every outbound request, signed or not, carries `User-Agent: Harmony/<version> (+https://<domain>/)`.

| Request | Signed by |
|---|---|
| Activities of an account: posts, follows, reactions, blocks, profile updates, `Move`, direct messages, its chat messages and threads, voice | The account |
| Activities whose `actor` is a chat server `Group` (`Accept` and `Reject` of a `Join`, `Remove` of a member, channel `Add`, `Update` and `Remove`, `Update` of the Group, `Delete` of a channel message, the `Announce` relaying a member's activity, voice moderation of a member) | The `Group`'s own key |
| `harmony:VoiceChannelJoinAccept` | The server owner, who is also its `actor` |
| `Flag`, `harmony:VoiceChannelJoinReject` | The instance actor |
| `GET` on behalf of a member: a private server's Group, channels and members | That member |
| Any other `GET` (actors, keys, objects, collections, NodeInfo) | The instance actor |
| Deliveries of a deleted account (its actor `Delete`) | The account's retained key, under its original `keyId` |

Each redirect hop of a `GET` is signed again for its own target. A 401 or 403 to a signed `GET` is final; Harmony does not retry it unsigned.

### Inbound deliveries

The three inboxes require a valid signature. Unsigned or failing deliveries answer 401. `REQUIRE_VALID_SIGNATURES=false` turns the requirement off for development only; the backend refuses to start with it in production. `Flag`, `Move`, a Group relay (an `Announce` of an embedded activity) and the voice moderation activities (`harmony:VoiceMemberMove`, `harmony:VoiceMemberDisconnect`, `harmony:VoiceMemberState`) require a matching signature in every mode.

draft-cavage signatures:

- `date` must be among the signed headers, and `Date` within five minutes of the server clock. `(created)` is not supported.
- A request with a body must carry a `Digest` header, list it in the signed headers, and match the SHA-256 of the raw body.
- The signature is verified as RSA-SHA256 over the rebuilt signing string.

RFC 9421 signatures, used when a `Signature-Input` header is present:

- `alg` is `rsa-v1_5-sha256` or absent.
- The covered components include `@method` and the target: `@target-uri`, or `@authority` with `@request-target`, or `@authority` with `@path` and, for a URL with a query, `@query`.
- A body must be covered by `content-digest` (RFC 9530), which must match.
- `keyid` and `created` are required, `created` within five minutes, and `expires`, when present, not passed.
- Components with parameters (`;sf`, `;key`, `;bs`, `;req`, `@query-param`) are refused.

Key resolution: a `keyId` with a fragment names its owner, the part before `#`. Any other `keyId` is fetched. The document must be the actor itself, a key naming its `owner`, or an actor listing the `keyId` under `publicKey`, as GoToSocial's `<actor>/main-key` does. The owner must be on the key's host. Keys are cached for an hour; when verification fails, the key is fetched again once to cover key rotation.

The activity's `actor` must equal the key owner (scheme, host and path compared, trailing slash ignored), or the delivery answers 403. No same-domain delegation is accepted, on any inbox.

On the shared and personal inboxes, a `Create`, `Update`, `Announce` or `Delete` signed by another account is a forwarded activity, as Mastodon forwards a reply to the followers of the account replied to. Linked Data signatures are not verified and the forwarded body is not used. The activity id and the object must be on the actor's host, and the actor's host must confirm the claim:

- `Create`, `Update`: the object is fetched from its id, signed as the instance actor. Served at its own id, it must be attributed to the actor (for an `Update` of an actor, be the actor); that copy is processed.
- `Announce`: the activity is fetched from its id and must name the actor and a post; that copy is processed.
- `Delete`: the object must answer 404 or 410 and be a stored public or unlisted post, or answer 410 and be the actor itself.

Anything else, and a claim the origin does not confirm, answers 403. A forwarder on a blocked instance answers 403. A forwarded activity is not recorded under its id.

A `Delete` of an actor by itself whose key fetch answers 404 or 410 answers 202 `{"status": "ignored"}`: Mastodon signs it with the deleted account's key, which an instance that never stored the account cannot read.

### Reads and access

`GET` requests may be signed. A signature that does not verify, a draft-cavage signature that does not cover `(request-target)`, or a signer on a blocked instance reads as anonymous.

| Resource | Served to |
|---|---|
| Actors, public and unlisted posts and their collections, account collections | Anyone |
| Followers-only and direct posts, and their collections | A verified signer whose instance has an account allowed to read the post |
| Direct and group direct messages (`/messages/<uuid>`) | A verified signer whose instance has a participant in the conversation |
| A public server, and the channels `@everyone` can view | Anyone |
| A private server, and channels `@everyone` cannot view | A verified signer who is an accepted member, for a channel every accepted member on the signer's instance can view; the instance actor and Group actors are not members |
| A thread, its members, a channel's threads | As the thread's channel. Only threads this instance named are served at `/threads/<uuid>`. |

Anything else answers exactly as an unknown id does: 404, same body. A response that holds non-public content is sent with `Cache-Control: private, no-store`.

## Inboxes

Inbox bodies are limited to 1 MB, as `application/activity+json`, `application/ld+json` or `application/json`.

| Status | When |
|---|---|
| 202 | Accepted. Processing errors are not reported back. A redelivered activity id answers `Activity already processed`. |
| 202 `{"status": "ignored"}` | A type the inbox does not implement; a personal inbox received an activity not addressed to its account; the `Delete` of an actor whose key is gone |
| 400 | No `type` or `actor`, or an `actor` that is not a URL |
| 401 | Missing or failing signature |
| 403 | `actor` differs from the key owner, except a confirmed forwarded activity; on the shared and personal inboxes, also a blocked instance (a chat server inbox drops those with 202) |
| 404 | Personal inbox of an unknown account |
| 429 | More than 120 deliveries a minute from one IP, or more than 60 a minute from one signing instance |
| 500 | The activity could not be stored |
| 503 | A chat server inbox: a message to a forum post that is not open yet (see [Forum channels](#forum-channels)); deliver it again |

On the shared and personal inboxes, an activity whose type is one of `Create`, `Update`, `Delete`, `Follow`, `Accept`, `Reject`, `Undo`, `Like`, `EmojiReact`, `EmojiReaction`, `Announce`, `Add`, `Remove`, `Invite`, `Join`, `Leave`, `Block`, `Flag`, `Move`, `Tombstone`, `QuoteRequest`, or one of the `harmony:Voice*` types is stored before processing. Any other type (PeerTube's `View`, GoToSocial's `LikeRequest` and `ReplyRequest`, Lemmy's `Dislike`, Pleroma's `ChatMessage`) answers 202 `{"status": "ignored"}` once its signature verifies, is not stored and does not count toward the per-instance limit. Activities from suspended accounts, and from remote accounts deleted by their own `Delete`, are dropped.

A personal inbox accepts `Like`, `EmojiReact`, `EmojiReaction`, `Undo`, `Accept`, `Reject`, `Follow`, `Flag`, `Move`, `Block` and `QuoteRequest` without addressing. Any other type must name the account in `to` or `cc`, be addressed to Public, carry a `Mention` of the account, or be addressed to the sender's followers collection while the account follows the sender. GoToSocial delivers followers-only posts that way.

### Delivery

Harmony delivers to a follower's shared inbox when it has one, else to the personal inbox. A direct message goes to the personal inbox first. Chat activities go to the shared inbox of each member instance; the Group's relays go to each member instance's copy of the server, `/servers/<uuid>/inbox`. A delivery is attempted at once, then retried after 5 minutes, each retry twice as late as the one before and at most 12 hours apart: 17 attempts over about 4.9 days. A 4xx answer other than 401, 408 and 429 ends the retries. An endpoint failing without a success for 7 days, or answering 404 or 410 for 24 hours, is marked dead. Blocked instances and endpoints marked dead receive nothing. Follows of accounts behind a dead endpoint stay. A request signed by an actor of the endpoint's domain, to the shared inbox, a personal inbox or a server inbox, marks the domain's endpoints live again, except one last answered 404 or 410; deliveries resume within 10 seconds. Mastodon tracks failed deliveries the same way.

A domain block covers the domain and every subdomain of it: blocking `example.com` blocks `a.example.com`, not `notexample.com`.

## Activities sent

Social activities:

| Activity | Object | Sent when | To |
|---|---|---|---|
| `Create` | `Note` | A post is published | Followers (except direct posts), mentioned accounts; for a public or unlisted post also the remote author it replies to or quotes |
| `Update` | `Note` | A post is edited, or a quote is approved | As `Create` |
| `Delete` | `Tombstone` naming the post | A post is deleted | Followers and mentioned accounts, for every visibility |
| `Announce` / `Undo` | Post id / the `Announce` | A boost is made or removed | Followers and the original author |
| `Like` | Post id | A favourite; for Misskey-family receivers also a reaction, with `_misskey_reaction` | The post's author when remote, and the shared inboxes of the author's remote followers |
| `EmojiReact` | Post id | An emoji reaction, to software outside the Mastodon and Misskey families and other than PeerTube | As `Like` |
| `Undo` | The `Like` or `EmojiReact`, same id | A favourite or reaction is removed | As `Like` |
| `Follow` / `Undo` | Account, or a community's `Group` (Lemmy, PieFed, Mbin) | A follow is made or withdrawn. The `Follow` id is `https://<domain>/activities/follow/<follow uuid>`, new for each follow; the `Undo` embeds the same id. | Followed account |
| `Accept` / `Reject` | The received `Follow` | A follow is accepted or declined | Follower |
| `Block` / `Undo` | Account | A block is made or lifted | Blocked account |
| `Add` / `Remove` | Post id, `target` the `featured` collection | A post is pinned or unpinned | Followers |
| `Update` | `Person` | The profile changes (see [Person](#person)) | Followers and instances that share a chat server with the account |
| `Delete` | The actor id | The account is deleted | Inboxes recorded at deletion |
| `Move` | The actor id, `target` the new account | The account moves | Remote followers' inboxes and instances that share a chat server with the account |
| `QuoteRequest` | Quoted post id, `instrument` the quoting `Note` | A post quotes another account's remote post | Quoted author |
| `Accept` / `Reject` | The received `QuoteRequest` | Answer to a quote request; an `Accept` has `result`, the `QuoteAuthorization` id | Requester |
| `Flag` | `[account, post...]`, `content` the comment | A local report is forwarded | The account's instance, shared inbox preferred |
| `Create` | `Note` with `name` the chosen answer and `inReplyTo` the `Question`, no `content`; one per answer. Ids `https://<domain>/users/<username>#votes/<post uuid>/<answer index>`, the `Create` that id plus `/activity`, as Mastodon's votes | A vote on a remote poll; final, never retracted | The poll's author alone, at its own inbox (shared inbox when it has none) |
| `Create` | The same vote `Note`, `inReplyTo` the poll's message id, the message's UUID in place of the post's | A vote on a chat poll another instance holds (see [Polls in messages](#polls-in-messages)); final | The holder alone: the server's `Group` inbox for a channel poll, the author's inbox for a direct message poll |
| `Update` | `Question`: the poll's message id with its counts and end | Votes change the counts of a direct message poll held here, or it ends | Each remote participant |
| `Create` | `Note`, `directMessage: true` | A direct message | Each remote participant |
| `Create` / `Update` | `Note`, `directMessage: true`, with `harmony:system` and `harmony:activitySession` | An activity starts in a direct or group conversation here, its players change, or it ends (see [Play together](#play-together)) | Each remote participant on Harmony or on software not yet known |
| `Create` | `Note` with `metadata.type: "group_invite"` | A remote account is added to a group direct message | That account |
| `Update` / `Remove` | Group conversation | A group direct message is renamed or its icon changes / a participant leaves | Remote participants |
| `Like` / `Undo` | Message id | A reaction on a direct message | Remote participants |

Chat-server activities:

| Activity | `actor` | Object | Sent when | To |
|---|---|---|---|---|
| `Join` | Account | Group id; `harmony:inviteCode` on the activity for a private server | An account joins a remote server | Group inbox |
| `Leave` | Account | Group id | An account leaves a remote server | Group inbox |
| `Accept` / `Reject` | Group | The received `Join`; a `Reject` has a `summary` reason | Host answers a `Join` | Joining account |
| `Reject` | Group | The received `Follow` | A `Follow` of the Group: a chat server is joined, not followed | Follower |
| `Remove` | Group | The member's account, `target` `/servers/<uuid>/members`; `harmony:reason` `federation_closed`, `kick` or `ban`, a kick's or ban's reason as `summary`, `published` the time of the removal | Federation is turned off for the server, or a member from another instance is kicked or banned | The member's inbox |
| `Create` / `Update` | Message author | Channel message `Note` | A message is sent or edited | Host: each instance whose accepted members can all view the channel. Member: the Group inbox |
| `Create` | Group | System notice `Note` | A member joins, leaves, is kicked or is banned | Each instance whose accepted members can all view the channel |
| `Create` / `Update` | Group | System notice `Note` with `harmony:activitySession` | An activity starts in a channel here, its players change, or it ends (see [Play together](#play-together)) | Each instance whose accepted members can all view the channel |
| `Delete` | `https://<sending domain>/servers/<uuid>` | Message id | A message is deleted | As `Create` |
| `Like` / `Undo` | Reactor | Message id | A reaction is added or removed | Host: each instance whose accepted members can all view the channel. Member: the Group inbox |
| `Announce` | Group | A member's `Create`, `Update` or `Delete` of a message, a reaction, or the `Undo` of one, embedded (see [Group relay](#group-relay)) | The host accepted it on the Group inbox | Each other member instance whose accepted members can all view the channel, at its copy's inbox |
| `Create` / `Update` | Thread creator | `ChatThread` | A thread is created, or changed by its creator. On the host, also any other change to a thread whose creator is a local account still an accepted, unbanned member | As channel messages |
| `Create` / `Update` | Group | `ChatThread` of a thread opened by a member of another instance, under its own `id` and `attributedTo` | A thread a member instance opened in a server hosted here is relayed to the other member instances (`Create`, not to the instance that opened it), or such a thread changes here, by a moderator included (`Update`, to every member instance) | Each instance whose accepted members can all view the channel |
| `Create` / `Update` | Group | `ChatThread` of a thread no account opened (a bot, a webhook, a bridge), `attributedTo` the Group, with `harmony:author` | Such a thread opens or changes in a server hosted here | Each instance whose accepted members can all view the channel |
| `Update` | Group | `ChatThread` of a thread whose creator left the server or is banned | Such a thread changes in a server hosted here | Each instance whose accepted members can all view the channel |
| `Delete` | `https://<sending domain>/servers/<uuid>` | `ChatThread` with `id`, `context` and `harmony:withMessages` | A thread of a server hosted here is deleted: from its menu, by the deletion of its last message, or with its parent message. Its messages are deleted with it (`harmony:withMessages: true`), except outside a forum when the thread went with its parent message, whose replies stay in the channel (`false`). An instance whose NodeInfo does not name Harmony 1.9.10 or later keeps a deleted thread's messages in the channel: it receives the `Group`'s `Delete` of each message the thread took, then the `ChatThread`'s, at most 30 a minute, after the instance's other deliveries, so the messages go while the thread stands. The NodeInfo of a Harmony instance is read again once it is an hour old; one whose last read went unanswered counts as older. A stub removed before it held a message sends none | Each instance whose accepted members can all view the channel |
| `Add` / `Update` / `Remove` | Group | `harmony:TextChannel`, `harmony:VoiceChannel`, `harmony:Category` | A channel or category is created, changed or removed, or its encryption, `@everyone`'s view of it, or a forum's settings or tags change. A channel's `Add` or `Update` follows an `Update` of its category. The object carries `position` and `order`, both the same number, and `harmony:encryption`, `harmony:private` and `harmony:forum` when they hold | `Add` and `Update`: instances whose accepted members can all view the channel, or for a category a channel in it. `Remove`: member instances |
| `Update` | Group | `Group`, with `harmony:roles`, `harmony:emojis`, `harmony:crossServerEmojis` and `harmony:welcome` | The server's name, description, icon, banner, public setting, **Discoverable across federation** or cross-server emoji setting changes, a role is created, changed or deleted, a custom emoji is added, renamed, given a new image, removed or restored, or the welcome screen or rules change. Changes within 5 seconds of the first go out as one `Update`; a change made while it is sent goes out in the next | Member instances |
| `Update` | Group | `harmony:MemberRoles`: `member` (actor id) and `roles` (all the member's `harmony:Role` ids) | A member is given or loses a role | Member instances |
| `Update` | Group | `Question`: a poll's message id with its counts and end, `context` and `harmony:serverId` | Votes change the counts of a channel poll the host holds, or it ends; the votes of 2 seconds go out as one | Instances whose accepted members can all view the channel |
| `Update` | Message author | `Question` with `closed` | The author ends their poll, which the host holds | Group inbox |
| `Add` / `Remove` | Group | Message id, `target` the channel's `/pins` | A message is pinned or unpinned | Instances whose accepted members can all view the channel |
| `harmony:VoiceChannelJoin` / `harmony:VoiceChannelLeave` | Account | `harmony:VoiceChannel` | An account joins or leaves a remote voice channel | Group inbox |
| `harmony:VoiceChannelJoinAccept` | Server owner | The `Join` id; `result` a `harmony:VoiceToken` | Host admits a voice join | The joining account's host, once, not retried |
| `harmony:VoiceChannelJoinReject` | Instance actor | The `Join` id; `reason` text for the joining account | Host refuses a voice join | The joining account's host, once, not retried |
| `harmony:VoiceMemberMove` / `harmony:VoiceMemberDisconnect` / `harmony:VoiceMemberState` | Group | The member | A moderator moves, disconnects, server-mutes or server-deafens a member of another instance, or the member leaves voice another way (see [Voice moderation](#voice-moderation)) | The member's instance, at its copy's inbox |
| `harmony:VoiceCallInvite` / `Accept` / `Reject` / `End` | Account | `harmony:VoiceCall`, or the invite id | A direct-message call | The other party |

### Group relay

What a member on one instance does in a channel reaches the members on other instances as the Group's `Announce` of it, as in FEP-1b12:

```json
{
  "id": "https://chat.example.com/servers/<server>/relays/<id>",
  "type": "Announce",
  "actor": "https://chat.example.com/servers/<server>",
  "object": { "type": "Create", "actor": "https://other.example/users/bob", "object": { "type": "Note", "...": "..." } },
  "to": ["<the receiving instance's members>"],
  "cc": ["https://chat.example.com/servers/<server>/members"]
}
```

The host relays the `Create`, `Update` and `Delete` of a channel message, reactions and the `Undo` of a reaction, once it has accepted them on the Group inbox. The `Announce` is signed with the Group's key and sent to the copy of the server on each other instance whose accepted members can all view the channel, at `https://<instance>/servers/<uuid>/inbox`; never to the sender's instance, and not to an instance known to run software other than Harmony. The Group inbox answers the sender once the activity is applied; the relays follow, so a slow member instance does not hold the sender's request. Each instance is sent a channel's relays in the order the host accepted them, one at a time, and instances do not wait on each other. Its id derives from the inner activity's, so a redelivery is the same activity. The inner activity is relayed as received, except a `Note`'s `context` and `harmony:serverId`, which the host writes as its own channel URL and server id: a receiver before 1.9.10 refuses a `Create` whose `context` is not under the Group's id.

A receiver takes the relay from the Group of a server it copies, signed with that Group's key, and applies the inner activity without checking channel permissions again, which its copy holds incompletely. It refuses:

- an inner actor that is the Group, on the receiving instance, on a blocked instance, or suspended there;
- an inner actor that is not a member: neither an accepted member of the copy nor listed by the Group's `members` collection, which is read signed as a local member and then recorded in the copy. A ban on the copy refuses;
- a `Note` that names another server: its `audience` is not the Group's id, or, with no `audience` (Harmony before 1.9.10), its `harmony:serverId` is not the server's id on the Group's host;
- a `Note` whose `context` is not a channel of the Group: a URL under the Group's id, or the same path on its author's host, as Harmony before 1.9.10 on a member's instance sends it;
- a `Note` whose id is not on its author's host, or attributed to another actor;
- an edit, delete, reaction or `Undo` naming no message in the server's channels; an edit or `Undo` of another actor's message or reaction.

The inner object is not fetched from its origin: an instance serves a channel message only under its host's read rules. Harmony before 1.8.4 ignores activities on a copy's inbox.

## Activities accepted

Shared and personal inboxes:

| Activity | Object | Effect |
|---|---|---|
| `Follow` | Local account | Follow; `Accept` sent at once, or held as a request for a locked account. A follower the account blocks gets `Reject`. A repeat from an accepted follower is accepted again. |
| `Accept` | `Follow` (embedded or by id) | Follow accepted. Must come from the followed account. |
| `Accept` | `QuoteRequest` | Quote approved; `result` must be on the responder's host. The quote is sent again as `Update` with `quoteAuthorization`. |
| `Accept` | `Join` | Pending membership of a remote server accepted; the server is synced as the member |
| `Reject` | `Follow`, `QuoteRequest`, `Join` | Follow removed, quote marked refused, membership removed. A `Join`'s `Reject` removes only the membership that `Join` made, by its id; a membership with no stored `Join` id goes only while pending. |
| `Create` | `Note`, `Article`, `Page`, `Video` | A post (public, unlisted, followers-only). A direct `Note` becomes a direct message; with several local recipients or `harmony:conversationType: "group"`, a group conversation. A `Note` with `harmony:serverId` is a channel message. The object id must be on the actor's host. See [Inbound posts](#inbound-posts). |
| `Create` | `Question` | A post with a poll (`oneOf` or `anyOf`, `votersCount`, `endTime`, `closed`) local accounts vote on (see [Activities sent](#activities-sent)); a vote counts in the stored counts at once, until the author's next `Update` replaces them. A direct `Question` (addressed to accounts only) is a direct message holding the poll instead (see [Polls in messages](#polls-in-messages)). |
| `Create` | Vote `Note` (`name`, `inReplyTo` a message's poll held here, no `content`) | A participant's vote on a direct message poll held here; one answer per `Note`. A vote naming no such poll is processed as any `Note`. |
| `Create` | `ChatThread` | A thread in a channel of a server this instance mirrors, by its creator, or by that server's `Group` for a thread another member instance opened or no account opened |
| `Update` | `Person`, `Service`, `Application`, `Organization` | Profile refreshed. An `Organization` carrying a Harmony chat marker (`harmony:ChatServer`, `harmony:type: "ChatServer"` or `harmony:channels`) is a server and read as a `Group`. The signer must be the actor. The custom emoji of the display name and bio are replaced by the actor's `Emoji` tags; an actor naming none has none. |
| `Update` | `Note`, `Article`, `Page`, `Video`, `Question` | Post edited or poll counts refreshed, by its author only. A `Note` with `harmony:serverId` edits a channel message of a mirrored server, by its author on the server's host. A `Question` naming a message's poll held elsewhere sets its counts and end, from the poll's holder only. |
| `Update` | `Group`, channel types, `ChatThread`, group conversation | Mirrored server, channel, thread or group conversation updated |
| `Delete` | Post or message id, or a `ChatThread` | Soft-deleted, by its author. A channel message of a mirrored server is also deleted by that server's `Group`. A `ChatThread` is deleted by its creator, or in a mirrored server by that server's `Group`; in a server hosted here the creator deletes it only while it is unlocked and holds no one else's message, unless the creator holds **Manage Threads**; a mirrored server's thread is never deleted by this instance on its own. On a mirrored server a deleted thread's messages go with it when the `ChatThread` carries `harmony:withMessages: true`; with `false`, or without it (Harmony before 1.9.10), they stay in the channel, as on the host. A thread of a server hosted here takes its messages with it. |
| `Delete` | The actor itself | The remote account is marked deleted, follows in both directions are removed (no `Undo` is sent to it) and its posts soft-deleted. Its later activities are dropped. A local account is never affected. |
| `Like`, `EmojiReact`, `EmojiReaction` | Post or message | A `Like` with no emoji or a heart (❤, ♥) is a favourite. A `Like` with `_misskey_reaction` or `content`, and an `EmojiReact`, is a reaction and implies the favourite. |
| `Announce` | Post | Boost; the original is fetched when unknown |
| `Announce` | An embedded channel activity, from the `Group` of a mirrored server | See [Group relay](#group-relay) |
| `Announce` | An embedded `Create`, `Update` or `Delete`, from any other `Group` (FEP-1b12: Lemmy, PieFed, Mbin communities) | See [Community relays](#community-relays) |
| `Undo` | `Like`, `EmojiReact`, `EmojiReaction`, `Follow`, `Announce`, `Block`, embedded or by id | Reverted. The undone activity's actor must be the signer. |
| `Add` / `Remove` | Post, `target` a `featured` collection | Pin or unpin, by the post's author |
| `Add` / `Remove` | Channel types, `target` a Group | Channel or category of a mirrored server added or removed |
| `Add` / `Remove` | Message id, `target` a channel's `/pins`, from that channel's `Group` | Message pinned or unpinned on the copy; a pinned message the copy lacks is read with the channel's pins collection |
| `Update` | `harmony:MemberRoles`, from a mirrored server's `Group` | The member's roles on the copy replaced |
| `Remove` | Account, `target` a group conversation | Participant removed |
| `Remove` | Local account, `target` the `members` of a mirrored server's `Group`, from that `Group` | Membership removed, unless it was made after the `Remove`'s `published`. The account is told why: federation off (`harmony:reason: federation_closed`), or a kick or ban with its `summary`. |
| `Flag` | Local accounts and posts | A report owned by the sending domain, one per local account named. A Flag naming only posts is filed against their authors. At most 30 reports an hour per domain; a redelivered id is ignored. |
| `Block` | Local account | Block recorded; follows in both directions removed |
| `Move` | The actor, `target` the new account | Followers move (see [Account moves](#account-moves)) |
| `QuoteRequest` | Local post id, `instrument` the quoting post | `Accept` with a `QuoteAuthorization`, or `Reject` (see [Quote posts](#quote-posts)) |
| `harmony:VoiceCall*`, `harmony:VoiceChannelJoinAccept`, `harmony:VoiceChannelJoinReject` | | See [Voice](#voice) |
| `harmony:VoiceMemberMove`, `harmony:VoiceMemberDisconnect`, `harmony:VoiceMemberState` | A local account | From the `Group` of a mirrored server; see [Voice moderation](#voice-moderation) |

A chat server inbox (`/servers/<uuid>/inbox`) accepts:

| Activity | Effect |
|---|---|
| `Join` | Membership. A private server requires `harmony:inviteCode`, checked for expiry, use count and revocation and spent on success. Refused for suspended and banned accounts and accounts that moved from a banned one. Answered with `Accept` or `Reject`. |
| `Leave` | Membership removed. Accepted even with federation off for the server. |
| `Follow` | Of the Group: answered with the Group's `Reject`, with federation on or off |
| `Create` | A `Note` with `context` a channel URL of the server, or a `ChatThread`. The author must be an accepted, unbanned member with **Send Messages** in the channel, or **Send Messages in Threads** for a thread message and **Create Public Threads** or **Create Private Threads** for a new thread. A message naming a thread the host does not hold opens it as a stub and needs both (see [ChatThread](#chatthread)). In a forum, see [Forum channels](#forum-channels). A vote `Note` on a poll in the server's channels is a vote (see [Polls in messages](#polls-in-messages)), never a message, and is not relayed. |
| `Update` | Message edit by its author; a thread's change by its creator or by a member with **Manage Threads** in its channel (see [ChatThread](#chatthread)); channel, category or server changes by a member with **Manage Channels**; a `Question` with `closed` ends its poll, by the poll's author |
| `Delete` | Message deleted by its author or by a member with **Manage Messages** |
| `Like`, `EmojiReact`, `EmojiReaction` | Reaction, by a member with **Add Reactions** |
| `Add`, `Remove` | Channel or category, by a member with **Manage Channels**. `Remove` of a member: by the member themself, the host, or a member with **Kick Members** whose highest role is above the target's. |
| `Undo` | Of a `Join` (leave) or a reaction |
| `harmony:VoiceChannelJoin`, `harmony:VoiceChannelLeave` | See [Voice](#voice) |

With federation off for the server, everything except `Leave` is dropped, and a `Join` is answered with `Reject`. Turning federation off removes every member from another instance, each told by the Group's `Remove`; turning it on again brings nobody back. A kick or ban of a member from another instance is sent the same way. `Accept` and `Reject` sent to a server inbox are ignored. Accepted messages, edits, deletions, reactions and their removals are relayed to the other member instances (see [Group relay](#group-relay)). The inbox of a remote server's copy takes only that server's Group's relays and voice moderation activities.

### Community relays

A community on Lemmy, PieFed or Mbin is a `Group` a local account follows like any account (`Follow`, answered by the Group's `Accept`). The community relays what its members post, comment and edit as FEP-1b12 `Announce` activities, signed by the Group:

```json
{
  "type": "Announce",
  "actor": "https://lemmy.example/c/tech",
  "object": { "type": "Create", "actor": "https://lemmy.example/u/ann", "object": { "type": "Page", "id": "https://lemmy.example/post/7", "...": "..." } }
}
```

The Group's signature covers the `Announce`, not the member's activity, so the inner activity is processed as its origin serves it, as a [forwarded activity](#inbound-deliveries) is: a `Create` or `Update` with the object fetched from its id on the member's host and attributed to the member, a `Delete` once that host answers 404 or 410. An inner activity whose actor is the Group itself is taken as sent. A top-level post is also stored as the Group's boost, which puts it on its followers' home timelines; a comment is a reply under its post. Lemmy additionally sends a new or edited post as `Announce` of the `Page` itself, which is a boost: one account boosts one post once, so the post is boosted once either way.

Refused or dropped: relays from a Group no local account follows (accepted); votes (`Like`, `Dislike`), `Undo` and moderation (`Remove`, `Block`, `Lock`); a `Delete` by a moderator, whose object its host still serves; a channel message (`harmony:serverId`) or a direct post; a member on a blocked instance or suspended here. Replies written on this instance reach the post's author and the replier's followers, not the community.

## Objects

### Inbound posts

- `content` is HTML; without it, the `contentMap` entry of the object's language is read, else its first non-empty entry.
- `posts.language` is the first BCP 47 key of `contentMap`, else `language` as a tag or as Lemmy's `{ "identifier": "<tag>" }`; `und` names no language.
- An http(s) `context` (FEP-7888), a URL or an embedded collection's id, is kept as `posts.metadata.ap_context`; a local reply in a thread whose root named one carries it.
- `Article`, `Page` (Lemmy, Mbin, PieFed) and `Video` (PeerTube) lead with their `name` as a paragraph. A `Page`'s `Link` attachments (a link post) follow the body. Their `summary` is an excerpt, kept as the content warning only with `sensitive: true`. Content marked `mediaType: "text/markdown"` or `"text/plain"` is read as text. The post's `ap_type` is the object type. A `Video` is read as [PeerTube videos](#peertube-videos) describes.
- An attachment's `icon` (Mastodon's thumbnail of a video or audio file) is stored as its `preview_url`. An attachment whose `url` lists several `Link`s with a `video/*` or HLS media type keeps up to four of them, in order, as `sources`; a player tries them in that order.
- An actor's `icon` or `image` given as a list of `Image`s by size: the avatar is the narrowest at least 96 px wide, the banner the widest.

### PeerTube videos

A `Video` is recognised by its type, whatever host serves it. It is stored as a post from a `Create`, from a boost, and when its link is read: `https://<instance>/w/<shortUUID>` and `/videos/watch/<uuid>` both answer the `Video` to an ActivityPub `Accept`, and the post is stored once under the object's `id`.

| Read from | Stored as |
|---|---|
| `attributedTo`, a list of the account (`Person`) and the channel (`Group`) | The author is the first entry that is not a `Group`, on the object's host. The `audience`, the channel, is kept as `posts.metadata.ap_audience`. |
| `name`, `content` (`text/markdown`) | The title as a paragraph, then the description as text |
| `url`: `Link`s of `video/mp4` or `video/webm` (web videos) and one `application/x-mpegURL` playlist whose `tag` lists its fragmented MP4 files | One `Video` attachment with `sources` in play order: one MP4 file, then the playlist. The file carries picture and sound: a web video if the object has one, else a fragmented file; of several heights, the tallest at or under 720 px, else the shortest. A file carries a picture when its `attachment` lists an `ffprobe_codec_type` of `video`, or, without those, when its height is not 0: PeerTube's resolution 0 is an audio-only file, taken only when no file has a picture. Picture-only files beside an audio-only file keep sound and picture apart: only the playlist is a source. |
| `icon`, thumbnails by size | The widest is the attachment's `preview_url`, the player's poster |
| `duration` (`PT113S`) | The attachment's `duration` in seconds |
| `subtitleLanguage`: `{ identifier, name, automaticallyGenerated, url }`, `url` the WebVTT file or `Link`s of which the `text/vtt` one is the file | The attachment's `captions`: `{ lang, label, url }`, `auto: true` for an automatically generated one. An entry without a BCP 47 `identifier` or an http(s) WebVTT file is left out; 60 are kept. |
| `preview`: an `Image` whose `rel` lists `storyboard`, its `url` a `Link` with `width`, `height`, `tileWidth`, `tileHeight` and `tileDuration` (`PT1S`) | The attachment's `storyboard`: the image and its sizes, `tileDuration` in seconds. Tiles run in rows, left to right, one per `tileDuration` from 0. |
| `hasParts`, the chapters collection, on the object's host | The attachment's `chapters_url`. Its `hasPart` entries (`name`, `startOffset` in seconds) are read by the player on the first play or seek. |
| `url` of `text/html` | `posts.url`, the watch page. It is not repeated in the content. |
| `isLiveBroadcast: true`, or no file as above | No player: the widest `icon` as an image, and the watch page as a link after the body |

The post plays in Harmony's player from those files. Captions are `<track>` elements of the `<video>`, which is then `crossorigin="anonymous"`: a caption file on another host loads only under CORS, which PeerTube sends on its files. The player draws the picked track's cues itself, above its controls, and leaves them to the browser in picture in picture and the iOS system player. The storyboard and the chapters collection are read from the video's host, without cookies or referrer, like the video files. PeerTube's embed page (`embedUrl`) is not framed: a `Video` can name any host, and a frame would run that host's script inside the apps. Where HLS is native (WebKit), the `<video>` element's `<source>` list is `sources` with the playlist first. Elsewhere, with Media Source Extensions (Chromium, Firefox), the playlist plays through hls.js, its segments fetched from the first play: Chromium reads a fragmented MP4 given by URL to its end before the first frame, 207 MB for a 52-minute 720p video. A browser with neither, and a playlist hls.js cannot play, falls back to the `<source>` list. Firefox reads a fragmented file without a duration; the player takes the stored `duration`. Where every file is a playlist and neither plays it, the post shows the poster with a link to the watch page.

A `Video` stored before 1.9.10 holds its thumbnail and its page link. It is rewritten with its attachment the next time its counts are read from its origin, which happens when the post is shown: the document must have the stored `id`, be served from it and name the stored author. The page link's preview goes with the link, and `updated_at` is kept. A `Video` stored with its attachment but without the captions, storyboard or chapters its document now has gets them the same way; only `media_attachments` is rewritten. `npm run backfill-posts` in `federation-backend` re-reads every stored remote post at once, content and media.

Timelines, threads, profiles and chat messages draw the stored post with one component, so the video plays the same in each. A link to a video in a chat message is previewed as a fediverse post (`provider: "fediverse-post"`, `fediverse.platform` the NodeInfo software name of the link's origin), and the message shows the stored post with its actions. A link preview reads any post object through the same conversion as the inbox. Its card names the author only when the object was served from its own id, read there once when the link serves it from another URL, and that account is on the object's host.

What a local account's actions send to the video's instance, and what PeerTube does with them:

| Action | Sent | PeerTube |
|---|---|---|
| Reply | `Create` of a `Note` with `inReplyTo` the `Video` id, to the account's shared inbox, for a public or unlisted reply (see [Activities sent](#activities-sent)) | Fetches the `Note` from its `id` and stores it as a comment: `to` or `cc` must hold Public, `attributedTo` must be one actor on the `Note`'s host, `published`, `content` and `url` must be present. It answers with `ApproveReply`, which this instance ignores. |
| Favourite | `Like` of the `Video` id, to the account's inbox; removal is the `Undo` of that `Like` | Counts a like per account. An emoji reaction sends nothing more: PeerTube has no reactions and refuses `EmojiReact`, and the favourite a reaction implies is the `Like`. |
| Boost | `Announce` of the `Video` id, to the account's shared inbox | Validates it and records a share only when the announcer is a `Group` or an `Application`; a `Person`'s is dropped. |
| Quote | `Create` of a `Note` with `quote` the `Video` id, and a `QuoteRequest` | Neither is a comment or a known type; both are refused. The quote stands on this instance. |

### Note (post)

The `@context` is `https://www.w3.org/ns/activitystreams` plus Mastodon's status terms, FEP-044f and GoToSocial's interaction-policy vocabulary:

```json
{
  "sensitive": "as:sensitive",
  "Hashtag": "as:Hashtag",
  "toot": "http://joinmastodon.org/ns#",
  "Emoji": "toot:Emoji",
  "blurhash": "toot:blurhash",
  "quote": { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" },
  "quoteAuthorization": { "@id": "https://w3id.org/fep/044f#quoteAuthorization", "@type": "@id" },
  "quoteUrl": "as:quoteUrl",
  "quoteUri": "http://fedibird.com/ns#quoteUri",
  "misskey": "https://misskey-hub.net/ns#",
  "_misskey_quote": "misskey:_misskey_quote",
  "gts": "https://gotosocial.org/ns#",
  "interactionPolicy": { "@id": "gts:interactionPolicy", "@type": "@id" },
  "canQuote": { "@id": "gts:canQuote", "@type": "@id" },
  "automaticApproval": { "@id": "gts:automaticApproval", "@type": "@id" },
  "manualApproval": { "@id": "gts:manualApproval", "@type": "@id" }
}
```

With a focal point on an attachment, the context also maps `focalPoint` to `toot:focalPoint` as a list.

| Property | Value |
|---|---|
| `id` | `https://<domain>/posts/<uuid>` |
| `url` | `https://<domain>/@<username>/<uuid>`, the post's public page. Requested with an ActivityPub `Accept`, that URL answers the `Note`. |
| `attributedTo` | Author's actor id |
| `content` | HTML: `<p>` paragraphs, `<br>` line breaks, mentions as Mastodon h-cards (`<span class="h-card"><a class="u-url mention">`), hashtags linked to `/tags/<name>`, custom emoji as `:shortcode:`, links with `rel="nofollow noopener noreferrer"` |
| `contentMap` | `{ "<language>": content }` when the post has a language |
| `summary`, `sensitive` | Content warning; sensitive flag (always present) |
| `published`, `updated` | Creation time; last edit time on an edited post |
| `to`, `cc` | See below |
| `inReplyTo` | The parent's ActivityPub id |
| `tag` | `Mention` (`href` the stored actor id, `name` the handle), `Hashtag` (`href` `https://<domain>/tags/<name>`), `Emoji` |
| `attachment` | `Document` with `mediaType`, `url`, `name` (alt text, never the file name), `blurhash`, `focalPoint` |
| `likes`, `shares` | Collection with `totalItems` when the count is known, else its URL |
| `replies` | `/posts/<uuid>/replies` |
| `context` | FEP-7888: `https://<domain>/posts/<root uuid>/context`, the root being the post itself or its thread's root. A reply in a thread rooted at a remote post that named a `context` carries that one. Absent on a direct post: an inbound direct post to several accounts joins the group conversation its `context` names. |
| `interactionPolicy` | `{ "canQuote": { "automaticApproval": [...] } }`: Public for public and unlisted posts, the author's followers collection for followers-only posts, the author alone for direct posts |
| `quote`, `quoteUrl`, `quoteUri`, `_misskey_quote` | The quoted post's id, on a quote |
| `quoteAuthorization` | The stamp approving the quote, once there is one |

A quote's `content` ends with `<p class="quote-inline">RE: <a href="...">...</a></p>` for software that does not show quotes.

| Visibility | `to` | `cc` |
|---|---|---|
| Public | Public | Followers, mentioned accounts |
| Unlisted | Followers | Public, mentioned accounts |
| Followers only | Followers | Mentioned accounts |
| Direct | Mentioned accounts | None |

Inbound, visibility is read the same way: Public in `to` is public, Public in `cc` is unlisted, a followers collection without Public is followers-only, and anything else addressed is direct. Quotes are read from `quote`, then `quoteUrl`, `quoteUri` and `_misskey_quote`, and the `quote-inline` element is dropped from the content.

### Channel message Note

```json
{
  "id": "https://chat.example.com/servers/<server>/activities/<message>",
  "type": "Create",
  "actor": "https://chat.example.com/users/alice",
  "to": ["<actor ids of the receiving instance's members>"],
  "object": {
    "type": "Note",
    "id": "https://chat.example.com/messages/<message>",
    "attributedTo": "https://chat.example.com/users/alice",
    "content": "<p>Hello</p>",
    "harmony:rawContent": [{ "type": "text", "text": "Hello" }],
    "audience": "https://chat.example.com/servers/<server>",
    "context": "https://chat.example.com/servers/<server>/channels/<channel>",
    "harmony:channelName": "general",
    "harmony:channelType": "text",
    "harmony:serverId": "<server>",
    "harmony:serverName": "Example"
  }
}
```

`context` is the channel URL. Receivers match it against the channel's id, then by the channel UUID in its path; a member instance writes the URL with its own domain. Optional fields: `inReplyTo` (the replied-to message id), `updated`, `tag`, `attachment`, `harmony:threadId`, `harmony:parentMessageId`, `harmony:encrypted`, `harmony:voiceMessage` and `harmony:poll` (see [Polls in messages](#polls-in-messages)). A sticker is a `sticker` part in `harmony:rawContent` followed by its image as a `file` part with `stickerId`; see [Stickers](#stickers). Attachment URLs are capability links issued for the receiving instance:

```text
https://<domain>/api/federation/media/<path>?to=<receiving domain>&sig=<HMAC>
```

A link answers while that instance still receives the channel, with a redirect to a short-lived storage URL. Fetching it needs no signature.

A link to a Drive file of the sending instance (`https://<domain>/d/<token>`, or `https://<domain>/drive/file/<uuid>` from 1.8.11) carries the file under such a capability link while the file is shared with the channel or the channel's server, or, linked by its token, open to anyone with its link: a `file` part in `harmony:rawContent`, in place of a link that is the whole message and after the content otherwise, and an `attachment`. A link by file id carries a file open to anyone with its link only when it is also shared with the channel or its server. A file linked several ways is carried once. The capability link answers while that still holds and the receiving instance receives the channel, or, for a server share, has a member in the server; a public file's answers for any instance. A file a server share alone admits is not carried to an unsigned reader. A direct message `Note` carries public files linked by token only, as attachments, and only to a Harmony recipient: other software stores a copy of an attachment, so it receives the link alone. `content` keeps the link. A Drive link is a link, as on its own instance: its author needs no **Attach Files**. The host does not count such a `file` part, a `/media/u/` capability link with a `driveUrl` on the sender's host, as an upload. A member instance sends its Drive links' files to a server's host only when the host's `Group` carries `harmony:driveLinks: true` and the host's NodeInfo, read at most an hour before, names Harmony 1.9.10 or later: Harmony before 1.9.10 counts the part as an upload and refuses it from a member without **Attach Files**. To any other host the link leaves as a link.

The `file` part carries `driveUrl`: the link, `https://<sending domain>/d/<token>` or `https://<sending domain>/drive/file/<uuid>`, which a receiver shows once the file stops loading. A receiver keeps `driveUrl` only when it is such an `https` link on the sending instance's host, and drops it otherwise. Harmony before 1.9.10 ignores it.

### System notice Note

A join, leave, kick, ban, thread, or channel encryption notice has no author. The Group attributes it to itself and names the people in `harmony:system` by actor id:

```json
{
  "type": "Note",
  "id": "https://chat.example.com/messages/<message>",
  "attributedTo": "https://chat.example.com/servers/<server>",
  "content": "Bob joined the server",
  "context": "https://chat.example.com/servers/<server>/channels/<channel>",
  "harmony:system": { "type": "member_join", "subject": "https://other.example/users/bob" }
}
```

`harmony:system.type` is one of `member_join`, `member_leave`, `member_kick`, `member_ban`, `thread_created`, `channel_encryption_enabled`, `channel_encryption_disabled`, `channel_voice_encryption_enabled` and `channel_voice_encryption_disabled`; on a `Note` carrying `harmony:activitySession` it is `activity_started` or `activity_ended` (see [Play together](#play-together)). `subject` is the member the notice is about, `actor` the member who acted; `actorName` names an actor without an actor id (a bot or a relayed Discord member); `reason` is a kick's or ban's reason; `thread` and `threadName` name a thread. `content` is English text for readers without the extension.

The channel collection serves every notice. Join, leave, kick and ban notices are also delivered live as the Group's `Create`, with `harmony:serverId` and `harmony:channelName` on the `Note`. A receiver honours `harmony:system` only on a `Note` attributed to, or a `Create` sent by, the Group hosting the channel, never relayed; it stores the notice as a system row and resolves the actor ids to its own accounts. A `Note` from a host before 1.8.11 is attributed to the member and has no `harmony:system`.

### Bot, webhook and bridged message Note

A message no member wrote (a bot's, a channel webhook's, or a Discord or Matrix person's a bridge relays) has no actor of its own. The Group attributes it to itself and names the author in `harmony:author`:

```json
{
  "type": "Note",
  "id": "https://chat.example.com/messages/<message>",
  "attributedTo": "https://chat.example.com/servers/<server>",
  "content": "<p>Deploy finished</p>",
  "context": "https://chat.example.com/servers/<server>/channels/<channel>",
  "harmony:author": { "kind": "webhook", "id": "<webhook>", "name": "Deployer", "icon": "https://chat.example.com/avatars/deployer.png" }
}
```

`kind` is `bot`, `webhook` or `bridge`. `id` is the bot's or webhook's UUID on the host, or `discord:<user id>` for a bridged Discord member. `name` is at most 100 characters; `icon` is an `https` URL of at most 2048 characters, left out when the author has none; a bridged Discord member adds `source: "discord"`.

A bridged Matrix person is sent as `kind: "webhook"` with `source: "matrix"`, `bridgeId: "matrix:<Matrix ID>"` and an `id` of at most 128 characters (`matrix:<Matrix ID>`, or its first 63 characters, `:` and its SHA-256 in hex when longer). Harmony 1.9.8 and later reads it as a `bridge` author under `bridgeId`; Harmony 1.9.0 to 1.9.7, which accepts no other bridge than Discord, shows a webhook of that name and picture.

The channel collection serves these Notes, and the Group delivers each live as its `Create`, an edit as its `Update` and a removal as its `Delete`, with `harmony:serverId` and `harmony:channelName` on the `Note`. A receiver honours `harmony:author` only on a `Note` attributed to, or a `Create` or `Update` sent by, the Group hosting the channel, never relayed. It stores the message with no account as its author and shows it under `name` and `icon`; it drops `icon` unless it is `https`. A message naming a thread it lacks opens a stub thread with no creator (see [ChatThread](#chatthread)). A host before 1.9.0 does not send these messages.

### Direct message Note

A direct message is a `Create` of a `Note` with `id` `https://<domain>/messages/<uuid>`, `to` every participant, `directMessage: true`, `conversation` a `tag:` URI shared by the conversation, and `contentMap`. A group conversation adds `harmony:conversationType: "group"`, `harmony:conversationId` and `inReplyTo` the previous message, and lists local participants in `to` so the receiver can count the group. A line break in the text is `<br />`.

### Polls in messages

One instance holds a poll's tally: the instance hosting the server for a poll in a channel, the author's instance for a poll in a direct message. The poll's id is its message's id. Every other instance keeps a copy with the holder's counts and its own voters' answers.

A channel message `Note`, and a direct message `Note` to Harmony or to software not known, carries the poll as `harmony:poll`, a `Question`'s poll fields with the question as `name`:

```json
{
  "type": "Note",
  "id": "https://chat.example.com/messages/<message>",
  "content": "📊 Lunch?<br />1. Pizza<br />2. Soup",
  "harmony:rawContent": [{ "type": "text", "text": "📊 Lunch?\n1. Pizza\n2. Soup" }],
  "harmony:poll": {
    "type": "Question",
    "name": "Lunch?",
    "oneOf": [
      { "type": "Note", "name": "Pizza", "replies": { "type": "Collection", "totalItems": 2 } },
      { "type": "Note", "name": "Soup", "replies": { "type": "Collection", "totalItems": 1 } }
    ],
    "endTime": "2026-11-06T12:00:00.000Z",
    "votersCount": 3
  }
}
```

`anyOf` replaces `oneOf` for a poll taking several answers; `closed`, the close time, is present once it ended. 2 to 10 answers of at most 100 characters and a question of at most 300; a poll outside these is kept as its text. `content` and `harmony:rawContent` spell the poll out as text, which Harmony before 1.9.3 shows. A direct message to software known not to be Harmony is a `Question` with these fields and the question as `content`, as Mastodon sends a poll.

A vote is Mastodon's: a `Create` of a `Note` with `name` the answer and `inReplyTo` the poll's id, no `content`, one per answer, to the holder alone (the `Group` inbox for a channel poll). It is final: a single-choice poll takes one answer per account, a multiple-choice poll each answer once, and none after the end. The voter views the channel (and its history back to the message), or is a participant of the conversation, and is not blocked by the author. Accepted votes and the end reach the copies as the holder's `Update` of a `Question` with the poll's id and its fields; no document names who voted. The author ends their channel poll held by the host with an `Update` of a `Question` carrying `closed`, to the `Group` inbox.

A copy of a server takes polls only when the `Group` publishes `harmony:polls: true`. Harmony before 1.9.3 keeps a poll on the instance it was posted on, and shows other instances' polls as text.

### Stickers

A message holds at most one sticker. In `harmony:rawContent` it is two parts:

```json
[
  { "type": "sticker", "id": "<sticker uuid>", "url": "https://<storage>/stickers/server/<server>/<uuid>.png",
    "name": "Cat wave", "description": "A cat waving", "width": 160, "height": 120, "mimeType": "image/png" },
  { "type": "file", "fileType": "image", "url": "<the same url>", "fileName": "Cat wave",
    "altText": "A cat waving", "stickerId": "<sticker uuid>", "width": 160, "height": 120, "mimeType": "image/png" }
]
```

The image part is also a `Document` attachment whose `name` is the description. Harmony before 1.9.2 stores both parts and shows the image; non-Harmony software reads the attachment. A direct message `Note`, which has no `harmony:rawContent`, names the sticker in `harmony:sticker` (`id`, `url`, `name`, `description`, `width`, `height`, `mediaType`) beside the attachment, and a receiver on 1.9.2 or later rebuilds the two parts from the attachment at that `url`.

Inbound, a receiver keeps the first well-formed sticker part (string `id` of 1 to 200 characters, `http` or `https` `url` of at most 2048, `name` cut to 30 and `description` to 300 characters, neither empty), marks it with `domain`, the sender's host unless the part names another, and turns the image of any other sticker into a plain image. A sticker part without its image renders nothing on Harmony before 1.9.2.

### ChatThread

`type: "ChatThread"`, `id` `https://<domain>/threads/<uuid>`, `name`, `context` (channel id), `inReplyTo` (parent message id), `attributedTo`, `published`, `updated`, `archived`, `locked`, `autoArchiveDuration` (minutes), `messageCount`, `memberCount`, `lastMessageAt`, and `harmony:serverId`, `harmony:channelName`, `harmony:channelId`, `harmony:standalone` (a thread started without a parent message), `harmony:appliedTags` (the ids of a forum post's tags, at most 5, in order; `[]` outside a forum) and `harmony:pinned` (the forum's pinned post). A receiver leaves a thread's tags and pin as they are when the properties are absent, and drops tag ids its copy of the forum does not hold.

A thread no account opened (a bot's, a channel webhook's, a bridged person's) is `attributedTo` its server's `Group` and names its opener in `harmony:author`, as that Group's messages do (see [Bot, webhook and bridged message Note](#bot-webhook-and-bridged-message-note)); only the Group sends one.

A thread of a server is changed by its creator, or by the server's `Group`, whose `Update` carries the host's state of the thread, a moderator's lock or pin included. A member instance applies a `Group`'s `Create` or `Update` for a thread of that Group's server as sent: the `Create` of a thread another member instance opened stores it for its `attributedTo`, who must be a member of the server, and the `Create` of the Group's own thread stores it with no creator. A member instance sends nothing back for a change it applied.

The host gives an `Update` from another instance what its own members get. Its signer is the thread's creator or a member holding **Manage Threads** in the thread's channel. `locked` changes only with **Manage Threads**: without it the stored lock stays and the rest of the `Update` applies, and a locked thread takes no change at all. `messageCount` and `memberCount` are not read. The same holds for a `Create` its creator sends again, and a thread opens unlocked unless its creator holds **Manage Threads**. The host's AutoMod judges a new `name`, a post's title included, as an edit by the signer: a blocked name keeps the one stored, "Thread" for a post that opens with it, and the rest of the activity applies.

`lastMessageAt` is stored no later than the time of receipt, and only for a thread whose messages the receiver does not hold: a thread holding messages keeps the time of its newest one.

A message can arrive before its thread: sent first, relayed first, or sent to an instance that joined after the thread opened. The receiver stores it under a stub thread carrying the id in `harmony:threadId` and the message's author as creator (no creator for a post of a forum the receiver hosts, see [Forum channels](#forum-channels)); the parent is the message `harmony:parentMessageId` names when the channel holds it and it may parent the thread, else a "started a thread" notice. A message may parent a thread when it parents no other thread and is not another thread's notice; in a forum, only the post's own notice parents it. The same holds for the `inReplyTo` of a `ChatThread`: one naming another parent claims a stub without moving it, and opens a new thread only as a standalone one. The stub is named "Thread" until the message is stored and by the message's text after. A stub whose first message is refused is removed. The thread's `Create` claims the stub and gives it its name, tags and creator. So does the `Group`'s `Create` or `Update`, also for a stub a sender before 1.9.10 named under its own host; and a member instance reads a thread its host named from the thread's `id`, signed as a local member, when it opens the stub.

### QuoteAuthorization

```json
{
  "type": "QuoteAuthorization",
  "id": "https://chat.example.com/users/alice/quote_authorizations/<uuid>",
  "attributedTo": "https://chat.example.com/users/alice",
  "interactingObject": "<the quoting post>",
  "interactionTarget": "https://chat.example.com/posts/<uuid>"
}
```

## Quote posts

Harmony implements FEP-044f in both directions.

- **Quoted side.** A `QuoteRequest` names the quoted post as `object` and the quoting post as `instrument`. When `instrument` is embedded, its `attributedTo` must be the request's actor. The answer comes from the quoted post's author and is automatic, by the `canQuote` policy. Public and unlisted posts: anyone. Followers-only: accepted followers. Direct: nobody but the author. An account the author blocks: never. An `Accept` embeds the request and carries `result`, the stamp URL; a `Reject` embeds the request.
- **Notification.** A stored quote of a local account's post notifies that account: a quote written here, or one received in a `Create` whose object names the post in `quote`, `quoteUrl`, `quoteUri` or `_misskey_quote`. A `QuoteRequest` alone notifies nobody. Not notified: a self-quote, a direct quote, a quote that replies to the quoted post or mentions its author (the reply or mention notifies instead), and a followers-only quote by an account the quoted author does not follow.
- **Quoting side.** A quote of another account's remote post is sent as a `Create`, followed by a `QuoteRequest` with id `<note id>#quote-request` to the quoted author's inbox. An `Accept` whose `result` is on the responder's host is stored, and the quote is sent again as `Update` with `quoteAuthorization`. A quote of a local post by another account carries a stamp issued locally. A self-quote carries none.

## Account moves

Harmony sends `Move` in the shape Mastodon sends it: `{ "type": "Move", "id": "<actor>#moves/<uuid>", "actor": "<actor>", "object": "<actor>", "target": "<new actor>" }`. The moved actor carries `movedTo`, and the new actor lists the old one in `alsoKnownAs`.

An inbound `Move` is accepted when all of these hold:

- It is signed by its `actor`, and `object` equals `actor`.
- The `target` is fetched fresh, lists the actor in `alsoKnownAs`, has no `movedTo` of its own, is not suspended, and is not on a blocked instance.
- The actor has not moved to a different target within the last 30 days.

Local followers of the old account then follow the target. A chat server host carries a member's membership, roles and nickname over when the new account joins, and refuses the `Join` if the old account is banned.

## Invites

A private chat server is joined by invite. Harmony resolves an invite link `https://<host>/invite/<code>` by fetching `https://<host>/api/federation/invites/<code>`. Unknown codes answer 404; expired, used-up or revoked codes answer 410.

```json
{
  "code": "abc123",
  "expiresAt": null,
  "maxUses": 0,
  "uses": 3,
  "instanceRules": [],
  "createdBy": { "username": "alice", "displayName": "Alice", "avatar": "https://..." },
  "server": {
    "id": "https://chat.example.com/servers/<uuid>",
    "serverId": "<uuid>",
    "name": "Example",
    "description": "",
    "icon": null,
    "banner": null,
    "memberCount": 42,
    "onlineCount": 7,
    "rules": [],
    "channels": [
      { "id": "https://chat.example.com/servers/<uuid>/channels/<channel>", "localId": "<channel>", "name": "general", "type": "text", "category": null, "categoryId": null, "order": 0, "description": null }
    ],
    "inbox": "https://chat.example.com/servers/<uuid>/inbox"
  }
}
```

The preview lists only what `@everyone` can view. Before showing it, the resolving instance fetches `server.id` and requires a `Group` on the same host as the invite, with its inbox on that host. The `Join` then carries `harmony:inviteCode`, and the host checks the code again.

`onlineCount` counts members whose presence is not offline; hosts before 1.9.4 leave it out. A server closed to other instances answers 403 with `"code": "federation_disabled"`.

An invite link in a message shows as the server's card when the link's host names `harmony` as its software in NodeInfo. The instance storing the message reads this answer for the link's preview (provider `harmony-remote-invite`): the server's name, icon, description, counts and `id`, and the host's NodeInfo `nodeName` and `icon` for the line under the button. The card reads the answer again through the viewer's own instance, cached for a minute.

## Voice

Voice media goes through LiveKit, not ActivityPub; the activities exchange tokens.

**Voice channels.** A member's instance sends `harmony:VoiceChannelJoin` to the Group inbox with a join id it minted. The host checks membership and channel permissions and answers with `harmony:VoiceChannelJoinAccept`: `actor` the server owner, `object` the join id, `result` a `harmony:VoiceToken` (`livekitUrl`, `token`, `roomName`, `expiresAt`, four hours ahead). Otherwise it answers `harmony:VoiceChannelJoinReject`: `actor` the instance actor, `object` the join id, `reason` text shown to the joining account. The reason says nothing of which check failed, with one exception: a member otherwise admitted to a channel whose voice is end-to-end encrypted is told that, since no key crosses instances and nothing the member can do changes the answer. The check runs last, so nobody else learns the channel's state. The answer is delivered once, to an inbox on the joining actor's host, and only the instance the join was sent to can answer it. Hosts before 1.9.5 send no refusal; the joining client gives up after 20 seconds.

**Direct-message calls.** The caller's LiveKit hosts the room `federated-dm-<conversation uuid>-<milliseconds>`.

1. The caller's instance delivers `harmony:VoiceCallInvite` with a `harmony:VoiceCall` object (`callType` `voice` or `video`, `conversationId`, `livekitUrl`, `roomName`). It rings for 60 seconds.
2. The callee's instance rings its account only for a conversation it shares with the caller, with no block either way.
3. On accept, the callee's instance sends `POST /api/livekit/federated-token` to the caller's origin with `{ "actorId": "<callee>", "roomName": "<room>", "roomType": "dm_call" }`, signed with the callee's key. The caller's instance grants a token when `actorId` is the signer, the signer is the recipient of a live call for that room, and the signer is in the conversation. The answer is `{ "token", "wsUrl", "roomName", "identity" }`.
4. The callee's instance delivers `harmony:VoiceCallAccept`. `harmony:VoiceCallReject` and `harmony:VoiceCallAccept` are accepted only from the call's remote recipient, `harmony:VoiceCallEnd` only from the other party.

With `ALLOW_FEDERATED_VOICE=false`, an instance ignores call invites, refuses federated call tokens, and answers a voice channel join with `harmony:VoiceChannelJoinReject`.

### Voice moderation

**Mute Members**, **Deafen Members** and **Move Members** decide alone, as in Discord: role order does not apply, and a holder acts on any member, the owner and themself included. A server mute or deafen lasts across leaving and rejoining voice and ends with membership. When permissions change (a role's permissions, a member's roles, a channel override, the owner), the host updates the connected participants at once: a participant who lost **Speak** or **Video** loses that source in LiveKit, one who lost **Connect** or **View Channel** is removed.

A member on another instance hears of moderation from the server's Group. The host sends, signed with the Group's key, to the member instance's copy of the server (`https://<instance>/servers/<uuid>/inbox`):

```json
{
  "@context": ["https://www.w3.org/ns/activitystreams", { "harmony": "https://mony.lol/ns#" }],
  "id": "https://chat.example.com/servers/<server>/voice-moderation/<uuid>",
  "type": "harmony:VoiceMemberMove",
  "actor": "https://chat.example.com/servers/<server>",
  "to": ["https://other.example/users/bob"],
  "object": "https://other.example/users/bob",
  "origin": "https://chat.example.com/servers/<server>/channels/<channel left>",
  "target": "https://chat.example.com/servers/<server>/channels/<channel to join>",
  "harmony:reason": "moved"
}
```

| Type | Properties | Meaning |
|---|---|---|
| `harmony:VoiceMemberMove` | `origin`, `target` | The member is out of `origin` and admitted to `target` for 120 seconds without **Connect**. Their client joins `target`, fetching its token from the host as for any join. |
| `harmony:VoiceMemberDisconnect` | `origin`, `harmony:reason` | The member is out of voice: `disconnected` by a moderator, `timed_out`, `removed` from the server, or `revoked`, having lost **Connect** or **View Channel** |
| `harmony:VoiceMemberState` | `harmony:serverMuted`, `harmony:serverDeafened` | The member's server mute and deafen, sent when either changes |

A move and a disconnect are delivered once and retried for a short while, since the move's admission expires; a state change is retried as any delivery. Channels are named by their id under the Group. This is not ActivityPub's `Move`, which migrates an account.

A receiver accepts them only from the Group of a server it mirrors (`servers.ap_id`, exact, the signing key the Group's), for an account of its own that is an accepted member of its copy, naming voice channels of that copy. It refuses anything else and stores nothing. It tells the member's client as the host tells its own: a move or disconnect as `voice:moved` on the member's user channel, a state stored in the copy, where the copy's rosters and the member's controls read it. Harmony before 1.8.4 ignores them.

## Bot commands

A bot's slash commands run on the instance hosting its server. A member of another instance lists and runs them through their own instance, which asks the host; the host answers that member as it answers its own, with the member's permissions there.

**On the host**, signed by the member's actor (the body's `actor` must be the signer):

- `POST /api/federation/bot-commands/list` `{v: 1, actor, channel, thread?}` answers `{v, commands}`: each command's `id`, `name`, `description`, `options` and `bot` (`id`, `username`, `display_name`, an absolute `avatar_url` or `null`), as the host's own app lists them.
- `POST /api/federation/bot-commands/invoke` `{v: 1, actor, channel, thread?, command, path, options}` answers `{v, id, respondInMs, expiresInMs}`. A `USER` option is an actor URL; the host reads its profile of that account, and refuses one it holds none of with `BOT_COMMAND_INVALID_OPTION:<name>`.

`channel` is the channel's URL under its `Group` (`https://<host>/servers/<server>/channels/<channel>`); `thread` is the thread's `id` (its `ap_id`, or `https://<instance>/threads/<uuid>` on the instance that opened it). Refusals are `{error}`: `BAD_REQUEST`, `UNSUPPORTED_VERSION` and `BOT_COMMAND_INVALID_OPTION[:name]` with 400, `SIGNATURE` with 401, `FEDERATION_OFF`, `NOT_FOUND` and every other `BOT_COMMAND_<code>` of the host with 403, `RATE_LIMITED`, `BOT_COMMAND_RATE_LIMITED:<s>` and `BOT_COMMAND_SLOWMODE:<s>` with 429.

**The answer.** Each change of the interaction's status, error, replies or answering message goes to `POST https://<member's instance>/api/federation/bot-commands/interaction`, signed by the server's `Group`, as `{v: 1, actor: <Group>, interaction}`: `id`, `server`, `channel`, `actor` (the member), `bot`, `command`, `status`, `error`, `ephemeral`, `response` (the answering message's `https://<host>/messages/<uuid>`, or `null`), `replies` (each `id`, `content` as `harmony:rawContent` carries a message's, `created_at`, `edited_at`), `respondInMs`, `expiresInMs` and `revision`, which grows with every change. The receiver takes it only for an interaction it started, from the `Group` of the server it belongs to, and keeps the highest revision; an older one is answered 202 and changes nothing. A failed delivery is retried as any other.

**The public answer** is the bot's channel message, sent by the `Group` as every bot message is. Its `Note` carries `harmony:interaction` `{id, name, actor, followup?}`: the interaction, the command as typed, and the invoker's actor URL. A receiver heads the message `<invoker> used /<name>` with the account it holds for `actor`, and `Someone used /<name>` without one.

The member's instance asks only a host whose NodeInfo names Harmony 1.9.10 or later, and reads a host answering 404 as one that has no bot commands across instances. `/instance-info` lists `bot-commands-federation` among its capabilities.

## Play together

Play together sessions (games such as DrawinPhone) run on one instance, the host: a channel's on the instance of its server, a direct or group conversation's on the instance of its starter. Players of other instances connect to the host's relay, a WebSocket, with a ticket their own instance asks the host for. Every player runs their own instance's copy of the app; no instance sends another code.

**The session object.** Notices, ticket answers and start answers carry `harmony:activitySession`:

```json
{
  "type": "harmony:ActivitySession",
  "id": "https://chat.example.com/activities/sessions/<session>",
  "v": 1,
  "app": { "id": "drawinphone", "name": "DrawinPhone", "builtin": true, "version": null, "entrySha256": null, "minPlayers": 2, "maxPlayers": 16 },
  "context": "channel",
  "status": "active",
  "startedAt": "2026-12-01T10:00:00.000Z",
  "startedBy": "https://chat.example.com/users/alice",
  "players": ["https://chat.example.com/users/alice", "https://other.example/users/bob"],
  "playerCount": 2,
  "relay": { "url": "wss://chat.example.com/api/federation/activities/socket", "versions": [1] },
  "web": "https://chat.example.com"
}
```

`id` holds the session's UUID, the same on every instance. `context` is `direct`, `group`, `channel` or `voice`. `app.version` and `app.entrySha256` (hex SHA-256 of its script) are an installed package's, `null` on a built-in. `players` names at most 16 actors connected now; `playerCount` counts them all. An ended session has `status: "ended"`, `endedAt`, `durationSeconds`, `played` (at most 16 actors) and `playedCount`, and no players. `relay.versions` lists the relay protocol versions the host speaks. `web` is the origin of the host's web app, whose `/activities/index.json` names the version of each built-in. A receiver takes the object only when `id` and `relay.url` are on the sender's host; it takes `web` only on that host, a subdomain or a parent domain of it.

**Notices.** The host sends the session's system row as a `Note` with `id` `https://<host>/messages/<uuid>` (kept across instances), `harmony:system` `{ type: "activity_started" | "activity_ended", actor: <starter> }` and the session object, `content` English text ("started DrawinPhone", "played DrawinPhone"). The start goes out as a `Create`, every later notice as an `Update` of the same `Note`: player changes at most every 20 seconds, a refresh every 5 minutes, the end at once.

- **Channel:** attributed to and sent by the server's `Group`, with `context`, `harmony:serverId`, `harmony:serverName` and `harmony:channelName`, to each instance whose accepted members can all view the channel. A receiver takes it only from the `Group` hosting the channel, never relayed.
- **Direct and group conversations:** attributed to and sent by the starter, as a direct message `Note` (`directMessage`, `to`, `conversation`, and for a group `harmony:conversationType` and `harmony:conversationId`), to each remote participant on Harmony or on software not yet known. A receiver takes it only from the starter, into a conversation it already holds with a local recipient who takes direct messages from the starter; it never opens a conversation.

A session id stays bound to the host, conversation or channel of its first notice; a newer start from the same host in the same place ends the older one. A receiver counts a session unheard of for 12 minutes as ended. Harmony before 1.9.9 drops a channel notice (its `harmony:system` type is unknown there) and shows a direct one as a message of the starter.

**Tickets.** `POST /api/federation/activities/ticket`, signed by the player's actor (draft-cavage or RFC 9421; `actor` must be the signer):

```json
{ "v": 1, "actor": "https://other.example/users/bob", "session": "<session>", "relay": [1] }
```

The host admits the player as it admits its own members (participant of the conversation; in a channel member, view, not timed out, and **Send Messages**, or for a voice channel a place in its call), and refuses a suspended account, a blocked instance and, in a channel, a server with federation off. The answer:

```json
{ "v": 1, "ticket": "hat1.<payload>.<mac>", "expiresAt": 1764583200000,
  "activitySession": { "…": "the session object" },
  "notice": { "id": "https://chat.example.com/messages/<message>", "published": "2026-12-01T10:00:00.000Z" } }
```

The ticket is opaque to the player's instance. It opens that session for that player for 10 minutes and can be used again until then; the client sends it in the relay's `hello` and a fresh one in `auth` every 5 minutes. The relay checks every connected player again every 30 seconds.

**Starts.** `POST /api/federation/activities/start`, signed the same way, `{ "v": 1, "actor", "channel": "https://<host>/servers/<server>/channels/<channel>", "app": "<app id>", "relay": [1] }`, starts the app in a text or voice channel of a server hosted there, as the host's profile of the actor. The answer is a ticket answer plus `existing: true` when a session already ran there. A member of another instance starts at most 6 sessions in 10 minutes, and members of one instance at most 30 together. Direct and group conversations are never started on another instance.

**Errors.** `{ "error": <code> }`: 400 `BAD_REQUEST`, `UNSUPPORTED_VERSION` (no relay or federation version in common); 401 `SIGNATURE`; 403 `FEDERATION_OFF`, `NOT_FOUND`, `ENDED`, `CANNOT_SEND`, `MEMBER_TIMED_OUT`, `CHANNEL_TYPE`, `ACTIVITY_APP_UNAVAILABLE`, `ACTIVITY_CONTEXT_UNSUPPORTED`; 429 `RATE_LIMITED` (20 a minute per actor, 600 per instance), `ACTIVITY_RATE_LIMITED`. A host before 1.9.9 answers 404.

**Apps.** A player's instance plays a built-in of the same id when its version equals the host's (or the host's catalog does not name it), and an installed package only when it holds one of the same id and entry SHA-256. The relay names each member by `actor` and `instance` beside its id on the host.

With `ALLOW_FEDERATED_ACTIVITIES=false`, an instance refuses tickets and starts (`FEDERATION_OFF`), removes connected players of other instances at the next check, asks no other instance for tickets and sends and takes no notices.

## Extension properties

Harmony's extension properties and types share one namespace, `https://mony.lol/ns#`, bound to the prefix `harmony` in an inline `@context` entry of every document and activity that carries them. Harmony does not serve it as a JSON-LD document, and reads its extension properties by their compact `harmony:` names, not by JSON-LD expansion.

Harmony before 1.8.12 binds the prefix to `https://har.mony.lol/ns#` in `Person` actors and to `https://harmonyapp.dev/ns#` in Group actors, channels, channel messages, threads, `Join` and server-originated activities, and names the context URLs `https://harmony.social/ns/voice` (voice activities) and `https://harmony.social/ns/extensions` (group conversation `Update` and `Remove`). Harmony controls neither of the last two domains, never fetches those URLs, and its receivers read none of these namespaces.

| Property or type | On | Value |
|---|---|---|
| `harmony:profileColor` | `Person` | Accent colour as a CSS hex string |
| `harmony:customStatus` | `Person` | Custom status: `text`, `emoji`, `emoji_url` (absolute), `expires_at` |
| `harmony:type` | `Group` | `"ChatServer"` for a chat server, `"harmony:GroupConversation"` for a group conversation object |
| `harmony:ChatServer` | `Group` in an `Update` | `true` |
| `harmony:memberCount` | `Group`, directory items | Accepted members |
| `harmony:public` | `Group`, `Group` in an `Update`, directory items | `true` for a server anyone may join without an invite |
| `harmony:federationEnabled` | `Group`, directory items | Whether the server accepts members from other instances |
| `harmony:category` | Directory items | The server's Discover category |
| `harmony:directory` | Instance actor (`Application`) | The [server directory](#server-directory) URL, `@type: @id` |
| `harmony:channels` | `Group` | Channel and category entries |
| `harmony:roles`, `harmony:Role` | `Group` | The server's roles; see [Group (chat server)](#group-chat-server) |
| `harmony:emojis` | `Group` | The server's custom emojis as `toot:Emoji`; see [Group (chat server)](#group-chat-server) |
| `harmony:crossServerEmojis` | `Group`, `Group` in an `Update` | Whether members may use the server's custom emojis in other servers |
| `harmony:pins` | `harmony:channels` entries | The channel's pins collection, its `totalItems` and newest pin time |
| `harmony:encryption` | `harmony:channels` entries, channel document, channel `Add` and `Update` objects | `{ messages, voice }`, end-to-end encrypted on the host; absent when neither |
| `harmony:private` | `harmony:channels` entries, channel document, channel and category `Add` and `Update` objects | `true` when `@everyone` cannot view it; absent otherwise |
| `harmony:forum` | `harmony:channels` entries, channel document, channel `Add` and `Update` objects | The channel is a forum: `{ sort, layout, requireTag, defaultReaction, tags }`; see [Forum channels](#forum-channels) |
| `harmony:pinnedAt` | `Note` in a pins collection | When the message was pinned |
| `harmony:memberRoles` | Members collection page | `{ member, roles }` per member holding a role |
| `harmony:MemberRoles` | `Update` object | `member` and all of its `roles` |
| `harmony:instanceRole` | `Person` | `"admin"` or `"moderator"` on its own instance |
| `harmony:TextChannel`, `harmony:VoiceChannel`, `harmony:Category` | Channel entries, `Add`/`Update`/`Remove` objects | Channel and category types |
| `harmony:inviteCode` | `Join` | Invite code for a private server |
| `harmony:rawContent` | Channel message `Note` | The message as Harmony message parts (text, mentions, emoji, hashtags, links, files, stickers). Receivers re-derive mention locality, drop file storage paths and drop poll parts. Without it, `content` is used. |
| `harmony:poll` | Channel message and direct message `Note` | The message's poll: `name` and a `Question`'s poll fields; see [Polls in messages](#polls-in-messages) |
| `harmony:polls` | `Group` | `true` when polls in its channels federate |
| `harmony:driveLinks` | `Group` | `true` when the host takes a Drive link's `file` part as a link (1.9.10) |
| `harmony:channelName`, `harmony:channelType` | Channel message `Note` | Channel name; `"text"` |
| `harmony:serverId`, `harmony:serverName` | Channel message `Note`, `ChatThread` | The host's server UUID; server name. A channel message also names the Group's id in `audience` ([FEP-1b12](https://codeberg.org/fediverse/fep/src/branch/main/fep/1b12/fep-1b12.md)), from the host and from a member's instance alike |
| `harmony:threadId`, `harmony:parentMessageId` | Channel message `Note` | The thread's id and the thread's parent message id, for a message in a thread. Harmony before 1.9.10 names a thread another instance opened under the sending host, with the same UUID |
| `harmony:encrypted` | Channel message and direct message `Note` | `true` for end-to-end encrypted content, which receivers cannot decrypt |
| `harmony:voiceMessage` | Channel message `Note` | `{ duration, waveform }` of a voice message |
| `harmony:sticker` | Direct message `Note` | The message's sticker; see [Stickers](#stickers) |
| `harmony:system` | System notice `Note` | `{ type, subject, actor, actorName, reason, thread, threadName }`; see [System notice Note](#system-notice-note) |
| `harmony:activitySession`, `harmony:ActivitySession` | System notice `Note`, direct message `Note` | A play together session; see [Play together](#play-together) |
| `harmony:author` | Bot, webhook and bridged message `Note`; `ChatThread` no account opened | `{ kind, id, name, icon, source, bridgeId }`; see [Bot, webhook and bridged message Note](#bot-webhook-and-bridged-message-note) |
| `harmony:conversationType`, `harmony:conversationId` | Direct message `Note`, group conversation object | `"group"`; the sender's conversation UUID |
| `harmony:updateType` | Group conversation `Update` | `name`, `icon` or `icon_removed` |
| `ChatThread` (`harmony:ChatThread`) | Thread object | A thread; `autoArchiveDuration`, `messageCount`, `memberCount`, `lastMessageAt` map to `harmony:` terms |
| `harmony:channelId`, `harmony:standalone` | `ChatThread` | Channel UUID; `true` for a thread without a parent message |
| `harmony:appliedTags`, `harmony:pinned` | `ChatThread` | A forum post's tag ids; `true` for the forum's pinned post |
| `harmony:withMessages` | `ChatThread` of a thread `Delete` | `true`: the thread's messages are deleted with it; `false`: they stay in the channel (a thread that went with its parent message). Sent from 1.9.10; a receiver keeps the messages unless it is `true` |
| `harmony:autoArchived` | `ChatThread` with `archived: true` | `true` when the inactivity timer closed the thread, `false` when a person did. A receiver lists an idle-closed forum post with the open ones. Absent from Harmony before 1.9.10; the receiver then reads a close made after the thread's idle window as an idle one |
| `harmony:VoiceCallInvite`, `harmony:VoiceCallAccept`, `harmony:VoiceCallReject`, `harmony:VoiceCallEnd` | Activity types | Direct-message calls |
| `harmony:VoiceChannelJoin`, `harmony:VoiceChannelLeave`, `harmony:VoiceChannelJoinAccept`, `harmony:VoiceChannelJoinReject` | Activity types | Voice channels |
| `harmony:VoiceMemberMove`, `harmony:VoiceMemberDisconnect`, `harmony:VoiceMemberState` | Activity types | Voice moderation of a member |
| `harmony:reason` | `harmony:VoiceMemberMove`, `harmony:VoiceMemberDisconnect` | `moved`, `disconnected`, `timed_out`, `removed` or `revoked` |
| `harmony:serverMuted`, `harmony:serverDeafened` | `harmony:VoiceMemberState` | The member's server mute and server deafen |
| `harmony:VoiceCall`, `harmony:VoiceChannel`, `harmony:VoiceToken` | Voice objects | Call, channel and token objects |

Harmony also writes and reads terms from other software: Mastodon's `Emoji`, `blurhash`, `focalPoint`, `sensitive`, `alsoKnownAs` and `movedTo`; Misskey's `_misskey_reaction`, `_misskey_quote` and the `emojis` map; Fedibird's `quoteUri`; litepub's `EmojiReact`; GoToSocial's `interactionPolicy`, `interactingObject` and `interactionTarget`; and `directMessage` on direct messages.

## FEPs

| FEP | Use |
|---|---|
| [FEP-044f](https://codeberg.org/fediverse/fep/src/branch/main/fep/044f/fep-044f.md) | Quote posts and quote approvals, sent and received: `quote`, `quoteAuthorization`, `QuoteRequest`, `QuoteAuthorization`, `interactionPolicy.canQuote` |
| [FEP-c0e0](https://codeberg.org/fediverse/fep/src/branch/main/fep/c0e0/fep-c0e0.md) | Emoji reactions as `EmojiReact`, sent to software outside the Mastodon and Misskey families and other than PeerTube, and received from any |
| [FEP-1b12](https://codeberg.org/fediverse/fep/src/branch/main/fep/1b12/fep-1b12.md) | Group federation: chat servers relay their members' channel activities ([Group relay](#group-relay)); communities of other software are followed and their relays received ([Community relays](#community-relays)) |
| [FEP-7888](https://codeberg.org/fediverse/fep/src/branch/main/fep/7888/fep-7888.md) | `context` on local posts, served as the thread's `OrderedCollection`; a remote root's `context` kept and carried by local replies |
| [FEP-2c59](https://codeberg.org/fediverse/fep/src/branch/main/fep/2c59/fep-2c59.md) | Received only: a remote actor's `webfinger` property starts the check that confirms its canonical handle. Harmony's own actors do not publish it. |

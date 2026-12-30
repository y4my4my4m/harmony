# Changelog

All notable user-facing changes to Harmony will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **See who is in voice from the server list.** A speaker in the bottom-left corner of a server's
  icon, or of a collapsed folder holding it, shows that someone is in one of its voice channels you
  can see, as on Discord; hovering the icon lists who is in which channel. It appears and goes as
  people join and leave, for every server you are in. On a server hosted on another instance it
  shows that instance's members in voice, and you.
- **Captions, frame previews and chapters on PeerTube videos.** The player's **CC** button lists
  the video's subtitle languages, auto-generated ones marked, with **Off**; the captions sit above
  the controls, follow the video into the media viewer and full screen, and the language you pick is
  turned on for the next video that has it. **C** turns them on and off. Pointing at the seek bar
  shows the frame at that time, and a video with chapters has them cut into the seek bar and named
  above it. Videos already in your feed get them the next time they are shown.
- **Pinned messages in direct messages.** The header of a direct message or group has the pin button
  channels have, with the number of pins; on a phone it is in the menu. Pins could be set there
  before, but nothing opened the list.
- **A notice when someone pins a message**, in channels, direct messages and groups: "*Name* pinned a
  message", with links to the message and to all pinned messages. It is not counted as unread and
  notifies nobody.

### Changed

- **The phone in place of the status dot** is a solid phone with its own cut-out around it, so it
  stays clear on a hovered row, a profile card and the light theme instead of sitting on a coloured
  box.
- **Create channel** draws Forum's icon on a violet tile, as Text and Voice have theirs.
- **Reactions in a forum's list.** Each post shows the most used reaction of its first message, with
  its count, whichever emoji it is, and follows it as people react. A post without reactions shows
  the forum's default. Before, only the default reaction was shown and counted.

### Fixed

- **Pinned messages show who pinned them.** The line was meant to be there and never appeared.
  Selecting a pinned message that is in a thread opens the thread at that message.
- **Custom emoji on forum tags.** The emoji picker for a forum's tags and default reaction offers
  only the emoji its settings accept: the standard ones and this server's own. Picking another
  server's emoji failed on save.
- **Forums with custom emoji no longer freeze the app.** Opening a forum with a custom emoji as its
  default reaction, or on two tags, locked the page up. **Edit channel** → **Forum** hung on
  "Loading…" for the same reason.
- Removing an emoji from the server no longer stops the settings of a forum that uses it from being
  saved.
- **Forums after `#`.** Typing `#` in a server's message box lists its forums with its text channels,
  and a sent `#forum-name` links to the forum; `in:` in message search offers forums too.
- **Search in encrypted servers** finds posts of encrypted forums and the encrypted chat of voice
  channels, on your device, as it does messages of encrypted text channels. A search made before
  encryption is unlocked, such as right after the app opens, runs by itself once it is.
- **An instance that is down for a week keeps its follows.** After 7 days of failed deliveries,
  Harmony deleted every follow between your users and that instance's users, and stopped sending to
  it for good. Follows now stay, as on Mastodon. Deliveries pause while the instance is down and
  resume once it sends anything to yours again.
- **For admins: the bot gateway's log** no longer shows `Link preview enrichment trigger failed` after
  each bot message where Caddy uses its own certificate (`CADDY_TLS=internal`). Elsewhere, a link in
  a bot message is fetched once instead of twice. Bot messages keep their link previews. The gateway
  reads neither `FEDERATION_BACKEND_URL` nor `INTERNAL_API_SECRET` any more; `harmony update` removes
  both from `bot-gateway.env`.

## [1.9.10] - 2026-12-20

### Added

- **Bot commands work in servers hosted on other instances.** In a server you joined from another
  Harmony instance, typing `/` lists its bots' commands, and running one works as it does for that
  instance's own members: the bot answers you, privately or in the channel under "*your name* used
  /catch". Before, the list was empty there and `/catch` went out as text. Bots see which instance
  you are on. Both instances need 1.9.10.
- **Forum channels.** **Create channel** offers **Forum**: a channel of posts, each with a title, up
  to five tags and a first message (images, files, GIFs and stickers included), and its own replies.
  Posts are listed by latest activity or by date posted, as a list or a gallery of their first
  images, with a tag filter, a search over titles and first messages, the forum's post guidelines,
  one pinned post at the top and closed posts below. **Edit channel** → **Forum** sets up to 20 tags
  with an emoji each, moderated tags that only members who can manage threads apply, a tag every new
  post needs, a default reaction drawn on every post, and the default order and layout. Posting needs
  **Send Messages**, replying **Send Messages in Threads**; roles, overrides, bans, timeouts, AutoMod,
  slow mode and server rules apply as in any channel, and a refused first message leaves no post.
  Bots' slash commands work in a post's replies. Search finds a post by its first message only for
  members who can read that message.
  Members on other Harmony instances read, post and reply with their titles and tags; an instance
  without forums shows a text channel whose posts open as threads. See [Forums](https://docs.mony.lol/use/forums)
  and [Forum channels](https://docs.mony.lol/run/forums).
- **Manage Threads permission.** Locks, pins, closes, renames and deletes other members' threads and
  forum posts, and applies moderated tags, as on Discord. Roles and channel overrides that held
  **Manage Channels** hold it too after the update. A thread's author renames, closes and reopens it
  while it is unlocked, and deletes it while it is unlocked and holds only their own messages; a
  refused delete says why. Deleting a forum post through its hidden "started a thread" line follows
  the same rule. An app older than 1.9.10 that takes **Manage Channels** from a role, a channel
  override or a category takes **Manage Threads** with it; one that gives **Manage Channels** gives
  **Manage Threads** with it only when its user may grant **Manage Threads**.
- **Webhooks and bots post in forums.** A webhook in a forum opens a post with `thread_name`, tagged
  with `applied_tags`, or posts in one with `?thread_id=`, as on Discord; `?thread_id=` also posts in
  a thread of a text channel. AutoMod judges a post's title with its first message, and a blocked one
  opens no post. A bot opens a post with `applied_tags` on `POST /channels/{id}/threads`; outside a
  forum that call ignores forum fields, as before. The forum's **Edit channel** offers the **Webhooks** tab, and **Forum** copies a tag's ID. See
  [Webhooks API](https://docs.mony.lol/build/webhooks#threads-and-forum-posts).
- **Server templates carry forums.** An exported template keeps each forum with its guidelines, tags
  and settings, and a server created from it has them. Custom emoji on tags are left out, as
  templates carry no emoji. A template exported here opens on Harmony 1.9.9 too, and the app refuses
  a template with forums on an instance without them.
- **Discord forums cross the bridge.** With bridge 2.9.0, the Discord bridge page pairs a Discord
  forum with a Harmony forum: posts, replies, edits and reactions cross both ways, tags pair by
  name, and locking, closing and pinning a post cross too. A Discord forum paired with a text
  channel carries its posts as threads. `/bridge clone-server` creates a Harmony forum for each
  Discord forum with its tags, guidelines and settings, and `/bridge sync-order` orders it. The
  bot's invite asks for **Manage Threads**; a bot invited earlier still carries posts, and their
  lock, close, pin and tags made on Harmony wait for a new invite. A Discord thread whose title the
  server's AutoMod blocks opens as *Thread* and keeps its replies, and its Discord title stays as
  written. In a Discord forum that requires a tag, a Harmony post with no matching tag opens with
  the forum's first open tag, which stays on Discord. A post reopened on Discord long after it
  closed reopens on Harmony, and keeps a lock, pin, title or tags set on Harmony alone. See
  [Forums](https://docs.mony.lol/run/discord-bridge#forums).
- **Forum history import.** **Import history** brings in a paired Discord forum's posts, open and
  closed, with their titles, first messages, replies, tags, lock and pin, under the same instance
  setting, modes and second consent for a private forum as a channel. A forum paired with a text
  channel imports its posts as threads. Instead of pinning a notice, the bridge opens a post titled
  *Bridged to Harmony*, without a push notification.
- **Bridges keep forums in step.** `GET` and `PATCH /channels/{id}/forum`, the forum tag routes and
  `PATCH /threads/{id}` change a forum and the threads a bridge paired, and `THREAD_UPDATE` and
  `FORUM_UPDATE` report Harmony's changes (capability `bridge_forums`), including those made while
  the bot gateway restarted (`BOT_GATEWAY_ID` names a gateway when several share a database):
  changes made after a restart arrive at once, those made while it was down, or before a bot had
  reconnected, 75 seconds later. A thread carries `auto_archive_duration`, and `auto_archived` when
  Harmony closed it for inactivity. As for members, a bridge locks, closes, pins and retags threads
  with **Manage Threads** and edits a forum's tags and settings with **Manage Channels**; it relays
  nothing into a thread locked on Harmony. Relaying a Discord thread and its replies needs **Send
  Messages** only. See [Bridges](https://docs.mony.lol/build/bridges#forums).
- **Bots read attachments from message history.** `GET /channels/{id}/messages`, `GET /messages/{id}`
  and the Discord ID lookup return `content_raw`, the message's parts with its attachments signed as
  on `MESSAGE_CREATE`, and `GET /channels/{id}/messages` takes `thread_id` to read one thread
  (capability `message_parts`). An image bot finds the last image of a channel, also one posted
  before it started. See [REST API](https://docs.mony.lol/build/rest#message-object).
- **Typing a bot's name after `/` lists its commands.** `/ody` offers every command of Ody, after any
  command whose own name holds the text.
- **A phone in place of the status dot.** Someone online only from the Android or iOS app or a
  phone's browser shows a phone instead of the green dot in the member list, direct messages and
  profile cards, as on Discord; away and do not disturb keep their dot. A narrow window or a touch
  screen on a computer does not count as a phone. **Settings → Privacy → Show when I'm on my
  phone** turns it off for you.
- **PeerTube videos play in chat.** A link to a PeerTube video (`/w/…` or `/videos/watch/…`) in a
  channel or direct message shows the video as a post: it plays in the message in Harmony's own
  player, streamed from the PeerTube instance at the quality the player's size needs, and you reply
  to it, favourite it, boost it and quote it as yourself. A reply arrives under the video as a
  comment and a favourite as a like. A boost shows the video to your followers; PeerTube counts
  shares from channels only. PeerTube has no emoji reactions, so a reaction there counts as the
  like. Videos of PeerTube accounts you follow play on the timeline the same way. One stored by an
  earlier version shows its thumbnail once more, then its player. A live stream, and a video your
  browser cannot play, shows its thumbnail and a link. See
  [Fediverse posts and PeerTube videos](https://docs.mony.lol/use/messages#fediverse-posts-and-peertube-videos).
- **Drive links reach members on other instances.** A link to a Drive file posted in a channel shows
  members on other Harmony instances the file itself, as it shows members here, while the file is
  shared with the channel or its server or open to anyone with the link. Removing the share stops it
  loading there too, and they see your link in its place. A file shared with nobody reaches them as
  its link. A Drive link needs no permission to attach files, here or there; in a server hosted on
  another instance the file shows once that instance runs 1.9.10, and travels as its link until
  then. A link by the file's id rather than its share link carries only files shared with the
  room. In a direct message with someone on another Harmony instance, a file open to anyone with the
  link arrives as a file; Mastodon and other software get the link.
  See [Drive](https://docs.mony.lol/use/drive).
- **`harmony install` asks how people reach the server.** Right after the domain: its own public IP
  (Let's Encrypt), a Cloudflare Tunnel with no open ports, or this network only (Caddy's own
  certificates for both). The default follows the domain's DNS and a cloudflared tunnel running here (a
  record Cloudflare proxies to this server keeps Let's Encrypt), and on a re-run the stored answer
  (`SETUP` in `self-host/.env`; `HARMONY_SETUP` without a terminal). Behind a tunnel the installer
  proposes API and voice names one level below the Cloudflare zone (`db-chat.example.com`), which
  Cloudflare's free certificate covers, before any record exists; prints the public hostname each
  name needs (`https://localhost:443`, or `host.docker.internal` with the
  `--add-host=host.docker.internal:host-gateway` a cloudflared container needs, Origin Server Name,
  No TLS Verify); names records that bypass the tunnel; and says that calls need 7881/tcp and
  7882/udp forwarded, or TURN. A LAN install is told where Caddy's root certificate is.
  `harmony doctor` warns when a tunnel install's name points at this server or at any address
  outside Cloudflare's, and names the HTTP code and server of a proxy that answers in Harmony's
  place. `HARMONY_TLS` keeps working, a `CADDY_TLS` set by hand (an email, `internal`, or your own
  certificate and key) stays through updates and is read as Docker Compose reads it, and an
  existing instance needs nothing: its kind is read from its TLS mode and DNS. See
  [The questions](https://docs.mony.lol/self-host/install#the-questions).

### Changed

- **Away follows every device, and idle never means offline.** Each device goes idle after five
  minutes without input, and a phone two minutes after the app goes to the background; you show as
  away once all of them are idle. Before, one idle tab showed you away while you were using your
  phone, and fifteen idle minutes took you offline with the tab still open. An app left without
  input for fifteen minutes checks in every five minutes instead of every minute. A status you
  choose (away, do not disturb, invisible) applies everywhere, and your panel shows one picked on
  another device. Away chosen before the update reads online once: choose it again. An app from
  before the update sets the status it shows when it opens or that you change there. On an instance
  not yet updated, the app keeps the old rule: away after five minutes without input, offline after
  fifteen. A phone or computer opened after the system paused the app shows you online at once, and
  a failed check-in is retried a minute later.
- **Signup retention leaves suspended accounts out of its rates.** Admin → **Retention** shows a
  **Suspended** column beside **Signups**, and every rate counts only the accounts not suspended,
  so a wave of spam signups shows as signups without dragging down its month's rates. Admin apps
  before 1.9.10 read the rates they read before.
- **Admin Overview leads with local users.** The **Users** card counts accounts on this instance and
  their signups in the last 24 hours, names the federated accounts known here, and opens **Users**
  on its **Local** filter. **Chat servers** and **Federated instances** open their tabs.
- **Sign-up through sign-in providers says what each choice does.** Admin → **Invites** lists each
  provider with one choice: **Follow registration**, **Anyone with a <provider> account** or
  **Verified addresses at chosen domains**, and under it what that means now, such as "Registration
  is closed: signing in with Google creates no new account."
- **Servers typed `Organization` are read.** A chat server whose actor is an `Organization` with a
  Harmony chat marker is looked up, joined, listed and updated as a `Group` is. Harmony still sends
  `Group`.
- **Bots follow thread permissions.** A bot replies in a thread with **Send Messages in Threads**
  and starts one with **Create Public Threads**, as members do; a bot installed with **Send
  Messages** holds both unless a role or channel override denies them. Starting a thread with a
  Discord thread already paired in another channel answers 409. A bridge relaying a Discord thread
  into a channel it bridges, and a bot answering a slash command in a thread, need **Send Messages**
  only. A bot that may reply in a thread may edit its reply.
- **Forums need the 1.9.10 app.** The 1.9.9 desktop and mobile apps show a forum as a text channel
  where messages and new threads fail, and offer **Delete thread** to members with **Manage
  Channels**. On an updated server deleting a thread needs **Manage Threads**, and a delete the
  server refuses only hides the thread in the old app until it reloads. Update the app to read and
  post in forums.
- **Deleting a thread reaches instances still on 1.9.9 gradually.** They receive the deletions of
  its messages at most 30 a minute, after live messages, and then the thread's; on instances running
  1.9.10 the thread and its messages go at once. An instance that is offline or blocked holds up no
  other.

### Fixed

- **A server's messages reach other instances without holding up the sender.** The instance
  hosting a server passed each message, edit and reaction from a member of another instance on to
  every other member instance, one after another, before answering. With four or more such
  instances that took over 10 seconds: the member's instance stopped waiting and sent it again 5
  minutes later, and members on the last instances in line saw it seconds late. The host now
  answers at once and passes it on to every instance together, each in the order received.
- **Other instances opens at once.** Discover communities waited up to 5 seconds for any known
  instance whose servers it did not hold yet, and up to 4 more for one whose NodeInfo did not
  answer, on every open while such an instance stayed down. The servers already read now show at
  once, and an instance that does not answer is read again after an hour, not each time. The app
  reads the list again for up to a minute, not 9 seconds, while instances are still being read, so
  a slow instance's servers join it when it answers.
- **Message someone from another instance from their profile.** The profile card and the member
  menu offered **Send message** to accounts of this instance only, though direct messages reach
  other instances. Both offer it to remote accounts now, while the instance federates outbound; an
  account that moved does not get it. The member menu offers **Call** to accounts of this instance
  only, and offers neither to a person relayed by a bridge.
- **`harmony doctor` behind a Cloudflare Tunnel or proxy.** With Caddy's own certificates the checks
  went through the server's own port only, so an instance whose tunnel or proxy looped (browsers:
  too many redirects) reported no failure. A domain behind a proxy or tunnel is now checked through
  its public URL too, and the failure names its cause: a hostname routed to `http://localhost:80` or
  SSL/TLS mode Flexible, Cloudflare's 502, 521-526 and 530. A missing API or voice name of a public
  domain fails instead of warning, and behind Cloudflare names a replacement one level below the
  zone (`db-chat.example.com`), which the free certificate covers. It fails an instance whose public
  address serves Caddy's own certificate, checks your own certificate and key as such, also from a
  CA the server does not trust, and names a cloudflared container's missing `host.docker.internal`
  only when Cloudflare answers 502.
- **Quote from a post in chat.** A fediverse post shown under a link in a message offered **Quote**
  in its boost menu, and choosing it opened nothing: the composer existed only in the social views.
  It opens over the chat now, the same window as on the timeline, with the same quote approvals.
- **PeerTube videos reached by a link, a boost or a search.** PeerTube names a video's account and
  its channel as authors, and a video read that way was refused; only videos pushed by an account
  you follow arrived. A video is stored under its account, and PeerTube accounts and channels show
  their avatar.
- **Boosts and quotes answer at their address.** The app named each boost and each quote
  `/activities/<id>` with an id of its own, and that address answered 404: a server that fetches
  what it is sent, to check a quote or to show a boost someone forwarded, found nothing. The server
  names them now, a boost `/activities/<post id>` and a quote `/posts/<post id>`, and the addresses
  of the boosts and quotes already sent answer too.
- **The post composer keeps its buttons inside the window.** Typing shows the character counter,
  which pushed **Post** against the window's edge and **Quote** past it. The window is 40 px wider,
  and where the row still does not fit (longer button labels, the reply box under a post in a chat
  message) the counter and the buttons take a second row.
- **ALT no longer covers a video's play button.** On a video with a description, played in its
  post, the **ALT** badge lay on the play button. It stands at the top of the video, and the
  description opens there, clear of the controls.
- **Messages from a third instance reach every member instance.** A message posted in a server by
  someone whose instance does not host it named its channel under that instance's own address, and
  the other member instances refused the host's relay of it. A channel message now names its server
  by the Group's id (`audience`, FEP-1b12) and its channel under that id, from the host and from a
  member's instance alike, and an instance on this version also takes the form older ones send. A
  host on this version relays an older instance's message with the channel under its own id, which
  older instances take: updating the host alone restores the servers it hosts.
- **Members shown away or do not disturb stay so.** Reading a member's profile again, as a message
  or a profile card does, replaced their live status with the one they last picked, so someone away
  from every device showed online.
- **Scheduled jobs stopped after a restore onto another database port.** Each job keeps the port of
  the install it was scheduled on, so on an instance restored from one whose Postgres listened
  elsewhere every run failed: people who closed their tab stayed online for good, voice channels
  kept people who had left, and the automod, sign-up and invite purges stopped. `harmony update`,
  `harmony restore` and `harmony repair` point jobs on the instance's own database at its port, and
  `harmony doctor` reports jobs on another port and jobs whose last run failed.
- **Names in staff and bridge screens draw their emoji.** Owners and message authors in **Servers
  hosted here**, accounts in the anti-spam queue, reporters and announcement authors without an
  account here, and bot names in the Matrix bridge settings showed `:shortcodes:` as text.
- **The search box in Servers hosted here** draws its icon inside the box, clear of the text.
- **A remote account's profile card lists its posts once.** Posts, Following and Followers sit in the
  stats row; the Activity block, which repeated Posts and added an Interactions figure that was
  followers plus following, shows only for accounts on this instance (Messages and Voice time).
- **A locked thread stays locked.** Only members who can manage threads reply in a locked thread;
  others see why the message box is closed. Before, the lock hid nothing and refused nothing.
- **Role mentions in thread replies.** `@role` in a thread reply mentions the role, as in the channel.
- **A new account's first messages to other instances go out at once.** When two of them were sent
  together, for example a thread and its first message, or when the other instance read the account
  at that moment, one failed while the account's keys were made and waited for a retry minutes later.
- **Names draw their custom emoji and colour everywhere.** The line above a bot's answer to a slash
  command ("*name* used /leaderboard") printed `:fire:` as text and the profile colour instead of the
  member's role colour. The same raw shortcodes showed for bot, webhook, bridged and remote authors in
  message headers, threads and pinned messages, the second and third names in "… are typing", the
  member list's bots and bridged people, autocomplete, the command bar, notifications, system lines,
  reactions, profile cards, link previews, Drive, moderation, settings and admin lists. Pinned
  messages and thread headers now colour a member by role, as the channel does. A bot, bridged or
  remote name draws standard emoji and the custom emoji its own instance sent, never this instance's
  custom emoji of the same name, also in a post's reactions, the inviter to a server on another
  instance and a Drive file's owner.
- **An answer only you can see stays where it arrived.** A private reply to a slash command was
  drawn after the newest message, so an earlier command's answer sat below a later public one. It now
  sits among the messages at its time, as on Discord, and scrolls up with them.
- The command bar's send button lines up with the option field instead of the hint below it.
- **Bot names and avatars load once, like people's.** A bot's name and avatar were fetched again by
  each message list, thread and slash command line, one or two requests per bot each time, and read
  `Bot-1a2b3c4d` until they arrived. Thread headers and pins never named a private bot to members.
  Bots now share the profile cache: one request for every bot a view shows, alongside the profiles
  it loads, kept for five minutes. A bot removed from a server keeps its name on what it wrote. A
  bridged Discord or Matrix person and a webhook still show as themselves; their relay bot is never
  looked up.
- **Bridged threads close when Discord closes them.** A thread from Discord, relayed or imported,
  keeps its Discord auto-archive time, from an hour to a week, instead of a day. An imported thread
  open on Discord stays open until it has gone that long without activity; before, one idle for more
  than a day closed the first time anyone opened the channel list. Harmony closing an idle thread
  leaves it open on Discord, as Discord closing one leaves it open on Harmony.
- **Create channel** names the category it creates in under its title ("In Text Channels"), as on
  Discord, instead of a "Will be added to category" badge with neither the name nor a readable icon.
  A private category's note sits with the **Private channel** switch.
- **Messages stay in their own channel.** After the connection dropped and came back, the open
  channel read the messages it missed; opening another channel before that read returned put them in
  the channel now open, until you left it. They now go to the channel they were sent in. Decrypting
  an encrypted channel or direct message after a key arrives no longer replaces the one opened in
  the meantime, and keeps an edit that arrives while it runs.
- **Deleting thousands of messages at once.** Deleting a channel or a thread with thousands of
  messages updates each author's message count once instead of once per message, and the reactions
  removed with the messages send no updates, so the delete finishes within the request time limit.
- **Server settings act on the server shown.** Opening another server's settings from the server
  list kept the first server's values on screen, and **Save** and **Delete** then acted on the
  second. Each server's settings load its own values, unsaved changes ask first, and **Delete**
  needs the name of the server it deletes.
- **A channel opened from a thread page keeps receiving messages.** Going back to a channel after
  one of its threads was open full page could leave the channel without new messages, edits and
  reactions until you left it.
- **Nothing of one account stays for the next.** Signing out and in as someone else in the same
  window kept the first account's drafts, frequently used and server emoji, consent to send
  unencrypted messages, Drive state, notification settings, device approvals and feeds.
- **Catching up after a dropped connection.** Chats, direct messages, threads and forums show what
  others sent during the drop even when you sent something meanwhile, show messages edited, deleted
  or reacted to during it as they are now, and keep messages sent while they were opening. A direct
  message that missed more than 50 messages shows its newest ones. A forum picks up posts opened,
  closed or deleted and settings changed during the drop.
- **Quick switches show the right thing.** A reply goes to the thread it was typed in, also while
  another is being created, and **Load older** stays in its thread. The composer's encryption lock
  matches the chat open now. A direct message opened while another was loading stays open, and an
  older message opened from a link stays on screen while missed ones load. Followers and Following,
  profiles, hashtag pages, profile cards, file details, the member list, admin lists, the Drive
  share dialog and the voice list show the item open now, not the one before.
- **Forum posts from other instances.** A post keeps its author when another member's reply
  arrives before it, and stays hidden until it is complete. Members who may only reply in threads
  can reply to it. Opening one needs **Send Messages**, as here, and a post is credited only to the
  person who opened it in that forum. A creator on another instance deletes a thread under the same
  rule as here. Instances still on 1.9.9 also remove a deleted thread's replies.
- **AutoMod checks thread names when a thread starts.** A thread's name is judged when a member here
  or on another instance starts it, as its renames are, and a refused one shows the server's block
  message; a forum post's title is judged with its first message. A bot's post title or rename
  that the server's AutoMod blocks is refused, as its message would be; a thread a bridge relays
  from Discord opens as *Thread* instead.
- **An app older than 1.9.10 keeps your status.** Coming back from the background, it no longer
  replaces Do Not Disturb or Invisible chosen on another device.
- **Profile and role colours** are colours only; one can no longer load an outside image. A role
  colour is hex (`#rgb`, `#rrggbb` or `#rrggbbaa`): a member's other value is refused; a colour
  name, `rgb()`, `hsl()` or Discord's integer from a bot, an import or another instance is stored as
  hex, and roles saved that way before the update are converted and keep showing. Saving a role, or
  clicking through its colour field, keeps its colour unless you change it, and a name has the same
  colour in the member list and in chat: its highest coloured role. Role mentions and badges in
  `#rgb` or with transparency get their tint and border, also on copies of a server on other
  instances.
- **Drive files from other instances** are checked when they fail to load or are opened, not each
  time a message shows.
- **`harmony update` on a busy instance.** The database update no longer deadlocks with messages
  being sent, and a step that loses a deadlock or a lock wait to live traffic runs again, up to five
  times. Before, an update under load could stop part way and fail the same way on every retry.
  The update no longer pauses chat for about a second, and thread changes made while it runs reach
  other instances.
- **Direct messages catch up once.** Going back to a direct message you had just open no longer
  shows the messages it missed twice, and opening one, or a thread, no longer misses a message sent
  while it loads. A channel or conversation reopened within five minutes shows the edits, deletions
  and reactions made meanwhile, also in servers on other instances.
- **Typing with an input method in Edit thread and Edit channel.** Enter that confirms Japanese,
  Chinese or Korean input no longer saves the name, and a channel name can be typed with an input
  method again. Escape that cancels a conversion no longer closes New Post, settings or the open
  dialog, cancels a new thread or clears the member search.
- **Your away state stays put.** Two status updates from the same tab crossing on the network no
  longer flip a device back to active or away.
- **Threads in private channels cost less.** A change to a thread in a private channel is read at
  most twice every three seconds, and only by members showing that thread or its channel's threads.
  A reply that reopens an archived thread you are in brings it back to your sidebar.
- **Fediverse link previews name the post's own author.** A post naming an account of another site
  as its author showed that account's name and avatar; a card names an author only for a post its
  own server serves. A failed read of a site's instance information
  no longer stops previews of its posts for five minutes.
- **The federation delivery queue keeps no old entries.** Delivered and cancelled entries are
  removed after three days. One unreachable instance no longer slows retries to others, and joining
  or leaving a voice channel of a server on another instance retries with live traffic.
- **Forum posts show reactions as they happen.** A post open in the forum's side panel shows others'
  reactions and poll votes live; poll votes in a thread's full view update live too.
- **Edit channel keeps unsaved changes.** Saving the General tab asks before dropping unsaved Forum
  or Permissions changes. Switching between forums loads the post list once, and resting the pointer
  on a forum loads no messages.
- **Thread replies after a switch.** A reply that fails after you switch threads or leave the thread
  waits in its own thread's message box, and a GIF sent just before a switch shows in its own
  thread.
- **A message that could not be sent stays.** It waits with its text until you retry or delete it, also
  when you come back to the channel or conversation later. After five minutes away it was gone.
- **A bot's forum post keeps its first message.** When the channel cannot be read, the gateway
  answers 503 and creates nothing, instead of a post without its message and tags. Any write of a
  bot whose permissions cannot be read answers 503 too, to be sent again, instead of *Missing
  permission*.
- **Forum replies from other instances.** A reply that reaches the post's server before the post
  itself is no longer lost while the post's instance is briefly unreachable.
- **Remote profiles whose server does not answer.** Scrolling to the end shows the error with Retry
  after one round of tries instead of two.
- **The unread badge on the tab icon.** Drawing it no longer holds up the page while the graphics
  card is busy, which froze an Android emulator for over 20 seconds. On an instance with its own
  icon the badge stays when the instance's settings are read again, and a badge still being drawn
  when the last notification is read no longer comes back. (#236, ZaneH)

## [1.9.9] - 2026-12-02

### Added

- **Matrix bridges offer every way Discord bridges do.** **Server settings** → **Bridges** →
  **Matrix** asks where the bridge runs: this instance's bridge (recommended), a Matrix account of
  the community's own that the instance runs, a bridge the community runs itself, or a bridge
  program of its own, as in 1.9.8. The first two are there where the instance's admin offers them.
  Servers whose own program was set up before open on it, unchanged.
- **Link a Matrix room with a code.** With the instance's bridge, a manager gets a code for a
  channel, invites the bridge's account to a room and posts `!harmony link ML-…` there. The code is
  valid for 30 minutes, works once, and only for someone who may change the room's settings. It
  moves the room from whatever it was linked with; the pair that lost it says so and takes a new
  code.
- **Bring your own Matrix account.** A community signs in to its homeserver in the app and the
  instance runs the bridge with that account. The password goes from the browser to the homeserver
  alone; Harmony stores the access token, in Supabase Vault. Homeservers without password sign-in
  take a pasted token.
- **Run a Matrix bridge yourself, set up from the app.** **Run it yourself** gives a setup code and
  the commands for Docker, Docker Compose or the source, as an application service of a homeserver
  or with an ordinary Matrix account, waits for the bridge, and says what keeps it from connecting.
  Channels are paired with rooms from the bridge's list, or with a typed address, ID or `matrix.to`
  link; end-to-end encrypted channels and rooms are greyed out. Each pair has its direction, how
  Harmony members appear, its state, and the fix when it does not work. Bridges of other servers may
  relay the same room. A room the bridge is removed from is unbound; invited back, the bridge takes
  it up again. Needs harmony-matrix-bridge 1.0.0.
- **Everyone is relayed unless they opt out**, on Matrix as on Discord: Harmony members in **Bridge
  privacy**, Matrix people with `!bridge-privacy opt-out`, `opt-in`, `status` and `erase` in a
  paired room. Managers remove a Matrix person's messages on the same page as Discord's. A member's
  opt-out reaches the bridge at once, and their Matrix user leaves the rooms. A bridge program of a
  community's own lifts only the opt-outs made through it, and `erase` through it deletes only what
  it relayed.
- **Matrix bridges in the admin panel.** **Instance admin** → **Config** → **General** → **Matrix
  bridge** sets up the instance's bridge, as an application service with its registration file or
  with an account, and offers communities' own accounts, with limits and counts. The Discord and
  Matrix cards show when the bridge service was last heard from, its version and its problems, and
  the command that starts it while it is absent.
- **`harmony bridges`** shows, adds and removes the bridges a self-hosted instance runs, Discord's
  and Matrix's: `harmony bridges add discord`, `matrix` or `both`, and `harmony bridges remove …`,
  which says how many communities' bridges stop and asks. Communities' settings and the data stay.
  The installer asks one question, which bridges to run (none, Discord, Matrix or both), in place
  of the one about Discord hosting. Each bridge service has a secret of its own and reads its own
  platform's tokens alone. See
  [Hosting Matrix bridges](https://docs.mony.lol/self-host/matrix-bridges).
- **For bridge programs:** `GET /api/v1/channels/{id}/bridge-check` answers binding, room, sender
  mode, encryption, consent and member of a Matrix pair in one request (400 a minute per channel,
  capability `matrix_bridge_check`); `bridge-members` takes `user_id`.
- **New accounts per sign-in provider.** **Admin** → **Invites** → **New accounts through sign-in
  providers** sets, for each provider, whom a first sign-in makes an account for: the same as
  registration, anyone it signs in, or only addresses it has verified at email domains you list
  (`myschool.edu` admits `cs.myschool.edu` too). A school or company can keep email sign-up closed
  and let its own sign-in make accounts for its people. Self-hosters can also run
  `harmony auth sign-up PROVIDER --open | --domains D | --follow-registration`; `harmony auth
  providers` shows each rule. See
  [New accounts per provider](https://docs.mony.lol/self-host/oauth#new-accounts-per-provider).
- **`harmony repair`** brings a self-hosted instance back after its disk filled: it empties
  container logs over 100 MB, repairs a Redis append-only file Redis cannot load (keeping the
  original beside it), and starts the stack. `harmony doctor` names oversized logs, containers
  without log rotation, and a damaged Redis file. See
  [After the disk filled](https://docs.mony.lol/self-host/troubleshooting#disk-full).
- **The `/gif` results magnify like the macOS Dock.** Resting the pointer on the strip above the
  message box grows the result under it to full size, uncropped, so the text in it can be read; the
  results beside it grow less and the row spreads around it, following the pointer along the strip.
  The same holds for `/sticker`, `/clip`, `/meme` and `/aiemoji`. A click sends the result under the
  pointer. **↑** in the message box moves into the results, **←**/**→** move between them, **Enter**
  sends and **Esc** returns to the message box. On a touchscreen, press and hold a result; letting
  go sends nothing.
- **Dutch.** **User settings** → **Language** offers **Nederlands**, and a browser set to Dutch starts
  in it. The public profile and post pages, the invite badges and cards, and DrawinPhone speak Dutch
  too, and activity packages may carry an `nl` name and description.
- **Play together with people on other instances.** People on other Harmony instances join
  activities in your DMs, groups and channels, and you join theirs, from the notice or the banner as
  any activity. A session runs on one instance (a channel's on its server's, a DM's on its
  starter's), named **Hosted on** on the notice, the banner and above the game; that instance
  carries the game and sees each player's IP address, as a call it hosts does. A member of a server
  hosted elsewhere starts an activity in its channels too. Each player runs their own instance's
  copy of the activity: never code sent by another instance. A built-in plays across instances at
  the same version, an installed package only where both instances installed the same file. The
  hosting instance's moderators keep **End for everyone**, and its kicks, bans and timeouts remove
  a player within 30 seconds. Instance admins turn it off with `ALLOW_FEDERATED_ACTIVITIES=false`;
  **Admin** → **Activities** shows the state. Harmony before 1.9.9 neither hosts nor joins these
  sessions. See [Play together](https://docs.mony.lol/use/play-together#with-people-on-other-instances).
- **For federation developers:** `harmony:activitySession` on the notices of activities,
  `POST /api/federation/activities/ticket` and `/start`. See
  [Play together](https://docs.mony.lol/federation/reference#play-together).
- **An @mention in a thread adds the person to the thread**, as on Discord. The thread appears in
  their sidebar at once, and they are notified of its replies like any member; someone who left is
  added again. Only people who can view the channel are added, and nobody who blocked the author.
  Role, `@everyone` and `@here` mentions add no one. (#203, ROODAY)
- **Search in View all threads finds any thread of the channel by name**, also one older than the
  50 most recently active threads the list opens with.
- **Docs: sign-in through Dex, and a provider on the same machine or LAN.**
  [OAuth sign-in](docs/self-host/oauth.md) gains a Dex section, with the YunoHost `dex` app, and
  the compose override that gives the sign-in service a provider's public address when its name
  resolves to a LAN address on the server. (#179, doesnm)
- **NixOS package.** `nix run github:y4my4my4m/harmony` runs the desktop app on NixOS and on Nix on
  other x86-64 Linux systems, and the flake's overlay installs it. It is the release's Linux build
  set up for the Nix store, with Chromium's sandbox on, and it moves to each release within a day
  of publication. **Launch at startup** starts the profile's `harmony`, so it survives updates.
  (#223, ZaneH)
- **Cards from bots.** A bot's message can hold cards: rankings, progress, stats, fields, command lists
  and chips, drawn in each viewer's own theme, with live names and avatars. A ranking marks the
  viewer's own row, and a name opens its profile. Members on other Harmony instances see the cards of
  a server's bots too: their instance takes a card only from the server's own signed message for a
  bot, re-checks every field and writes the card's text itself, and shows only the accounts it
  already knows. Search, notifications, AutoMod and earlier apps read the card as text. Bot API: the
  `card` message part and the `cards` capability.

### Changed

- **Activities in the message box.** In a text channel, a voice channel's chat, a DM or a group,
  **+** beside the message box offers **Activities**. A text channel keeps its header button; the
  entry in a DM's **More options** (⋮) is gone. Calls keep theirs in the call controls.
- **A voice channel has one game, for its call and its chat.** Anyone in the call, or who can write
  in the voice channel, plays it. Who can write starts or joins it from the channel's chat too, from
  **+** → **Activities** or the notice, without joining the call. In the call the game takes the call's
  stage; outside it, it sits above the channel's messages. Hanging up leaves a game you played in the
  call, as on Discord; playing from the chat, you stay until you leave. When a game starts, the people
  in the call see it beside the participants at once and hear a short sound (**Voice activity sounds**).
- **New self-hosted instances preselect the bot gateway**, which bots and the bridges people run
  themselves need; about 45 MB of memory when idle. The question is still asked when no bridge is
  chosen. Existing instances keep what they run.
- The encryption notice of a channel counts its Matrix bridges.
- A managed Matrix bridge has the request limit of a linked Discord bridge, and its bot does not
  count towards the bots an account may own.
- Naming a Matrix room no longer reserves it: the bridge that joins and binds it has it.
- **The app icon has a transparent background on Linux and in the macOS menu bar.** The launcher,
  window and tray icon were the mascot on a white square. (#223, ZaneH)
- **An announcement's image shows above its text**, under the title, in the pop-up and in
  **Settings** → **Announcements**. It was below the text.
- **The channel sidebar lists the threads you joined**, as on Discord: threads you started, posted
  in, joined from the menu or were mentioned in, plus the thread you have open. It used to list the
  20 most recently active threads of the server, joined or not, so a busy server pushed your own
  threads off the list. Threads you have not joined are in **View all threads**; one opened from
  there is listed while it is open. (#203, ROODAY)
- **A reply in a thread sends one update of the thread to the server's members, not two or
  three.** Each update goes to every member online, and the realtime service counts one event per
  recipient against the instance's limit. A reply that adds people to the thread sends one as well.

### Fixed

- **Deleting a bridge's bot in My bots deleted every message the bridge had relayed.** The member who
  set up a Discord or Matrix bridge owns its bot, and kept that bot after they stopped managing the
  server. **My bots** now shows such a bot without **Delete bot** or **Reset token**, and links to
  **Server settings** → **Bridges**, where removing the bridge removes it and a bridge you run gets
  a new token from a setup code.
- **Self-hosted container logs filled the disk.** No container's log rotated, and Kong writes a line
  per request: one instance's `supabase-kong` log reached 4.5 GB of a 16 GB disk. Every container
  now keeps about 100 MB of log, compressed, with Docker's `json-file` driver whatever `log-driver`
  `/etc/docker/daemon.json` names; a service's `logging:` in `docker-compose.override.yml` sets
  another. `harmony update` applies it, and empties logs over 100 MB before it pulls anything; it
  stops, changing nothing else, when less than 1 GB stays free.
- **`harmony backup` could fill the disk** and leave the database unable to start. It now refuses
  with less than 1 GB free, or when the last dump and the uploads would not leave 1 GB, and stops
  a dump that brings free space below that. A failed backup deletes what it wrote and stops the
  database again when it started it. When Postgres does not start on a full disk, it says so.
  `harmony update` makes that room itself from its own older backups, oldest first, and names
  what it deleted; it keeps the newest, and deletes nothing when that would not be enough.
- **A Redis that could not load its data kept the whole instance offline.** The proxy waited for
  the federation server, which waited for Redis, so nothing was reachable. The site and the
  database now start without Redis; `harmony update` repairs a damaged Redis file.
- **The bot gateway polled at full rate while the database was down**, up to 7.5 requests a
  second, each an error line. Its polls now pause from 1 s up to 60 s while the database API answers
  502, 503 or 504 or does not answer, and resume at its first answer. Uploads and sign-in checks
  that fail or time out do not pause them.
- With registration set to invite only or closed, sign-in through the instance's own identity
  provider made no account for new people ("Signups not allowed for this instance"). The sign-up
  hook now applies the registration policy per sign-in method, and `harmony update` moves invite
  and closed registration to it; email sign-up stays as closed as before, and invitations work as
  before. The refusal now says why: closed, invitation only, or not at an allowed domain.
- The Matrix setup steps said that whoever runs the instance sets the bridge service up. Anyone can
  run one.
- The line above a reply, in chats and in the social feed, draws custom emojis, this instance's and
  other instances', instead of their names.
- Inbox previews draw a message's custom emojis, which they left out; a message of emojis alone no
  longer reads "New message". Spoilers in them stay covered.
- A server banner shown above the channel list had a dark line across it under the server name,
  darker still on hover. The name's shading now fades out cleanly into the banner. The banner also
  fits the channel list's width, so its picture is centred under the name; it was shifted right,
  with part of it cut off at the edge.
- A profile card's Posts, Following, Followers, Messages and Voice time no longer flicker between
  0 and a dash while it opens. The card reads the profile once per open instead of four times, each
  figure goes from a dash straight to its value, and a card opened again shows its figures at once.
- **Members from other instances skipped a server's rules.** Joining a server hosted elsewhere by
  its handle or from a directory showed no rules; only an invite did. **Join remote server** now
  lists the host instance's rules and the server's for every join. A server's welcome screen and
  rules now reach its members' instances: they see the welcome screen there, and when the server
  requires accepting the rules, their own instance holds their messages until they accept, as the
  host does for its own members. Servers hosted on Harmony before 1.9.9 send neither.
- **The chosen language reaches every screen.** The admin panel, **User settings** → **Advanced**, encryption
  setup, profiles, calls, notifications and toasts showed English text whatever the language; it now comes in the
  user's language. Dates, times and counts follow the app's language instead of the browser's or US English.
  Messages that come from the server stay English.
- **A link in an announcement opens in a new tab.** On the web it loaded over Harmony in the same
  tab, the "All the changes" link of a release announcement included. The rule covers every outside
  link that names no window of its own; in the desktop and mobile apps such a link opens in the
  default browser.
- **Sign-in through Amazon Cognito.** A Cognito provider added on 1.9.8 with
  `harmony auth add-provider --issuer` ended every sign-in with "Error getting user profile from
  external provider": Cognito's userinfo sends `email_verified` as text, which the sign-in service
  cannot read. `add-provider` now has it read Cognito's ID token. A Cognito provider added on 1.9.8 is
  repaired by the same `add-provider --issuer` command, which asks for the client secret again;
  those added before work as they are. For another provider that does the same, `--id-token`.
- **Uploads over 6 MiB failed on instances that keep uploads in Cloudflare R2**, with "Something
  went wrong with that request". Storage tagged the bookkeeping objects of a large upload, and R2
  refuses tagged objects. Tags are now off unless `STORAGE_S3_TAGS=true` in `supabase/.env`.
  Self-host: `harmony update` applies it.
- **An edit to `supabase-overrides.yml` stopped `harmony update`** at "Your local changes to the
  following files would be overwritten by checkout", as did an edit to any file git tracks that
  the release changes. A self-hosted instance's own Compose settings now live in
  `self-host/docker-compose.override.yml`, which git ignores and backups include. `harmony update`
  saves every edit to a tracked file in `backups/local-edits-*`, moves an edit of
  `supabase-overrides.yml` or `docker-compose.yml` into that override when Compose renders the
  same configuration, with the variables of `supabase/.env` it reads, carries other edits across
  the update by three-way merge, and stops with everything as it was when an edit conflicts with
  the release or the update is interrupted. It names each setting of the override that a release
  changes. `harmony doctor` names edited tracked files. An update from 1.9.8 or older still
  stops on such an edit; see
  [Local changes stop an update](https://docs.mony.lol/self-host/troubleshooting#local-changes).
- **Linux desktops match the Harmony window to its launcher.** The window carried no X11 class, so
  a taskbar could not tell it belonged to the Harmony entry. (#223, ZaneH)
- **Bot API: `GET /servers/{server.id}` answers the owner's ID and the member count.** `owner_id` held
  the owner's profile instead of its ID, and `member_count` was always 0.
- **Bots mention members of other instances by their own account.** A bot that named such a member as a
  local one sent other instances a link to whoever has that username here, or to nobody, and the member
  got no notification. The server fills in the username and instance of every account a bot mentions.
- **A bot command whose options are all optional runs on the first Enter**, as on Discord. The member
  list of an optional option opened by itself over the command's name, and Enter chose its first
  entry; on a true or false option Enter flipped the switch. The list now opens when you type, press
  the down arrow, or click or tap the field, and Space flips a switch.
- After sending a GIF, sticker, clip or meme from the results above the message box (`/gif` and the
  like), what you typed next went nowhere until you clicked the message box again. Typing now goes
  on in the message box, as in Discord.
- **Encryption edits in Server settings survive a section switch.** A change under **Privacy
  settings** was dropped without warning when another section opened, and **Save changes** went
  disabled. It now stays, keeps **Save changes** enabled and saves from any section. An encryption
  change that fails to save says **Failed to update server** instead of **Server updated**.

### Security

- **A Matrix room ID no longer keeps a room from other bridges.** The first bridge to bind a room had
  it for the whole instance, though nothing showed the room was its own: a server could bind the ID
  of a busy room, or a bridge program report one, and every other self-run, hosted or custom bridge
  was refused that room. A room is now one channel's alone only when it was linked with a code posted
  in it by someone who may change the room's settings; otherwise each bridge relays the rooms its
  own Matrix account is in.
- **Who is in a direct-message call is what the server recorded.** A call listed its members from
  what each app said about itself, so a member of the conversation could list another member as in
  the call. The server now records each member who joins and leaves; an app that closes leaves at
  once, and one that stops answering, such as a crashed one, is out within about a minute. A member
  on an app older than 1.9.9 counts once the server has passed on their call or their answer, for
  as long as their app stays connected; older apps list members their own way until they update.

## [1.9.8] - 2026-11-25

### Added

- **Limits on call signals and calls placed.** Each account may send 300 call signals and place 10
  calls a minute by default, calls to other instances included, set in **Admin** → **Anti-spam**. A
  call past the limit says when the next one can ring; hanging up is never refused.
- **Admins choose the STUN and TURN servers of peer-to-peer calls** in **Admin** → **Config** →
  **Voice & video**: STUN and TURN URLs, with coturn shared-secret credentials minted per account
  (valid 24 h) or one fixed username and password. Peer-to-peer calls carry the instance's choice
  instead of a hard-coded list.
- **Sign in with Discord.** **Continue with Discord** joins Google, Twitch and GitHub on the sign-in
  and registration pages. A first sign-in starts the profile with the Discord display name, avatar
  and username. Three or more sign-in buttons sit two to a row under the provider's name, so the
  password form stays in view on a phone.
- **Sign-in providers set up in the admin panel.** **Admin** → **Config** → **Authentication** takes
  the client ID and secret of Google, Twitch, GitHub and Discord, shows the callback URL to register,
  and says when the sign-in service has them; the federation server hands them to it within about
  15 seconds, with no restart and no `supabase/.env` edit. The secret is write-only and kept in
  Supabase Vault. Self-host: `harmony update` sets this up. Instances that keep their credentials in
  `supabase/.env` work as before, and a self-host install that keeps providers apart from existing
  accounts keeps Discord apart too.
- **Play together.** **Activities** (popcorn) starts a multiplayer activity everyone there can join
  from the notice it posts; nobody needs to be in a call. It is a button in a text channel's header
  and in a call, and an entry of **More options** (⋮) in a DM or a group. In a call the activity
  takes the stage like a shared screen, and until you join it, it is a tile beside the participants
  with **Join**, as watch and listen together are; leaving the call leaves its game. Player names
  show their custom emojis. The panel
  docks above the messages at a height you drag,
  expands over them, and keeps running behind a corner card when you open another conversation. A
  game ends when its last player selects **Leave**; one whose last player only lost the connection
  waits a minute for them to come back. The first activity is **DrawinPhone**: write a prompt, draw
  the next one, describe the drawing after that, then replay every chain together with reactions and
  favourites. In a text channel, starting or joining takes **Send Messages**, and a member timed out
  in the server cannot play: the notice and the banner give the reason instead of **Join**, and a
  member who loses the permission mid-game is removed within 30 seconds. A conversation with someone
  who blocks you answers as any conversation you cannot play in. Activities run sandboxed with no
  access to your account, your messages or the desktop app. They cannot use WebRTC or load scripts
  from other sites (a browser may still follow an activity's `preconnect` and `prerender` hints),
  and they talk through a relay in the federation backend that limits connections per IPv4 address
  or IPv6 /64, sockets not yet signed in and bytes queued for slow readers; a slow avatar address
  delays nobody's game. Instance admins turn each activity on or off in **Admin** → **Activities**.
  Developers: see the Activities SDK in the docs.
- **Install activities.** **Admin** → **Activities** → **Install an activity** takes an activity
  package (a `.zip` of at most 32 entries and 6 MB unpacked, uploaded or from an `https://` address),
  shows what it is and its SHA-256 before installing, installs it switched off, and later checks its
  address for updates or removes it. The instance serves its own copy in the same sandbox as the
  built-ins. Installed activities carry a **Third-party** label in the picker, on the Join banner or
  tile and above the game. They run on computers only: phones run the frame in the app's own web process,
  where one that never yields would freeze the app.
- **Roles members pick themselves.** In the role editor, **Members can pick this role** (with a group
  and a short description) lists a role in **Pick roles**, in the server menu and on your own profile
  card, where members take it and drop it with a tap. `/rolemenu` posts a role menu card in a channel
  that works the same way, also in end-to-end encrypted servers. Only roles that give nothing a
  member could misuse can be picked; the editor says why a role cannot. An account changes its
  roles at most 60 times a minute by default, set in **Admin** → **Anti-spam**. Role menus are
  posted only with **Manage roles** and cannot be edited.
- **Role for new members.** **Server settings** → **Roles** → **Role for new members** gives a role
  to everyone who joins from then on. A role that has permissions @everyone lacks, or sits above one
  that does, cannot be chosen and is not given; one stored by an earlier version is cleared.
- **Bots can give roles and post files.** `PUT` and `DELETE
  /servers/{id}/members/{user}/roles/{role}` give a member a role or take it away, within the bot's
  **Manage roles** reach; the server audit log names the bot. `POST /channels/{id}/attachments`
  uploads a file (an edited image, a chart) that the bot then sends in a message or a slash-command
  reply; it needs the new **Attach files** permission, on by default, counts toward the server's
  stored-bot-files limit, and loses its location and camera metadata like any upload. Three uploads
  of a bot run at once and ten more wait, a bot upload may take up to 30 minutes, the answer is 429
  rather than 507 while other uploads hold the server's cap, and the instance's upload limit applies
  behind the shipped proxies. Message and reaction events now carry `server_id`, and the member list
  shows each member's role IDs.
- **Matrix bridge.** Harmony works with the [Matrix bridge](https://github.com/y4my4my4m/harmony-matrix-bridge),
  an application service an instance operator runs beside a Matrix homeserver. Messages, replies,
  images and files cross both ways between a paired channel and Matrix room, in channels without
  end-to-end encryption. Matrix people show as Discord people do: their name and avatar, with a
  Matrix icon or a `MATRIX` label (**Bridge source indicator** in **Appearance**), in messages,
  mentions, the member list, reactions, notifications and their profile card. Harmony members appear
  in Matrix as their own Matrix users or through one shared bridge account, chosen per channel in
  **Server settings** → **Bridges** → **Matrix**. Server managers remove a Matrix person from the
  bridge and erase what it relayed there, as for Discord people. Matrix people's avatars count
  toward the server's limit on stored bridge files, at most 1000 per bridge bot, and are deleted an
  hour after the bridge is removed. Past 1000 avatars in a server, a new one replaces the one unused
  longest. On other instances' copies of the server, a Matrix person's
  messages carry their name and picture; instances on 1.9.7 and older show them as a webhook's.
  (#197, ZaneH)
- **One Bridges page.** **Server settings** → **Bridges** holds the Discord and Matrix bridges on two
  tabs. Links to the former **Discord Bridge** page open the Discord tab.
- **Matrix bridges are set up in the app.** **Server settings** → **Bridges** → **Matrix** pairs
  channels: choose your bridge bot and tick channels from its channel list (one outside the list says
  where to add it), change them later, or unpair the bot. A status card counts the paired channels,
  those with a Matrix room and those still waiting for one, and a manager without a bot gets the setup
  steps and a link to the guide.
- **Keep your messages off a bridge.** **Bridge privacy** in a server's menu stops its Discord or
  Matrix bridge, each on its own, from relaying your messages, edits, reactions and the bots' public
  answers to your slash commands. Deleting a message still reaches the bridge, so a copy relayed
  before is removed too. A bridge also never gets what an opted-out member wrote through a system
  notice: the name of a thread started on their message reads "Thread", notices of a kick or ban and
  AutoMod alerts about them are withheld, and the delete of a withheld message carries only the
  bridge's own mapping. Other people's replies in those threads still cross. The entry shows only in
  servers with a bridge, and the choice lasts when you leave and rejoin. (#197, ZaneH)
- **Discord history import through every bridge.** **Admin** → **Config** → **General** →
  **Discord bridge** → **Discord history import** has a third choice, **All bridges**: besides
  bridges their server's owner runs, the instance's Discord bot and the own-bot bridges the instance
  hosts can import. The three choices are cards with a line each instead of a drop-down. Needs the
  bridge host 2.8.0.
- **Import private Discord channels from Harmony.** A pair whose Discord channel `@everyone` cannot
  read shows a lock. **Import all** and **Import history** name those channels and ask a second
  time before including them; left unticked, they are left out and the others start. On Discord,
  `/bridge import-history scope:all` still starts every channel the member can read in one command.
  The notice the bridge pins in each imported Discord channel no longer sends a push notification,
  and Discord's "pinned a message" line is removed (bridge 2.8.0).
- **Self-host: uploads in an S3-compatible bucket.** `STORAGE_BACKEND=s3` with the `STORAGE_S3_*`
  keys (`BUCKET`, `ENDPOINT`, `REGION`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `FORCE_PATH_STYLE`) in
  `supabase/.env` keeps uploads in Cloudflare R2, MinIO or AWS S3 instead of
  `supabase/volumes/storage`. AWS variables exported in your shell never reach it. An endpoint, key
  or path style not set as `STORAGE_S3_*` is not passed to storage, so what a compose override of
  your own gives is kept. `harmony doctor` warns when storage runs with `STORAGE_BACKEND=s3` and
  without a bucket or keys. Unset, storage stays on disk.

### Fixed

- **Fetching a post's replies from its server shows the right counts.** A fetch that ended while its
  progress was being read reported the counts from before it.
- **A Discord bridge pair on a voice channel shows the channel's name.** The Discord bridge page
  named a pair whose Harmony side is a voice channel's chat by its id; the form for a new pair still
  offers text channels only. (#215, ROODAY)
- **The admin panel no longer stalls the instance.** **Overview**, **Federation** and the **Users**
  filter counts read one stored statistics snapshot instead of many exact counts at once, which held
  every database connection and made other requests fail. **Overview** says when its figures were
  computed, counts accounts and posts of the last 24 hours, and shows chat servers active in the
  last 30 days. A suspension made in the panel updates the counts at once. If a refresh fails, the
  last figures stay, with their age. Totals over very large tables are estimates, marked ≈.
- **Announcements show the emoji or icon their admin chose.** The **Icon** field takes an emoji, or
  info, warning, megaphone, maintenance, update or security; an emoji and `megaphone` showed the
  info icon in the pop-up, on **Today** and in **User settings** → **Announcements**.
- **Live updates come back on their own.** When the instance closed a live feed (an expired sign-in,
  for example), the server's channel list, members and statuses, voice channels, typing, incoming
  calls and timelines stayed closed until a reload; they now reopen within seconds and fetch what
  changed meanwhile. On a slow connection a reconnect could also lose every live feed for good.
- **Thread replies sent during a connection drop appear on their own.** An open thread, in the panel
  or as a page, showed them only after it was reopened.
- **Live reactions on a post shown twice keep updating.** When one copy of the post closed, the
  other stopped receiving reactions.
- **DM call answers and hang-ups, and voice room effects, carry their real sender.** A participant
  can no longer answer, decline or end a call as someone else, or start an effect in another
  member's name. Apps before 1.9.8 cannot answer or end DM calls on an updated instance until they
  update.
- **Answering or declining a call on one device stops it ringing on your others**, calls from other
  instances included. Nobody else in the conversation can stop it for you, and a declined call no
  longer reports "Missed call".
- **Peer-to-peer calls carry their real sender.** Without LiveKit, call signals go through the
  database, which names the sender; no member can offer media or end connections as another. Apps
  before 1.9.8 cannot connect peer-to-peer calls on an updated instance until they update.
- **Downloading a file no longer drops the call you are in.** On the web, following a file link makes
  the browser announce that the page is leaving before it starts the download; calls took that as a
  close. They end when the page really goes.
- **A peer-to-peer call that cannot be joined releases the microphone.** A join that failed kept the
  microphone open and the room's signals connected.
- **Signing out during a call leaves it at once.** The leave was sent after the session ended and
  refused, so others saw you until the connection timed out.
- **A session the server no longer refreshes returns to sign-in.** The tab, and every other tab of the
  browser, stopped answering until a reload.
- **Another account signed in elsewhere in the browser takes the tab over cleanly.** The first account's
  servers, conversations, caches and call go first; an unfinished two-factor sign-in is refused.
- **A member of a peer-to-peer call whose app crashed leaves the call.** Their tile and count stayed
  until they came back.
- **A call cancelled at its microphone prompt no longer disturbs the next one.** The late microphone is
  stopped; before, it replaced the next call's and ended it.
- **Joining a federated call can be cancelled while it loads,** and a camera or screen prompt answered
  after the call releases the device.
- **Closing a tab open over an hour leaves its voice channel at once.**
- **A call ends when its session does, and the microphone with it.** Signing out in another tab, or a
  session revoked from elsewhere, left a running call up in this tab with the microphone on, and the
  other-tab case stayed on the page. The call closes at once and the page returns to sign-in.
- **Rejoining a peer-to-peer call no longer leaves a second connection and doubled audio.**
- **Peer-to-peer calls connect when two people join at the same moment.**
- **A DM call whose join fails stops ringing at once**, with no "No answer" 30 s later.
- **Signing out leaves you offline.** A heartbeat during sign-out no longer showed the account
  online for up to 150 s.
- **A two-factor code that verifies after the 30 s timeout finishes the sign-in properly**, for
  password and provider sign-ins alike, instead of leaving the app half signed in.
- **Settings changed right after a provider sign-in survive a reload.** On a shared device, nothing
  is stored while signed out, and the next account no longer opens at the previous account's last
  server and channel.
- **Closing voice settings, or switching cameras, before the camera starts no longer leaves the
  camera on.**
- **Spatial audio positions end with the call, and the spatial audio on/off setting is each
  account's own.**
- **Removing an attachment keeps the other previews with their files**, and keyboard focus moves to
  the next Remove button.
- **The voice channel easter egg keeps working after Realtime closes its channel.**
- **A message whose key could not reach every member says so.** When the encryption key of a sent
  message cannot be shared with some members, even after a retry, the sender is told they may not be
  able to read it yet. The message is still sent.
- **A forged encrypted message shows as forged.** A message whose signature does not match its
  sender reads "Message hidden", instead of looking like a message waiting for its key.
- **An encrypted message the server stored twice is marked Repeated.** The later copy carries the
  badge.
- **Signing out cancels a key backup still scheduled.**
- **Discord handles that match nobody on Harmony keep their domain.** `@user@host` typed in Discord
  arrives as written instead of as `@user`. (bridge 2.8.0)
- **A reply chain that loops back on itself stops at the repeat.** Remote posts replying to each
  other are fetched once each instead of up to ten times.
- **The `backfill-posts` maintenance script no longer restores removed posts.** It skips deleted
  posts and rewrites content only from the same post, served from its own id, by its stored author.
- **Generated emoji images download through the same address checks as other server fetches.**
- **The bot gateway no longer logs bot messages' metadata.** Discord names, avatars and reply
  excerpts from bridged messages stay out of the logs.
- **Discord people stay in their own channel's member list.** Leaving a bridged channel before its
  member list loaded put its Discord people in the list of the channel opened next, even in another
  server, where they then came and went every minute. A server opened next no longer shows the last
  one's bridged people for a moment either, and a bot gateway that does not answer has 15 seconds.
- **`@` suggests bridged people whichever bot bridges them.** A bridge bot that is private suggested
  its people to its owner only.
- **People added later to a group chat from another instance join it.** Someone here who is added to
  a group this instance already holds becomes a member of it and reads it, earlier messages included,
  and people added together when the group is made all join. Each gets one notice, with the group's
  name. An invite from someone you block, or whom your message setting refuses, does nothing.
- **Add people in a conversation lists everyone in it.** Opened from the header of a group, the
  picker listed nobody already there, and an account whose profile id differs from its sign-in id
  was offered as someone to add.
- **Files stored at the same time no longer pass a server's limit together.** Bot uploads and
  mirrored Discord files claim their space before they are read, and release it when they fail.
- **A reply shows a Discord or Matrix person in their own name colour.** A reply quoting a bridged
  person drew their name in Discord blurple whenever it appeared before the channel's member list
  loaded; it now takes their role colour when the list arrives, as their own message does.
- **A mention of a split-domain account typed with its server's host now opens the account.**
  `@maddy@chat.understars.dev` names the account stored as `@maddy@understars.dev` (Mastodon
  `WEB_DOMAIN` setups, Shoot): new messages store the account itself and show it as
  `@maddy@understars.dev`, as Mastodon does, and mentions already sent, or of an account this
  instance has not met yet, are looked up when clicked instead of doing nothing.
- **A Discord file added by an edit is stored even when the edit lands mid-download**, instead of
  keeping a Discord link that expires after about a day.
- **One deleted Discord attachment no longer keeps a message's other files from being stored.** The
  others are stored at once; only the dead link waits for a re-sign.
- **Mirroring Discord files no longer slows down as a server stores more of them.** The per-server
  limit and the admin's "Storing Discord files" figure take the same time to read however many files
  are stored.
- **History import no longer leaves stray files** when a batch repeats a Discord message or fails
  partway.
- **A Discord message relayed after the history import stored it now notifies.** The live copy
  replaces the quiet imported one, with mentions, unread counts and federation.
- **An import whose bridge went away can be stopped.** "Cancelling…" offers Stop now, and a paused
  import has Resume.
- **Linking replies of a very long imported channel no longer times out.**
- **A thread a moderator deleted stays deleted on the next history import.**
- **Importing again after removing all bridged messages rebuilds threads on their messages,** with
  one "started a thread" line.
- **Starting an import while it is cancelling keeps it running.**
- **Erasing the member who started an import no longer deadlocks with it.**
- **Fast history imports no longer wait out rate limits** when reading and updating their job.
- **A late bridge report can no longer restore an import's cursor after a purge.**
- **Opting back in, or a Restore, stops an erase at once.** A batch already running no longer
  finishes erasing after it.
- **Images in a busy author's Discord messages are re-signed without waiting for another look.**
- **A Discord thread started on an opted-out member's message no longer carries their words as its
  title**, nor does one started before its author opted back in.
- **No account can tell from a refused message whether a Discord user opted out of a bridge.**
- **Erasing a Discord member also clears the title of a thread started on an AutoMod alert about
  them.**
- **Importing a Discord emoji gives up after 15 seconds** instead of waiting forever on Discord's
  CDN.
- **A Discord bridge can no longer move an opted-out member's message to another author, or onto
  them.**
- **Stickers and sounds a manager deletes, and emoji an instance admin purges, stay deleted.** The
  Discord bridge's next sync no longer copies them back and lists them as left removed (bridge
  2.8.0).
- **Public pages of remote accounts load quickly on large instances.** Looking an account up no
  longer reads every profile; the index builds during the upgrade without blocking the instance.
- **Custom emoji a remote account removes disappear from its profile.** Taking every custom emoji
  out of a name and bio left the old ones showing here.
- **Removing a reaction made with a server's custom emoji works on member instances.** The reaction
  could stay once the instance held a second copy of the emoji's image.
- **A server on another instance can no longer flood its members with emoji changes.** A copy takes
  at most 2000 renames, new images and restores an hour; the rest follow at a later sync.
- **An instance admin's removal of another server's emoji outlives the admin's account.** The emoji
  came back at the next sync once that admin's account was deleted.
- **Reactions with a server's custom emoji show as one pill.** Instances that had cached the same
  image twice split them; they are merged on upgrade and at each sync.
- **Server changes reach member instances when servers' clocks differ.** A change made while an
  update was being sent could be dropped; it now goes out in the next update.
- **Every emoji of a server hosted elsewhere reaches its copy.** An old database rule on some
  instances allowed one emoji per name and instance. It refused a second server's emoji of the same
  name, an emoji added again under its old name, and some reactions with remote emoji. The rule is
  removed.
- **A blocked account no longer learns who blocks it.** It could read the block naming it and ask
  whether an account blocked it. Neither answers now, and a call to someone who blocks you says
  "Your call could not be placed."
- **A blocked account can no longer edit its earlier direct messages.** Its edits reached the person
  who blocked it as they were made. They are now refused like new messages; deleting still works.
- **Member searches in Kick, Ban and Roles no longer show another server's members.** A search still
  running when the dialog closed or the server changed could fill the next view.
- **Watch together recovers from a false playback state.** A member who could control the activity
  could keep everyone paused or at the start until the next real control. A state the server does
  not confirm within 3 seconds now gives way, and a late update no longer jumps playback back after
  a seek.
- **Roles → Add members finds members the role lacks.** The list came up empty when the first 30
  matches already held the role.
- **A reply typed into a notification is sent only as the account it was for.** Unsent replies
  survived sign-out and went out as whoever signed in next.
- **Calling someone who blocks you no longer ends your current call first.** From another call,
  Harmony says "Your call could not be placed." before asking to switch calls.
- **A personal emoji's owner is shown to everyone.** An account its owner blocks saw no name, which
  revealed the block.
- **Replies typed into a notification are sent as soon as Harmony has loaded.** A reply from the
  notification while Harmony was still loading waited until you switched back to the tab.
- **Sign-in through your own OIDC provider gets the address from userinfo.** A provider that sends
  the address and name from its userinfo endpoint only, as Better Auth and Authelia 4.39 do, ended
  every sign-in with "Error getting user email from external provider": the sign-in service read
  the ID token alone. `harmony auth add-provider --issuer` now has the sign-in service read
  userinfo, and an ID token signed with the client secret (HS256) no longer matters. Providers that
  already work keep reading the ID token; one that fails this way switches with
  `harmony auth add-provider ID --userinfo`, which asks for the client secret again.
  `harmony auth providers` shows which each one reads.
- **DMs show the other person's new avatar and name at once.** When someone you have a DM or group
  chat with changed their avatar or display name, the conversation kept the old one until you
  opened a server you both belong to. The DM header, the conversation list and their messages now
  update as soon as they save, with or without a shared server.
- **A limit notice says how long to wait in minutes or hours, and names the conversation limit.**
  Reaching an hourly limit said "Try again in 3600 s". The wait is now given as "45 seconds",
  "59 minutes" or "1 hour". Starting conversations, or a group chat, with more people you don't
  know than the instance allows per hour says so and gives the number, instead of "You're doing
  that too quickly".
- **The voice dock works over the media viewer.** With an image or video open full size, the dock
  showed on top but a press on it reached the viewer underneath: dragging the dock moved the image,
  and its buttons did nothing. The dock, docked or minimized, now drags and answers its buttons over
  the viewer, and Escape after pressing one of them still closes the viewer. Other dialogs now
  cover the dock instead of showing it over their own buttons.
- **The voice dock stays at the left edge.** Dropped against the left edge of the window, the
  docked bar jumped back to the middle at the height it was dropped. It now stays where it is
  dropped, also after a reload; released near its home at the bottom centre it still snaps there.
- **Other instances' list keeps up.** Typed text narrows the servers shown at once, and the count
  appears with the answer for that text instead of the previous one's. More than 60 servers loaded
  stay loaded while an instance is still being read; the list is read again in pages. A failed
  **Load more** says so and tries again on the next press. The last **Load more**, on both tabs,
  hands keyboard focus to the first server it added instead of dropping it to the top of the page.
- **Self-hosted instances no longer all go by "Harmony".** The installer offered Harmony, the
  software's name, as the instance name, so other servers listed every instance that kept it under
  that one name, in invite cards and server lists alike. The installer now offers the instance's
  domain (`chat.example.org`), and asks you to confirm Harmony if you type it. Unattended installs
  take `--name` or `HARMONY_INSTANCE_NAME`, else the domain. The instance actor now carries the
  name set in the admin panel, as NodeInfo already did.
- **Renaming the instance reaches its link previews.** A name set in **Admin** → **Config** →
  **Branding** did not reach the server invite page, the invite badge and card widgets, the Drive
  link page or the post and invite oEmbed, which kept the name from the instance's configuration
  file in their titles, "Open in …" buttons and site name. `/instance-info`, which the desktop and
  mobile apps read when adding an instance, and `/health` kept it too. All of them now use the
  admin panel's name, within 30 seconds of a change.
- **A deleted direct message leaves the conversation list.** The preview under a conversation in
  the DM list showed "[deleted]" after a reload once its last message was deleted, and the deleted
  text itself when the message was deleted on another instance, by the other person, or on another
  of your devices. It now shows the message before it, at once on every device, for everyone in
  the conversation; with nothing left it reads "No messages yet". A conversation you open again
  no longer shows messages deleted while it was closed.
- **A server invite's Markdown badge works in chat.** Pasting the badge from **Add to your
  website** (`[![Join …](…/badge.svg)](…/invite/…)`) sent stray brackets, the badge image and the
  bare invite URL. It now sends one link to the invite, labelled "Join …", with the invite card
  below. `![alt](https://…)` sends a link to the image labelled with its alt text, and `\[` and
  `\]` in a link label stand for brackets.
- **A closed invite names the other instance by its address.** The card of an invite to a server
  on another instance that takes no outside members said "Only people on Harmony can join this
  server." whenever that instance kept the default name. It now names the instance's domain, as
  the invite dialog does.
- **Uploads survive a dropped request.** An attachment, avatar, banner or server icon under 6 MB
  whose request failed on the network or stalled ended in "Network error", as some did in Firefox on
  Android. The request is now sent once more a second later, or once the device is back online, and
  an upload the instance had stored, with only its answer lost, completes.
- **Public NeoDB posts appear on imported profiles.** Posts fetched from an account's outbox
  now use the same visibility rules as incoming federation activities, recognizing NeoDB's
  compact `as:Public` audience instead of treating public posts as direct messages.
  (#214, ZaneH)
- **Who a federated post is for is read one way everywhere.** A post whose audience was stated
  on its Create activity alone lost it: followers-only and public posts became unlisted, and a
  direct message became an unlisted post on the sender's profile. A message to an
  account whose name begins with "followers" was taken for a followers-only post and shown to
  the sender's followers. A followers-only post sent to a personal inbox was refused when its
  followers address and the stored one differed by a trailing slash. Recipients written as
  objects were not read; they are now read by their `id`, as Mastodon, Misskey and Pleroma read
  them. The followers collection is now the one the author's profile declares, else
  `<actor>/followers`, as on Misskey.
- **A post addressed to nobody is private.** A fetched post, reply or boosted original that
  names no audience was stored as unlisted, readable by every account here and shown on public
  profile pages; it is now direct, as on Mastodon. A direct message naming no account here is
  no longer stored as a conversation among remote accounts. Opening a Harmony server as a
  profile no longer imports its channel messages as posts. An incoming message to hundreds of
  thousands of addresses took seconds of processing; its addresses are now read in linear time
  and a direct message resolves at most 250 of them.
- **Encrypted thread replies are readable.** In an end-to-end encrypted channel, thread replies
  showed as scrambled text in the thread panel and the full thread view, to their sender too.
  They now read as plaintext for every member holding the channel's keys, after sending, editing,
  reopening or unlocking encryption. The message a thread was started from showed its ciphertext
  in the full view, and in the panel once it refreshed; it is decrypted too. (#181, #217, ZaneH)

### Changed

- **A quieter DM header.** A DM or group shows **Call**, **Search** and **More options** (⋮). A
  call starts with your camera off, and the call bar turns it on while it rings or after it is
  answered; **More options** holds **Add people**, **Start video call** for video from the first
  second, and **Activities**.
- **Send any kind of file.** Chats and Drive take every file type, as Discord does: an APK, an
  executable or a JSON file no longer stops at "isn't allowed". A type your instance's storage does
  not serve as itself is stored as a download under its own name and shows as a file card; HTML,
  SVG, XML and scripts are always stored that way, so nothing sent opens as a page. Size limits are
  unchanged.
- **One Activities button in calls.** Watch or listen together and the games share one
  **Activities** dialog behind the popcorn button: in a call on this instance's servers it offers a
  link or a Drive file to watch together above the games; elsewhere it lists the games. The voice
  dock drops from 14 controls to 10 in three groups parted by separators (the call, what plays in
  it, the view): **Participants**, **Spatial audio**, **Voice settings** and **Pop out call** sit
  under **More options** (⋯). Arrows pointing out open a larger view and arrows pointing in a smaller
  one, in the dock, the minimized dock and the call view alike; the square corners mean full screen
  only, and floating the dock has its own icon instead of Pop out's.
- **Discover communities shows more servers.** On both tabs the search and filters fold behind a
  **Search and filters** button and open folded; the tabs, the count and every active filter stay
  on screen, each filter a chip that clears it, and scrolling the list folds open controls. Other
  instances has one field: it filters the listed servers as you type, and a typed domain is offered
  as **Browse example.social** (or Enter); the known instances still filter by instance. Join sits
  beside a server's icon. A 1280×1000 window fits 4 whole cards on This instance and 12 on Other
  instances; a phone fits 2 and 4.
- **A group chat holds up to 10 people**, its creator included, as a Discord group DM. The picker
  shows the spots left and stops at the tenth person; adding or rejoining past 10 is refused with
  "This group is full". A group started on another instance arrives with everyone its message names.
  A group already larger keeps its members and takes nobody new here until it is below 10.
- **Docs and tests.** The docs cover the changes of 1.9.7, and this file has headings for 1.6.21,
  1.9.5, 1.9.6 and 1.9.7 (#220, #221, impascab). The database test of busy sign-up days passes in
  the first hour of a UTC day (#216, ROODAY).

### Security

- Channel permissions: a member who manages a channel's permissions can no longer move an
  override from one role or member to another. Moving one onto their own role or onto themselves
  handed them permissions they lack, such as Manage Messages given to a moderator role. An override
  now keeps its role or member; giving permissions to someone else adds a new override, which
  allows only permissions its author holds.
- Android: content embedded in the app (activities, YouTube and X posts, media players) can no
  longer run the app's native commands. The Android WebView handed every embedded frame the same
  bridge to the app as Harmony's own page; the bridge now answers Harmony's page only. On a
  WebView too old for that, the app runs no activities and asks to update Android System WebView.

### Notes for self-hosters

- The admin panel's statistics refresh every 5 minutes through pg_cron (`admin-instance-stats`);
  without pg_cron, opening the panel refreshes figures older than 15 minutes. Posts, messages and
  profiles are now vacuumed once 5% of their rows change. Nothing to do.
- Discord history import also has **All bridges**: communities import through every bridge, the
  instance's Discord bot included, set under **Admin** → **Config** → **General** → **Discord
  bridge** → **Discord history import**. Imports through the instance bot and hosted own-bot bridges
  need the bridge host 2.8.0 (`harmony update`).
- Behind your own reverse proxy, pass `/api/federation/activities/socket` as a WebSocket and
  `/activities/` to the web container; `docs/self-host/activities.md` has the nginx locations. The
  bundled Caddy passes both.
- Peer-to-peer calls (instances without LiveKit) send their signals through the database, which
  names the sender. Apps before 1.9.8 cannot connect peer-to-peer calls on an updated instance, and
  cannot answer or end direct-message calls there, until they update; web tabs pick it up on reload.
  LiveKit calls are unaffected.
- Peer-to-peer calls use Google STUN and no TURN unless an admin sets servers in **Admin** →
  **Config** → **Voice & video**; the public openrelay TURN relay is gone. Peers behind strict NATs
  need the instance's own TURN: `docs/self-host/voice.md` sets up coturn in shared-secret mode,
  which gives each account its own credentials.
- An instance still named Harmony from an earlier install is named after its domain by
  `harmony update`, which prints one line. A name set in the admin panel stays. To keep Harmony on
  purpose, set it again in **Admin** → **Config** → **Branding**, or answer Harmony to `harmony config`.

## [1.9.7] - 2026-11-15

### Added

- **Category permissions.** **Edit category** has a **Permissions** tab, as a channel does: the
  **Private category** switch, then each role's channel permissions as **Deny**, **Inherit** or
  **Allow**, voice included. Saving applies them to every channel synced with the category. Closing
  with unsaved changes asks first.
- **Moderators hear about new reports.** Each new report sends a notification to whoever handles
  it: a server's owner and members with Manage Messages for a report about a message in their
  server, the instance's admins and moderators for any other. It names the content and the reason,
  never the reporter, and opens the queue. The admin panel's **Reports** tab, **Server settings** →
  **Reports** and **Instance moderation** in **User settings** show how many wait. **Notify me about
  new reports** at the top of the queue turns the notifications off.
- **Custom emoji in announcements.** `:name:` in an announcement shows the instance's custom emoji
  of that name, in the pop-up, on **Today** and in **User settings** → **Announcements**. Images with
  an `https` address show too.
- **Share any profile, and let anyone read it.** **Copy profile link** comes first in a profile's
  **⋯** menu and copies its address on your instance, `/@name` or `/@name@other.server`. Visitors
  who aren't signed in now see another server's account at that address: its profile and the public
  posts your instance has received, with a link to its own server, instead of a sign-in page.
- **Refresh profile** in another server's account's **⋯** menu reads the account from its server
  now: a new name, avatar or bio shows at once. When that server can't be reached, the profile stays
  as it was.
- **Discord files are stored in the background.** With **Mirror to storage**, the gateway now also
  stores the Discord files of messages already in Harmony, and files over 50 MB: the cap is the
  instance's upload ceiling (`harmony config --upload-ceiling`). Large files are downloaded one at a
  time through a temporary file. Expired links are refreshed through the bridge. **Instance admin** →
  **Config** shows how many files are waiting, too large or failed, and the size stored. One server stores up to
  5120 MB of them (**Stored Discord files per server (MB)** under **Discord history import**, `0`
  for no limit); past it, further files keep their Discord links until the limit is raised.
- **A captcha only when a sign-up looks automated.** Admins can turn on a sign-up check with
  Cloudflare Turnstile or hCaptcha in **Admin** → **Invites** → **Sign-up check**. It appears for a
  second account from the same network within an hour, an email domain new to the instance, or a
  sign-up past a counting limit; most people never see it. It works in the apps too. Off until set up,
  and asked only while **Apply sign-up limits** is on.
- **Import emojis from other instances.** **Admin** → **Emojis** → **Import** lists the custom emojis
  seen in posts and reactions from other instances, by instance and name. Pick one or many: each
  image is copied to your instance and the emoji joins the instance emojis for everyone here, with
  its licence and where it came from kept. A name already in use is offered under another name or
  can be skipped; an existing emoji is never replaced. **Re-host** is now **Copy image to this
  instance**: it only changes where an existing emoji's image is served from.
- **Discord bridge soundboard sync.** The Discord bridge can sync a server's
  soundboard (`/bridge sync-sounds` in harmony-discord-bridge) through three
  bot-gateway endpoints for the server's bridge bot: `GET
  /servers/{id}/sounds`, `POST /servers/{id}/sounds/discord` and `DELETE
  /servers/{id}/sounds/{soundId}`. The bridge deletes only sounds it imported:
  a sound a member uploaded answers `403` `SOUND_NOT_LINKED`.
- **Discord bridge sticker sync.** The same bridge bot can sync a server's
  stickers through `GET /servers/{id}/stickers/discord` (the sticker limit and
  the Discord-linked stickers, removed ones included), `POST
  /servers/{id}/stickers/discord` (copies a PNG, APNG or GIF sticker from
  Discord's CDN; Lottie stickers are refused with `422` `STICKER_FILE`) and
  `DELETE /servers/{id}/stickers/{stickerId}`, which retires the sticker: it
  leaves the picker and the list and no new message can use it, while old
  messages keep showing it. The bridge retires only stickers it imported
  (`403` `STICKER_NOT_LINKED` for a member's), and a server keeps the 60 retired
  last. A message that names a removed or unknown sticker now answers `422`
  `STICKER_REFUSED`.
- **Discord bridge emoji sync.** The same bridge bot can sync a server's emoji
  through `GET /servers/{id}/emojis/discord` (the server's emoji limit and its
  Discord-linked emoji, removed ones included), an `update` flag on `POST
  /servers/{id}/emojis/discord`, and `DELETE /servers/{id}/emojis/{emojiId}`.
  The bridge removes only emoji it imported (`403` `EMOJI_NOT_LINKED` for a
  member's, also one linked by name) and restores only emoji it removed (`403`
  `EMOJI_REMOVED` for one a person removed); a server keeps the 500 it removed
  last.
- **Bot API: gateway capabilities.** `READY` and `GET /users/@me` carry
  `capabilities`, the features this gateway has (`bridge_sound_sync`,
  `bridge_emoji_sync`, `bridge_sticker_sync`, `bridge_history_import`,
  `bridge_privacy`), so a bot can tell an older gateway without calling a
  route that answers `404`.
- **Import Discord history.** A Discord bridge you run yourself can copy a
  paired channel's older messages, threads and pins into its Harmony channel,
  with their original dates and Discord authors. Start it with **Import
  history** or **Import all** in Server settings, Discord Bridge, or with
  `/bridge import-history` in Discord (bridge 2.6.0 or later); each start asks
  for a confirmation. Imported messages are quiet: no notifications, unread
  counts, pings or federation, and a repeat or a restart never duplicates a
  message. Reactions are not imported.
  - It is off until the instance's admin turns it on (**Admin** → **Config** →
    **Discord bridge** → **Discord history import**), and never runs through
    the instance's Discord bot or a bot the instance runs for a community.
  - Messages from people who have left the Discord server are skipped, the
    bridge pins a notice in each Discord channel it imports, and a Discord
    channel that `@everyone` cannot see is imported only when started on
    Discord by someone who can see it.
  - The instance limits how many imports run at once (1) and how many
    messages each stores per minute (600), and with AutoMod's **Exempt bots**
    off a server's blocking keyword, invite and link rules apply to imported
    messages.
- **Bridge privacy.** Discord members decide about their own messages with
  `/bridge-privacy` on Discord: `opt-out` keeps them out of the Harmony server
  from then on, live and imported, `erase` also deletes what the bridge
  already brought, `opt-in` and `status` do what they say. Opting back in,
  or a manager's **Restore**, brings later messages only: history import
  leaves out what the member wrote before. It works with every kind of
  bridge: the member list, mention suggestions and mentions leave out
  opted-out members whatever a bridge sends. For someone who cannot run it, members with Manage Server
  remove a Discord user by ID under **Server settings** → **Discord Bridge** →
  **Bridge privacy**, where **Remove all bridged messages** clears the whole
  server and stops its unfinished imports; instance admins have **Remove all Discord messages** for the
  instance, which also turns Discord history import off. A long erase
  finishes in the background, across restarts. Erasing on Harmony never
  deletes anything on Discord.
- **Bot API: bridge privacy and import limits.** `/bridge/v2/privacy` lists a
  server's opted-out remote users and takes opt-out, opt-in and erase; a
  relayed message or edit of an opted-out author answers `403`
  `BRIDGE_AUTHOR_OPTED_OUT`. `/bridge/v2/config` carries `history_import` and
  `privacy_version`. The import routes answer `403` `import_disabled` while
  import is off, `429` `import_busy` and `import_rate_limited` with
  `Retry-After`, and reject a message that cannot be stored alone (`rejected`
  with `invalid`, `future_date`, `opted_out`, `before_opt_in`, `automod`) instead of failing its
  batch. See the developer docs, Build → Writing a bridge.

### Fixed

- **A Discord reply to a message that is gone arrives without the reply.** A reply relayed
  from Discord to a message erased or purged on Harmony was dropped (`500`); it is now sent
  without the reply link, as Discord shows it. A bot naming a message of another channel gets
  `400` `REPLY_OUT_OF_SCOPE`.
- **Select and copy inline code, settings and dialog text.** Inline code in messages, and the
  text of settings pages, dialogs, profile cards and the audit log, could not be selected. They now
  select like message text; buttons, tabs and switches still do not. (#204, ROODAY)
- **Creating a server no longer fails because of a private server's name.** A server's address
  comes from the Latin letters and digits of its name. When a private server you couldn't see
  already held that address, creating the server failed: めじたぐharmony支部 could not be created
  while a private server's address was `harmony`. It now takes the next free address.
- **A server's custom emojis on other instances.** Members who joined a server from another
  instance saw none of its custom emojis in the emoji picker or in `:name` suggestions. The server
  now sends its emojis to the instances its members are on, and keeps them current as they are
  added, renamed or removed; each shows in that server's section of the picker, and a reaction or
  message with one shows the same emoji on the server. The images stay on the server's instance.
  Both instances need 1.9.7: a server joined earlier gets its emojis the next time a member opens
  it.
- **Every emoji picker lists the same emoji.** The reaction picker showed **My Emoji**, the
  instance's emoji and **AI Generated** only once the composer's picker had been opened.
- **Emoji pickers on phones leave the keyboard down.** Opening the reaction or composer emoji
  picker put the cursor in its search field, and the on-screen keyboard covered most of the list.
  Tap the search field to type.
- **Pasted Discord file links play again after they expire.** With **Refresh on demand**, only
  messages a bridge relayed from Discord got new links; a `cdn.discordapp.com` link someone posted on
  Harmony stopped loading a day later. Viewing it now has the instance's Discord bot re-sign it, as
  it does for a bridged message whose bridge is offline. The message is not marked edited. Needs
  **This instance's Discord bot** set up and offered to communities (**Instance admin** → **Config**
  → **Discord bridge**).
- **Large servers list every member.** Past 1000 members, the member list, the member count and
  `@` suggestions stopped at 1000 on an instance with a row limit, and in any server that size the
  name of someone who had left turned into "Unknown User". The count now comes from the server, the
  list and the suggestions reach every member, and authors keep their names.
- **My Emoji shows your current avatar.** After you changed your avatar, the emoji picker's
  **My Emoji** section kept the old one for up to 15 minutes. It now changes with it, and the
  instance's section with the instance's name and icon.
- **`:P` suggests 😛.** Beside a custom emoji whose name starts with p, typing `:P` listed that
  emoji alone and Enter inserted it. The emoticon's own emoji now leads the list; the same for
  `:D`, `:O`, `:s` and `:p`.
- **Discord bridge: finding a message by its Discord id reads an index.** The bridge asks for the
  Harmony message behind a Discord message on replies, edits, deletes and reactions it has no record
  of (`GET /channels/{id}/messages/lookup`), and the gateway does on a message relayed twice. Both
  read every message of the channel, and every message of the instance when the id was not there.
- **Pinned messages show bridged, webhook and bot authors.** Pins of messages from the Discord
  bridge, webhooks and bots listed "Unknown"; they now show the same name and avatar as in chat.
- **`@` before a name no one has is plain text.** `@5:32`, `@asdfgh` or any `@name` that is no
  account on your instance shows as you typed it, in the message field and in the message, instead
  of a mention that pointed at nobody. Messages sent before show the same way. Names picked from
  the list, or typed exactly as a member's username, are mentions as before. `@name@server` handles
  of other servers are not affected.
- **A reply to a message with an emoji is one line tall again.** The line above the reply drew the
  emoji, even one cut off at the end, 300 px tall, so the replied-to name sat alone between two
  empty gaps.
- **Blocking holds in direct messages, both ways.** While one of you blocks the other, neither can
  send a message, post a call notice or start a new conversation, including from accounts on other
  servers, until the unblock. The person who blocked sees **Unblock** in place of the message field;
  the other gets "Your message could not be delivered" at once instead of a message that retried
  and failed. A blocked account can no longer add you to a group, or back into one you left.
  **Block** never removes a block already in place: on a screen that had not caught up, pressing it
  could unblock.
- **Instance emojis and your own in `:name` suggestions.** Typing `:name` offered them only after
  the emoji picker had been opened once; it now offers them from the first keystroke.
- **Live messages no longer stop until you open another chat.** When the app could not renew your
  sign-in on a flaky connection, it went on with the instance's public key, which closed every live
  feed of the tab: the open conversation or channel, the conversation list, notifications, typing,
  voice channels and the channel list. They stayed closed after the renewal went through, until
  another chat was opened or the app reloaded. The app now keeps its current sign-in until the
  renewal succeeds, and a conversation, channel or notification feed closed this way opens again
  with the next renewal.
- **Other tabs stayed half signed in after a sign-out on a bad connection.** When signing out could
  not reach the server, the other open tabs and windows were not told: they kept showing the
  account while every live feed and request went out signed out, until a reload. They now sign out
  with it.
- **Watch together** plays for the member who starts it again. After they had hidden an earlier
  activity in the call, or when their profile id differs from their sign-in id, their own video
  stayed hidden while everyone else saw it.
- **Watch together at a zoom level other than 100%.** In a browser and in the Android app, with
  **Appearance** → **Zoom level** changed, the video sat away from its place in the call bar and
  in the call view, smaller or larger than it, and the place itself stayed black. It now covers its
  place at every zoom level.
- **Watch together in the Windows, Linux and Android apps.** YouTube, SoundCloud and Spotify
  showed a black frame there: the app's own content rules refused the player page. Those apps now
  load it from your instance, as the macOS and iOS apps do.
- **Link previews and GIFs on public pages.** Visitors who aren't signed in saw every link of a
  post as its address on `/@name`, `/@name@example.social` and a post's own page: no preview card,
  and a link to a GIF as text. They now see the preview stored with the post, the GIF itself, and a
  link to an image or video file as that file. Nothing is fetched when a visitor opens the page.
- **Watch together in the full call view.** Since 1.8.3 the video played behind the call view:
  its place there stayed black while the call bar's small player showed it. It now shows in the
  call view.
- **Watch together in full screen.** With the call view in full screen, the video's place was black
  and its timeline lay across the call's controls. The video now fills the screen; the call's
  controls, the timeline and the title float over it, hide while the pointer rests and come back
  when it moves.
- **Watch together plays only what the call started.** Another member of a call could make your
  app play a link of their choosing at once, with no invite. Members of a call now change only the
  play, pause and position of what is already playing; what plays comes from the server.
- **Custom emoji of accounts on other instances on public pages.** An account on another instance
  that edited its profile showed `:shortcode:` text instead of its custom emoji in its name and bio
  on public profile and post pages. Profiles stored that way are corrected by the upgrade.
- **Bluesky accounts bridged to the fediverse, and other usernames with a dot.** Searching
  `@name.bsky.social@bsky.brid.gy` (Bridgy Fed), a Threads account such as `@john.doe@threads.net`,
  or any account whose username has a dot found nobody; it now finds the account, which you can
  follow and mention. Self-hosted instances could not store such accounts at all; they can now.
- **Opening a remote profile no longer fetches it every time.** A profile whose bio held a link and
  no custom emoji was fetched again from its instance, outbox included, every time anyone opened it.
  It now opens from the stored profile, which is read again in the background at most once a day,
  when someone opens it and the stored copy is over a day old, as Mastodon and Misskey do. Profiles
  found by search also keep the instance's shared inbox and the account's creation date, which the
  spam checks use as its age.

### Changed

- **The member list loads as you scroll**, as on Discord. A server of more than 200 members shows
  its groups and their counts at once and fills in the members near what you see; searching the list,
  `@` suggestions, the kick and ban picker, `from:` in message search and the member pickers of roles,
  private categories and bot commands ask the server, so any member can be found by name. The app no
  longer reads every member of every server at start-up. In a server of more than 1000 members,
  others' presence updates within about 20 seconds.
- **Your own status shows at once in the member list**, in a server of any size: online, away or busy
  where you chose, and **Offline** while you are invisible, as others see you.
- **Emoticons convert as on Discord.** The set is Discord's: `:')` is 🥲, `:'D` 😂, `8-)` 😎, `O:)` 😇,
  `>:(` 😠, `]:)` 😈, `,:)` 😅, `;(` 😭, `:*` 😗, `:s` 😒, with the `=` and nose variants of each.
  `:D` is 😄 and `:(` is 😦, as Discord has them. `:p`, `xD` and `:/` still convert.
- **Emoji names follow Discord where they differed.** `:sunglasses:` is 😎, `:dog:` 🐶, `:cat:` 🐱,
  `:kiss:` 💋, `:umbrella:` ☔, `:snowman:` ⛄, `:pencil:` 📝, `:calendar:` 📆, `:satellite:` 📡,
  `:train:` 🚋, `:post_office:` 🏣, and `:tiger:`, `:horse:`, `:cow:`, `:pig:`, `:camel:`, `:mouse:`,
  `:rabbit:` and `:whale:` are the animal's face. The emoji that held those names answer to
  `:dark_sunglasses:`, `:dog2:`, `:cat2:`, `:couplekiss:`, `:umbrella2:`, `:snowman2:`, `:pencil2:`,
  `:date:`, `:satellite_orbital:`, `:train2:` and the like. A message that holds one of the 19
  names as typed text shows the other emoji now.
- **Group conversations take messages from someone you blocked**, collapsed for you as in Discord.
  One member's block used to stop that person writing in the whole group.
- **Bot API:** importing a Discord emoji through the bridge now respects the server's emoji limit
  (`409` with `"code": "EMOJI_LIMIT"`) and name uniqueness (`409` with `"code": "EMOJI_NAME_TAKEN"`).
- **Drag and shrink images in the media viewer.** With a mouse, an image moves under a drag at any
  zoom, past its own edges too, and stays where you leave it while you zoom with the wheel. The
  wheel, the zoom-out button and the **-** key now go on below the fitted size, down to a tenth of
  it. Zooming out from a close-up stops at the fitted size and centres the image; a double click
  does the same from anywhere. A tall screenshot or other image shown small now zooms up to three
  times its real size, and the wheel zooms smoothly on a trackpad.

### Notes for self-hosters

- Discord history import is off after the upgrade. To let communities import through bridges they
  run themselves, turn it on under **Admin** → **Config** → **Discord bridge** → **Discord history
  import**, and read the notes shown there first. The same section holds the import limits.

## [1.9.6] - 2026-11-10

### Fixed

- **The message field no longer locks after switching servers.** A switch could leave "You do not
  have permission to send messages in this channel" in place of the field until a reload, on 1.9.5
  instances.

## [1.9.5] - 2026-11-10

### Added

- **Slash commands for bots.** Bots register commands with `PUT /commands`; members pick them from
  the `/` list in server channels and threads, fill in typed options (text, numbers, true or false,
  choices, members, channels, roles) and the bot receives `INTERACTION_CREATE`. It answers within
  5 seconds, or defers for up to 15 minutes, publicly ("Alice used /weather") or only to the member
  who ran the command. Shapes follow Discord's; permissions are Harmony permission names. Not in
  encrypted channels or direct messages. See the developer docs, Build → Slash commands.
- **Invite widgets for your website.** The invite dialog's **Add to your website** gives a badge,
  a Markdown badge for READMEs and forums, a join button, a small icon and a card to frame. Each
  shows the server's name and counts and links to the invite.
- **Animate custom emoji** in **User settings** → **Appearance**. Off, animated emoji show their
  first frame, on your screen only. **Reduce motion** does the same.
- **Backslash escapes in messages.** `\*not italic\*`, `\@name`, `\#channel`, `\:emoji:`, `\> line`
  and `\https://link` show as typed, and an escaped mention pings nobody. Inline code keeps its
  backslashes.
- **Instance limits.** Ceilings on what one local account creates and how fast it writes, set in
  the admin panel: servers (100) and bots (25) per account, and rates for messages, posts,
  reactions, follows, server joins, new servers and conversations with strangers. Bots have an
  overall REST ceiling (600 per minute; 3,000 for a linked Discord bridge). An admin can exempt an
  account in **Users**. **Stored files across the instance** adds an optional Drive total.
- **Following import.** **Account migration** takes Mastodon's `following_accounts.csv` or Harmony's
  data export and follows the accounts on it in the background, with the result per account. Locked
  and remote accounts get a request; blocks apply. Posts and likes are not imported, as on Mastodon.
- **Copy your old profile.** After a confirmed move, the new account can copy the old one's display
  name, bio, avatar, banner and profile fields. It is optional and asks before replacing anything.
- **Who can start a conversation.** **Privacy** → **Direct messages**: everyone, server members and
  people you follow, or only people you follow. It also applies to other instances.
- **Sign-up limits.** Disposable email addresses and a sixth account on one inbox in 30 days are
  refused. Disposable mail is also recognized by the mail server behind a domain, so a service's new
  domains are refused too. Accounts per network and per domain in a day are counted, and refused only
  if an admin turns that on, so a campus or office signing up together is not affected. An admin can
  add domains, mail hosts, addresses and ranges to refuse, and list domains that are never limited.
  **Admin** → **Invites** → **Sign-up limits**.
- **Signups tab for staff.** **Admin** → **Signups** lists recent accounts with their email domain,
  shows groups created together, and suspends or unsuspends a selection with one reason. Members can
  report an account for username hoarding or trading.
- **Delete accounts and free their usernames.** Administrators can delete selected accounts in
  **Admin** → **Signups**. The usernames become free at once.
- **Platform names are reserved.** New accounts and renames cannot take the names of 35 large
  services and platforms, such as `discord`, `google`, `openai` and `twitch`. Accounts that already
  hold one keep it.

### Fixed

- **Live updates no longer stop for a whole instance.** Realtime allowed 200 connected clients, 100
  channel joins and 100 messages per second across an instance. Past those, new clients got no live
  updates, a restart could keep disconnecting everyone, and live messages stopped for up to a minute:
  one edit of a server with a few thousand members was enough. `harmony update` raises all three.
- **Encrypted channels across instances.** A server hosted on another instance now shows the lock
  on encrypted channels and the private mark on hidden ones. Accounts from other instances can no
  longer join an encrypted voice channel, where they heard nothing and were heard in plaintext;
  they are told why, and anyone already connected is removed when encryption turns on. In an
  encrypted text channel the message box says why they cannot post, instead of the message
  vanishing.
- **Leave thread does something you can see.** The thread drops off your sidebar until you join or
  post in it again, and the right-click menu shows **Join thread** when you aren't a member. The
  member count follows joins and leaves.
- **Thread drafts stay put.** Text and attachments you leave in a thread opened from the sidebar
  are still there when you come back, after a reload too, and each thread keeps its own. A thread
  you start on a message keeps its draft until you send the first reply.
- **A thread you are reading no longer notifies you.** Replies and mentions in a thread open full
  page make no notification on any of your devices, as in an open channel. Opening the thread marks
  its notifications read, and a mention in a thread opens that thread.
- **Threads read as one conversation.** The starter message scrolls with the replies instead of
  holding the top of the panel and the full view, and the gap under the reply count is gone. The
  thread menu has **Go to first message** and **Show in channel**. The full view's thread menu now
  opens at all; a click on it used to close it again.
- **Links to threads and messages read as references**: `#channel › thread` for a thread or a
  message in one, `#channel` for a message in another server or a DM. A link to a place you cannot
  read stays a plain URL.
- **Mention suggestions take any display name**: kana, kanji, Hangul, accents, full-width letters
  and names with spaces, also while an input method is still composing, and with the full-width
  ＠ of a Japanese input mode.
- **X and Instagram links lose their newer share trackers.** Posts copied from X on the web carry
  `?a=…` and Instagram links `?vrfl=…`; both are now removed with the earlier ones, on the sites and
  their embed mirrors.
- **Default emoji in reply previews** use your emoji pack instead of the system's.
- **Formatting no longer runs inside inline code**: `` `*a*` `` shows its asterisks.
- **Scrolling up right after opening a channel** no longer pulls you back to the newest message.
- **Quoted posts show in place.** A quote reached through a boost, a search or a profile stored
  only a link to the quoted post, as did one whose read failed. The post is now read when you see it.
- **Device linking** on one computer: the signed-in device's button now reads **Show a code to scan
  or copy instead**. It said the new device needed a camera.
- **Refused voice joins across instances.** A person refused by a voice channel on another instance
  now sees the reason at once instead of waiting 20 seconds for a timeout, and no longer stays
  listed in the channel. Works when the hosting instance runs this version.
- **Federated calls in the admin panel.** The **Allow federated voice calls** switch under
  **Config** → **Voice & video** never changed anything. The tab now shows the state the backend
  reports; `ALLOW_FEDERATED_VOICE` decides it.
- **Admin config keeps what you type while it loads.** A value typed in **Admin** → **Config**
  before the stored settings arrived was overwritten, and after a failed load, saving branding
  wrote defaults over the stored values. Each tab now stays locked until its settings are read,
  and says so when the read fails.
- **Installing and updating on arm64.** Harmony 1.9.4's gateway image, `kong:2.8.5`, has no arm64
  build, so `harmony install` and `harmony update` stopped at the image pull on arm64 servers. The
  stack now runs `kong:3.9.4`, and CI checks every image for amd64 and arm64.
- **Messages pausing after a link to a channel you cannot open.** Each channel the server refused
  stopped everything else on the connection for 5 seconds, messages included, up to 30 seconds for
  one link. A refusal now costs about 100 ms and is not retried.
- **Servers with some 90 or more private voice channels.** Opening one took the slots live chat
  needs and could leave the connection stuck for minutes. Harmony now follows 60 private voice
  channels of a server live and reads who is in the others every 30 seconds.

### Changed

- **Bot API:** message text over the instance's length limit answers `400` on create and edit, in
  place of `500`.
- **Bot API:** a message history read returns at most 100 messages and a member list at most 1000;
  a `limit` that is not a whole number takes the default instead of failing. Bot audit rows record
  their server and channel. While the rate-limit check fails, all of a bot's requests also count
  together, up to 3000 a minute.
- **The self-host data API runs PostgREST v14.18**, in place of v12.2.12. CI now tests the same
  version self-hosted instances run.
- **Newer self-host services:** storage-api v1.90.0, whose resumable uploads fail cleanly when a
  connection dies mid-write, Realtime v2.153.6, imgproxy v4.0.22, and with log collection on,
  Logflare 1.50.15 and Vector 0.53.0.

### Security

- Federation, API routes and database functions check what a request acts on, not only who sent
  it. Update to this release.

### Notes for self-hosters

- Supabase Studio is off unless you choose it. An install that never chose has it removed by
  `harmony update`, which prints one line; `harmony studio on` brings it back.
- Sign-up limits and the auth service's per-address limits read the client's address from
  `Sb-Forwarded-For`, which the bundled Caddy sets. Behind another proxy, follow
  [The client address](https://docs.mony.lol/self-host/signup-limits#client-address).
- `harmony update` deletes its own old backups after it succeeds, keeping the newest 5 that changed
  the version and the newest 5 of runs with no new code. The first update on this version can delete
  many at once. To keep them all, set `HARMONY_KEEP_UPDATE_BACKUPS=0` in `self-host/.env` before
  updating. Backups from `harmony backup` and restores stay.
- If you worked around the arm64 error with `docker-compose.arm64.yml`, delete that file and the
  `COMPOSE_FILE` line it needed from `.env`. The instance keeps working if you leave them, on Kong
  2.8.1.
- Installing under a restrictive umask such as 077 or 027 works: `configure.sh` gives the database
  init scripts and mounted files the modes the containers need, and `harmony doctor` checks them.
  An install that already failed this way needs a fresh database: see
  [A restrictive umask](https://docs.mony.lol/self-host/troubleshooting#umask).
- An instance whose `JWT_SECRET` has fewer than 32 characters keeps PostgREST v12.2.12, because later
  versions refuse to start with it. `harmony doctor` warns and says how to replace the secret.
- Instance limits are on after updating, at values well above ordinary use. Stored `antispam`
  values stay as they are; the tighter new-account limits start only on a new install. A script
  writing as a normal account or a v1 or non-Discord bridge can reach them: raise the limit under
  **Anti-spam**, or exempt the account in **Users**.
- Clients can no longer insert into `public.bots`. `create_bot` is the way to make a bot.

## [1.6.21] - 2026-10-08

### Added

- **One-command self-hosting.** `curl -fsSL https://raw.githubusercontent.com/y4my4my4m/harmony/master/self-host/install.sh | bash`
  installs an instance on a blank Linux server: it checks the host (offering
  Docker and a swap file), asks a few questions, checks DNS, starts the
  stack, loads the database and creates the admin account. Re-running it is
  safe.
- **`harmony` command** for operators: `update`, `doctor`, `backup`,
  `restore`, `status`, `logs`, `admin create | reset-password | invite`,
  `registration open | invite | closed`, `config`.
- **`harmony doctor`** checks DNS, certificates, containers, migrations, the
  instance domain, federation through the public URL, the bot gateway, voice,
  push, email, disk, memory, backup age and versions, each with a fix.
- **Discord bridge hosting** on self-hosted instances: the `discord` profile
  runs communities' bridges once hosting is enabled in Admin, Instance.
- Prebuilt images on GHCR: `harmony-web`, `harmony-federation` and
  `harmony-bot-gateway` for amd64 and arm64.

### Notes for self-hosters

- `self-host/` runs Harmony's services from `ghcr.io/y4my4my4m/harmony-*`
  images instead of building them: `HARMONY_VERSION` in `.env` follows the
  checkout (`X.Y.Z` on a release tag, `edge` on master). `HARMONY_BUILD=1
  bash configure.sh` keeps building locally (`docker-compose.build.yml`).
- The web image reads its configuration at start (`/config.json` from the
  container environment): one image serves every instance, and a domain or
  key change needs `docker compose up -d`, no rebuild. `VITE_SUPABASE_URL`
  and `VITE_SUPABASE_ANON_KEY` leave `.env`; `SUPABASE_ANON_KEY` replaces them.
- Caddy strips `/api/federation` before the federation backend, as nginx
  does: user lookups, GIFs, server invites, instance probes and federation
  key generation failed on Caddy installs. Caddy also pins `Accept` on public
  image renders, and `harmony update` restarts Caddy when the Caddyfile
  changes.
- `update.sh` (behind `harmony update`) merges new configuration keys, pulls
  images, backs up the database, roles and configuration into
  `self-host/backups/` before migrating, then recreates containers. An install
  on a release tag updates to the newest release.
- A new install keeps sign-up disabled (`DISABLE_SIGNUP=true` in
  `supabase/.env`) until the installer has created the admin account, then
  applies `REGISTRATION` from `.env`. Existing installs keep their sign-up
  setting; `harmony registration` changes it.
- Docker Compose 2.24.4 or later is required. Python is no longer needed:
  `supabase-overrides.yml` replaces `trim-supabase.py`.
- The Supabase stack is pinned (`SUPABASE_REF_DEFAULT` in `configure.sh`,
  Postgres `15.8.1.060`). Installs made from master keep their current
  `self-host/supabase/` until `bash configure.sh --refresh-supabase`; take a
  backup first.
- `configure.sh` generates the Web Push (VAPID) keys, LiveKit keys and the
  internal API secret when absent, and accepts `admin@example.com` or
  `mailto:admin@example.com` as `VAPID_SUBJECT`.
- `bootstrap.sh` removes `app.settings.jwt_secret` and `app.settings.jwt_exp`
  from the database settings, where upstream Supabase's init stores the JWT
  secret for any session to read; nothing reads them there. It keeps them, with
  a warning, when a function body refers to them. `update.sh` runs it.
- `harmony doctor` checks for the traces of a known attack on exposed
  Postgres (unexpected event triggers, superusers and login roles, functions
  that manage roles or reach server files) and for database, Kong, Logflare
  and Redis ports published or reachable on the public address.
- Google, GitHub and Twitch sign-in are configured with
  `<PROVIDER>_ENABLED`, `<PROVIDER>_CLIENT_ID` and `<PROVIDER>_SECRET` in
  `supabase/.env`.
- Images run Node 24; the federation and bot gateway images run as uid 1000
  (`node`): a volume mounted at the backend's `logs/` must be writable by it.

## [1.6.7] - 2026-10-02

### Added
- **Private calls and presence.** Voice, video and call events travel on
  private channels only the people in the room can join. Online status is
  visible only to people you share a server or conversation with and to
  followers; invisible means offline to everyone. DM calls work across
  instances.
- **QR device pairing.** Link a new device by scanning a code, in either
  direction, instead of typing the recovery phrase. A device can keep a copy of
  its keys so it can link more devices later (opt-in, removable in
  Settings › Encryption).
- **Reactions count as favourites.** Reacting to a post favourites it; removing
  your last reaction removes it. Up to 10 different reactions per person per
  post (instance setting) and 20 different emoji per chat message. Mastodon,
  Misskey and Pleroma each receive reactions in the form they understand.
- **Moderation.** Reports from messages and posts with evidence, forwarding to
  remote instances, a moderator queue; AutoMod rules per server; newcomer
  alerts for owners and moderators.
- **Bots** appear in the member list with a profile card; server owners choose
  which channels a bot may post in.
- **Onboarding.** A suggested welcome server at signup, server welcome screens
  with rules, and discovery categories chosen by the owner.
- **Two-factor authentication** enforced by the server, session management and
  data export.
- **Translations.** German, Spanish, French, Japanese, Korean and Chinese
  cover every string, including the new security, pairing and moderation
  screens.

### Changed
- **Attachments are private.** New chat and DM files are readable only by
  people in that room, through signed links; remote instances get links bound
  to them. Deleted messages' files are removed.
- **Uploads keep the original file**; only files over the size limit are
  shrunk. Images are displayed at the size shown.
- **Discover communities** opens on every click and reopens instantly from
  cache.
- **Unread counts** are computed on read: sending a message no longer slows
  down large servers, and switching servers is much faster.
- The funding heart shows only on phones; desktop uses the sidebar.

### Fixed
- Mentions of users on instances with subdomains, and email addresses turning
  into mentions.
- Chat video and audio uploads were refused.
- Chat jumping while reading history; jumps to a message landing above it.
- The composer and the feed, and the profile page's edges, no longer misalign.
- Ticking a checkbox in Voice & Video settings no longer slides the page.
- Many security fixes across the database, federation and the app.

## [1.6.2] - 2026-10-01

### Added
- **Desktop auto-updates.** The desktop app downloads new releases in the
  background and shows "Update ready" in the server rail; it restarts into the
  new version only when you click. Settings › Advanced shows the version, a
  check button and an auto-download toggle. The Android app shows a notice
  with a link when a new APK is published. This release is the last one to
  install by hand.
- **Voice and video, closer to Discord.** Per-user volume from 0 to 200% with
  a local mute that keeps the level, remembered per user. Screen share opens a
  Go live panel (720p, 1080p or source, 30 or 60 fps); stream audio is its own
  track, so viewers can turn a stream down separately from the voice. Watching
  a stream is opt-in. Tiles gain a menu button, hover volume, live and
  connection badges, grid and focus layouts, a call timer and a reconnecting
  state. Master and input volume sliders now work; master defaults to 100%.
- **Notifications inbox.** The bell opens All, Mentions and Social tabs with
  an unread filter, day groups, inline mark read and remove, and keyboard
  navigation.
- **Today**, rebuilt: announcements, mentions and replies, unread DMs, unread
  channels by server with mark read, active threads, live voice, follow
  requests and top posts from people you follow.
- **Media tab** on every profile, local and remote: a grid of photos and
  videos with sensitive media blurred.
- **Message search filters**, as in Discord: `from:`, `mentions:`, `has:`,
  `in:`, `before:`/`after:`/`during:` and `pinned:`, with suggestions, results
  grouped by channel and jump to message.

### Changed
- DM calls: the call buttons reflect only their own conversation, switching
  calls asks first, callers see ringing tiles, and missed calls say so.
- Spatial audio is off by default and remembers your choice.
- SDR-001 / Neo Kobe 1988 skin reworked: readable red and steel text, square
  frames, fixed icons, lighter scanlines. Existing users get the new
  background after picking the skin again.
- The instance funding window shows progress toward the goal and leads with
  the donation link.
- Double-click to react fires only on empty space in a message;
  double-clicking a word selects it.
- The code block copy button sits beside the language label, clear of the
  message toolbar.

### Fixed
- **@everyone and role mentions** notified everyone regardless of permission.
  @everyone now requires Mention @everyone, roles not marked mentionable need
  the same permission, and bots need it on their install.
- **Push notifications**: enabling push on one device removed it from others;
  replies, reactions and social pushes were never sent; clicks opened the
  wrong page; subscriptions that expired or rotated were never renewed. Push
  now repairs itself after sign-in without prompting again.
- A closed tab or a phone in the background kept notifications for its last
  channel suppressed indefinitely.
- Quiet hours dropped notifications instead of silencing them.
- Creating a server folder, including dragging one server onto another,
  failed.
- Desktop and Android apps: GIFs, federated server discovery and joining,
  user lookup and post links failed.
- Theme editor: the message box disappeared into the background while
  editing, and many colour swatches could not be clicked.
- The file drop overlay could stay on screen; folder tooltips could stay open;
  right-click menus did not close with Escape.
- Author names on posts showed a heavy highlight on hover; the Appearance
  dropdowns were unstyled.
- Code blocks had a blank line above and below.

### Notes for self-hosters
- Six migrations since 1.6.1 (`20261002000001` to `20261003500001`);
  `bootstrap.sh --migrations-only` applies them. Take a backup first.
  `20261003400001` changes who can ping @everyone and unmentionable roles;
  bots without `mention_everyone` on their install stop pinging @everyone.
- Rebuild the federation backend image (`docker compose up -d --build`); the
  push routes changed.
- Desktop auto-updates are signed with a key held in the release repository's
  secrets; forks that publish their own builds need their own key (see
  `docs/DEVELOPMENT.md`).

## [1.6.1] - 2026-09-30

### Added
- **Per-channel end-to-end encryption.** Channel managers (the owner, admins
  and roles with Manage Channels) turn encryption on per channel; the server
  policy (disabled, optional, required) is the floor. Encrypted channels show
  a lock, mentions still notify with "Encrypted message" as the preview, and
  voice encryption follows the channel. The database rejects unencrypted
  messages in encrypted channels, and encrypted channels do not federate.
- **Floating video player**: touch drag and resize, corner snapping clear of
  the composer and keyboard, docks back when its message scrolls into view,
  one video at a time.
- Pins and threads update immediately: the pin badge, pinned list and thread
  panel no longer wait on the server, and failures roll back with a message.
  The pinned-messages button is always in the channel header.

### Changed
- App-wide visual pass: the accent colour reaches every component, surfaces
  are flat, status colours follow the theme (light themes are readable), and
  column headers share one height. Floating surfaces keep their glass behind
  the Appearance blur toggle.
- Social: trending and suggested follows are compact lists; pinned posts line
  up with the feed.
- Private servers, and channels hidden from @everyone, are served over
  federation only to signed requests from accepted members who can view them.
  Harmony signs its reads of remote servers as the reading member, and retries
  signed when a remote instance requires authorized fetch.
- First load is half the size (1030 kB to 515 kB of JavaScript, gzipped); the
  voice library loads when joining a call.
- Server member lists and the home timeline query in milliseconds on large
  servers.
- Server privacy settings have one discovery choice instead of two controls
  for the same setting.

### Fixed
- **Federation authorization.** Undo, Accept/Reject and fetched documents are
  bound to the actor that signed them: remote servers could delete local
  posts, remove other users' follows, take over a remote actor's key, or
  attribute posts to anyone. Remote members can no longer post into channels
  they cannot view.
- **Database access.** Legacy access rules on existing installs let pending
  members read and post in every channel and let a blocked user keep posting
  in a DM; they are removed. Channel visibility is now enforced on messages,
  threads, reactions, search, live updates and notifications. Notification,
  pin and message-rewrite functions no longer trust caller-supplied identity.
- Message search returned nothing on installs created from the 1.6.0 schema.
- The federation backend retained memory for every authenticated request.
- The bot gateway could deliver the same event twice.
- GoToSocial activities were rejected; unlisted posts appeared
  followers-only elsewhere; Mastodon ignored edits; attachments and alt text
  did not federate.
- Light themes: unreadable toasts, grey dialogs and hashtag chips.

### Notes for self-hosters
- Eight migrations since 1.6.0 (`20260930000002` to `20261001200003`);
  `bootstrap.sh --migrations-only` applies them. Take a backup first.
  `20261001200001` converges RLS policies to the canonical set and prints each
  create, keep and drop. `20261001000001` turns encryption on for channels
  that already hold encrypted messages.
- Apply `20261001100001` before starting the new federation backend, and
  rebuild its image (`docker compose up -d --build`); `up -d` alone keeps the
  old image.

## [1.6.0] - 2026-09-30

### Added
- **Onboarding**: invite links survive login, registration and profile setup
  and open the invited server afterwards. Profile setup is a single form with
  the username prefilled from the email or OAuth profile. The no-servers page
  takes a pasted invite link or code, local or remote.
- **Bot developer panel**: bot ID, gateway and REST URLs, token reset with a
  shown-once dialog, and "Add to server". Bot creation and token rotation run
  as single server-side transactions (`create_bot`, `rotate_bot_token`).
- **Social**: alt text on attachments, an "N new posts" queue while scrolled,
  skeleton and error states, Requested/Unfollow follow states, and connected
  threads.
- Escape cancels the reply being composed.

### Changed
- Server discovery shows only real data: actual member counts, featured
  servers only when featured, no activity indicator on every card. Search
  matches the browse results and tolerates punctuation.
- Social timelines, tabs and post cards are flatter and labelled; one header
  per page; "Boost" throughout.
- Design-system buttons are flat fills; emoji used as icons are replaced with
  icons; auth and onboarding screens drop decorative animation.
- Server bot settings offer only the permissions the gateway enforces.
- Messages are delivered over Broadcast with authorised topics.

### Fixed
- **Profiles could be created with moderator or admin flags set.** The insert
  path accepted `is_admin` and related columns from the client; they are now
  forced to false on insert.
- **A bot could change the displayed author of other messages** in channels
  it could post in, through the message metadata route.
- The last server and channel were not remembered between sessions.
- Server custom emoji failed to load when the app opened on DMs or Social.
- On Android 15 and later the keyboard covered the message input.
- Server creation could produce a duplicate server after a partial failure.
- Invite previews showed 0 members to people outside the server.
- A temporary network error sent existing users into profile creation.
- Emoji reactions that federated back to their origin split into two chips;
  existing duplicates are repaired.
- Several listener, timer and media leaks; DM messages dropped by the
  conversation channel are recovered.

### Removed
- Settings that were marked "Coming soon" and did nothing, and an admin chart
  of hard-coded request numbers.
- The unreachable admin bot management page.

### Notes for self-hosters
- Four migrations since 1.5.0; `bootstrap.sh --migrations-only` applies them.
  `20260821000001` deletes federated duplicates of reactions and rewrites
  their shortcodes; take a backup first.
- The federation worker no longer inherits the image healthcheck, which
  reported it unhealthy while it processed jobs.

## [1.5.0] - 2026-08-06

### Added
- **Server and instance rules management**, plus follow requests and public
  instance settings backed by RLS policies.
- **ActivityPub favorites and reblogs** surfaced in notifications.
- Floating video placeholder and invite-modal settings.

### Changed
- Server icon cache invalidation and realtime server-update propagation.
- Comments across the codebase rewritten as terse declarative notes; emoji
  removed from log output.
- Documentation consolidated: `docs/FEDERATION.md` rewritten to describe the
  Node/Express federation backend it actually has, duplicate guides merged,
  `ROADMAP.md` reconciled against the open set in `BUGS.md`.
- `COPYRIGHT`, `TRADEMARK.md` and `LICENSE-ADDITIONAL-TERMS.md` completed and
  made consistent.
- `VERSION` corrected to match `package.json`.

### Fixed
- **MFA recovery codes were unusable.** Enrolment has produced 10-character
  codes since 1.2.0, but every entry field capped input at 8 characters, so
  the stored hash could never match. Anyone who enrolled after 2026-06-02 and
  lost their authenticator could not recover.

### Removed
- Deployment configs carrying real hostnames and certificate paths; only the
  `dev/*.template.conf` files ship now.

### Notes for self-hosters
- Android release APKs are signed again. The signing step decoded its keystore
  with `base64 -d`, which rejects the input outright on a stray carriage return
  or wrapped line, so every build since 1.4.0 silently fell back to a debug APK.

## [1.4.0] - 2026-07-06

Covers 1.2.0, 1.3.0 and 1.3.1, which shipped as GitHub releases without
changelog entries. Ninety-one commits since 1.1.0.

### Added
- **Tauri desktop and Android builds** from the same codebase, with release
  signing wired into CI and a version-stamping script.
- **Discord bridge**: attachment relay, bot gateway improvements, and
  puppeting via webhooks.
- **Klipy** GIF integration with attribution watermark.
- **Encryption v2 over LiveKit**, device approval and trust management,
  offline catch-up for fulfilled key requests, and session-share repair.
- `get_user_conversations`, `get_home_timeline_page` and `get_message_page`
  RPCs for paged loading.
- `FEDERATION.md` describing the ActivityPub implementation.

### Changed
- Video chat reworked.
- Design system and component styles reworked for theming; appearance context
  now resolves per route.
- `is_private` removed from the channel model.

### Fixed
- Federation no longer drops inbound activities; reactions and counters
  propagate in realtime.
- Optimistic update reconciliation, multi-span message rendering, thread
  reply realtime, mobile composer, and media error handling.
- Recovered stranded link-preview and media commits.

### Notes for self-hosters
- The federation backend surfaces its version via `/health` and
  `/.well-known/nodeinfo`.

## [1.1.0] - 2026-05-27

First post-public-release iteration. Focus: a new visual skin, mobile/PWA
polish, federation backend cleanup, and getting the documentation site
honest about the BullMQ migration.

### Added
- **SDR-001 skin** - a noir-cyberpunk visual theme with its own pixel-art
  icon set (MIT-licensed), CRT scanline / HUD-badge decorative toggles,
  dynamic accent-color system, and matching **Neo Kobe** audio theme
  (8 new sound assets: `camera_on`, `dm`, `invite`, `mic_off`, `reaction`,
  `reply`, `screenshare_on/off`).
- **Disable backdrop-blur** toggle in Appearance settings for low-end
  devices.
- **Per-skin decorative options** persisted across sessions.
- **NoRe Sans Pixel Pro v2** font family and specimen.
- **File size** for custom emojis: new `emojis.file_size` column, captured
  during upload, displayed conditionally in `ServerEmojiManagement`.
- **Quick reply queue** in the service worker - replies typed into push
  notifications are now persisted to IndexedDB and drained on auth /
  visibility, so they survive `postMessage` races and closed-tab scenarios.
- Inline formatting toggles (bold, italic) in the rich text editor.
- Image-specific context-menu actions (copy / save image).
- `COPYRIGHT`, `LICENSE-ADDITIONAL-TERMS.md`, `TRADEMARK.md` - explicit
  copyright statement, AGPL §7 attribution requirement, and common-law
  trademark policy for the "Harmony" name and polar-bear logo.
- Self-hosting documentation for instance-customizable assets
  (background images, additional emoji packs).
- **Self-hosting docs route**: `https://docs.mony.lol/self-hosting`
  (previously the website linked to a 404 path). The old
  `/HOW_TO_SELF_HOST` URL now meta-refresh redirects to the canonical
  route.

### Changed
- **MessageContextMenu** surfaces add-reaction, reply, edit, and
  start-thread as primary actions for better discoverability; destructive
  actions are grouped separately.
- **NotificationBell** moved into its own dedicated slot in
  `UserProfileComponent`, with outside-click suppression so the panel
  doesn't immediately close.
- **UserProfileComponent** shows the full ID-card profile bar at every
  width on the SDR-001 skin (improves mobile usability).
- **Push notifications** strip emoji shortcodes from sender names and
  resolve avatar URLs to absolute paths so they render correctly across
  all platforms.
- **Federation User-Agent** now reads from `config.VERSION` (single
  source of truth in `federation-backend/src/config/index.ts`). Previously
  the User-Agent was hard-coded to `Harmony/1.0.0` because
  `config.VERSION` was referenced but never declared in the env schema.
- `/health` and `/.well-known/nodeinfo` (2.0 + 2.1) now report
  `config.VERSION` instead of a hard-coded string.
- The repo now ships a small default set of background images
  (5 login, 2 404, 2 offline) instead of the full collection. Instance
  operators can drop more `.webp` files into
  `public/backgrounds/{login,404,offline}/` and the build picks them up.
- Standardized on `npm` as the package manager (removed `bun.lockb`).
- **CI workflow**: `e2e-tests` no longer references `secrets` in a job-level
  `if:` (GitHub Actions rejects this). Secret presence is hoisted into a
  job-level `env` and read via `env.HAS_TEST_SUPABASE` in each step's `if`.
- **Documentation cleanup**: all references to the legacy pg-boss queue
  backend in `docs-source/guide/`, `docker-compose.{prod,full}.yml`,
  `dev/docker-compose.yml`, and `scripts/install.sh` have been updated
  to reflect that **BullMQ (Redis-backed)** has been the actual job
  backend since the March 2026 migration. The `USE_PGBOSS_QUEUE`
  environment variable is still accepted as a backward-compat alias
  for `USE_BULLMQ_QUEUE` - old `.env` files continue to work.
- Service worker bumped to v3.3.

### Fixed
- **EmojiPopup z-index** raised to `99999` so it stacks above modals when
  triggered from inside one. `usePopupPositioning` now accepts a
  configurable `zIndex` option (default `1050`).
- **NotificationSettings** has a `min-height` so the panel doesn't jump
  around between tabs.
- 12 bug-bash items from the public-release polish pass: chat input bug,
  voice UI inconsistencies, Escape no longer failing to close settings,
  and others.
- **Docs build no longer fails on dead links**: `docs/bot-api.md` and
  `docs/DEVELOPMENT.md` referenced `../LICENSE`, `../COPYRIGHT`,
  `../TRADEMARK.md`, `../SECURITY.md`, `../ROADMAP.md`, `../BUGS.md`
  via VitePress relative links - VitePress can't render files outside
  `docs/`. Replaced with absolute GitHub URLs. (Without this fix,
  `npm run docs:build` exited non-zero and the docs site could not be
  redeployed.)

### Removed
- `db_schema/latest_dev_backup.sql` (reference dump no longer needed).
- `db_schema/archives/` (legacy migration folder; canonical history is
  `db_schema/init/` + `db_schema/migrations/`).

### Notes for self-hosters
- No data migration required.
- Existing `USE_PGBOSS_QUEUE=true` env vars continue to work via the
  backward-compat shim. Update to `USE_BULLMQ_QUEUE=true` at your
  convenience.
- Audio assets were updated; browsers will refetch on the service-worker
  version bump.

## [1.0.1] - 2026-05-25

### Initial public release

First tagged release. Development started in January 2024; commits before this
point are in this repository's history and predate any published release.

Key features at this snapshot:

- Discord-style servers with channels, categories, threads, roles, and permissions
- Direct messages, group DMs, and reactions
- ActivityPub federation: timelines, follows, posts, and inbox/outbox
- Multi-instance servers (members from different Harmony domains in one server)
- End-to-end encryption (Megolm-style) for chat, with cross-device key sharing
- LiveKit-based voice and video for both DMs and server channels
- Bot gateway and plugin system
- Tauri desktop app and web app from the same codebase
- Self-hosting via Docker Compose; install script under `scripts/install.sh`

[Unreleased]: https://github.com/y4my4my4m/harmony/compare/v1.9.10...HEAD
[1.9.10]: https://github.com/y4my4my4m/harmony/compare/v1.9.9...v1.9.10
[1.9.9]: https://github.com/y4my4my4m/harmony/compare/v1.9.8...v1.9.9
[1.9.8]: https://github.com/y4my4my4m/harmony/compare/v1.9.7...v1.9.8
[1.9.7]: https://github.com/y4my4my4m/harmony/compare/v1.9.6...v1.9.7
[1.9.6]: https://github.com/y4my4my4m/harmony/compare/v1.9.5...v1.9.6
[1.9.5]: https://github.com/y4my4my4m/harmony/compare/v1.6.21...v1.9.5
[1.6.21]: https://github.com/y4my4my4m/harmony/compare/v1.6.7...v1.6.21
[1.6.7]: https://github.com/y4my4my4m/harmony/compare/v1.6.2...v1.6.7
[1.6.2]: https://github.com/y4my4my4m/harmony/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/y4my4my4m/harmony/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/y4my4my4m/harmony/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/y4my4my4m/harmony/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/y4my4my4m/harmony/compare/v1.1.0...v1.4.0
[1.1.0]: https://github.com/y4my4my4m/harmony/releases/tag/v1.1.0

1.0.1 predates release tagging and has no tag to link to.

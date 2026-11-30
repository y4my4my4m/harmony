---
title: Activities
description: Turn play-together activities on or off for an instance, and what the proxy needs to carry them.
---

# Activities

Activities are the multiplayer apps members start with **Activities** (see [Play together](/use/play-together)). This page is for instance admins and operators.

## Turn an activity on or off

**Admin** → **Activities** lists every activity this instance ships, with a switch each. Built-in activities start switched on. Turning one off ends its running sessions at once and hides it from every launcher.

| Activity | Players | Runs in |
| --- | --- | --- |
| DrawinPhone | 2–16 | DMs, groups, text channels, voice channels |

## Install an activity package

Besides the built-in activities, an admin can install packages: **Admin** → **Activities** → **Install an activity**, then choose a `.zip` or paste its `https://` address and select **Preview**. The preview shows the name, version, players, where it runs, its size and the package's SHA-256. **Install** stores exactly the previewed file; a package from an address that changed since the preview is refused. A new package starts switched off.

An installed package is served by this instance from its own copy, at `/api/federation/activities/pkg/<id>/<sha256>.js`; nothing is fetched from the author afterwards. **Check for update** previews the package at its address again. **Remove** ends its sessions and deletes it. An instance holds at most 50 packages.

A package runs in the same sandbox as a built-in. It is still code from its author running on your members' devices: install the ones you trust, as you would add a bot.

## What the proxy carries

Three paths serve activities. The bundled Caddy proxy (`self-host/Caddyfile`) carries all of them as installed.

| Path | Served by | Notes |
| --- | --- | --- |
| `/activities/index.json`, `/activities/<id>/…` | web container | The catalog and the built scripts. The catalog carries `Access-Control-Allow-Origin: *` for the desktop and mobile apps, and `Cache-Control: no-cache`; scripts are named by content hash and cached for a year. |
| `/api/federation/activities/frame/<id>` | federation backend | The sandboxed document each activity runs in. |
| `/api/federation/activities/socket` | federation backend | The relay, a WebSocket. Players of other instances connect to it from their own instance's web app. |
| `/api/federation/activities/ticket`, `/start`, `/remote/ticket`, `/remote/start` | federation backend | Sessions with players of other instances (below). |
| `/api/federation/activities/pkg/<id>/<sha256>.<ext>` | federation backend | Installed packages' scripts and icons, served sandboxed and cached for a year. |

Behind your own nginx, the relay needs a location that passes the WebSocket upgrade, ahead of the general `/api/federation/` location:

```nginx
location = /api/federation/activities/socket {
    proxy_pass http://localhost:3001/activities/socket;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 120s;
}
```

`dev/nginx-harmony.template.conf` in the repository holds this location and the two `/activities/` locations.

The frame names the web app as its only script source: the backend reads it from `APP_URL`, which defaults to `https://<INSTANCE_DOMAIN>`. Set `APP_URL` when the web app is served from another origin.

## Isolation

- Each activity runs in an `<iframe sandbox="allow-scripts allow-pointer-lock">`: an opaque origin with no access to the account's session, storage, messages or the page around it. The frame's own `Content-Security-Policy` repeats the sandbox, so the document stays isolated even when opened directly.
- The policy refuses every network connection (`connect-src 'none'`), form, popup, plugin and frame, and loads styles, images, media and fonts only from the activity's own folder.
- An activity is one script. The loader adds it and then a policy that takes no other, from its own folder or any host, in the frame and in every document nested in it.
- The loader removes WebRTC (`RTCPeerConnection`), which no policy covers, from the frame before the activity runs. A nested document would have its own, and runs no script.
- Players talk through the relay in the federation backend. The Harmony client holds the account's token and forwards what the activity sends after checking its size and rate; the activity never sees a token.
- The relay admits accounts that belong to the conversation or channel (and, in a voice channel, are in the call): this instance's on their access token, other instances' on a ticket (below). In a text channel a player needs **Send Messages** there, and a member timed out in the server cannot play in its channels. Every 30 seconds it checks each member's token and membership again and removes those who signed out, left or lost the permission. While GoTrue or the database does not answer, members stay connected for three checks; after that they are disconnected, and their clients reconnect on their own. It limits each connection to 40 messages a second and 1 MB a second, counting a message once per recipient, and holds no game data after a session ends.
- The relay counts its per-address limits by IPv4 address or IPv6 /64, limits sockets that have not yet signed in to 8 per address and 256 in all, and closes a slow reader once 128 MB are queued for sending across all connections.
- A frame that navigates itself to another page is detached at once (Harmony's loader reports the document leaving) and receives nothing further.
- The loader removes the desktop app's message ports (`window.chrome`, `window.webkit`) from the frame before the activity runs.
- A member's avatar reaches the activity only if it loads within 400 ms; a slow or failing avatar address delays no one's game.
- Installed packages are read with at most 32 zip entries and 6 MB unpacked, each file inflated no further than its declared size and none that shares or overlaps another's data, so a crafted zip cannot exhaust the backend's memory or time.
- Installed packages run on computers only. Phones and tablets run the frame in the app's own web process (Android WebView, WKWebView, mobile Safari), where an activity that never yields would freeze the app; the desktop app and desktop browsers run the sandboxed frame in a process of its own. Built-in activities ship with the app and run everywhere.
- The Android app runs no activity when its System WebView lacks WebMessageListener, the API that keeps the app's native bridge from frames; the picker asks the member to update Android System WebView.

What the sandbox cannot stop:

- An activity sees what its players send it and can pass that to any player.
- Browsers apply no content policy to `preconnect` and `dns-prefetch` links (measured in Chromium 148, Firefox 150 and WebKit 26.4): an activity can open a connection to a server it names, which sees the player's IP address and that host name, or have the name looked up.
- Browsers apply none to a frame navigating itself, and Chromium none to `prerender` links: the address of that request reaches the site it names, carrying whatever the activity puts in it, and that site sees the player's IP address. The activity reads no answer. Harmony detaches a frame that navigated after that load, not before it.

Enable activities you trust, as you would install a bot.

## Players from other instances

People on other Harmony instances (1.9.9 and later) play here, and members here play in sessions other instances host. **Admin** → **Activities** shows whether this is on; `ALLOW_FEDERATED_ACTIVITIES=false` in `federation.env` turns it off (see [Configuration](/self-host/configuration#activities)). Off, this instance gives no tickets, starts nothing for other instances, removes their players within 30 seconds, asks no other instance for anything and sends and takes no session notices. The instance federation switches apply as to everything else.

- **Who hosts.** A channel's session runs on the instance of its server; a member of a copy here starts one through that instance. A DM's or group's runs on the instance of its starter.
- **Tickets.** A player's instance asks the host for a ticket in a request signed as the player. The host admits the player as it admits its own members, plus: not suspended, instance not blocked, and in a channel the server's federation on. A ticket opens one session for one person for 10 minutes; the player's instance asks again every 5. A kick, ban, timeout or lost permission removes the player within 30 seconds.
- **Notices.** The host sends a session's start, its player changes (at most every 20 seconds) and its end to the instances of the people who can join: in a channel as the server's notice, in a DM as a direct message of the starter. A notice never opens a conversation. An instance unheard of for 12 minutes counts its session as ended.
- **No code from other instances.** A player runs their own instance's copy of the activity, never the host's. A built-in plays across instances at the same version; an installed package only where both instances installed the same file (same SHA-256). An instance does not offer a package because another one did.
- **Addresses.** A player connects straight to the host's relay, which sees their IP address as the host's LiveKit does in a call. Nothing is relayed through the player's instance.
- **Limits.** 20 tickets a minute per player and 600 per instance; starts by members of one other instance count 30 in 10 minutes, on top of each person's 6.

## Limits

| Limit | Value |
| --- | --- |
| Message between players | 256 KB |
| Shared state | 64 KB |
| Host store | 8 MB, 1,024 keys, 256 KB a value |
| Connections | 5,000 per backend process, 24 per address, new ones at 1 a second per address (bursts of 20) |
| Sessions | 2,000 per backend process; host stores share 256 MB |
| Sessions started | 6 per account in 10 minutes |
| Idle session | ends at once when its last player selects **Leave**, 1 minute after its last player lost the connection; 3 minutes without the relay counts as ended |

A restart of the federation backend loses the game in progress: players reconnect on their own and start again from the activity's lobby.

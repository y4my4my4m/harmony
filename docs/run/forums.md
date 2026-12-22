---
title: Forum channels
description: Creating a forum channel, its tags, guidelines, default reaction, sort order and layout, and the permissions that govern posting and moderation.
---

# Forum channels

A forum channel holds posts: each has a title, up to five tags and a first message, and its replies stay inside it. This page is for server owners and moderators setting up and running a forum. How members read and post is in [Forums](/use/forums).

## Create a forum

1. Right-click a category in the channel list and choose **Create channel**.
2. Under **Channel type**, select **Forum**.
3. Enter a name. Forum names follow the text channel rule: lowercase, with dashes for spaces.
4. Optionally open **More options** to set **Post guidelines** and **Slowmode**.
5. Select **Create channel**.

Creating a channel needs **Manage Channels**. A text or voice channel cannot be turned into a forum, nor a forum into another type.

## Forum settings

Right-click the forum and choose **Edit channel**.

| Tab | Setting | What it does |
|---|---|---|
| **General** | **Post guidelines** | Shown at the top of the post list under **Post guidelines**. Up to 1,024 characters, with markdown. |
| **General** | **Slowmode** | Applies to every message of the forum, first messages and replies. Members with **Manage Messages** are exempt. |
| **Forum** | **Tags** | The forum's tags, in the order members see them. **Add tag** adds a row; each has an emoji (unicode or one of this server's custom emoji), a name of 1 to 20 characters and **Moderated**. Up to 20 tags. Deleting a tag removes it from every post. A saved tag has a copy button for its ID, which webhooks and bots name tags by. |
| **Forum** | **Require a tag on new posts** | New posts need at least one tag. |
| **Forum** | **Default reaction** | An emoji shown in the list on each post without reactions; selecting it reacts to the post's first message. A post with reactions shows its most used one. |
| **Forum** | **Default sort order** | **Recently active** or **Date posted**, for members who have not picked one. |
| **Forum** | **Default layout** | **List** or **Gallery**, for members who have not picked one. |
| **Permissions** | | Channel overrides, as for any channel ([Roles and permissions](/run/roles-permissions#channel-overrides)). |
| **Webhooks** | | Webhooks that open posts and post in them ([Webhooks](/run/webhooks#webhooks-in-a-forum)). |

A [server template](/run/setup#export-a-template) carries the forum with its guidelines, tags and settings; a custom emoji on a tag or as the default reaction is left out.

Select **Save forum settings** on the **Forum** tab to store the tags and settings. The **Forum** tab needs **Manage Channels** and is shown on a server hosted on this instance.

## Permissions

| Action | Permission in the forum |
|---|---|
| See the forum and read its posts | View Channel |
| Start a post | Send Messages |
| Reply in a post | Send Messages in Threads |
| Add a reaction | Add Reactions |
| Rename, close, reopen or change the tags of one's own unlocked post; delete one's own post | none beyond the above |
| Apply or remove a moderated tag | Manage Threads |
| Pin, lock or unlock a post; rename, close, reopen, retag or delete anyone's post | Manage Threads |
| Edit tags and forum settings | Manage Channels |

Bans, timeouts, AutoMod, slow mode and the server rules apply to posts and replies as to any message. A refused first message creates no post.

## Members of other instances

Members who joined the server from another Harmony instance read, post and reply from their own instance. Their posts and replies are checked against the server's roles, bans, timeouts and AutoMod here, and the server's instance sends each post, with its title and tags, to the other instances whose members read the forum. Pins, locks and moderated tags set here reach them too.

An instance running a Harmony version without forums shows the forum as a text channel, with a "started a thread" notice for each post that opens it as a thread.

## Bots and webhooks

A webhook opens a post with `thread_name` and posts in one with `?thread_id=` ([Webhooks API](/build/webhooks#threads-and-forum-posts)). A bot opens a post with `POST /channels/<forum id>/threads` and `applied_tags`, then sends its first message with `thread_id` ([REST API](/build/rest)). Neither applies a moderated tag, and a forum that requires a tag requires one of them too. A post they open has no author member: the list names the webhook or bot that sent its first message.

## Bridges

The Discord bridge pairs a Discord forum with a Harmony forum: posts, replies, tags, lock, close and pin cross both ways, and `/bridge clone-server` creates a Harmony forum for each Discord forum. See [Discord bridge: Forums](/run/discord-bridge#forums). The Matrix bridge does not offer forums for pairing.

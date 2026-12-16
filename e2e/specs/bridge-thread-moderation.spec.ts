// Journey: a Discord bridge against Harmony's thread moderation (bot gateway, 20261203200001). The
// test acts as the bridge with the bridge bot's token, installed as discord_bridge_provision_bot
// installs it: read, send and manage_channels.
//   - a moderator locks a bridged post: the relay of a Discord member's reply is refused with 403
//     Thread is locked, as on 1.9.9, and the post shows no new message to the owner or a member;
//     unlocked, the next relay lands;
//   - a bridge installed with read and send only cannot lock, pin or retag a post or write the
//     forum's tags; with manage_channels it can;
//   - in a forum where @everyone may not send in threads, the bridge's relay into a member's post is
//     refused, and the bridge still opens a post of its own with its first message;
//   - a Discord thread whose title AutoMod blocks opens as Thread and takes the replies relayed into
//     it, with one AutoMod event.
//
// The bot gateway runs as a child process (e2e/specs/botGateway.ts).

import { test, expect, type Browser, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBotGateway, type BotGateway } from './botGateway'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
const GUILD_ID = '900000000000000449'
const DISCORD = {
  support: '4490000000000000100',
  replies: '4490000000000000101',
  general: '4490000000000000102',
  lockedPost: '4490000000000000111',
  ownPost: '4490000000000000112',
  blocked: '4490000000000000113',
}
const DANA = { id: '4490000000000009001', username: 'dana', display_name: 'Dana' }
// Bit 13.
const SEND_MESSAGES_IN_THREADS = 8192

let owner: SpecUser
let member: SpecUser
let server: SeededServer
let gateway: BotGateway
let botId = ''
let token = ''
let supportId = ''
let repliesId = ''
let lockedPostId = ''
const tagIds: Record<string, string> = {}
let discordMessage = 4490000000000001000n

const forumView = (page: Page) => page.getByTestId('forum-view')
const postCard = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })
const panel = (page: Page) => page.locator('.thread-panel')
const postMessages = (page: Page) => panel(page).locator('[data-testid="message-list"] .message-item')

async function api(path: string, init: { method?: string; body?: unknown } = {}) {
  const response = await fetch(`${gateway.url}/api/v1${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await response.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  return { status: response.status, json }
}

/** The bridge's relay of a Discord member's message into a thread. */
function relay(channelId: string, threadId: string, text: string) {
  discordMessage += 1n
  return api(`/channels/${channelId}/messages`, {
    method: 'POST',
    body: { content: text, thread_id: threadId, metadata: { discord_user: DANA, discord_message_id: String(discordMessage) } },
  })
}

async function threadMessageCount(threadId: string): Promise<number> {
  const { count, error } = await admin.from('messages').select('id', { count: 'exact', head: true })
    .eq('thread_id', threadId).eq('is_deleted', false)
  if (error) throw new Error(`messages: ${error.message}`)
  return count ?? 0
}

function installFlags(flags: Record<string, boolean>) {
  return admin.from('bot_server_permissions').update(flags).eq('bot_id', botId).eq('server_id', server.id)
}

/** `user`'s page, signed in, with the forum post `title` open. */
async function openPost(browser: Browser, user: SpecUser, forumId: string, title: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage()
  await signIn(page, user)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await postCard(page, title).locator('.forum-post-open').click()
  return page
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'btmo')
  member = await createUser(admin, 'btmm')
  server = await seedServer(admin, owner, `Bridge moderation ${owner.username}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forums = await admin.from('channels').insert([
    { server_id: server.id, name: 'support', type: 15, category: general?.category ?? null },
    { server_id: server.id, name: 'replies-closed', type: 15, category: general?.category ?? null },
  ]).select('id, name')
  if (forums.error || !forums.data) throw new Error(`forums: ${forums.error?.message}`)
  supportId = forums.data.find((f) => f.name === 'support')!.id
  repliesId = forums.data.find((f) => f.name === 'replies-closed')!.id
  const tags = await admin.from('forum_tags').insert([
    { channel_id: supportId, name: 'bug', moderated: false, position: 0 },
    { channel_id: supportId, name: 'solved', moderated: true, position: 1 },
  ]).select('id, name')
  if (tags.error) throw new Error(`tags: ${tags.error.message}`)
  for (const tag of tags.data ?? []) tagIds[tag.name] = tag.id

  const { data: everyone } = await admin.from('server_roles').select('id').eq('server_id', server.id).eq('is_default', true).single()
  const override = await admin.from('channel_permission_overrides').insert({
    channel_id: repliesId, target_type: 'role', role_id: everyone!.id, allow_permissions: 0, deny_permissions: SEND_MESSAGES_IN_THREADS,
  })
  if (override.error) throw new Error(`override: ${override.error.message}`)

  const asOwner = await userClient(owner)
  const automod = await asOwner.rpc('update_server_automod_settings', {
    p_server_id: server.id,
    p_settings: { enabled: true, exempt_bots: false },
  })
  if (automod.error) throw new Error(`automod settings: ${automod.error.message}`)
  const rule = await asOwner.rpc('upsert_server_automod_rule', {
    p_server_id: server.id,
    p_rule: { name: 'Words449', rule_type: 'keyword', config: { keywords: ['forbiddenword'] }, actions: { block: true, alert: false } },
  })
  if (rule.error) throw new Error(`automod rule: ${rule.error.message}`)

  const { data, error } = await asOwner.rpc('create_bot', {
    p_username: `btm${owner.username.slice(-8)}`,
    p_display_name: 'Discord Bridge',
    p_bio: 'Relays threads',
    p_bot_type: 'bridge',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  botId = data.bot.id
  token = data.token
  const install = await admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
    manage_channels: true,
  })
  if (install.error) throw new Error(`install: ${install.error.message}`)
  const bridge = await admin.from('discord_bridges')
    .insert({ server_id: server.id, bot_id: botId, mode: 'self', discord_guild_id: GUILD_ID, created_by: owner.id })
    .select('id').single()
  if (bridge.error || !bridge.data) throw new Error(`bridge: ${bridge.error?.message}`)
  const pairs = await admin.from('discord_bridge_channels').insert([
    { bridge_id: bridge.data.id, harmony_channel_id: supportId, discord_channel_id: DISCORD.support, discord_channel_name: 'support', direction: 'both', created_by: owner.id },
    { bridge_id: bridge.data.id, harmony_channel_id: repliesId, discord_channel_id: DISCORD.replies, discord_channel_name: 'replies', direction: 'both', created_by: owner.id },
    { bridge_id: bridge.data.id, harmony_channel_id: server.generalChannelId, discord_channel_id: DISCORD.general, discord_channel_name: 'general', direction: 'both', created_by: owner.id },
  ])
  if (pairs.error) throw new Error(`pairs: ${pairs.error.message}`)

  gateway = await startBotGateway()
})

test.afterAll(async () => {
  await gateway?.stop()
  if (server) {
    await admin.from('discord_bridges').delete().eq('server_id', server.id)
    await admin.from('servers').delete().eq('id', server.id)
  }
  if (botId) await admin.from('bots').delete().eq('id', botId)
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a moderator locks a bridged post: the relay is refused, and lands again once unlocked', async ({ browser }) => {
  test.setTimeout(150_000)
  const opened = await api(`/channels/${supportId}/threads`, {
    method: 'POST',
    body: {
      name: 'Crash on start', discord_thread_id: DISCORD.lockedPost, discord_user: DANA,
      message: { content: 'It crashes on start', metadata: { discord_user: DANA, discord_message_id: DISCORD.lockedPost } },
    },
  })
  expect(opened.status).toBe(201)
  lockedPostId = opened.json.id
  expect((await relay(supportId, lockedPostId, 'Any idea?')).status).toBe(201)

  const asOwner = await userClient(owner)
  const lock = await asOwner.from('threads').update({ locked: true }).eq('id', lockedPostId).select('locked').single()
  expect([lock.error, lock.data]).toEqual([null, { locked: true }])

  const refused = await relay(supportId, lockedPostId, 'Replying in a locked post')
  expect([refused.status, refused.json]).toEqual([403, { error: 'Thread is locked' }])
  expect(await threadMessageCount(lockedPostId)).toBe(2)

  for (const viewer of [owner, member]) {
    const page = await openPost(browser, viewer, supportId, 'Crash on start')
    await expect(postMessages(page).filter({ hasText: 'Any idea?' })).toHaveCount(1, { timeout: 30_000 })
    await expect(postMessages(page)).toHaveCount(2)
    await expect(postMessages(page).filter({ hasText: 'Replying in a locked post' })).toHaveCount(0)
    await page.context().close()
  }

  const unlock = await asOwner.from('threads').update({ locked: false }).eq('id', lockedPostId).select('locked').single()
  expect([unlock.error, unlock.data]).toEqual([null, { locked: false }])
  const landed = await relay(supportId, lockedPostId, 'Unlocked, it works again')
  expect([landed.status, landed.json.thread_id]).toEqual([201, lockedPostId])
  expect(await threadMessageCount(lockedPostId)).toBe(3)

  const page = await openPost(browser, member, supportId, 'Crash on start')
  await expect(postMessages(page).filter({ hasText: 'Unlocked, it works again' })).toHaveCount(1, { timeout: 30_000 })
  await expect(postMessages(page)).toHaveCount(3)
  await page.context().close()
})

test('a bridge without manage_channels cannot lock, pin, retag or write tags; with it, it can', async ({ page }) => {
  test.setTimeout(120_000)
  expect((await installFlags({ manage_channels: false })).error).toBeNull()
  try {
    const answers = await Promise.all([
      api(`/threads/${lockedPostId}`, { method: 'PATCH', body: { locked: true } }),
      api(`/threads/${lockedPostId}`, { method: 'PATCH', body: { pinned: true } }),
      api(`/threads/${lockedPostId}`, { method: 'PATCH', body: { applied_tags: [tagIds.solved] } }),
      api(`/channels/${supportId}/forum/tags`, { method: 'POST', body: { name: 'docs' } }),
      api(`/channels/${supportId}/forum`, { method: 'PATCH', body: { require_tag: true } }),
    ])
    expect(answers.map((a) => [a.status, a.json.code ?? a.json.error])).toEqual([
      [403, 'MANAGE_THREADS_REQUIRED'],
      [403, 'MANAGE_THREADS_REQUIRED'],
      [403, 'MANAGE_THREADS_REQUIRED'],
      [403, 'Missing permission in this channel: manage_channels'],
      [403, 'Missing permission in this channel: manage_channels'],
    ])
    const renamed = await api(`/threads/${lockedPostId}`, { method: 'PATCH', body: { name: 'Crash on start (renamed)' } })
    expect(renamed.status).toBe(200)
    const { data: post } = await admin.from('threads').select('locked, pinned, applied_tags').eq('id', lockedPostId).single()
    expect(post).toEqual({ locked: false, pinned: false, applied_tags: [] })
    const { count } = await admin.from('forum_tags').select('id', { count: 'exact', head: true }).eq('channel_id', supportId)
    expect(count).toBe(2)
  } finally {
    expect((await installFlags({ manage_channels: true })).error).toBeNull()
  }

  const pinned = await api(`/threads/${lockedPostId}`, { method: 'PATCH', body: { pinned: true, applied_tags: [tagIds.solved] } })
  expect([pinned.status, pinned.json.pinned, pinned.json.applied_tags]).toEqual([200, true, [tagIds.solved]])

  await signIn(page, owner)
  await loadApp(page, `/chat/${server.id}/${supportId}`, forumView(page))
  await dismissAnnouncements(page)
  const card = postCard(page, 'Crash on start (renamed)')
  await expect(card.getByTestId('forum-tag-solved')).toHaveCount(1, { timeout: 30_000 })
  await expect(card.locator('.forum-post-flag')).toHaveCount(1)
})

test('where @everyone may not send in threads, a relay into a member\'s post is refused and the bridge\'s own post opens', async ({ page }) => {
  test.setTimeout(120_000)
  const asOwner = await userClient(owner)
  const memberPost = await asOwner.rpc('create_forum_post', {
    p_channel_id: repliesId, p_title: 'Announcement', p_tag_ids: [], p_message: { content: [{ type: 'text', text: 'Read only' }] },
  })
  if (memberPost.error) throw new Error(`create_forum_post: ${memberPost.error.message}`)
  const announcementId = memberPost.data.thread_id

  const refused = await relay(repliesId, announcementId, 'A Discord reply')
  expect([refused.status, refused.json]).toEqual([403, { error: 'Missing permission in this channel: send_messages_in_threads' }])
  expect(await threadMessageCount(announcementId)).toBe(1)

  const own = await api(`/channels/${repliesId}/threads`, {
    method: 'POST',
    body: {
      name: 'Posted on Discord', discord_thread_id: DISCORD.ownPost, discord_user: DANA,
      message: { content: 'Opened on Discord', metadata: { discord_user: DANA, discord_message_id: DISCORD.ownPost } },
    },
  })
  expect([own.status, own.json.message?.content]).toEqual([201, 'Opened on Discord'])
  const second = await relay(repliesId, own.json.id, 'A second message')
  expect([second.status, second.json.error]).toEqual([403, 'Missing permission in this channel: send_messages_in_threads'])

  await signIn(page, member)
  await loadApp(page, `/chat/${server.id}/${repliesId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(forumView(page).locator('li[data-testid^="forum-post-"]')).toHaveCount(2, { timeout: 30_000 })
  await postCard(page, 'Announcement').locator('.forum-post-open').click()
  await expect(postMessages(page).filter({ hasText: 'Read only' })).toHaveCount(1, { timeout: 30_000 })
  await expect(postMessages(page)).toHaveCount(1)
})

test('a Discord thread whose title AutoMod blocks opens as Thread and takes its replies', async ({ page }) => {
  test.setTimeout(120_000)
  const opened = await api(`/channels/${server.generalChannelId}/threads`, {
    method: 'POST',
    body: { name: 'forbiddenword plans', discord_thread_id: DISCORD.blocked, discord_user: DANA },
  })
  expect([opened.status, opened.json.name]).toEqual([201, 'Thread'])
  for (const text of ['First reply', 'Second reply']) {
    const sent = await relay(server.generalChannelId, opened.json.id, text)
    expect(sent.status).toBe(201)
  }
  const again = await api(`/channels/${server.generalChannelId}/threads`, {
    method: 'POST',
    body: { name: 'forbiddenword plans', discord_thread_id: DISCORD.blocked, discord_user: DANA },
  })
  expect([again.status, again.json.id]).toEqual([201, opened.json.id])
  expect(await threadMessageCount(opened.json.id)).toBe(2)
  const { data: events } = await admin.from('automod_events').select('hits').eq('server_id', server.id)
    .eq('rule_name', 'Words449').eq('details->>author_key', `discord:${DANA.id}`)
  expect(events).toEqual([{ hits: 1 }])
  const { count: named } = await admin.from('threads').select('id', { count: 'exact', head: true })
    .eq('channel_id', server.generalChannelId).ilike('name', '%forbiddenword%')
  expect(named).toBe(0)

  await signIn(page, member)
  await loadApp(page, `/chat/${server.id}/${server.generalChannelId}`, page.locator('[data-testid="message-list"]'))
  await dismissAnnouncements(page)
  await expect(page.locator('[data-testid="message-list"] .message-item').filter({ hasText: 'forbiddenword' })).toHaveCount(0)
})

// Journey: a Discord bridge in a forum over the bot gateway (20261203200001, capability
// bridge_forums). The test acts as the bridge with the bridge bot's token.
//   - GET /channels/:id/forum lists the tags; the bridge adds one, and a name taken in another case
//     answers 409;
//   - the bridge opens a post with a moderated tag (its platform applied it), posts its first
//     message, then locks, pins and retags it with PATCH /threads/:id: the forum shows the post
//     pinned and locked with its tag;
//   - the bridge sets the forum's settings, and creates a forum as /bridge clone-server does;
//   - a post the bridge did not pair answers 403 BRIDGE_THREAD_NOT_PAIRED;
//   - the owner unpins the post and adds a tag on Harmony: the bridge receives THREAD_UPDATE with
//     the post's Discord id, and FORUM_UPDATE with the new tag.
//
// The bot gateway runs as a child process (e2e/specs/botGateway.ts).

import { test, expect, type Page } from '@playwright/test'
import WebSocket from 'ws'
import {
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
const GUILD_ID = '900000000000000420'
const DISCORD_FORUM_ID = '4200000000000000100'
const DISCORD_POST_ID = '4200000000000000101'
let owner: SpecUser
let server: SeededServer
let gateway: BotGateway
let botId = ''
let token = ''
let forumId = ''
let postId = ''
const tagIds: Record<string, string> = {}

const forumView = (page: Page) => page.getByTestId('forum-view')
const postCard = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })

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

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'fbg')
  server = await seedServer(admin, owner, `Forum bridge ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'support', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tags = await admin.from('forum_tags').insert([
    { channel_id: forumId, name: 'bug', emoji: '🐛', moderated: false, position: 0 },
    { channel_id: forumId, name: 'solved', emoji: null, moderated: true, position: 1 },
  ]).select('id, name')
  if (tags.error) throw new Error(`tags: ${tags.error.message}`)
  for (const tag of tags.data ?? []) tagIds[tag.name] = tag.id

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `fbridge${owner.username.slice(-8)}`,
    p_display_name: 'Discord Bridge',
    p_bio: 'Relays forum posts',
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
  const pair = await admin.from('discord_bridge_channels').insert({
    bridge_id: bridge.data.id, harmony_channel_id: forumId, discord_channel_id: DISCORD_FORUM_ID,
    discord_channel_name: 'support', direction: 'both', created_by: owner.id,
  })
  if (pair.error) throw new Error(`pair: ${pair.error.message}`)

  gateway = await startBotGateway()
})

test.afterAll(async () => {
  await gateway?.stop()
  if (server) {
    await admin.from('discord_bridges').delete().eq('server_id', server.id)
    await admin.from('servers').delete().eq('id', server.id)
  }
  if (botId) await admin.from('bots').delete().eq('id', botId)
  await deleteUser(admin, owner)
})

test('the bridge reads the forum, adds a tag, and opens, locks, pins and retags a post', async () => {
  test.setTimeout(120_000)
  const me = await api('/users/@me')
  expect(me.json.capabilities).toContain('bridge_forums')

  const read = await api(`/channels/${forumId}/forum`)
  expect(read.status).toBe(200)
  expect(read.json.tags.map((t: any) => [t.name, t.moderated])).toEqual([['bug', false], ['solved', true]])

  const added = await api(`/channels/${forumId}/forum/tags`, { method: 'POST', body: { name: 'Docs', emoji: '📄' } })
  expect(added.status).toBe(201)
  expect(added.json).toMatchObject({ name: 'Docs', emoji: '📄', moderated: false, position: 2 })
  tagIds.Docs = added.json.id
  const taken = await api(`/channels/${forumId}/forum/tags`, { method: 'POST', body: { name: 'BUG' } })
  expect([taken.status, taken.json.code]).toEqual([409, 'FORUM_TAG_DUPLICATE'])

  const opened = await api(`/channels/${forumId}/threads`, {
    method: 'POST',
    body: { name: 'Crash on start', discord_thread_id: DISCORD_POST_ID, applied_tags: [tagIds.bug, tagIds.solved] },
  })
  expect(opened.status).toBe(201)
  expect(opened.json.applied_tags).toEqual([tagIds.bug, tagIds.solved])
  postId = opened.json.id
  const first = await api(`/channels/${forumId}/messages`, {
    method: 'POST',
    body: { content: 'It crashes when I open the app', thread_id: postId, metadata: { discord_message_id: DISCORD_POST_ID } },
  })
  expect(first.status).toBe(201)

  const changed = await api(`/threads/${postId}`, {
    method: 'PATCH',
    body: { locked: true, pinned: true, applied_tags: [tagIds.Docs] },
  })
  expect(changed.status).toBe(200)
  expect(changed.json).toMatchObject({
    id: postId, locked: true, pinned: true, applied_tags: [tagIds.Docs], discord_thread_id: DISCORD_POST_ID,
  })

  const settings = await api(`/channels/${forumId}/forum`, {
    method: 'PATCH',
    body: { require_tag: true, default_sort: 'creation', default_layout: 'gallery', default_reaction_emoji: '👍' },
  })
  expect(settings.status).toBe(200)
  expect(settings.json).toMatchObject({ require_tag: true, default_sort: 'creation', default_layout: 'gallery', default_reaction_emoji: '👍' })

  // /bridge clone-server creates a forum for a Discord forum.
  const cloned = await api(`/servers/${server.id}/channels`, { method: 'POST', body: { name: 'ideas', type: 15, description: 'One idea per post' } })
  expect([cloned.status, cloned.json.type]).toEqual([201, 15])
  const { data: clonedRow } = await admin.from('channels').select('type, description').eq('id', cloned.json.id).single()
  expect(clonedRow).toEqual({ type: 15, description: 'One idea per post' })
  const { data: clonedSettings } = await admin.from('forum_settings').select('channel_id').eq('channel_id', cloned.json.id)
  expect(clonedSettings).toHaveLength(1)

  const client = await userClient(owner)
  const ownPost = await client.rpc('create_forum_post', {
    p_channel_id: forumId, p_title: 'Written on Harmony', p_tag_ids: [tagIds.bug], p_message: { content: [{ type: 'text', text: 'hello' }] },
  })
  if (ownPost.error) throw new Error(`create_forum_post: ${ownPost.error.message}`)
  const refused = await api(`/threads/${ownPost.data.thread_id}`, { method: 'PATCH', body: { locked: true } })
  expect([refused.status, refused.json.code]).toEqual([403, 'BRIDGE_THREAD_NOT_PAIRED'])
})

test('the forum shows the post pinned and locked with its tag', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  const card = postCard(page, 'Crash on start')
  await expect(card.getByTestId('forum-tag-Docs')).toBeVisible({ timeout: 30000 })
  await expect(card.getByTestId('forum-tag-bug')).toHaveCount(0)
  await expect(card.locator('.forum-post-flag')).toHaveCount(2)
})

test('changes made on Harmony reach the bridge as THREAD_UPDATE and FORUM_UPDATE', async () => {
  test.setTimeout(120_000)
  const socket = new WebSocket(gateway.wsUrl)
  const events: Array<{ t: string; d: any }> = []
  try {
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    const ready = new Promise<void>((resolve) => {
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        if (frame.t === 'READY') resolve()
        if (frame.t === 'THREAD_UPDATE' || frame.t === 'FORUM_UPDATE') events.push({ t: frame.t, d: frame.d })
      })
    })
    socket.send(JSON.stringify({ op: 2, d: { token } }))
    await ready

    const client = await userClient(owner)
    const unpinned = await client.rpc('set_forum_post_pinned', { p_thread_id: postId, p_pinned: false })
    if (unpinned.error) throw new Error(`set_forum_post_pinned: ${unpinned.error.message}`)
    await expect.poll(() => events.find((e) => e.t === 'THREAD_UPDATE' && e.d.id === postId && e.d.pinned === false)?.d,
      { timeout: 20_000 }).toMatchObject({ locked: true, discord_thread_id: DISCORD_POST_ID, applied_tags: [tagIds.Docs] })

    const { data: current } = await admin.from('forum_tags').select('id, name, emoji, moderated').eq('channel_id', forumId).order('position')
    const saved = await client.rpc('save_forum_tags', {
      p_channel_id: forumId,
      p_tags: [...(current ?? []), { name: 'Question', emoji: '❓', moderated: false }],
    })
    if (saved.error) throw new Error(`save_forum_tags: ${saved.error.message}`)
    await expect.poll(() => events.filter((e) => e.t === 'FORUM_UPDATE' && e.d.channel_id === forumId)
      .some((e) => e.d.tags.some((t: any) => t.name === 'Question' && t.emoji === '❓')), { timeout: 20_000 }).toBe(true)
  } finally {
    socket.close()
  }
})

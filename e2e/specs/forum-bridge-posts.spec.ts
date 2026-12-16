// Journey: a Discord bridge's forum posts over the bot gateway (20261203200001). The test acts as
// the bridge with the bridge bot's token.
//   - a post opens with its first message in one call; a refused first message leaves no post, in
//     one call or two; a message sent later with the removed post's id opens it again;
//   - a post that gets no first message is removed 10 minutes after it opened;
//   - a post locked from Discord refuses the bridge's relay, a moderator's message too, as 1.9.9,
//     with or without manage_channels on the install;
//   - a rename over the bridge keeps the title Thread of a post whose Discord starter opted out;
//   - tag and settings writes are recorded in the bot audit log;
//   - 2,100 threads changed in one statement reach the bridge as THREAD_UPDATE once each.
//
// The bot gateway runs as a child process (e2e/specs/botGateway.ts).

import { test, expect, type Page } from '@playwright/test'
import WebSocket from 'ws'
import {
  addChannel,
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
const GUILD_ID = '900000000000000434'
const DISCORD_FORUM_ID = '4340000000000000100'
// Discord thread ids of the posts, by title.
const DISCORD = {
  oneCall: '4340000000000000101',
  refused: '4340000000000000102',
  leftEmpty: '4340000000000000103',
  abandoned: '4340000000000000104',
  optedOut: '4340000000000000105',
}
const OPTED_OUT_USER = '4340000000000009001'
const BURST = 2100

let owner: SpecUser
let server: SeededServer
let gateway: BotGateway
let botId = ''
let token = ''
let forumId = ''
let burstChannelId = ''
let oneCallId = ''
let leftEmptyId = ''

const forumView = (page: Page) => page.getByTestId('forum-view')
const postCard = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })
const panel = (page: Page) => page.locator('.thread-panel')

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

/** The forum's posts titled `name`. */
async function posts(name: string): Promise<Array<{ id: string; name: string }>> {
  const { data, error } = await admin.from('threads').select('id, name').eq('channel_id', forumId).eq('name', name)
  if (error) throw new Error(`threads: ${error.message}`)
  return data ?? []
}

async function threadExists(id: string): Promise<boolean> {
  const { data, error } = await admin.from('threads').select('id').eq('id', id)
  if (error) throw new Error(`threads: ${error.message}`)
  return (data ?? []).length === 1
}

test.beforeAll(async () => {
  test.setTimeout(240_000)
  owner = await createUser(admin, 'fbp')
  server = await seedServer(admin, owner, `Forum posts ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'support', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  burstChannelId = await addChannel(admin, server, 'burst')

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `fposts${owner.username.slice(-8)}`,
    p_display_name: 'Discord Bridge',
    p_bio: 'Relays forum posts',
    p_bot_type: 'bridge',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  botId = data.bot.id
  token = data.token
  // The flags discord_bridge_provision_bot gives a bridge bot.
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

  // The burst's threads: each hangs off its own notice in #burst.
  for (let from = 0; from < BURST; from += 300) {
    const size = Math.min(300, BURST - from)
    const notices = await admin.from('messages')
      .insert(Array.from({ length: size }, (_, i) => ({
        channel_id: burstChannelId, is_system: true,
        content: [{ type: 'text', text: 'started a thread' }],
        metadata: { type: 'thread_created', thread_name: `Burst ${from + i}` },
      })))
      .select('id')
    if (notices.error || notices.data?.length !== size) throw new Error(`notices: ${notices.error?.message}`)
    const threads = await admin.from('threads').insert(notices.data.map((notice, i) => ({
      channel_id: burstChannelId, parent_message_id: notice.id, name: `Burst ${from + i}`, created_by: owner.id,
    })))
    if (threads.error) throw new Error(`threads: ${threads.error.message}`)
  }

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

test('a post opens with its first message in one call; a refused first message leaves no post', async () => {
  test.setTimeout(120_000)
  const opened = await api(`/channels/${forumId}/threads`, {
    method: 'POST',
    body: {
      name: 'Opened in one call', discord_thread_id: DISCORD.oneCall,
      message: { content: 'First message of the post', metadata: { discord_message_id: DISCORD.oneCall } },
    },
  })
  expect(opened.status).toBe(201)
  expect(opened.json).toMatchObject({ name: 'Opened in one call', discord_thread_id: DISCORD.oneCall })
  expect(opened.json.message).toMatchObject({ channel_id: forumId, thread_id: opened.json.id, content: 'First message of the post' })
  oneCallId = opened.json.id

  // One call, refused: the answer is Create message's, and no post is left.
  const refused = await api(`/channels/${forumId}/threads`, {
    method: 'POST',
    body: { name: 'Never opened', discord_thread_id: DISCORD.refused, message: { content: [] } },
  })
  expect([refused.status, refused.json]).toEqual([400, { error: 'Cannot send an empty message' }])
  expect(await posts('Never opened')).toHaveLength(0)
  expect((await api(`/channels/${forumId}/threads/lookup?discord_thread_id=${DISCORD.refused}`)).status).toBe(404)

  // Two calls, as bridge 2.9.0 makes them: the post, then its first message.
  const empty = await api(`/channels/${forumId}/threads`, {
    method: 'POST', body: { name: 'Left empty', discord_thread_id: DISCORD.leftEmpty },
  })
  expect(empty.status).toBe(201)
  leftEmptyId = empty.json.id
  expect(await posts('Left empty')).toHaveLength(1)
  const first = await api(`/channels/${forumId}/messages`, { method: 'POST', body: { content: [], thread_id: leftEmptyId } })
  expect(first.status).toBe(400)
  expect(await posts('Left empty')).toHaveLength(0)
  expect((await api(`/threads/${leftEmptyId}`)).status).toBe(404)

  // A reply arrives later under the id the bridge holds: the post opens again.
  const later = await api(`/channels/${forumId}/messages`, {
    method: 'POST', body: { content: 'A reply that arrived later', thread_id: leftEmptyId },
  })
  expect([later.status, later.json.thread_id]).toEqual([201, leftEmptyId])
  expect((await posts('Left empty')).map((post) => post.id)).toEqual([leftEmptyId])
  const found = await api(`/channels/${forumId}/threads/lookup?discord_thread_id=${DISCORD.leftEmpty}`)
  expect([found.status, found.json.id]).toEqual([200, leftEmptyId])
})

test('a post that gets no first message is removed 10 minutes after it opened', async () => {
  test.setTimeout(180_000)
  const abandoned = await api(`/channels/${forumId}/threads`, {
    method: 'POST', body: { name: 'Abandoned', discord_thread_id: DISCORD.abandoned },
  })
  expect(abandoned.status).toBe(201)
  expect(await threadExists(abandoned.json.id)).toBe(true)

  const tenMinutesAgo = new Date(Date.now() - 601_000).toISOString()
  const aged = await admin.from('bot_post_starts').update({ opened_at: tenMinutesAgo })
    .in('thread_id', [abandoned.json.id, oneCallId]).select('thread_id')
  if (aged.error) throw new Error(`bot_post_starts: ${aged.error.message}`)
  expect(aged.data).toHaveLength(2)

  // The gateway sweeps once a minute.
  await expect.poll(() => threadExists(abandoned.json.id), { timeout: 120_000, intervals: [2_000] }).toBe(false)
  expect(await threadExists(oneCallId)).toBe(true)
  const { data: rows } = await admin.from('bot_post_starts').select('thread_id, discarded_at')
    .in('thread_id', [abandoned.json.id, oneCallId])
  expect(rows).toHaveLength(1)
  expect(rows?.[0]).toMatchObject({ thread_id: abandoned.json.id })
  expect(rows?.[0].discarded_at).not.toBeNull()
})

test('a post locked from Discord refuses the bridge\'s relay, a moderator\'s message too', async () => {
  test.setTimeout(120_000)
  const locked = await api(`/threads/${oneCallId}`, { method: 'PATCH', body: { locked: true } })
  expect([locked.status, locked.json.locked]).toEqual([200, true])

  const relay = (text: string) => api(`/channels/${forumId}/messages`, { method: 'POST', body: { content: text, thread_id: oneCallId } })
  const relayed = await relay('A moderator replied on Discord')
  expect([relayed.status, relayed.json]).toEqual([403, { error: 'Thread is locked' }])

  // Manage Threads comes with the install's manage_channels flag.
  const flag = (value: boolean) => admin.from('bot_server_permissions').update({ manage_channels: value }).eq('bot_id', botId).eq('server_id', server.id)
  expect((await flag(false)).error).toBeNull()
  try {
    const refused = await relay('Not a moderator')
    expect([refused.status, refused.json]).toEqual([403, { error: 'Thread is locked' }])
  } finally {
    expect((await flag(true)).error).toBeNull()
  }
})

test('a rename over the bridge keeps the title Thread of a post whose Discord starter opted out', async () => {
  test.setTimeout(120_000)
  const optOut = await admin.rpc('bridge_privacy_set_optout', {
    p_server_id: server.id, p_platform: 'discord', p_remote_user_id: OPTED_OUT_USER, p_opted_out: true, p_bot_id: null,
  })
  if (optOut.error) throw new Error(`bridge_privacy_set_optout: ${optOut.error.message}`)

  // Bridge 2.9.0 names an opted-out starter by id alone.
  const opened = await api(`/channels/${forumId}/threads`, {
    method: 'POST',
    body: {
      name: 'My private question', discord_thread_id: DISCORD.optedOut, discord_user: { id: OPTED_OUT_USER },
      message: { content: 'A reply from someone else' },
    },
  })
  expect(opened.status).toBe(201)
  const stored = async () => (await admin.from('threads').select('name').eq('id', opened.json.id).single()).data?.name
  expect(await stored()).toBe('Thread')

  const renamed = await api(`/threads/${opened.json.id}`, { method: 'PATCH', body: { name: 'My private question, edited', pinned: true } })
  expect([renamed.status, renamed.json.name, renamed.json.pinned]).toEqual([200, 'Thread', true])
  expect(await stored()).toBe('Thread')
  expect(await posts('My private question, edited')).toHaveLength(0)
})

test('tag and settings writes are recorded in the bot audit log', async () => {
  test.setTimeout(60_000)
  const tag = await api(`/channels/${forumId}/forum/tags`, { method: 'POST', body: { name: 'Docs' } })
  expect(tag.status).toBe(201)
  expect((await api(`/channels/${forumId}/forum/tags/${tag.json.id}`, { method: 'PATCH', body: { moderated: true } })).status).toBe(200)
  expect((await api(`/channels/${forumId}/forum`, { method: 'PATCH', body: { default_sort: 'creation' } })).status).toBe(200)
  expect((await api(`/channels/${forumId}/forum/tags/${tag.json.id}`, { method: 'DELETE' })).status).toBe(204)

  const { data, error } = await admin.from('bot_audit_log').select('action_type, channel_id')
    .eq('bot_id', botId).like('action_type', 'forum_%').order('created_at')
  if (error) throw new Error(`bot_audit_log: ${error.message}`)
  expect(data).toEqual([
    { action_type: 'forum_tag_created', channel_id: forumId },
    { action_type: 'forum_tag_updated', channel_id: forumId },
    { action_type: 'forum_updated', channel_id: forumId },
    { action_type: 'forum_tag_deleted', channel_id: forumId },
  ])
})

test('the forum shows each post that holds a message, once, and none that was refused or abandoned', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(postCard(page, 'Opened in one call')).toHaveCount(1, { timeout: 30_000 })
  await expect(postCard(page, 'Left empty')).toHaveCount(1)
  await expect(postCard(page, 'Thread')).toHaveCount(1)
  await expect(postCard(page, 'Never opened')).toHaveCount(0)
  await expect(postCard(page, 'Abandoned')).toHaveCount(0)
  await expect(postCard(page, 'My private question')).toHaveCount(0)
  // Cards: a card holds elements of its own under forum-post-* test ids (unread dot, reaction).
  await expect(forumView(page).locator('li[data-testid^="forum-post-"]')).toHaveCount(3)

  await postCard(page, 'Opened in one call').locator('.forum-post-open').click()
  const messages = panel(page).locator('[data-testid="message-list"] .message-item')
  await expect(messages.filter({ hasText: 'First message of the post' })).toHaveCount(1, { timeout: 30_000 })
  await expect(messages.filter({ hasText: 'A moderator replied on Discord' })).toHaveCount(0)
  await expect(messages.filter({ hasText: 'Not a moderator' })).toHaveCount(0)
})

test(`${BURST} threads changed at once reach the bridge as THREAD_UPDATE once each`, async () => {
  test.setTimeout(300_000)
  const socket = new WebSocket(gateway.wsUrl)
  const updates: string[] = []
  try {
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    const ready = new Promise<void>((resolve) => {
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        if (frame.t === 'READY') resolve()
        if (frame.t === 'THREAD_UPDATE' && frame.d.channel_id === burstChannelId) updates.push(frame.d.id)
      })
    })
    socket.send(JSON.stringify({ op: 2, d: { token } }))
    await ready

    // One statement: every stamp falls inside the feed's 30 s overlap.
    const closed = await admin.from('threads').update({ archived: true, archived_at: new Date().toISOString() })
      .eq('channel_id', burstChannelId).select('id')
    if (closed.error) throw new Error(`threads: ${closed.error.message}`)
    expect(closed.data).toHaveLength(BURST)

    await expect.poll(() => new Set(updates).size, { timeout: 240_000, intervals: [2_000] }).toBe(BURST)
    // Three more polls of the feed re-read the burst behind its cursor.
    await new Promise((resolve) => setTimeout(resolve, 8_000))
    expect(updates).toHaveLength(BURST)
    expect(new Set(updates)).toEqual(new Set(closed.data!.map((thread) => thread.id)))
  } finally {
    socket.close()
  }
})

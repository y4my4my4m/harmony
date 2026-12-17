// Journey: the bot gateway's THREAD_UPDATE and FORUM_UPDATE feeds resume where the gateway stopped
// (bot_gateway_feeds, 20261214100003_feed_snapshot.sql).
//   - a bot is connected to a gateway; the owner pins one forum post, and the bot receives it;
//   - the gateway stops; meanwhile the owner locks another post and adds a forum tag;
//   - a gateway started under the same BOT_GATEWAY_ID sends the bot, reconnected within its
//     75 s grace, the locked post and the forum once each, and not the pin it sent before the stop;
//   - a gateway started at the same time under another name (a first start) sends neither.
//
// The bot gateways run as child processes (e2e/specs/botGateway.ts).

import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import {
  adminClient,
  createUser,
  deleteUser,
  seedServer,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBotGateway, type BotGateway } from './botGateway'

const admin = adminClient()
const NAME = `e2e-resume-${randomUUID()}`
let owner: SpecUser
let server: SeededServer
let botId = ''
let token = ''
let forumId = ''
let pinnedId = ''
let lockedId = ''
const gateways: BotGateway[] = []

interface Bot {
  ws: WebSocket
  events: Array<{ t: string; d: any }>
}

/** A connection of the bot to `gateway`, identified; it records THREAD_UPDATE and FORUM_UPDATE. */
async function connect(gateway: BotGateway): Promise<Bot> {
  const ws = new WebSocket(gateway.wsUrl)
  const events: Bot['events'] = []
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const ready = new Promise<void>((resolve) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      if (frame.t === 'READY') resolve()
      if (frame.t === 'THREAD_UPDATE' || frame.t === 'FORUM_UPDATE') events.push({ t: frame.t, d: frame.d })
    })
  })
  ws.send(JSON.stringify({ op: 2, d: { token } }))
  await ready
  return { ws, events }
}

const threadUpdates = (bot: Bot, threadId: string) => bot.events.filter((e) => e.t === 'THREAD_UPDATE' && e.d.id === threadId)
const forumUpdates = (bot: Bot) => bot.events.filter((e) => e.t === 'FORUM_UPDATE' && e.d.channel_id === forumId)

async function post(title: string): Promise<string> {
  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_forum_post', {
    p_channel_id: forumId, p_title: title, p_tag_ids: [], p_message: { content: [{ type: 'text', text: title }] },
  })
  if (error || !data?.thread_id) throw new Error(`create_forum_post: ${error?.message}`)
  return data.thread_id
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'bgfr')
  server = await seedServer(admin, owner, `Feed resume ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'support', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tag = await admin.from('forum_tags').insert({ channel_id: forumId, name: 'bug', emoji: null, moderated: false, position: 0 })
  if (tag.error) throw new Error(`tag: ${tag.error.message}`)

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `feeds${owner.username.slice(-8)}`,
    p_display_name: 'Feed reader',
    p_bio: 'Reads thread changes',
    p_bot_type: 'bridge',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  botId = data.bot.id
  token = data.token
  const install = await admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  })
  if (install.error) throw new Error(`install: ${install.error.message}`)

  pinnedId = await post('Pinned before the stop')
  lockedId = await post('Locked while it is down')
})

test.afterAll(async () => {
  for (const gateway of gateways) await gateway.stop()
  await admin.from('bot_gateway_feeds').delete().eq('gateway', NAME)
  if (server) await admin.from('servers').delete().eq('id', server.id)
  if (botId) await admin.from('bots').delete().eq('id', botId)
  await deleteUser(admin, owner)
})

test('a restarted gateway sends what changed while it was down, once, and nothing it sent before', async () => {
  test.setTimeout(240_000)
  const client = await userClient(owner)

  const first = await startBotGateway({ BOT_GATEWAY_ID: NAME })
  gateways.push(first)
  const before = await connect(first)
  const pinned = await client.rpc('set_forum_post_pinned', { p_thread_id: pinnedId, p_pinned: true })
  if (pinned.error) throw new Error(`set_forum_post_pinned: ${pinned.error.message}`)
  await expect.poll(() => threadUpdates(before, pinnedId).length, { timeout: 20_000 }).toBe(1)
  expect(threadUpdates(before, pinnedId)[0].d).toMatchObject({ pinned: true })
  before.ws.close()
  await first.stop()
  gateways.splice(gateways.indexOf(first), 1)

  const { data: saved, error: savedError } = await admin.from('bot_gateway_feeds').select('feed').eq('gateway', NAME)
  if (savedError) throw new Error(`bot_gateway_feeds: ${savedError.message}`)
  expect((saved ?? []).map((row) => row.feed).sort()).toEqual(['forum_setting_changes', 'thread_state_changes'])

  await test.step('the owner locks a post and adds a tag while no gateway runs', async () => {
    const locked = await client.from('threads').update({ locked: true }).eq('id', lockedId)
    if (locked.error) throw new Error(`lock: ${locked.error.message}`)
    const { data: current } = await admin.from('forum_tags').select('id, name, emoji, moderated').eq('channel_id', forumId).order('position')
    const tags = await client.rpc('save_forum_tags', {
      p_channel_id: forumId,
      p_tags: [...(current ?? []), { name: 'Question', emoji: null, moderated: false }],
    })
    if (tags.error) throw new Error(`save_forum_tags: ${tags.error.message}`)
  })

  const [resumed, fresh] = await Promise.all([
    startBotGateway({ BOT_GATEWAY_ID: NAME }),
    startBotGateway(),
  ])
  gateways.push(resumed, fresh)
  const [after, other] = await Promise.all([connect(resumed), connect(fresh)])
  try {
    await test.step('the resumed gateway sends the locked post and the forum once its grace is over', async () => {
      await expect.poll(() => threadUpdates(after, lockedId).length, { timeout: 100_000 }).toBe(1)
      await expect.poll(() => forumUpdates(after).length, { timeout: 10_000 }).toBe(1)
      // Three more polls: nothing comes twice.
      await new Promise((resolve) => setTimeout(resolve, 6_000))
      expect(threadUpdates(after, lockedId)).toHaveLength(1)
      expect(threadUpdates(after, lockedId)[0].d).toMatchObject({ id: lockedId, locked: true, pinned: false })
      expect(forumUpdates(after)).toHaveLength(1)
      expect(forumUpdates(after)[0].d.tags.map((t: any) => t.name)).toEqual(['bug', 'Question'])
      expect(threadUpdates(after, pinnedId)).toHaveLength(0)
    })

    await test.step('a gateway on its first start sends nothing from before it started', async () => {
      expect(threadUpdates(other, lockedId)).toHaveLength(0)
      expect(threadUpdates(other, pinnedId)).toHaveLength(0)
      expect(forumUpdates(other)).toHaveLength(0)
    })
  } finally {
    after.ws.close()
    other.ws.close()
  }
})

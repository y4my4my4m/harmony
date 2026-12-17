// Journey: a bot gateway that resumes its THREAD_UPDATE feed (bot_gateway_feeds) holds only what
// changed while it was down.
//   - a gateway stops; meanwhile the owner locks a post;
//   - a gateway started under the same BOT_GATEWAY_ID sends the bot a pin the owner makes after it
//     started within seconds, and the lock only once its 75 s grace is over; each arrives once;
//   - a connection opened after the pin went out gets it with the lock, once.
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
const NAME = `e2e-live-hold-${randomUUID()}`
let owner: SpecUser
let server: SeededServer
let botId = ''
let token = ''
let forumId = ''
let lockedId = ''
let pinnedId = ''
const gateways: BotGateway[] = []

interface Bot {
  ws: WebSocket
  events: Array<{ d: any; at: number }>
}

/** A connection of the bot to `gateway`, identified; it records THREAD_UPDATE and when each came. */
async function connect(gateway: BotGateway): Promise<Bot> {
  const ws = new WebSocket(gateway.wsUrl)
  const events: Bot['events'] = []
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const ready = new Promise<void>((resolve) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      if (frame.t === 'READY') resolve()
      if (frame.t === 'THREAD_UPDATE') events.push({ d: frame.d, at: Date.now() })
    })
  })
  ws.send(JSON.stringify({ op: 2, d: { token } }))
  await ready
  return { ws, events }
}

const updates = (bot: Bot, threadId: string) => bot.events.filter((e) => e.d.id === threadId)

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
  owner = await createUser(admin, 'bglh')
  server = await seedServer(admin, owner, `Live hold ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'support', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `hold${owner.username.slice(-8)}`,
    p_display_name: 'Feed reader',
    p_bio: 'Reads thread changes',
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  botId = data.bot.id
  token = data.token
  const install = await admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  })
  if (install.error) throw new Error(`install: ${install.error.message}`)

  lockedId = await post('Locked while it is down')
  pinnedId = await post('Pinned after it starts')
})

test.afterAll(async () => {
  for (const gateway of gateways) await gateway.stop()
  await admin.from('bot_gateway_feeds').delete().eq('gateway', NAME)
  if (server) await admin.from('servers').delete().eq('id', server.id)
  if (botId) await admin.from('bots').delete().eq('id', botId)
  await deleteUser(admin, owner)
})

test('a resumed gateway sends a change made after its start at once, and the backlog after its grace', async () => {
  test.setTimeout(240_000)
  const client = await userClient(owner)

  const first = await startBotGateway({ BOT_GATEWAY_ID: NAME })
  gateways.push(first)
  // Its feeds save a position on their first poll.
  await expect.poll(async () => {
    const { data } = await admin.from('bot_gateway_feeds').select('feed').eq('gateway', NAME).eq('feed', 'thread_state_changes')
    return data?.length ?? 0
  }, { timeout: 20_000 }).toBe(1)
  await first.stop()
  gateways.splice(gateways.indexOf(first), 1)

  const locked = await client.from('threads').update({ locked: true }).eq('id', lockedId)
  if (locked.error) throw new Error(`lock: ${locked.error.message}`)

  const resumed = await startBotGateway({ BOT_GATEWAY_ID: NAME })
  gateways.push(resumed)
  const started = Date.now()
  const bot = await connect(resumed)
  const connections = [bot]
  try {
    await test.step('a pin made after the start arrives within seconds; the lock waits', async () => {
      const pinned = await client.rpc('set_forum_post_pinned', { p_thread_id: pinnedId, p_pinned: true })
      if (pinned.error) throw new Error(`set_forum_post_pinned: ${pinned.error.message}`)
      await expect.poll(() => updates(bot, pinnedId).length, { timeout: 20_000 }).toBe(1)
      expect(updates(bot, pinnedId)[0].d).toMatchObject({ id: pinnedId, pinned: true })
      expect(updates(bot, pinnedId)[0].at - started).toBeLessThan(40_000)
      expect(updates(bot, lockedId)).toHaveLength(0)
    })

    await test.step('a connection opened after the pin went out has neither', async () => {
      connections.push(await connect(resumed))
      await new Promise((resolve) => setTimeout(resolve, 6_000))
      expect(connections[1].events).toHaveLength(0)
    })

    await test.step('the lock arrives once the grace is over, with the pin on the late connection; each change once', async () => {
      await expect.poll(() => updates(bot, lockedId).length, { timeout: 100_000 }).toBe(1)
      expect(updates(bot, lockedId)[0].at - started).toBeGreaterThanOrEqual(60_000)
      expect(updates(bot, lockedId)[0].d).toMatchObject({ id: lockedId, locked: true })
      // Three more polls: nothing comes twice.
      await new Promise((resolve) => setTimeout(resolve, 6_000))
      expect(updates(bot, lockedId)).toHaveLength(1)
      expect(updates(bot, pinnedId)).toHaveLength(1)
      const late = connections[1]
      expect([updates(late, lockedId).length, updates(late, pinnedId).length]).toEqual([1, 1])
      expect(updates(late, pinnedId)[0].d).toMatchObject({ id: pinnedId, pinned: true })
    })
  } finally {
    for (const connection of connections) connection.ws.close()
  }
})

// Journey: threads in a channel whose @everyone override denies Create Public Threads and Send
// Messages in Threads, as a Discord server where only some roles may (bot gateway, Harmony
// 1.9.10). A role's override allows both to the member.
//   - a Discord bridge installed as discord_bridge_provision_bot installs it relays a Discord
//     thread on a bridged message, a standalone one and their replies: Send Messages is enough,
//     as on 1.9.9; members read the replies in the thread;
//   - an ordinary bot holds no role: its thread and its reply there are refused, and so are those
//     of a bot of type Bridge that bridges no channel;
//   - in a channel that denies Send Messages alone, a bot replies in a thread and edits the reply;
//   - the member runs the ordinary bot's slash command in the thread and the bot's answer lands
//     in it.
//
// The bot gateway runs as a child process (e2e/specs/botGateway.ts); the bots drive its REST
// routes and WebSocket.

import { test, expect, type Locator, type Page } from '@playwright/test'
import WebSocket from 'ws'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  grantRole,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBotGateway, type BotGateway } from './botGateway'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
const GUILD_ID = '900000000000000454'
const DISCORD = {
  general: '4540000000000000100',
  starter: '4540000000000000101',
  thread: '4540000000000000102',
  standalone: '4540000000000000103',
}
const DANA = { id: '4540000000000009001', username: 'dana', display_name: 'Dana' }
// Bits 13 and 14.
const THREAD_BITS = 8192 + 16384

let owner: SpecUser
let member: SpecUser
let server: SeededServer
let gateway: BotGateway
let bridgeToken = ''
let botId = ''
let botToken = ''
let unbridgedToken = ''
let newsId = ''
let starterId = ''
let threadId = ''
let discordMessage = 4540000000000001000n

type Interaction = { id: string; channel_id: string; thread_id: string | null; data: { name: string } }

const list = (page: Page) => page.locator('[data-testid="message-list"]').first()

async function api(token: string, path: string, init: { method?: string; body?: unknown } = {}) {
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

/** The bridge's relay of a Discord member's message, into `thread` when given. */
function relay(text: string, thread?: string) {
  discordMessage += 1n
  return api(bridgeToken, `/channels/${server.generalChannelId}/messages`, {
    method: 'POST',
    body: {
      content: text,
      ...(thread ? { thread_id: thread } : {}),
      metadata: { discord_user: DANA, discord_message_id: String(discordMessage) },
    },
  })
}

async function threadMessageCount(id: string): Promise<number> {
  const { count, error } = await admin.from('messages').select('id', { count: 'exact', head: true })
    .eq('thread_id', id).eq('is_deleted', false)
  if (error) throw new Error(`messages: ${error.message}`)
  return count ?? 0
}

async function createBot(client: Awaited<ReturnType<typeof userClient>>, username: string, type: 'bot' | 'bridge') {
  const { data, error } = await client.rpc('create_bot', {
    p_username: username, p_display_name: type === 'bridge' ? 'Discord Bridge' : 'Threadbot', p_bio: 'Threads', p_bot_type: type, p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  return { id: data.bot.id as string, token: data.token as string }
}

/** `member`'s page on a channel with the thread of its starter message open. */
async function openThread(page: Page, channelId = server.generalChannelId, starter = `Weekend plans ${RUN}`): Promise<Locator> {
  await openChannel(page, server.id, channelId)
  await dismissAnnouncements(page)
  const view = list(page).locator('.message-item').filter({ hasText: starter }).getByRole('button', { name: /View Thread/ })
  await expect(view).toBeVisible({ timeout: 30_000 })
  await view.click()
  const panel = page.locator('.thread-panel')
  await expect(panel).toBeVisible({ timeout: 15_000 })
  return panel
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'tbio')
  member = await createUser(admin, 'tbim')
  server = await seedServer(admin, owner, `Thread bits ${RUN}`)
  await addMember(admin, member, server.id)

  const { data: everyone } = await admin.from('server_roles').select('id').eq('server_id', server.id).eq('is_default', true).single()
  const threaders = await grantRole(admin, server.id, member, { name: 'Threaders', position: 1, permissions: [] })
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const news = await admin.from('channels')
    .insert({ server_id: server.id, name: 'news', type: 0, category: general?.category ?? null })
    .select('id').single()
  if (news.error || !news.data) throw new Error(`news: ${news.error?.message}`)
  newsId = news.data.id
  const overrides = await admin.from('channel_permission_overrides').insert([
    // Bit 12.
    { channel_id: newsId, target_type: 'role', role_id: everyone!.id, allow_permissions: 0, deny_permissions: 4096 },
    { channel_id: server.generalChannelId, target_type: 'role', role_id: everyone!.id, allow_permissions: 0, deny_permissions: THREAD_BITS },
    { channel_id: server.generalChannelId, target_type: 'role', role_id: threaders, allow_permissions: THREAD_BITS, deny_permissions: 0 },
  ])
  if (overrides.error) throw new Error(`overrides: ${overrides.error.message}`)

  const asOwner = await userClient(owner)
  const bridgeBot = await createBot(asOwner, `tbb${RUN}`, 'bridge')
  bridgeToken = bridgeBot.token
  const bot = await createBot(asOwner, `tbo${RUN}`, 'bot')
  botId = bot.id
  botToken = bot.token
  const unbridged = await createBot(asOwner, `tbu${RUN}`, 'bridge')
  unbridgedToken = unbridged.token
  // discord_bridge_provision_bot (20261009700001): read, send, manage_channels, manage_roles.
  const installs = await admin.from('bot_server_permissions').insert([
    { bot_id: bridgeBot.id, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true, manage_channels: true, manage_roles: true },
    { bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true },
    { bot_id: unbridged.id, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true },
  ])
  if (installs.error) throw new Error(`install: ${installs.error.message}`)
  const bridge = await admin.from('discord_bridges')
    .insert({ server_id: server.id, bot_id: bridgeBot.id, mode: 'self', discord_guild_id: GUILD_ID, created_by: owner.id })
    .select('id').single()
  if (bridge.error || !bridge.data) throw new Error(`bridge: ${bridge.error?.message}`)
  const pair = await admin.from('discord_bridge_channels').insert({
    bridge_id: bridge.data.id, harmony_channel_id: server.generalChannelId, discord_channel_id: DISCORD.general,
    discord_channel_name: 'general', direction: 'both', created_by: owner.id,
  })
  if (pair.error) throw new Error(`pair: ${pair.error.message}`)

  gateway = await startBotGateway()
  const put = await api(botToken, '/commands', { method: 'PUT', body: [{ name: 'pingthread', description: 'Answers in the thread' }] })
  if (put.status !== 200) throw new Error(`PUT /commands: ${put.status} ${JSON.stringify(put.json)}`)
  const starter = await api(bridgeToken, `/channels/${server.generalChannelId}/messages`, {
    method: 'POST',
    body: { content: `Weekend plans ${RUN}`, metadata: { discord_user: DANA, discord_message_id: DISCORD.starter } },
  })
  if (starter.status !== 201) throw new Error(`starter: ${starter.status} ${JSON.stringify(starter.json)}`)
  starterId = starter.json.id
})

test.afterAll(async () => {
  await gateway?.stop()
  if (server) {
    await admin.from('discord_bridges').delete().eq('server_id', server.id)
    await admin.from('servers').delete().eq('id', server.id)
  }
  await admin.from('bots').delete().eq('owner_id', owner?.id ?? '')
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a bridge relays Discord threads and their replies; an ordinary bot is refused there', async ({ page }) => {
  test.setTimeout(150_000)
  await test.step('the bridge opens the Discord thread on a bridged message, and a standalone one', async () => {
    const opened = await api(bridgeToken, `/channels/${server.generalChannelId}/threads`, {
      method: 'POST',
      body: { name: `Hike ${RUN}`, message_id: starterId, discord_thread_id: DISCORD.thread, discord_user: DANA },
    })
    expect([opened.status, opened.json.name, opened.json.discord_thread_id]).toEqual([201, `Hike ${RUN}`, DISCORD.thread])
    threadId = opened.json.id
    const standalone = await api(bridgeToken, `/channels/${server.generalChannelId}/threads`, {
      method: 'POST',
      body: { name: `Lounge ${RUN}`, discord_thread_id: DISCORD.standalone, discord_user: DANA },
    })
    expect(standalone.status).toBe(201)
  })

  await test.step('each Discord reply lands in the thread', async () => {
    for (const text of [`Saturday works ${RUN}`, `Bring water ${RUN}`]) {
      const sent = await relay(text, threadId)
      expect([sent.status, sent.json.thread_id]).toEqual([201, threadId])
    }
    expect(await threadMessageCount(threadId)).toBe(2)
  })

  await test.step('a bot that bridges nothing holds no role, whatever its type: its thread and its reply are refused', async () => {
    for (const token of [botToken, unbridgedToken]) {
      const own = await api(token, `/channels/${server.generalChannelId}/threads`, {
        method: 'POST', body: { name: 'Bot thread', message_id: starterId },
      })
      const reply = await api(token, `/channels/${server.generalChannelId}/messages`, {
        method: 'POST', body: { content: 'A bot reply', thread_id: threadId },
      })
      expect([[own.status, own.json], [reply.status, reply.json]]).toEqual([
        [403, { error: 'Missing permission in this channel: create_public_threads' }],
        [403, { error: 'Missing permission in this channel: send_messages_in_threads' }],
      ])
    }
    expect(await threadMessageCount(threadId)).toBe(2)
    const { count } = await admin.from('threads').select('id', { count: 'exact', head: true }).eq('channel_id', server.generalChannelId)
    expect(count).toBe(2)
  })

  await test.step('a member reads both replies in the thread', async () => {
    await signIn(page, member)
    const panel = await openThread(page)
    const rows = panel.locator('[data-testid="message-list"] .message-item')
    await expect(rows.filter({ hasText: `Bring water ${RUN}` })).toHaveCount(1, { timeout: 30_000 })
    await expect(rows.filter({ hasText: /Saturday works|Bring water/ })).toHaveCount(2)
    await expect(rows.filter({ hasText: 'A bot reply' })).toHaveCount(0)
  })
})

test('a member runs a bot\'s slash command in the thread and its answer lands there', async ({ page }) => {
  test.setTimeout(150_000)
  const seen: Interaction[] = []
  const answers: number[] = []
  const ws = new WebSocket(gateway.wsUrl)
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const ready = new Promise<void>((resolve) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      if (frame.t === 'READY') resolve()
      if (frame.t === 'INTERACTION_CREATE') {
        seen.push(frame.d)
        void api(botToken, `/interactions/${frame.d.id}/callback`, {
          method: 'POST', body: { type: 4, data: { content: `Pong in the thread ${RUN}` } },
        }).then((res) => answers.push(res.status))
      }
    })
  })
  ws.send(JSON.stringify({ op: 2, d: { token: botToken } }))
  await ready
  try {
    await signIn(page, member)
    let panel = await openThread(page)
    const box = panel.locator('[data-testid="message-input"] .rich-text-editor')
    await expect(box).toBeVisible({ timeout: 15_000 })
    await box.click()
    await box.pressSequentially('/pingthr', { delay: 20 })
    await page.locator('[data-testid="bot-command-suggestion"][data-command-name="pingthread"]').click()
    await expect(page.getByTestId('bot-command-bar')).toBeVisible({ timeout: 5_000 })
    await page.keyboard.press('Enter')

    await expect.poll(() => seen.length, { timeout: 15_000 }).toBe(1)
    expect(seen[0]).toMatchObject({ channel_id: server.generalChannelId, thread_id: threadId, data: { name: 'pingthread' } })
    await expect.poll(() => answers, { timeout: 15_000 }).toEqual([204])
    const { data: stored } = await admin.from('messages').select('thread_id').eq('bot_id', botId)
    expect(stored).toEqual([{ thread_id: threadId }])

    // The stack runs no Realtime: the thread, opened again, reads the answer.
    panel = await openThread(page)
    await expect(panel.getByText(`Pong in the thread ${RUN}`)).toHaveCount(1, { timeout: 15_000 })
  } finally {
    ws.close()
  }
})

test('a bot edits its reply in a thread of a channel where nobody may send but in threads', async ({ page }) => {
  test.setTimeout(150_000)
  const asOwner = await userClient(owner)
  const headline = `Release notes ${RUN}`
  const starter = await asOwner.from('messages')
    .insert({ channel_id: newsId, user_id: owner.id, content: [{ type: 'text', text: headline }] })
    .select('id').single()
  if (starter.error || !starter.data) throw new Error(`news starter: ${starter.error?.message}`)
  const opened = await api(botToken, `/channels/${newsId}/threads`, { method: 'POST', body: { name: `Questions ${RUN}`, message_id: starter.data.id } })
  expect(opened.status).toBe(201)
  const topLevel = await api(botToken, `/channels/${newsId}/messages`, { method: 'POST', body: { content: 'Outside the thread' } })
  expect([topLevel.status, topLevel.json]).toEqual([403, { error: 'Missing permission in this channel: send_messages' }])

  const sent = await api(botToken, `/channels/${newsId}/messages`, {
    method: 'POST', body: { content: `Looking it up ${RUN}`, thread_id: opened.json.id },
  })
  expect(sent.status).toBe(201)
  const edited = await api(botToken, `/messages/${sent.json.id}`, { method: 'PATCH', body: { content: `It ships on Friday ${RUN}` } })
  expect([edited.status, edited.json.content]).toEqual([200, `It ships on Friday ${RUN}`])
  const merged = await api(botToken, `/messages/${sent.json.id}/metadata`, { method: 'PATCH', body: { metadata: { ticket: RUN } } })
  expect([merged.status, merged.json.metadata.ticket]).toEqual([200, RUN])

  await signIn(page, member)
  const panel = await openThread(page, newsId, headline)
  const rows = panel.locator('[data-testid="message-list"] .message-item')
  await expect(rows.filter({ hasText: `It ships on Friday ${RUN}` })).toHaveCount(1, { timeout: 30_000 })
  await expect(rows.filter({ hasText: `Looking it up ${RUN}` })).toHaveCount(0)
})

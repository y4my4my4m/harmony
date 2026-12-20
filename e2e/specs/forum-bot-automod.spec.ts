// Journey: the server's AutoMod on a bot's forum posts, answered over the bot REST API as Discord
// answers a blocked message: 403 `{ error, code: "AUTOMOD_BLOCKED" }`, no database text.
//   - a post whose title AutoMod blocks is refused and not opened;
//   - a post whose first message AutoMod blocks is refused and not opened, sent with the post or
//     after it;
//   - a Discord bridge's rename AutoMod blocks is refused and the post keeps its title;
//   - the forum lists the clean posts only.
// The server does not exempt bots. The bot gateway runs as a child process (e2e/specs/botGateway.ts).

import { test, expect, type Page } from '@playwright/test'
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
const BLOCKED = { error: "Blocked by the server's AutoMod", code: 'AUTOMOD_BLOCKED' }
const GUILD_ID = '900000000000000446'
const DISCORD_FORUM_ID = '4460000000000000100'
const DISCORD_POST_ID = '4460000000000000101'
let owner: SpecUser
let server: SeededServer
let gateway: BotGateway
let botId = ''
let token = ''
let forumId = ''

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

/** Threads of the forum whose name contains `text`. */
async function posts(text: string): Promise<string[]> {
  const { data, error } = await admin.from('threads').select('name').eq('channel_id', forumId).ilike('name', `%${text}%`)
  if (error) throw new Error(`threads: ${error.message}`)
  return (data ?? []).map((row) => row.name).sort()
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'fbam')
  server = await seedServer(admin, owner, `Forum AutoMod ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'support', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  const asOwner = await userClient(owner)
  const automod = await asOwner.rpc('update_server_automod_settings', {
    p_server_id: server.id,
    p_settings: { enabled: true, exempt_bots: false },
  })
  if (automod.error) throw new Error(`automod settings: ${automod.error.message}`)
  const rule = await asOwner.rpc('upsert_server_automod_rule', {
    p_server_id: server.id,
    p_rule: { name: 'Words', rule_type: 'keyword', config: { keywords: ['forbiddenword'] }, actions: { block: true, alert: false } },
  })
  if (rule.error) throw new Error(`automod rule: ${rule.error.message}`)

  const { data, error } = await asOwner.rpc('create_bot', {
    p_username: `fbam${owner.username.slice(-8)}`,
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

test('a blocked title is refused and opens no post', async () => {
  const res = await api(`/channels/${forumId}/threads`, {
    method: 'POST',
    body: { name: 'forbiddenword in the title', message: { content: 'A clean first message' } },
  })
  expect([res.status, res.json]).toEqual([403, BLOCKED])
  expect(await posts('in the title')).toEqual([])
})

test('a blocked first message is refused and opens no post, sent with the post or after it', async () => {
  const together = await api(`/channels/${forumId}/threads`, {
    method: 'POST',
    body: { name: 'Sent together', message: { content: 'This holds forbiddenword' } },
  })
  expect([together.status, together.json]).toEqual([403, BLOCKED])
  expect(await posts('Sent together')).toEqual([])

  const opened = await api(`/channels/${forumId}/threads`, { method: 'POST', body: { name: 'Sent after' } })
  expect(opened.status).toBe(201)
  const first = await api(`/channels/${forumId}/messages`, {
    method: 'POST',
    body: { content: 'This holds forbiddenword', thread_id: opened.json.id },
  })
  expect([first.status, first.json]).toEqual([403, BLOCKED])
  expect(await posts('Sent after')).toEqual([])
})

test('a blocked rename is refused and the post keeps its title', async () => {
  const opened = await api(`/channels/${forumId}/threads`, {
    method: 'POST',
    body: { name: 'Release notes', discord_thread_id: DISCORD_POST_ID, message: { content: 'Notes for 2.0' } },
  })
  expect(opened.status).toBe(201)
  const renamed = await api(`/threads/${opened.json.id}`, { method: 'PATCH', body: { name: 'forbiddenword notes' } })
  expect([renamed.status, renamed.json]).toEqual([403, BLOCKED])
  expect(await posts('notes')).toEqual(['Release notes'])
})

test('the forum lists the clean post alone', async ({ page }) => {
  test.setTimeout(120_000)
  const clean = await api(`/channels/${forumId}/threads`, {
    method: 'POST',
    body: { name: 'A clean post', message: { content: 'Nothing to see' } },
  })
  expect(clean.status).toBe(201)
  await signIn(page, owner)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(postCard(page, 'A clean post')).toHaveCount(1, { timeout: 30_000 })
  await expect(postCard(page, 'Release notes')).toHaveCount(1)
  await expect(forumView(page).locator('.forum-post-title')).toHaveCount(2)
  await expect(postCard(page, 'forbiddenword')).toHaveCount(0)
})

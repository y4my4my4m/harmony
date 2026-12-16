// Journey: importing a Discord forum's history (Harmony 1.9.10, bridge 2.9.0), under the instance
// setting that governs channel imports.
//   - with history import off, a forum pair offers no Import; once an instance admin's setting
//     allows self-run bridges, it does;
//   - the manager imports the forum: the test, acting as the bridge over the bot gateway's Bridge
//     v2 routes, opens two posts (one pinned and tagged, one closed and locked) and sends their
//     messages; the Harmony forum then lists the pinned post with its tag, and opens it on its
//     imported messages;
//   - a forum @everyone cannot read on Discord starts only with the second consent, which the job
//     carries to the bridge as private_approved; a job without it fails as private.
//
// The stack runs the bot gateway as a child process (see botGateway.ts). The instance_config key
// the journey writes is restored afterwards.

import { test, expect, type Page } from '@playwright/test'
import { adminClient, createUser, deleteUser, dismissAnnouncements, loadApp, seedServer, signIn, userClient, type SeededServer, type SpecUser } from './harness'
import { startBotGateway, type BotGateway } from './botGateway'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let server: SeededServer
let gateway: BotGateway
let botId = ''
let token = ''
let supportId = ''
let staffId = ''
const tagIds: Record<string, string> = {}
let configBefore: unknown = undefined

const GUILD_ID = '900000000000000960'
const DISCORD_SUPPORT = '1460000000000000100'
const DISCORD_STAFF = '1460000000000000101'
const POST_OPEN = '1460000000000000200'
const POST_CLOSED = '1460000000000000300'
const DANA = { id: '1460000000000000501', username: 'dana', display_name: 'Dana' }
const EVE = { id: '1460000000000000502', username: 'eve', display_name: 'Eve' }

async function setImport(value: unknown): Promise<void> {
  const { error } = await admin.from('instance_config').upsert({ config_key: 'bridge_history_import', config_value: value }, { onConflict: 'config_key' })
  if (error) throw new Error(`bridge_history_import: ${error.message}`)
}

/** A call to the gateway's Bridge v2 routes as the bridge bot. */
async function bridgeCall(path: string, init: { method?: string; body?: unknown } = {}) {
  const response = await fetch(`${gateway.url}/bridge/v2${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await response.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  return { status: response.status, json, text }
}

async function jobOf(harmonyChannelId: string) {
  const listed = await bridgeCall('/imports')
  return (listed.json?.imports as Array<Record<string, any>> | undefined)?.find((j) => j.harmony_channel_id === harmonyChannelId) ?? null
}

const pairRow = (page: Page, discordName: string) => page.locator('[data-testid="pair-row"]').filter({ hasText: `#${discordName}` })

async function openBridgePage(page: Page) {
  await signIn(page, owner)
  await page.goto(`/server/${server.id}?section=discord-bridge`)
  await expect(page.locator('[data-testid="pair-row"]')).toHaveCount(2, { timeout: 45000 })
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  const { data: stored } = await admin.from('instance_config').select('config_value').eq('config_key', 'bridge_history_import').maybeSingle()
  configBefore = stored?.config_value
  await setImport('off')

  owner = await createUser(admin, 'bfi')
  server = await seedServer(admin, owner, `Forum import ${owner.username}`)
  const forum = async (name: string) => {
    const made = await admin.from('channels').insert({ server_id: server.id, name, type: 15 }).select('id').single()
    if (made.error || !made.data) throw new Error(`forum ${name}: ${made.error?.message}`)
    return made.data.id as string
  }
  supportId = await forum('support')
  staffId = await forum('staff')
  const tags = await admin.from('forum_tags').insert([
    { channel_id: supportId, name: 'bug', moderated: false, position: 0 },
    { channel_id: supportId, name: 'docs', moderated: false, position: 1 },
  ]).select('id, name')
  if (tags.error) throw new Error(`tags: ${tags.error.message}`)
  for (const tag of tags.data ?? []) tagIds[tag.name] = tag.id

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `bridge${owner.username.slice(-8)}`,
    p_display_name: 'Discord Bridge',
    p_bio: 'Relays forums',
    p_bot_type: 'bridge',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  botId = data.bot.id
  token = data.token
  // As discord_bridge_provision_bot installs a bridge: an import takes Discord's pin with MANAGE_THREADS.
  const install = await admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
    manage_channels: true,
  })
  if (install.error) throw new Error(`install: ${install.error.message}`)

  const discordForum = (id: string, name: string, everyoneCanView: boolean, position: number) =>
    ({ id, name, type: 15, position, can_view: true, can_send: true, can_manage_webhooks: true, everyone_can_view: everyoneCanView })
  const bridge = await admin.from('discord_bridges').insert({
    server_id: server.id,
    bot_id: botId,
    mode: 'self',
    discord_guild_id: GUILD_ID,
    discord_guild_name: 'Help Desk',
    bridge_version: '2.9.0',
    created_by: owner.id,
    last_seen_at: new Date().toISOString(),
    snapshot: {
      guilds: [{ id: GUILD_ID, name: 'Help Desk', channels: [discordForum(DISCORD_SUPPORT, 'support', true, 0), discordForum(DISCORD_STAFF, 'staff', false, 1)] }],
      features: ['forums'],
    },
  }).select('id').single()
  if (bridge.error || !bridge.data) throw new Error(`bridge: ${bridge.error?.message}`)
  const pairs = await admin.from('discord_bridge_channels').insert([
    { bridge_id: bridge.data.id, harmony_channel_id: supportId, discord_channel_id: DISCORD_SUPPORT, discord_channel_name: 'support', direction: 'both', created_by: owner.id },
    { bridge_id: bridge.data.id, harmony_channel_id: staffId, discord_channel_id: DISCORD_STAFF, discord_channel_name: 'staff', direction: 'both', created_by: owner.id },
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
  if (configBefore !== undefined) await setImport(configBefore)
  await deleteUser(admin, owner)
})

test('a forum pair offers Import only once the instance allows history import', async ({ page }) => {
  test.setTimeout(120_000)
  await openBridgePage(page)
  await expect(pairRow(page, 'support').locator('[data-testid="import-start"]')).toHaveCount(0)

  await setImport('self_run')
  await page.reload()
  await expect(pairRow(page, 'support').locator('[data-testid="import-start"]')).toBeVisible({ timeout: 45000 })
  await expect(pairRow(page, 'support').locator('[data-testid="import-ineligible"]')).toHaveCount(0)
})

test("the manager imports a forum: its posts arrive with their tags, pin, close and lock", async ({ page }) => {
  test.setTimeout(240_000)
  await setImport('self_run')
  await openBridgePage(page)
  await pairRow(page, 'support').locator('[data-testid="import-start"]').click()
  const consent = page.locator('[data-testid="import-consent"]')
  await consent.locator('[data-testid="import-consent-check"]').check()
  await consent.locator('[data-testid="import-consent-start"]').click()
  await expect.poll(async () => (await jobOf(supportId))?.state, { timeout: 30000 }).toBe('queued')
  const job = await jobOf(supportId)
  expect(job).toMatchObject({ requested_via: 'harmony', discord_channel_id: DISCORD_SUPPORT })

  // As the bridge: a forum has no messages of its own, so the messages phase posts nothing.
  const jobPath = `/imports/${job!.id}`
  expect((await bridgeCall(jobPath, { method: 'PATCH', body: { state: 'running', phase: 'messages' } })).status).toBe(200)
  expect((await bridgeCall(jobPath, { method: 'PATCH', body: { phase: 'threads', threads_total: 2 } })).status).toBe(200)

  // The open post's last message is recent: auto_archive_threads(), which the sidebar runs, closes a
  // thread idle past its 1440 minutes. The closed one is from 2023.
  const recent = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
  const post = async (did: string, name: string, createdAt: string, over: Record<string, unknown>, author: typeof DANA) => {
    const res = await bridgeCall(`${jobPath}/threads`, {
      method: 'POST',
      body: {
        discord_thread_id: did, name, created_at: createdAt,
        starter_discord_message_id: did, starter_discord_user_id: author.id, discord_user: author, ...over,
      },
    })
    expect(res.status, res.text).toBe(200)
    return res.json.thread_id as string
  }
  const openPost = await post(POST_OPEN, 'App crashes on start', recent(60), { archived: false, locked: false, applied_tags: [tagIds.bug], pinned: true }, DANA)
  const closedPost = await post(POST_CLOSED, 'Where are the docs?', '2023-03-02T09:00:00.000Z', { archived: true, locked: true, applied_tags: [tagIds.docs], pinned: false }, EVE)

  const batch = await bridgeCall(`${jobPath}/messages`, {
    method: 'POST',
    body: {
      messages: [
        { discord_message_id: POST_OPEN, thread_id: openPost, created_at: recent(60), content: [{ type: 'text', text: 'The app crashes when it starts' }], discord_user: DANA },
        { discord_message_id: '1460000000000000201', thread_id: openPost, created_at: recent(50), content: [{ type: 'text', text: 'Same here on Linux' }], discord_user: EVE },
        { discord_message_id: POST_CLOSED, thread_id: closedPost, created_at: '2023-03-02T09:00:00.000Z', content: [{ type: 'text', text: 'Is there a manual?' }], discord_user: EVE },
      ],
    },
  })
  expect(batch.status, batch.text).toBe(200)
  expect(batch.json.inserted).toHaveLength(3)
  expect((await bridgeCall(jobPath, { method: 'PATCH', body: { phase: 'replies', threads_done: 2 } })).status).toBe(200)
  expect((await bridgeCall(`${jobPath}/replies/link`, { method: 'POST' })).status).toBe(200)
  expect((await bridgeCall(jobPath, { method: 'PATCH', body: { state: 'done' } })).status).toBe(200)

  const { data: closed } = await admin.from('threads').select('archived, locked, pinned, applied_tags').eq('id', closedPost).single()
  expect(closed).toEqual({ archived: true, locked: true, pinned: false, applied_tags: [tagIds.docs] })

  // The Harmony forum lists the pinned post with its tag and opens it on its messages.
  await loadApp(page, `/chat/${server.id}/${supportId}`, page.getByTestId('forum-view'))
  await dismissAnnouncements(page)
  const card = page.getByTestId('forum-view').locator(`[data-testid="forum-post-${openPost}"]`)
  await expect(card.getByTestId('forum-tag-bug')).toBeVisible({ timeout: 30000 })
  await expect(card.locator('.forum-post-flag')).toHaveCount(1)
  await card.locator('.forum-post-open').click()
  const list = page.locator('.thread-panel [data-testid="message-list"]')
  await expect(list.getByText('The app crashes when it starts')).toBeVisible({ timeout: 30000 })
  await expect(list.getByText('Same here on Linux')).toBeVisible()
})

test('a forum @everyone cannot read on Discord starts only with the second consent', async ({ page }) => {
  test.setTimeout(240_000)
  await setImport('self_run')
  await openBridgePage(page)
  const staff = pairRow(page, 'staff')
  await expect(staff.locator('[data-testid="pair-private"]')).toHaveText('Private on Discord')

  await staff.locator('[data-testid="import-start"]').click()
  const consent = page.locator('[data-testid="import-consent"]')
  await expect(consent.locator('[data-testid="import-private"]')).toContainText('Private on Discord: #staff')
  await consent.locator('[data-testid="import-consent-check"]').check()
  await expect(consent.locator('[data-testid="import-consent-start"]')).toBeDisabled()
  await consent.locator('[data-testid="import-private-check"]').check()
  await consent.locator('[data-testid="import-consent-start"]').click()
  await expect.poll(async () => {
    const job = await jobOf(staffId)
    return job ? { state: job.state, private_approved: job.private_approved } : null
  }, { timeout: 30000 }).toEqual({ state: 'queued', private_approved: true })

  // Without the consent the bridge fails the job as private, and the pair says so.
  const job = await jobOf(staffId)
  await admin.from('discord_bridge_imports').update({ private_approved: false }).eq('id', job!.id)
  expect((await bridgeCall(`/imports/${job!.id}`, { method: 'PATCH', body: { state: 'running' } })).status).toBe(200)
  expect((await bridgeCall(`/imports/${job!.id}`, { method: 'PATCH', body: { state: 'failed', error: 'discord_approval_required' } })).status).toBe(200)
  await expect(staff.locator('[data-testid="import-state"]')).toContainText('the Discord channel is private', { timeout: 45000 })
})

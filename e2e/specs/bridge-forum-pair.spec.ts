// Journey: pairing a Discord forum on the Discord bridge page (Harmony 1.9.10, bridge 2.9.0).
//   - a bridge whose status lists the 'forums' feature is offered its Discord forum, marked
//     (forum), and the server's Harmony forum;
//   - choosing the Harmony forum leaves only Discord forums to pair it with; the pair is added and
//     listed, and it offers no history import;
//   - a bridge without the feature is offered neither forum.
//
// The stack runs no bot gateway: the bridge and its snapshot are written with the service role, as
// the gateway does from the bridge's status.

import { test, expect } from '@playwright/test'
import { adminClient, createUser, deleteUser, seedServer, signIn, userClient, type SeededServer, type SpecUser } from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let server: SeededServer
let botId = ''
let bridgeId = ''
let forumId = ''

const GUILD_ID = '900000000000000950'
const DISCORD_TEXT = '900000000000000951'
const DISCORD_FORUM = '900000000000000952'

const discordChannel = (id: string, name: string, type: number, position: number) =>
  ({ id, name, type, parent_id: null, position, can_view: true, can_send: true, can_manage_webhooks: true })
const snapshot = (features: string[] | null) => ({
  guilds: [{
    id: GUILD_ID,
    name: 'Help Desk',
    channels: [discordChannel(DISCORD_TEXT, 'general', 0, 0), discordChannel(DISCORD_FORUM, 'support', 15, 1)],
  }],
  ...(features ? { features } : {}),
})

test.beforeAll(async () => {
  owner = await createUser(admin, 'bfp')
  server = await seedServer(admin, owner, `Forum pairs ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `bridge${owner.username.slice(-8)}`,
    p_display_name: 'Discord Bridge',
    p_bio: 'Relays messages',
    p_bot_type: 'bridge',
    p_is_public: false,
  })
  if (error || !data?.bot?.id) throw new Error(`create_bot: ${error?.message}`)
  botId = data.bot.id
  const install = await admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  })
  if (install.error) throw new Error(`install: ${install.error.message}`)
  const bridge = await admin.from('discord_bridges')
    .insert({
      server_id: server.id,
      bot_id: botId,
      mode: 'self',
      discord_guild_id: GUILD_ID,
      discord_guild_name: 'Help Desk',
      bridge_version: '2.9.0',
      created_by: owner.id,
      last_seen_at: new Date().toISOString(),
      snapshot: snapshot(['forums']),
    })
    .select('id').single()
  if (bridge.error || !bridge.data) throw new Error(`bridge: ${bridge.error?.message}`)
  bridgeId = bridge.data.id
  // A paired bridge opens on its status page, where the pair form is.
  const pair = await admin.from('discord_bridge_channels').insert({
    bridge_id: bridgeId, harmony_channel_id: server.generalChannelId, discord_channel_id: DISCORD_TEXT,
    discord_channel_name: 'general', direction: 'both', created_by: owner.id,
  })
  if (pair.error) throw new Error(`pair: ${pair.error.message}`)
})

test.afterAll(async () => {
  await admin.from('discord_bridges').delete().eq('server_id', server?.id ?? '')
  if (botId) await admin.from('bots').delete().eq('id', botId)
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, owner)
})

test('a Discord forum pairs with a Harmony forum from the bridge page', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await page.goto(`/server/${server.id}?section=discord-bridge`)

  const harmonyPicker = page.getByTestId('select-harmony')
  const discordPicker = page.getByTestId('select-discord')
  await expect(discordPicker.locator(`option[value="${DISCORD_FORUM}"]`)).toHaveText('#support (forum)', { timeout: 45000 })
  await expect(harmonyPicker.locator(`option[value="${forumId}"]`)).toHaveText('#help (forum)')

  await harmonyPicker.selectOption(forumId)
  await expect(discordPicker.locator('option')).toHaveText(['Choose…', '#support (forum)'])
  await discordPicker.selectOption(DISCORD_FORUM)
  await page.getByTestId('pair-add').click()

  const row = page.locator(`[data-testid="pair-row"][data-harmony="${forumId}"]`)
  await expect(row).toBeVisible({ timeout: 30000 })
  await expect(row).toContainText('#support')
  const { data: pairs } = await admin.from('discord_bridge_channels')
    .select('harmony_channel_id, discord_channel_id, direction').eq('bridge_id', bridgeId).eq('harmony_channel_id', forumId)
  expect(pairs).toEqual([{ harmony_channel_id: forumId, discord_channel_id: DISCORD_FORUM, direction: 'both' }])
})

test('a bridge that does not list forums is offered neither forum', async ({ page }) => {
  test.setTimeout(120_000)
  await admin.from('discord_bridge_channels').delete().eq('bridge_id', bridgeId).eq('harmony_channel_id', forumId)
  const { error } = await admin.from('discord_bridges').update({ snapshot: snapshot(null) }).eq('id', bridgeId)
  if (error) throw new Error(`snapshot: ${error.message}`)

  await signIn(page, owner)
  await page.goto(`/server/${server.id}?section=discord-bridge`)
  await expect(page.locator(`[data-testid="pair-row"][data-harmony="${server.generalChannelId}"]`)).toBeVisible({ timeout: 45000 })
  await expect(page.getByTestId('select-discord').locator(`option[value="${DISCORD_FORUM}"]`)).toHaveCount(0)
  await expect(page.getByTestId('select-harmony').locator(`option[value="${forumId}"]`)).toHaveCount(0)
})

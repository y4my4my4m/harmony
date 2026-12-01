// Journey: the member who set up a server's Matrix bridge owns its bot, which My bots lists. The
// bot's page offers no token reset, no type change and no delete; it names the bridge and links to
// its settings in Server settings → Bridges → Matrix. The same calls made through the REST surface
// are refused and leave the bot and its relayed message in place. An ordinary bot of the same
// owner keeps its token reset and delete.

import { test, expect } from '@playwright/test'
import { adminClient, createUser, deleteUser, dismissAnnouncements, seedServer, signIn, userClient, type SeededServer, type SpecUser } from './harness'

const admin = adminClient()
let owner: SpecUser
let server: SeededServer
let bridgeBotId = ''
let bridgeId = ''
let plainName = ''

test.beforeAll(async () => {
  owner = await createUser(admin, 'bbo')
  server = await seedServer(admin, owner, `Bridge Hall ${owner.username}`)
  const client = await userClient(owner)

  const { data: bridge, error } = await client.rpc('matrix_bridge_create', { p_server_id: server.id, p_mode: 'self' })
  if (error || !bridge?.bot_id) throw new Error(`matrix_bridge_create: ${error?.message}`)
  bridgeId = bridge.id as string
  bridgeBotId = bridge.bot_id as string

  // A message the bridge relayed: deleting the bot row would delete it with the bot.
  const { error: messageError } = await admin.from('messages').insert({
    channel_id: server.generalChannelId,
    bot_id: bridgeBotId,
    content: [{ type: 'text', text: 'relayed from Matrix' }],
  })
  if (messageError) throw new Error(`relayed message: ${messageError.message}`)

  plainName = `Plain ${owner.username.slice(-5)}`
  const { error: botError } = await client.rpc('create_bot', {
    p_username: `plain${owner.username.slice(-8)}`,
    p_display_name: plainName,
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (botError) throw new Error(`create_bot: ${botError.message}`)
})

test.afterAll(async () => {
  if (bridgeId) await admin.from('matrix_bridges').delete().eq('id', bridgeId)
  await deleteUser(admin, owner)
})

test('a bridge bot is managed from its bridge, not from My bots', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await page.goto('/settings/bots')
  await dismissAnnouncements(page)

  const plain = page.locator('.bot-row').filter({ hasText: plainName })
  const bridgeRow = page.locator('.bot-row').filter({ hasText: 'Matrix Bridge' })
  await expect(bridgeRow).toBeVisible({ timeout: 30000 })
  await expect(page.locator('.bot-row')).toHaveCount(2)

  await bridgeRow.click()
  const tokenNote = page.getByTestId('bot-bridge-token')
  await expect(tokenNote).toHaveText(
    `The Matrix bridge of ${server.name} holds this bot's token. A bridge you run gets a new one from a setup code in that server's bridge settings.`,
  )
  const managed = page.getByTestId('bot-bridge-managed')
  await expect(managed).toContainText(`This bot relays the Matrix bridge of ${server.name}. It is removed with the bridge, in that server's bridge settings.`)
  await expect(page.getByRole('button', { name: 'Reset token' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Generate token' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Delete bot' })).toHaveCount(0)
  await expect(page.locator('input[name="bot-edit-type"]')).toHaveCount(0)

  await page.getByTestId('bot-bridge-settings').click()
  await expect(page).toHaveURL(new RegExp(`/server/${server.id}\\?.*section=bridges.*tab=matrix`), { timeout: 15000 })
  await expect(page.getByTestId('bridges-tab-matrix')).toHaveAttribute('aria-selected', 'true', { timeout: 15000 })

  await page.goto('/settings/bots')
  await plain.click()
  await expect(page.getByRole('button', { name: 'Delete bot' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Reset token|Generate token/ })).toBeVisible()
  await expect(page.getByTestId('bot-bridge-managed')).toHaveCount(0)
})

test('the REST surface refuses the owner the same calls', async () => {
  const client = await userClient(owner)

  const deleted = await client.from('bots').delete().eq('id', bridgeBotId).select('id')
  expect(deleted.error?.code).toBe('42501')
  const rotated = await client.rpc('rotate_bot_token', { p_bot_id: bridgeBotId })
  expect(rotated.error?.code).toBe('42501')
  const minted = await client.from('bot_tokens').insert({
    bot_id: bridgeBotId, token_hash: 'b'.repeat(64), token_prefix: 'bbbb', name: 'mine', scopes: ['bot'],
  })
  expect(minted.error?.code).toBe('42501')
  const stopped = await client.from('bots').update({ is_active: false }).eq('id', bridgeBotId).select('id')
  expect(stopped.error?.code).toBe('42501')

  const { data: bot } = await admin.from('bots').select('id, is_active').eq('id', bridgeBotId).single()
  expect(bot).toEqual({ id: bridgeBotId, is_active: true })
  const { count } = await admin.from('messages').select('id', { count: 'exact', head: true }).eq('bot_id', bridgeBotId)
  expect(count).toBe(1)
  const { count: tokens } = await admin.from('bot_tokens').select('id', { count: 'exact', head: true }).eq('bot_id', bridgeBotId)
  expect(tokens).toBe(0)
})

// Journey: a bot drawn as a message author is a user cache entry, read through get_bot_authors in
// the batch that loads profiles.
//  - A member sees a private bot's name and avatar on its messages, in the pinned list and in a
//    second channel. The bot is asked for once, and the bots table is never read.
//  - A bot whose installation was removed keeps its name on what it wrote.
//  - A bridged Discord person and a webhook speak through a relay bot that is never looked up.
//
// The stack runs no bot gateway: rows are written with the service role, as the gateway and
// execute_channel_webhook write them.

import { test, expect, type Request } from '@playwright/test'
import {
  addChannel,
  addMember,
  adminClient,
  channelRow,
  createUser,
  deleteUser,
  dismissAnnouncements,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let sideChannelId = ''
const botIds: string[] = []
const bots = { ody: '', gone: '', relay: '' }
const messageIds: Record<string, string> = {}

async function seedBot(username: string, displayName: string, botType: 'bot' | 'bridge', active: boolean, avatar?: string) {
  const { data, error } = await admin
    .from('bots')
    .insert({
      username: username.slice(0, 32), display_name: displayName, owner_id: owner.id, is_public: false, bot_type: botType,
      ...(avatar ? { avatar_url: avatar } : {}),
    })
    .select('id')
    .single()
  if (error || !data) throw new Error(`bot ${displayName}: ${error?.message}`)
  botIds.push(data.id)
  const { error: installError } = await admin.from('bot_server_permissions').insert({
    bot_id: data.id, server_id: server.id, installed_by: owner.id, is_active: active, read_messages: true, send_messages: true,
  })
  if (installError) throw new Error(`install ${displayName}: ${installError.message}`)
  return data.id as string
}

async function seedMessage(key: string, channelId: string, botId: string, text: string, metadata: Record<string, unknown>, minutesAgo: number, pinned = false) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString()
  const { data, error } = await admin.from('messages').insert({
    channel_id: channelId,
    bot_id: botId,
    content: [{ type: 'text', text }],
    metadata,
    created_at: at,
    ...(pinned ? { is_pinned: true, pinned_at: at, pinned_by: owner.id } : {}),
  }).select('id').single()
  if (error || !data) throw new Error(`message "${text}": ${error?.message}`)
  messageIds[key] = data.id
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'bau')
  member = await createUser(admin, 'bam')
  server = await seedServer(admin, owner, `Bot authors ${owner.username}`)
  await addMember(admin, member, server.id)
  sideChannelId = await addChannel(admin, server, 'side')

  bots.ody = await seedBot(`ody_${owner.username}`, 'Ody Journey', 'bot', true, '/icon_3d.webp')
  bots.gone = await seedBot(`gone_${owner.username}`, 'Gone Bot', 'bot', false)
  bots.relay = await seedBot(`relay_${owner.username}`, 'Discord Relay', 'bridge', true)

  await seedMessage('odyPin', server.generalChannelId, bots.ody, 'forecast from ody', { bot: true }, 6, true)
  await seedMessage('gone', server.generalChannelId, bots.gone, 'left behind by a removed bot', { bot: true }, 5)
  await seedMessage('gus', server.generalChannelId, bots.relay, 'bridged words from Discord', {
    bot: true,
    bridge_source: 'discord',
    discord_message_id: '1600000000000000001',
    discord_user: { id: '1600000000000000002', username: 'gus', display_name: 'Gus' },
  }, 4)
  await seedMessage('hook', server.generalChannelId, bots.relay, 'webhook words from CI', {
    webhook: { id: '00000000-0000-4000-8000-0000000000d1', name: 'Deploys', avatar_url: null },
  }, 3)
  await seedMessage('odySide', sideChannelId, bots.ody, 'ody in the side channel', { bot: true }, 2)
})

test.afterAll(async () => {
  if (botIds.length) await admin.from('bots').delete().in('id', botIds)
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a member reads bot authors from the user cache, once, and never looks up a relay bot', async ({ page }) => {
  test.setTimeout(150_000)
  const askedFor: string[][] = []
  const botsTableReads: string[] = []
  page.on('request', (request: Request) => {
    const url = request.url()
    if (url.includes('/rest/v1/rpc/get_bot_authors')) askedFor.push((request.postDataJSON()?.p_bot_ids ?? []) as string[])
    if (/\/rest\/v1\/bots(\?|$)/.test(url)) botsTableReads.push(url)
  })
  const asks = (botId: string) => askedFor.filter((ids) => ids.includes(botId)).length

  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)

  const list = messageList(page)
  const author = (key: string) => list.locator(`#message-${messageIds[key]} .username-text`)
  await expect(author('odyPin')).toHaveText('Ody Journey', { timeout: 30000 })
  await expect(list.locator(`#message-${messageIds.odyPin} .message-avatar img`)).toHaveAttribute('src', /icon_3d/)
  await expect(author('gone')).toHaveText('Gone Bot')
  await expect(author('gus')).toHaveText('Gus')
  await expect(author('hook')).toHaveText('Deploys')
  expect(asks(bots.ody)).toBe(1)
  expect(asks(bots.relay)).toBe(0)

  await page.locator('.chat-header').getByRole('button', { name: /pinned message/ }).click()
  const pins = page.getByRole('dialog', { name: 'Pinned messages' })
  await expect(pins.locator('.pinned-message-item').filter({ hasText: 'forecast from ody' }).locator('.message-author'))
    .toHaveText('Ody Journey', { timeout: 10000 })
  await page.keyboard.press('Escape')
  await expect(pins).toBeHidden()

  // In-app navigation: a page load would start an empty cache.
  await channelRow(page, 'side').click()
  await expect(list.getByText('ody in the side channel')).toBeVisible({ timeout: 30000 })
  await expect(list.locator('.message-item').filter({ hasText: 'ody in the side channel' }).locator('.username-text'))
    .toHaveText('Ody Journey')

  expect(asks(bots.ody)).toBe(1)
  expect(asks(bots.relay)).toBe(0)
  expect(botsTableReads).toEqual([])
})

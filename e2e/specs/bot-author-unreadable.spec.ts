// Journey: a bot whose row a member cannot read is named "Unknown bot" on what it wrote.
//  - A private bot that was never installed in the member's server (a row get_bot_authors does
//    not answer) reads "Unknown bot"; a bot installed there keeps its name beside it.
//  - While get_bot_authors fails, every bot reads "Unknown bot" in place of an empty name.
//
// The stack runs no bot gateway: rows are written with the service role, as the gateway writes them.

import { test, expect } from '@playwright/test'
import {
  addMember,
  adminClient,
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
const bots = { known: '', lost: '' }
const messageIds = { known: '', lost: '' }

async function seedBot(key: keyof typeof bots, displayName: string, installed: boolean) {
  const { data, error } = await admin.from('bots')
    .insert({ username: `${key}_${owner.username}`.slice(0, 32), display_name: displayName, owner_id: owner.id, is_public: false, bot_type: 'bot' })
    .select('id').single()
  if (error || !data) throw new Error(`bot ${displayName}: ${error?.message}`)
  bots[key] = data.id
  if (installed) {
    const { error: installError } = await admin.from('bot_server_permissions').insert({
      bot_id: data.id, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
    })
    if (installError) throw new Error(`install ${displayName}: ${installError.message}`)
  }
}

async function seedMessage(key: keyof typeof messageIds, text: string, minutesAgo: number) {
  const { data, error } = await admin.from('messages').insert({
    channel_id: server.generalChannelId,
    bot_id: bots[key],
    content: [{ type: 'text', text }],
    metadata: { bot: true },
    created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  }).select('id').single()
  if (error || !data) throw new Error(`message "${text}": ${error?.message}`)
  messageIds[key] = data.id
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'bun')
  member = await createUser(admin, 'bum')
  server = await seedServer(admin, owner, `Unknown bots ${owner.username}`)
  await addMember(admin, member, server.id)
  await seedBot('known', 'Known Bot', true)
  await seedBot('lost', 'Lost Bot', false)
  await seedMessage('known', 'words of an installed bot', 4)
  await seedMessage('lost', 'words of a bot nobody here can read', 3)
})

test.afterAll(async () => {
  const ids = Object.values(bots).filter(Boolean)
  if (ids.length) await admin.from('bots').delete().in('id', ids)
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a bot the member cannot read is named Unknown bot; a readable bot keeps its name', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)

  const list = messageList(page)
  const author = (key: keyof typeof messageIds) => list.locator(`#message-${messageIds[key]} .username-text`)
  await expect(author('known')).toHaveText('Known Bot', { timeout: 30_000 })
  await expect(author('lost')).toHaveText('Unknown bot', { timeout: 30_000 })
  await expect(list.locator('.username-text').filter({ hasText: 'Unknown bot' })).toHaveCount(1)
  await expect(list.locator('.username-text').filter({ hasText: 'Lost Bot' })).toHaveCount(0)
  // Both keep the bot badge beside the name.
  await expect(list.locator(`#message-${messageIds.lost} .bot-badge`)).toHaveCount(1)
})

test('while the bot read fails, bots are named Unknown bot, not left without a name', async ({ page }) => {
  test.setTimeout(120_000)
  await page.route('**/rest/v1/rpc/get_bot_authors', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'unavailable' }) }))
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)

  const list = messageList(page)
  await expect(list.getByText('words of an installed bot')).toBeVisible({ timeout: 30_000 })
  await expect(list.locator('.username-text').filter({ hasText: 'Unknown bot' })).toHaveCount(2, { timeout: 30_000 })
  await expect(list.locator('.message-item .username-text').filter({ hasText: /^$/ })).toHaveCount(0)
})

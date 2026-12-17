// Journey: a bot the reader cannot read is named "Unknown bot" wherever its messages are quoted.
// A private bot of another account, never installed in the server, wrote a message there; the
// server owner replied to it. A member sees "Unknown bot" above the bot's message and in the
// reply's preview of it, not a blank name.

import { test, expect } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let stranger: SpecUser
let server: SeededServer

test.beforeAll(async () => {
  owner = await createUser(admin, 'ubo')
  member = await createUser(admin, 'ubm')
  stranger = await createUser(admin, 'ubs')
  server = await seedServer(admin, owner, `Bots ${owner.username}`)
  await addMember(admin, member, server.id)

  const client = await userClient(stranger)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `ubb${stranger.username.slice(-8)}`,
    p_display_name: 'Hidden Helper',
    p_bio: 'Installed nowhere',
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (error || !data?.bot?.id) throw new Error(`create_bot: ${error?.message}`)

  const now = Date.now()
  const { data: botMessage, error: botError } = await admin.from('messages').insert({
    channel_id: server.generalChannelId, bot_id: data.bot.id, content: [{ type: 'text', text: 'status from a bot nobody here reads' }],
    created_at: new Date(now - 60_000).toISOString(),
  }).select('id').single()
  if (botError || !botMessage) throw new Error(`bot message: ${botError?.message}`)
  const { error: replyError } = await admin.from('messages').insert({
    channel_id: server.generalChannelId, user_id: owner.id, reply_to: botMessage.id,
    content: [{ type: 'text', text: 'answering that bot' }], created_at: new Date(now - 30_000).toISOString(),
  })
  if (replyError) throw new Error(`reply: ${replyError.message}`)
})

test.afterAll(async () => {
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
  await deleteUser(admin, stranger)
})

test('the bot is "Unknown bot" above its message and in the reply that quotes it', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)

  const reply = messageList(page).locator('.message-item').filter({ hasText: 'answering that bot' })
  await expect(reply.locator('.reply-username')).toHaveText('Unknown bot', { timeout: 20000 })
  // Drawn names only: the message's screen reader label repeats its author.
  await expect(messageList(page).locator('.display-name').filter({ hasText: /^Unknown bot$/ })).toHaveCount(2)
  await expect(messageList(page).getByText('Hidden Helper')).toHaveCount(0)
})

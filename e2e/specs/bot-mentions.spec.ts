// Journey: a bot mentions members it knows by id and name only, as a gateway event names an author.
//
// Covered: a member of another instance keeps their own host, in the stored part and in the app, on
// send and on edit, with a local member of the same username neither highlighted nor notified; a
// local member is named by this instance's host whatever host the bot sent, highlighted and notified.

import { test, expect, type Page } from '@playwright/test'
import crypto from 'node:crypto'
import {
  addChannel,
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
import { startBotGateway, type BotGateway } from './botGateway'

const admin = adminClient()
let owner: SpecUser
let alice: SpecUser
let server: SeededServer
let token = ''
let gateway: BotGateway

const HOST = 'friends.example'
// Same username as alice, on another instance.
const faraway = { id: crypto.randomUUID(), displayName: 'Faraway Friend' }

async function api(method: string, route: string, body: unknown): Promise<{ id: string }> {
  const res = await fetch(`${gateway.url}/api/v1${route}`, {
    method,
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  expect(res.status, JSON.stringify(json)).toBeLessThan(300)
  return json
}

const stored = async (id: string) => (await admin.from('messages').select('content').eq('id', id).single()).data!.content

const mentionNotices = async (messageId: string) => {
  const { data, error } = await admin.from('notifications').select('user_id')
    .eq('type', 'mention').eq('data->>message_id', messageId)
  expect(error).toBeNull()
  return (data ?? []).map((n) => n.user_id)
}

const row = (page: Page, text: string) => messageList(page).locator('.message-item').filter({ hasText: text })

test.beforeAll(async () => {
  owner = await createUser(admin, 'bmo')
  alice = await createUser(admin, 'bma')
  server = await seedServer(admin, owner, `Mentions ${owner.username}`)
  await addMember(admin, alice, server.id)

  const { error: profileError } = await admin.from('profiles').insert({
    id: faraway.id, username: alice.username, display_name: faraway.displayName, domain: HOST, is_local: false,
    federated_id: `https://${HOST}/users/${alice.username}`, inbox_url: `https://${HOST}/users/${alice.username}/inbox`,
  })
  if (profileError) throw new Error(`remote profile: ${profileError.message}`)
  const { error: memberError } = await admin.from('user_servers').upsert(
    { server_id: server.id, user_id: faraway.id, status: 'accepted', member_instance: HOST },
    { onConflict: 'user_id,server_id' },
  )
  if (memberError) throw new Error(`remote member: ${memberError.message}`)

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `mnt${owner.username.slice(-8)}`,
    p_display_name: 'Greeter',
    p_bio: 'Greets members',
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  token = data.token
  const { error: installError } = await admin.from('bot_server_permissions').insert({
    bot_id: data.bot.id, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  })
  if (installError) throw new Error(`install: ${installError.message}`)
  gateway = await startBotGateway({ INSTANCE_DOMAIN: 'localhost' })
})

test.afterAll(async () => {
  await gateway?.stop()
  await admin.from('profiles').delete().eq('id', faraway.id)
  await deleteUser(admin, alice)
  await deleteUser(admin, owner)
})

test('a member of another instance is mentioned by their own host', async ({ page }) => {
  test.setTimeout(90_000)
  const asLocal = { type: 'mention', userId: faraway.id, username: alice.username, domain: 'localhost', isLocal: true }
  const kept = { type: 'mention', userId: faraway.id, username: alice.username, domain: HOST, isLocal: false }

  const { id } = await api('POST', `/channels/${server.generalChannelId}/messages`, {
    content: [asLocal, { type: 'text', text: ' reached level 4' }],
  })
  expect((await stored(id))[0]).toEqual(kept)
  await api('PATCH', `/messages/${id}`, { content: [asLocal, { type: 'text', text: ' reached level 5' }] })
  expect((await stored(id))[0]).toEqual(kept)
  expect(await mentionNotices(id)).not.toContain(alice.id)

  await signIn(page, alice)
  await openChannel(page, server.id, server.generalChannelId)
  const message = row(page, 'reached level 5')
  await expect(message.locator('.mention')).toHaveText(`@${faraway.displayName}@${HOST}`, { timeout: 20000 })
  await expect(message).not.toHaveClass(/mentions-me/)
})

test('a member of this instance is mentioned by its host, whatever host the bot sent', async ({ page }) => {
  test.setTimeout(90_000)
  // send_notification skips an account with a device showing the channel, and a closed tab's
  // device_view_contexts row can count for 150 s. No device has shown this channel.
  const channelId = await addChannel(admin, server, 'greetings')
  const { id } = await api('POST', `/channels/${channelId}/messages`, {
    content: [
      { type: 'mention', userId: alice.id, username: 'someone', domain: 'bot-gateway:3002', isLocal: false },
      { type: 'text', text: ' says hello' },
    ],
  })
  expect((await stored(id))[0]).toEqual({
    type: 'mention', userId: alice.id, username: alice.username, domain: 'localhost', isLocal: true,
  })
  expect(await mentionNotices(id)).toEqual([alice.id])

  await signIn(page, alice)
  await openChannel(page, server.id, channelId)
  const message = row(page, 'says hello')
  await expect(message.locator('.mention')).toHaveText(`@${alice.displayName}`, { timeout: 20000 })
  await expect(message).toHaveClass(/mentions-me/)
})

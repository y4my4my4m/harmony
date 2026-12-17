// Journey: a change of a thread's archive duration alone reaches bots as THREAD_UPDATE
// (stamp_thread_state_change, 20261203200001): the owner sets a thread's duration to one hour,
// and a bot reading the channel receives the thread with auto_archive_duration 60.
//
// The bot gateway runs as a child process (e2e/specs/botGateway.ts).

import { test, expect } from '@playwright/test'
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
let owner: SpecUser
let server: SeededServer
let gateway: BotGateway
let botId = ''
let token = ''
let threadId = ''

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'tadu')
  server = await seedServer(admin, owner, `Durations ${owner.username}`)
  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `tadbot${owner.username.slice(-8)}`,
    p_display_name: 'Thread watcher',
    p_bio: 'Reads threads',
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
  const thread = await client.rpc('create_channel_thread', { p_channel_id: server.generalChannelId, p_name: 'Release notes' })
  if (thread.error || !thread.data) throw new Error(`create_channel_thread: ${thread.error?.message}`)
  threadId = thread.data as string
  gateway = await startBotGateway()
})

test.afterAll(async () => {
  await gateway?.stop()
  if (server) await admin.from('servers').delete().eq('id', server.id)
  if (botId) await admin.from('bots').delete().eq('id', botId)
  await deleteUser(admin, owner)
})

test('a duration change alone reaches a bot as THREAD_UPDATE', async () => {
  test.setTimeout(120_000)
  const socket = new WebSocket(gateway.wsUrl)
  const updates: any[] = []
  try {
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    const ready = new Promise<void>((resolve) => {
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        if (frame.t === 'READY') resolve()
        if (frame.t === 'THREAD_UPDATE' && frame.d?.id === threadId) updates.push(frame.d)
      })
    })
    socket.send(JSON.stringify({ op: 2, d: { token } }))
    await ready

    const client = await userClient(owner)
    const { error } = await client.from('threads').update({ auto_archive_duration: 60 }).eq('id', threadId)
    expect(error).toBeNull()

    await expect.poll(() => updates.length, { timeout: 30_000 }).toBe(1)
    expect(updates[0]).toMatchObject({ id: threadId, name: 'Release notes', auto_archive_duration: 60, archived: false })
  } finally {
    socket.close()
  }
})

// Journey: a Discord bridge in a forum while the database changes under the bot gateway, or
// refuses it a read. The test acts as the bridge with the bridge bot's token and drives the
// database as supabase_admin over docker exec.
//   - a post the bridge opened is discarded (post_start_discard) while its first message is sent:
//     with the discard in flight during the insert, and committed just before it. The message
//     lands in the post opened again under its id. A post removed for good answers 400 without
//     the database's text;
//   - while the gateway cannot read threads, a message to a fresh post answers 500 and the post
//     stays; sent again, it lands in the post;
//   - while the members' bridge opt-outs cannot be read, the owner pins a post: the bridge gets
//     no THREAD_UPDATE and Get thread answers 500; once they can be read, one THREAD_UPDATE with
//     the post's title;
//   - a lock committed 40 seconds after it was written reaches the bridge as one THREAD_UPDATE.
//
// The bot gateway runs as a child process (e2e/specs/botGateway.ts). Grants are restored in
// finally blocks; run with --workers=1.

import { execFileSync, spawn } from 'node:child_process'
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

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
const GUILD_ID = '900000000000000441'
const DISCORD_FORUM_ID = '4410000000000000100'
let owner: SpecUser
let server: SeededServer
let gateway: BotGateway
let botId = ''
let token = ''
let forumId = ''
let discordIds = 4410000000000000200n

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function dbContainer(): string {
  const project = process.env.E2E_PROJECT || 'hme2e'
  const cid = execFileSync('docker', ['ps', '-q',
    '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=db']).toString().trim()
  if (!cid) throw new Error(`no db container for project ${project}`)
  return cid
}

function sql(query: string): string {
  return execFileSync('docker', ['exec', '-i', dbContainer(), 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-tAc', query]).toString().trim()
}

/** A supabase_admin transaction that has run `statements` and holds their locks until commit(). */
async function holdTransaction(statements: string): Promise<{ commit(): Promise<void> }> {
  const child = spawn('docker', ['exec', '-i', dbContainer(), 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-qtA'])
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString() })
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString() })
  child.stdin.write(`BEGIN;\n${statements}\nSELECT 'held';\n`)
  const deadline = Date.now() + 15_000
  while (!output.includes('held')) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`psql: ${output}`)
    await sleep(50)
  }
  return {
    async commit() {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.stdin.end('COMMIT;\n')
      await exited
      if (child.exitCode !== 0) throw new Error(`psql: ${output}`)
    },
  }
}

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

/** A post the bridge opens for a Discord post, awaiting its first message. */
async function openPost(name: string): Promise<string> {
  discordIds += 1n
  const opened = await api(`/channels/${forumId}/threads`, { method: 'POST', body: { name, discord_thread_id: String(discordIds) } })
  if (opened.status !== 201) throw new Error(`open post: ${opened.status} ${JSON.stringify(opened.json)}`)
  return opened.json.id
}

const send = (postId: string, text: string) =>
  api(`/channels/${forumId}/messages`, { method: 'POST', body: { content: text, thread_id: postId } })

/** The bridge's gateway connection: the THREAD_UPDATE events of `postId`, as they arrive. */
async function listen(postId: string): Promise<{ updates: any[]; close(): void }> {
  const socket = new WebSocket(gateway.wsUrl)
  const updates: any[] = []
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  const ready = new Promise<void>((resolve) => {
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      if (frame.t === 'READY') resolve()
      if (frame.t === 'THREAD_UPDATE' && frame.d.id === postId) updates.push(frame.d)
    })
  })
  socket.send(JSON.stringify({ op: 2, d: { token } }))
  await ready
  return { updates, close: () => socket.close() }
}

/** A post the owner writes on Harmony. */
async function writePost(title: string): Promise<string> {
  const client = await userClient(owner)
  const written = await client.rpc('create_forum_post', {
    p_channel_id: forumId, p_title: title, p_tag_ids: [], p_message: { content: [{ type: 'text', text: 'Next week' }] },
  })
  if (written.error) throw new Error(`create_forum_post: ${written.error.message}`)
  return written.data.thread_id
}

async function messagesIn(postId: string): Promise<string[]> {
  const { data, error } = await admin.from('messages').select('content').eq('thread_id', postId).eq('is_system', false)
  if (error) throw new Error(`messages: ${error.message}`)
  return (data ?? []).map((m: any) => m.content?.[0]?.text)
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'fbf')
  server = await seedServer(admin, owner, `Forum bridge faults ${owner.username}`)
  const forum = await admin.from('channels').insert({ server_id: server.id, name: 'support', type: 15 }).select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `fbfault${owner.username.slice(-8)}`,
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
  sql('GRANT SELECT ON public.threads TO service_role')
  sql('GRANT EXECUTE ON FUNCTION public.bridge_member_optout_ids(uuid, text) TO service_role')
  await gateway?.stop()
  if (server) {
    await admin.from('discord_bridges').delete().eq('server_id', server.id)
    await admin.from('servers').delete().eq('id', server.id)
  }
  if (botId) await admin.from('bots').delete().eq('id', botId)
  await deleteUser(admin, owner)
})

test('a first message whose post is discarded as it is inserted lands in the post opened again', async () => {
  test.setTimeout(120_000)
  for (const [when, lock] of [['during the insert', ''], ['before the insert', 'LOCK TABLE public.messages IN SHARE MODE;']]) {
    const postId = await openPost(`Discarded ${when}`)
    const { data: opened } = await admin.from('threads').select('parent_message_id').eq('id', postId).single()
    const discard = await holdTransaction(`${lock} SELECT public.post_start_discard('${postId}');`)
    const started = Date.now()
    const sending = send(postId, `first words ${when}`)
    await sleep(2_000)
    await discard.commit()
    const sent = await sending

    // The insert waited for the discard.
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_000)
    expect([sent.status, sent.json.thread_id], when).toEqual([201, postId])
    expect(await messagesIn(postId)).toEqual([`first words ${when}`])
    const { data: reopened } = await admin.from('threads').select('parent_message_id').eq('id', postId).single()
    expect(reopened?.parent_message_id).not.toBe(opened?.parent_message_id)
  }

  const goneId = await openPost('Removed for good')
  const removal = await holdTransaction(
    `DELETE FROM public.bot_post_starts WHERE thread_id = '${goneId}'; DELETE FROM public.threads WHERE id = '${goneId}';`)
  const sending = send(goneId, 'into a removed post')
  await sleep(2_000)
  await removal.commit()
  const refused = await sending
  expect([refused.status, refused.json]).toEqual([400, { error: 'thread_id is not a thread of this channel' }])
  expect(await messagesIn(goneId)).toHaveLength(0)
})

test('a message to a post the gateway cannot read answers 500 and the post stays', async () => {
  test.setTimeout(120_000)
  const postId = await openPost('Read refused')
  sql('REVOKE SELECT ON public.threads FROM service_role')
  let refused: Awaited<ReturnType<typeof api>>
  try {
    refused = await send(postId, 'while threads cannot be read')
  } finally {
    sql('GRANT SELECT ON public.threads TO service_role')
  }
  expect([refused.status, refused.json]).toEqual([500, { error: 'Thread unavailable' }])
  const { data: start } = await admin.from('bot_post_starts').select('discarded_at').eq('thread_id', postId)
  expect(start).toEqual([{ discarded_at: null }])
  const { data: thread } = await admin.from('threads').select('id').eq('id', postId)
  expect(thread).toHaveLength(1)

  const sent = await send(postId, 'sent again')
  expect([sent.status, sent.json.thread_id]).toEqual([201, postId])
  expect(await messagesIn(postId)).toEqual(['sent again'])
})

test('a change of a post reaches the bridge with its title once the opt-outs can be read, never as Thread', async () => {
  test.setTimeout(120_000)
  const client = await userClient(owner)
  const postId = await writePost('Launch plans')
  discordIds += 1n
  const discordPostId = String(discordIds)
  const paired = await api(`/threads/${postId}/discord`, { method: 'PUT', body: { discord_thread_id: discordPostId } })
  expect([paired.status, paired.json.name]).toEqual([200, 'Launch plans'])

  const { updates, close } = await listen(postId)
  try {
    sql('REVOKE EXECUTE ON FUNCTION public.bridge_member_optout_ids(uuid, text) FROM service_role')
    try {
      // The gateway keeps a server's opt-outs 5 seconds.
      await sleep(6_000)
      const pinned = await client.rpc('set_forum_post_pinned', { p_thread_id: postId, p_pinned: true })
      if (pinned.error) throw new Error(`set_forum_post_pinned: ${pinned.error.message}`)
      // Three checks of the thread feed.
      await sleep(6_000)
      expect(updates).toHaveLength(0)
      const read = await api(`/threads/${postId}`)
      expect(read.status).toBe(500)
      expect(read.json).not.toHaveProperty('name')
    } finally {
      sql('GRANT EXECUTE ON FUNCTION public.bridge_member_optout_ids(uuid, text) TO service_role')
    }

    await expect.poll(() => updates.length, { timeout: 20_000 }).toBe(1)
    await sleep(4_000)
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ name: 'Launch plans', pinned: true, discord_thread_id: discordPostId })
    expect((await api(`/threads/${postId}`)).json.name).toBe('Launch plans')
  } finally {
    close()
  }
})

test('a lock committed 40 seconds after it was written reaches the bridge', async () => {
  test.setTimeout(150_000)
  const postId = await writePost('Slow commit')
  const { updates, close } = await listen(postId)
  try {
    const lock = await holdTransaction(`UPDATE public.threads SET locked = true WHERE id = '${postId}';`)
    await sleep(40_000)
    expect(updates).toHaveLength(0)
    await lock.commit()
    await expect.poll(() => updates.length, { timeout: 20_000 }).toBe(1)
    expect(updates[0]).toMatchObject({ name: 'Slow commit', locked: true })
  } finally {
    close()
  }
})

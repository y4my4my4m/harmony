// Journey: someone @mentioned in a thread reply while they have the channel open gets the thread
// in their sidebar without a reload.
//
// thread_member_joined (20261126300001) writes thread:joined for the member's user topic into
// realtime.messages. Realtime here is scripted (page.routeWebSocket): the e2e stack runs none.
// The script answers joins and heartbeats and forwards the rows the database wrote for the
// viewer's topic as Realtime delivers them: event user_event on realtime:user:<profile id>.

import { execFileSync } from 'node:child_process'
import { test, expect, type Page, type WebSocketRoute } from '@playwright/test'
import {
  adminClient,
  addMember,
  createUser,
  deleteUser,
  dismissAnnouncements,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

test.use({ serviceWorkers: 'block' })

const admin = adminClient()
const marker = Date.now().toString(36).slice(-6)
const THREAD = `Live join ${marker}`
let owner: SpecUser
let member: SpecUser
let viewer: SpecUser
let server: SeededServer
let threadId = ''

function sql(query: string): string {
  const project = process.env.E2E_PROJECT || 'hme2e'
  const cid = execFileSync('docker', ['ps', '-q',
    '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=db']).toString().trim()
  if (!cid) throw new Error(`no db container for project ${project}`)
  return execFileSync('docker', ['exec', '-i', cid, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-tAc', query]).toString().trim()
}

/** Phoenix frames: vsn 1.0.0 objects, vsn 2.0.0 arrays [join_ref, ref, topic, event, payload]. */
interface Frame {
  topic: string
  event: string
  payload: any
  ref: string | null
  join_ref: string | null
}

class ScriptedRealtime {
  private socket: { ws: WebSocketRoute; array: boolean } | null = null
  readonly joined = new Map<string, string>()
  private forwarded = new Set<string>()

  static async attach(page: Page): Promise<ScriptedRealtime> {
    const fake = new ScriptedRealtime()
    await page.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => fake.accept(ws))
    return fake
  }

  private accept(ws: WebSocketRoute): void {
    const socket = { ws, array: false }
    this.socket = socket
    this.joined.clear()
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const parsed = JSON.parse(raw)
      socket.array = Array.isArray(parsed)
      const frame: Frame = socket.array
        ? { join_ref: parsed[0], ref: parsed[1], topic: parsed[2], event: parsed[3], payload: parsed[4] }
        : parsed
      const reply = () => this.send({ topic: frame.topic, event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: frame.ref, join_ref: frame.join_ref })
      if (frame.event === 'phx_join') {
        this.joined.set(frame.topic, String(frame.ref))
        reply()
      } else if (frame.event === 'phx_leave') {
        this.joined.delete(frame.topic)
        reply()
      } else if (frame.event === 'heartbeat') {
        reply()
      }
    })
  }

  private send(frame: Frame): void {
    if (!this.socket) throw new Error('no socket')
    const { ws, array } = this.socket
    ws.send(JSON.stringify(array ? [frame.join_ref, frame.ref, frame.topic, frame.event, frame.payload] : frame))
  }

  /** Delivers the thread:joined rows the database wrote for `topic` since the last call. */
  relayThreadJoins(topic: string): number {
    const rows = sql(`SELECT id::text || ' ' || event || ' ' || payload::text FROM realtime.messages
                       WHERE topic = '${topic}' AND payload->>'type' = 'thread:joined' ORDER BY inserted_at`)
    let sent = 0
    for (const line of rows.split('\n').filter(Boolean)) {
      const [id, event, ...rest] = line.split(' ')
      if (this.forwarded.has(id)) continue
      this.forwarded.add(id)
      const joinRef = this.joined.get(`realtime:${topic}`)
      if (!joinRef) throw new Error(`realtime:${topic} is not joined`)
      this.send({ topic: `realtime:${topic}`, event: 'broadcast', payload: { type: 'broadcast', event, payload: JSON.parse(rest.join(' ')) }, ref: null, join_ref: joinRef })
      sent++
    }
    return sent
  }
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'tlvo')
  member = await createUser(admin, 'tlvm')
  viewer = await createUser(admin, 'tlvv')
  server = await seedServer(admin, owner, `Live ${marker}`)
  await addMember(admin, member, server.id)
  await addMember(admin, viewer, server.id)
  const client = await userClient(owner)
  const made = await client.rpc('create_channel_thread', { p_channel_id: server.generalChannelId, p_name: THREAD, p_auto_archive_duration: 1440 })
  if (made.error) throw new Error(made.error.message)
  threadId = made.data as string
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  for (const user of [owner, member, viewer]) await deleteUser(admin, user)
})

test('a mention in a thread puts the thread in the sidebar of someone viewing the channel', async ({ page }) => {
  test.setTimeout(120_000)
  const realtime = await ScriptedRealtime.attach(page)
  const userTopic = `user:${viewer.id}`
  const rows = page.locator('[data-nav-kind="thread"]')

  await test.step('the viewer has the channel open and no thread in the sidebar', async () => {
    await signIn(page, viewer)
    await openChannel(page, server.id, server.generalChannelId)
    await dismissAnnouncements(page)
    await expect(page.locator('[data-testid="message-list"]')).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => realtime.joined.has(`realtime:${userTopic}`), { timeout: 30_000 }).toBe(true)
    await page.waitForTimeout(1500)
    await expect(rows).toHaveCount(0)
  })

  await test.step('a member mentions them in the thread: the database addresses their topic', async () => {
    const posted = await admin.from('messages').insert({
      channel_id: server.generalChannelId, thread_id: threadId, user_id: member.id,
      content: [
        { type: 'text', text: 'look here ' },
        { type: 'mention', userId: viewer.id, username: viewer.username },
      ],
    })
    if (posted.error) throw new Error(posted.error.message)
    expect(realtime.relayThreadJoins(userTopic)).toBe(1)
  })

  await test.step('the thread is in the sidebar without a reload, and stays after one', async () => {
    await expect(rows.filter({ hasText: THREAD })).toBeVisible({ timeout: 10_000 })
    await expect(rows).toHaveCount(1)
    await page.reload()
    await expect(rows.filter({ hasText: THREAD })).toBeVisible({ timeout: 30_000 })
  })
})
